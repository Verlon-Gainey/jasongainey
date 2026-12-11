import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { recordAuditEvent } from './audit.ts';
import { escapeHtml, sendEmail } from './email.ts';
import { getSiteSettings } from './siteSettings.ts';
import { getSiteUrl } from './siteUrl.ts';

// Emails written for providers. Whenever a customer is emailed about an order
// or a booking, each provider involved gets their own message about it: what
// happened, who the customer is and how to reach them, what of theirs was
// ordered, and where to find the order. It is a separate email written for
// the provider, never a copy of the customer's.
//
// A notice that can't be sent never fails the customer's email or the action
// that sent it; the failure is in the audit log like any other email.

export interface ProviderNotice {
  /** Providers named directly, e.g. the provider of the booking in question. */
  providerIds?: (string | null | undefined)[];
  /** The order this is about. Every provider on it is told, and it is summarized. */
  orderId?: string | null;
  /** e.g. "New order #6001 from Jane Doe". */
  subject: string;
  /** What happened, in a sentence or two, said to the provider. */
  headline: string;
  /** Extra label/value lines particular to this notice, e.g. what changed. */
  details?: [string, string][];
  /** Audit log label, e.g. "New Order". */
  label: string;
  organizationId?: string | null;
  /** How the customer's own email went, so a provider knows to follow up. */
  customerEmailStatus?: 'sent' | 'failed' | null;
}

interface NoticeProvider {
  id: string;
  name: string;
  email: string;
  timezone: string;
}

interface OrderSummary {
  orderNumber: number | null;
  createdAt: string;
  status: string | null;
  totalCents: number | null;
  notes: string | null;
  customerName: string;
  customerEmail: string | null;
  customerPhone: string | null;
  items: { providerIds: string[]; line: string }[];
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export async function notifyProviders(supabase: SupabaseClient, notice: ProviderNotice): Promise<void> {
  try {
    const order = notice.orderId ? await loadOrder(supabase, notice.orderId) : null;
    const providers = await loadProviders(supabase, notice, order);
    if (providers.length === 0) return;

    const [site, siteUrl] = await Promise.all([getSiteSettings(supabase), Promise.resolve(getSiteUrl())]);
    for (const provider of providers) {
      const { html, text } = buildNotice(notice, provider, order, siteUrl, site.site_name);
      await sendEmail(supabase, {
        to: provider.email,
        recipientName: provider.name,
        subject: notice.subject,
        html,
        text,
        emailType: 'provider_notice',
        label: `${notice.label} (provider)`,
        orderId: notice.orderId ?? null,
        organizationId: notice.organizationId ?? null,
        extraDetails: { order_number: order?.orderNumber ?? null },
      });
    }
  } catch (e) {
    await recordAuditEvent(supabase, {
      event_type: 'email',
      summary: `${notice.label} provider email not sent`,
      order_id: notice.orderId ?? null,
      details: { email_type: 'provider_notice', status: 'failed', error: (e as Error).message },
    });
  }
}

async function loadOrder(supabase: SupabaseClient, orderId: string): Promise<OrderSummary | null> {
  const { data, error } = await supabase
    .from('orders')
    .select(
      `order_number, created_at, status, total_cents, notes, billing_first_name, billing_last_name, billing_email, billing_phone,
       customers(name, email, phone),
       order_items(quantity, unit_price_cents, description, provider_id, services(name),
         bookings!bookings_order_item_id_fkey(provider_id, starts_at, locations(name), providers(timezone))),
       event_registrations(name, events(name, provider_id))`,
    )
    .eq('id', orderId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const o = data as any;

  const items: OrderSummary['items'] = [];
  for (const item of o.order_items ?? []) {
    const bookings = item.bookings ?? [];
    const name = item.services?.name ?? item.description ?? 'Item';
    const quantity = item.quantity > 1 ? ` × ${item.quantity}` : '';
    const price = item.unit_price_cents != null ? ` — ${money(item.unit_price_cents * (item.quantity ?? 1))}` : '';
    const when = bookings
      .filter((b: any) => b.starts_at)
      .map((b: any) => {
        const at = new Date(b.starts_at).toLocaleString('en-US', {
          weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
          timeZone: b.providers?.timezone ?? 'UTC',
        });
        return b.locations?.name ? `${at} at ${b.locations.name}` : at;
      });
    items.push({
      providerIds: [item.provider_id, ...bookings.map((b: any) => b.provider_id)].filter(Boolean),
      line: `${name}${quantity}${price}${when.length ? ` (${when.join('; ')})` : ''}`,
    });
  }
  for (const registration of o.event_registrations ?? []) {
    items.push({
      providerIds: [registration.events?.provider_id].filter(Boolean),
      line: `${registration.events?.name ?? 'Event'}: ${registration.name}`,
    });
  }

  const customer = o.customers ?? {};
  return {
    orderNumber: o.order_number ?? null,
    createdAt: o.created_at,
    status: o.status ?? null,
    totalCents: o.total_cents ?? null,
    notes: o.notes?.trim() || null,
    customerName:
      [o.billing_first_name, o.billing_last_name].filter(Boolean).join(' ') || customer.name || 'A customer',
    customerEmail: o.billing_email || customer.email || null,
    customerPhone: o.billing_phone || customer.phone || null,
    items,
  };
}

/** The active providers with an email address: those named, and everyone on the order. */
async function loadProviders(
  supabase: SupabaseClient,
  notice: ProviderNotice,
  order: OrderSummary | null,
): Promise<NoticeProvider[]> {
  const ids = new Set<string>();
  for (const id of notice.providerIds ?? []) if (id) ids.add(id);
  for (const item of order?.items ?? []) item.providerIds.forEach((id) => ids.add(id));
  if (ids.size === 0) return [];

  const { data, error } = await supabase
    .from('providers')
    .select('id, name, email, timezone')
    .in('id', [...ids])
    .eq('active', true);
  if (error) throw new Error(error.message);

  // One person can hold several provider records under one address: one email.
  const byEmail = new Map<string, NoticeProvider>();
  for (const p of (data ?? []) as { id: string; name: string; email: string | null; timezone: string }[]) {
    const email = p.email?.trim();
    if (email && !byEmail.has(email.toLowerCase())) byEmail.set(email.toLowerCase(), { ...p, email });
  }
  return [...byEmail.values()];
}

function buildNotice(
  notice: ProviderNotice,
  provider: NoticeProvider,
  order: OrderSummary | null,
  siteUrl: string,
  siteName: string,
): { html: string; text: string } {
  const firstName = provider.name.trim().split(/\s+/)[0] || provider.name;
  const rows: [string, string][] = [];
  if (order) {
    if (order.orderNumber != null) rows.push(['Order', `#${order.orderNumber}`]);
    rows.push([
      'Placed',
      new Date(order.createdAt).toLocaleString('en-US', {
        month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: provider.timezone,
      }),
    ]);
    rows.push(['Customer', order.customerName]);
    if (order.customerEmail) rows.push(['Email', order.customerEmail]);
    if (order.customerPhone) rows.push(['Phone', order.customerPhone]);
    // Their own part of the order; everything, if nothing on it names them.
    const theirs = order.items.filter((i) => i.providerIds.includes(provider.id));
    const lines = (theirs.length ? theirs : order.items).map((i) => i.line);
    if (lines.length) rows.push([theirs.length && theirs.length < order.items.length ? 'Your items' : 'Items', lines.join('\n')]);
    if (order.totalCents != null) rows.push(['Order total', money(order.totalCents)]);
    if (order.status) rows.push(['Status', order.status]);
  }
  rows.push(...(notice.details ?? []));
  if (order?.notes) rows.push(["Customer's notes", order.notes]);

  const customerLine =
    notice.customerEmailStatus === 'failed'
      ? "The customer's email couldn't be delivered, so they may not know yet: please contact them."
      : null;
  const ordersUrl = `${siteUrl}/orders`;

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#ffffff;font-family:Arial,Helvetica,sans-serif;color:#333333;font-size:15px;line-height:1.5;">
<div style="max-width:600px;margin:0 auto;">
<p style="margin:0 0 16px;">Hi ${escapeHtml(firstName)},</p>
<p style="margin:0 0 16px;">${escapeHtml(notice.headline)}</p>
${customerLine ? `<p style="margin:0 0 16px;color:#b42318;"><strong>${escapeHtml(customerLine)}</strong></p>` : ''}
${rows.length ? `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;margin:0 0 20px;">
${rows
  .map(
    ([label, value]) =>
      `<tr><td style="padding:8px 12px 8px 0;border-bottom:1px solid #eeeeee;vertical-align:top;white-space:nowrap;color:#777777;">${escapeHtml(label)}</td>` +
      `<td style="padding:8px 0;border-bottom:1px solid #eeeeee;vertical-align:top;white-space:pre-line;">${
        label === 'Email' ? `<a href="mailto:${escapeHtml(value)}" style="color:#333333;">${escapeHtml(value)}</a>` : escapeHtml(value)
      }</td></tr>`,
  )
  .join('\n')}
</table>` : ''}
${order ? `<p style="margin:0 0 20px;"><a href="${escapeHtml(ordersUrl)}" style="color:#333333;">See it on the Orders page</a></p>` : ''}
<p style="margin:0;color:#777777;font-size:13px;">${escapeHtml(siteName)}</p>
</div>
</body></html>`;

  const text = [
    `Hi ${firstName},`,
    '',
    notice.headline,
    ...(customerLine ? ['', customerLine] : []),
    '',
    ...rows.map(([label, value]) => `${label}: ${value.includes('\n') ? `\n  ${value.split('\n').join('\n  ')}` : value}`),
    ...(order ? ['', `Orders page: ${ordersUrl}`] : []),
    '',
    siteName,
  ].join('\n');

  return { html, text };
}
