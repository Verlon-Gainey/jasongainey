// An invoice: an order a provider made for a customer and billed them for
// (migration provider_invoices). Shared by manage-invoices, which makes and
// sends them, and invoice, which shows one on its pay page.
//
// What the customer is asked to pay is the order's total without card fees:
// paying by card adds those when the card is charged (apply_order_fees), and
// a declined card may have left them on the order, so they're left out here.

import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { escapeHtml, sendEmail } from './email.ts';
import { notifyProviders } from './providerNotices.ts';
import { getOrganizationDetails, getSiteSettings, signoffLines } from './siteSettings.ts';
import { getSiteUrl } from './siteUrl.ts';
import { lessonLabel } from './lessonLabel.ts';

const INVOICE_SELECT = `id, order_number, created_at, status, paid_at, payment_provider, subtotal_cents, discount_cents,
  coupon_code, total_cents, notes, invoice_token, invoice_sent_at,
  customers(name, email, phone),
  order_fees(name, condition, amount_cents, position),
  order_items(id, unit_price_cents, quantity, discount_cents, services(name, duration_minutes),
    bookings!bookings_order_item_id_fkey(id, starts_at, ends_at, status,
      providers(id, name, timezone, organization_id), locations(name), bike_types(name)))`;

export interface InvoiceSession {
  booking_id: string;
  service_name: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  location_name: string | null;
  provider_name: string | null;
  price_cents: number;
  cancelled: boolean;
}

export interface Invoice {
  order_id: string;
  order_number: number;
  token: string;
  status: string;
  paid_at: string | null;
  payment_provider: string | null;
  sent_at: string | null;
  organization_id: string | null;
  customer: { name: string; email: string; phone: string | null };
  notes: string | null;
  sessions: InvoiceSession[];
  subtotal_cents: number;
  discount_cents: number;
  fees: { name: string; amount_cents: number }[];
  /** What the customer owes before any card fee. */
  amount_due_cents: number;
}

export async function loadInvoice(
  supabase: SupabaseClient,
  by: { orderId: string } | { token: string },
): Promise<Invoice | null> {
  let query = supabase.from('orders').select(INVOICE_SELECT).not('invoice_token', 'is', null);
  query = 'orderId' in by ? query.eq('id', by.orderId) : query.eq('invoice_token', by.token);
  const { data } = await query.maybeSingle();
  if (!data) return null;
  const o = data as any;

  const sessions: InvoiceSession[] = (o.order_items ?? [])
    .flatMap((item: any) =>
      (item.bookings ?? []).map((b: any) => ({
        booking_id: b.id,
        service_name: lessonLabel(item.services?.name ?? 'Lesson', b.bike_types?.name),
        starts_at: b.starts_at,
        ends_at: b.ends_at,
        timezone: b.providers?.timezone ?? 'UTC',
        location_name: b.locations?.name ?? null,
        provider_name: b.providers?.name ?? null,
        price_cents: item.quantity * item.unit_price_cents - item.discount_cents,
        cancelled: b.status === 'cancelled',
        organization_id: b.providers?.organization_id ?? null,
      })),
    )
    .sort((a: InvoiceSession, b: InvoiceSession) => a.starts_at.localeCompare(b.starts_at));

  const fees = [...(o.order_fees ?? [])]
    .filter((f: any) => f.condition !== 'card')
    .sort((a: any, b: any) => a.position - b.position)
    .map((f: any) => ({ name: f.name, amount_cents: f.amount_cents }));
  const feeCents = fees.reduce((sum, f) => sum + f.amount_cents, 0);

  return {
    order_id: o.id,
    order_number: o.order_number,
    token: o.invoice_token,
    status: o.status,
    paid_at: o.paid_at,
    payment_provider: o.payment_provider,
    sent_at: o.invoice_sent_at,
    organization_id: (sessions as any[]).find((s) => s.organization_id)?.organization_id ?? null,
    customer: { name: o.customers?.name ?? '', email: o.customers?.email ?? '', phone: o.customers?.phone ?? null },
    notes: o.notes,
    sessions: sessions.map(({ organization_id: _org, ...s }: any) => s),
    subtotal_cents: o.subtotal_cents,
    discount_cents: o.discount_cents,
    fees,
    amount_due_cents: o.subtotal_cents - o.discount_cents + feeCents,
  };
}

// Where the buyer adds or corrects the riders: the same Manage Rider Info
// page the order confirmation links to. Only while a session is still booked.
export function manageRidersLink(siteUrl: string, invoice: Pick<Invoice, 'order_number' | 'customer' | 'sessions'>) {
  if (!invoice.customer.email || !invoice.sessions.some((s) => !s.cancelled)) return null;
  return `${siteUrl}/manage-riders?order=${invoice.order_number}&email=${encodeURIComponent(invoice.customer.email)}`;
}

export const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// "Thursday, December 10, 2026 · 10:00 am – 12:00 pm", in the provider's time.
export function sessionWhen(s: Pick<InvoiceSession, 'starts_at' | 'ends_at' | 'timezone'>) {
  const start = new Date(s.starts_at);
  const day = start.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: s.timezone });
  const time = (d: Date) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: s.timezone }).toLowerCase();
  return `${day} · ${time(start)} – ${time(new Date(s.ends_at))}`;
}

const BORDER = '#e5e5e5';
const TEXT_COLOR = '#636363';
const cell = (extra = '') =>
  `style="border:1px solid ${BORDER};padding:10px 12px;text-align:left;vertical-align:top;color:${TEXT_COLOR};${extra}"`;

/**
 * Emails the customer their invoice: the sessions, what's owed and a link to
 * pay it. Goes to the order's customer; the provider's message, if any, is
 * shown above the sessions.
 */
export async function sendInvoiceEmail(
  supabase: SupabaseClient,
  invoice: Invoice,
  message: string | null,
): Promise<'sent' | 'failed'> {
  const site = await getSiteSettings(supabase);
  const siteUrl = getSiteUrl();
  const organization = await getOrganizationDetails(supabase, invoice.organization_id);
  const from = organization?.name ?? site.site_name;
  const GOLD = site.accent_color;
  const payUrl = `${siteUrl}/invoice/${invoice.token}`;
  const manageRidersUrl = manageRidersLink(siteUrl, invoice);
  const firstName = invoice.customer.name.trim().split(/\s+/)[0] || 'there';
  const sessions = invoice.sessions.filter((s) => !s.cancelled);
  const note = message?.trim() || null;
  const signoff = signoffLines(organization, site.site_name);

  const subject = `Invoice for order #${invoice.order_number} from ${from}`;
  const intro =
    sessions.length === 1
      ? `${from} has scheduled a session for you. Here's your invoice for it.`
      : `${from} has scheduled ${sessions.length} sessions for you. Here's your invoice for them.`;

  const sessionRows = sessions
    .map(
      (s) =>
        `<tr><td ${cell()}><strong>${escapeHtml(s.service_name)}</strong><br>${escapeHtml(sessionWhen(s))}${
          s.location_name ? `<br>${escapeHtml(s.location_name)}` : ''
        }${s.provider_name ? `<br>with ${escapeHtml(s.provider_name)}` : ''}</td><td ${cell('text-align:right;white-space:nowrap;')}>${money(s.price_cents)}</td></tr>`,
    )
    .join('\n');
  const totalRows = [
    ...(invoice.discount_cents ? [[`Discount`, `−${money(invoice.discount_cents)}`]] : []),
    ...invoice.fees.map((f) => [f.name, money(f.amount_cents)]),
    ['Amount due', money(invoice.amount_due_cents)],
  ]
    .map(
      ([label, value], i, all) =>
        `<tr><td ${cell(i === all.length - 1 ? 'font-weight:bold;' : '')}>${escapeHtml(label)}</td><td ${cell(
          `text-align:right;white-space:nowrap;${i === all.length - 1 ? 'font-weight:bold;' : ''}`,
        )}>${escapeHtml(value)}</td></tr>`,
    )
    .join('\n');

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f7f7f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f7f7;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid ${BORDER};font-family:Helvetica,Arial,sans-serif;color:${TEXT_COLOR};">
<tr><td style="background:${GOLD};padding:36px 48px;color:#ffffff;font-size:30px;line-height:1.2;">Invoice #${invoice.order_number}</td></tr>
<tr><td style="padding:40px 48px;font-size:14px;line-height:1.5;">
<p style="margin:0 0 16px;">Hi ${escapeHtml(firstName)},</p>
<p style="margin:0 0 24px;">${escapeHtml(intro)}</p>
${note ? `<p style="margin:0 0 24px;white-space:pre-line;">${escapeHtml(note)}</p>` : ''}
<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;border:1px solid ${BORDER};font-size:14px;margin:0 0 24px;">
<tbody>
${sessionRows}
${totalRows}
</tbody>
</table>
<p style="margin:0 0 32px;text-align:center;"><a href="${escapeHtml(payUrl)}" style="display:inline-block;background:${GOLD};color:#ffffff;text-decoration:none;padding:14px 28px;font-weight:bold;">Pay ${money(invoice.amount_due_cents)}</a></p>
<p style="margin:0 0 24px;">Or open this link to pay: <a href="${escapeHtml(payUrl)}" style="color:${GOLD};">${escapeHtml(payUrl)}</a></p>
${manageRidersUrl ? `<p style="margin:0 0 8px;">Riding with someone else, or are the riders not right? You can add or update rider information here:</p>
<p style="margin:0 0 24px;"><a href="${escapeHtml(manageRidersUrl)}" style="color:${GOLD};">Manage Rider Info</a></p>` : ''}
${organization?.contact_email ? `<p style="margin:0 0 24px;">Questions? Reply to this email or write to <a href="mailto:${escapeHtml(organization.contact_email)}" style="color:${GOLD};">${escapeHtml(organization.contact_email)}</a>.</p>` : ''}
<p style="margin:0;">${signoff.map(escapeHtml).join('<br>')}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    `Invoice #${invoice.order_number}`,
    '',
    `Hi ${firstName},`,
    '',
    intro,
    '',
    ...(note ? [note, ''] : []),
    ...sessions.flatMap((s) => [
      `${s.service_name} — ${money(s.price_cents)}`,
      sessionWhen(s),
      ...(s.location_name ? [s.location_name] : []),
      ...(s.provider_name ? [`with ${s.provider_name}`] : []),
      '',
    ]),
    ...(invoice.discount_cents ? [`Discount: −${money(invoice.discount_cents)}`] : []),
    ...invoice.fees.map((f) => `${f.name}: ${money(f.amount_cents)}`),
    `Amount due: ${money(invoice.amount_due_cents)}`,
    '',
    `Pay here: ${payUrl}`,
    '',
    ...(manageRidersUrl
      ? ['Riding with someone else, or are the riders not right? You can add or update rider information here:', `Manage Rider Info: ${manageRidersUrl}`, '']
      : []),
    ...(organization?.contact_email ? [`Questions? Reply to this email or write to ${organization.contact_email}.`, ''] : []),
    ...signoff,
  ].join('\n');

  const status = await sendEmail(supabase, {
    to: invoice.customer.email,
    recipientName: invoice.customer.name || null,
    subject,
    html,
    text,
    emailType: 'invoice',
    label: 'Invoice',
    orderId: invoice.order_id,
    organizationId: invoice.organization_id,
    extraDetails: { order_number: invoice.order_number, amount_due_cents: invoice.amount_due_cents },
  });

  await notifyProviders(supabase, {
    orderId: invoice.order_id,
    subject: `Invoice for order #${invoice.order_number} sent to ${invoice.customer.name || invoice.customer.email}`,
    headline:
      `An invoice for ${money(invoice.amount_due_cents)} was emailed to ${invoice.customer.name || invoice.customer.email}, with a link to pay it.`,
    label: 'Invoice',
    organizationId: invoice.organization_id,
    customerEmailStatus: status,
  });

  return status;
}
