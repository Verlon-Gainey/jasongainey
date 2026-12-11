// send-order-change-email
//
// Tells the purchaser their order changed — sent by manage-orders when a
// coach or admin reschedules or cancels it, and by manage-riders when a
// coach or admin changes its riders. Same look as the order confirmation
// email, with what changed (was → now), the lesson as it stands, and any
// message the coach added.
//
// Goes to the billing email, falling back to the buyer's email. The send is
// recorded in the admin audit log (see _shared/email.ts).

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { escapeHtml, sendEmail } from '../_shared/email.ts';
import { notifyProviders } from '../_shared/providerNotices.ts';
import { getSiteSettings, organizationOfOrder } from '../_shared/siteSettings.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const BORDER = '#e5e5e5';
const TEXT_COLOR = '#636363';

interface Change {
  field: string;
  from: unknown;
  to: unknown;
}

interface ChangeEmailRequest {
  order_id: string;
  kind: 'updated' | 'cancelled';
  changes?: Change[];
  message?: string | null;
}

function formatDuration(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// "August 29, 2026 5:30 pm", in the coach's local time.
function formatDateTime(iso: string, timeZone: string) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).toLowerCase();
  return `${date} ${time}`;
}

const valueText = (value: unknown) =>
  Array.isArray(value) ? (value.length ? value.join(', ') : '(none)') : value === null || value === undefined || value === '' ? '(none)' : String(value);

const cell = (extra = '') =>
  `style="border:1px solid ${BORDER};padding:12px;text-align:left;vertical-align:top;color:${TEXT_COLOR};${extra}"`;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  let siteUrl: string;
  try {
    siteUrl = getSiteUrl();
  } catch (e) {
    return jsonError((e as Error).message, 500);
  }

  const { order_id, kind, changes = [], message }: ChangeEmailRequest = await req.json();
  if (!order_id || (kind !== 'updated' && kind !== 'cancelled')) {
    return jsonError('order_id and kind (updated or cancelled) are required', 400);
  }

  const { data: order, error } = await supabase
    .from('orders')
    .select(
      `id, order_number, billing_first_name, billing_last_name, billing_email,
       customers(name, email),
       order_items(quantity, services(name, duration_minutes, lesson_categories(service_categories(provider_types(name)))),
         providers!order_items_provider_id_fkey(name, organization_id),
         bookings!bookings_order_item_id_fkey(starts_at, status, providers(name, timezone, organization_id), locations(name), bike_types(name)))`,
    )
    .eq('id', order_id)
    .single();
  if (error || !order) return jsonError('Order not found', 404);

  const o = order as any;
  let site;
  try {
    site = await getSiteSettings(supabase);
  } catch (e) {
    return jsonError((e as Error).message, 500);
  }
  // The site's accent colour (Site Settings).
  const GOLD = site.accent_color;
  const customer = o.customers ?? {};
  const recipient: string | undefined = o.billing_email || customer.email;
  if (!recipient) return jsonError('Order has no email address to send to', 422);

  const fullName = [o.billing_first_name, o.billing_last_name].filter(Boolean).join(' ') || customer.name || '';
  const firstName = o.billing_first_name || String(customer.name ?? '').trim().split(/\s+/)[0] || 'there';
  const cancelled = kind === 'cancelled';

  const lessons = (o.order_items ?? []).flatMap((item: any) =>
    (item.bookings ?? []).map((b: any) => ({
      name: item.services
        ? `${lessonLabel(item.services.name, b.bike_types?.name)} - ${formatDuration(item.services.duration_minutes)}`
        : lessonLabel('Private Lesson', b.bike_types?.name),
      when: formatDateTime(b.starts_at, b.providers.timezone),
      location: b.locations?.name ?? null,
      coach: b.providers?.name ?? null,
      providerLabel: item.services?.lesson_categories?.service_categories?.provider_types?.name ?? 'Coach',
    })),
  );
  // Services that aren't scheduled: bought with no booking, so no time or place.
  for (const item of o.order_items ?? []) {
    if (!item.providers || (item.bookings ?? []).length) continue;
    lessons.push({
      name: `${(item.quantity ?? 1) > 1 ? `${item.quantity} × ` : ''}${item.services?.name ?? 'Service'}`,
      when: null,
      location: null,
      coach: item.providers.name ?? null,
      providerLabel: item.services?.lesson_categories?.service_categories?.provider_types?.name ?? 'Provider',
    });
  }
  const scheduledLessons = lessons.some((l: any) => l.when);

  const subject = cancelled
    ? `Your ${site.site_name} order #${o.order_number} has been cancelled`
    : `Your ${site.site_name} order #${o.order_number} has been updated`;
  const heading = cancelled ? 'Your order has been cancelled' : 'Your order has been updated';
  const intro = cancelled
    ? scheduledLessons
      ? `Your order #${o.order_number} has been cancelled, so the lesson below is no longer scheduled. If you have questions about this cancellation or a refund, please contact us.`
      : `Your order #${o.order_number} has been cancelled. If you have questions about this cancellation or a refund, please contact us.`
    : `Your order #${o.order_number} has been updated. Here's what changed:`;
  const lessonHeading = scheduledLessons ? (cancelled ? 'Cancelled lesson' : 'Your lesson') : cancelled ? 'Cancelled order' : 'Your order';
  const manageRidersUrl =
    !cancelled && scheduledLessons && customer.email
      ? `${siteUrl}/manage-riders?order=${o.order_number}&email=${encodeURIComponent(customer.email)}`
      : null;
  const siteHost = new URL(siteUrl).host;
  const note = message?.trim() || null;

  const changeRows = changes
    .map(
      (c) => `<tr><td ${cell('font-weight:bold;')}>${escapeHtml(c.field)}</td><td ${cell()}>${escapeHtml(valueText(c.from))}</td><td ${cell()}>${escapeHtml(valueText(c.to))}</td></tr>`,
    )
    .join('\n');

  const lessonBlocks = lessons
    .map((l: any) =>
      [
        `<strong>${escapeHtml(l.name)}</strong>`,
        l.when ? `<strong>Date/Time:</strong> ${escapeHtml(l.when)}` : null,
        l.location ? `<strong>Location:</strong> ${escapeHtml(l.location)}` : null,
        l.coach ? `<strong>${escapeHtml(l.providerLabel)}:</strong> ${escapeHtml(l.coach)}` : null,
      ]
        .filter(Boolean)
        .join('<br>'),
    )
    .map((html: string) => `<div style="border:1px solid ${BORDER};padding:12px;margin:0 0 12px;">${html}</div>`)
    .join('\n');

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f7f7f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f7f7;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid ${BORDER};font-family:Helvetica,Arial,sans-serif;color:${TEXT_COLOR};">
<tr><td style="background:${GOLD};padding:36px 48px;color:#ffffff;font-size:30px;line-height:1.2;">${heading}</td></tr>
<tr><td style="padding:40px 48px;font-size:14px;line-height:1.5;">
<p style="margin:0 0 16px;">Hi ${escapeHtml(firstName)},</p>
<p style="margin:0 0 24px;font-weight:bold;">${escapeHtml(intro)}</p>
${
  !cancelled && changes.length > 0
    ? `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;border:1px solid ${BORDER};font-size:14px;margin:0 0 32px;">
<thead><tr><th ${cell('font-weight:bold;')}></th><th ${cell('font-weight:bold;')}>Was</th><th ${cell('font-weight:bold;')}>Now</th></tr></thead>
<tbody>
${changeRows}
</tbody>
</table>`
    : ''
}
${note ? `<h2 style="margin:0 0 12px;color:${GOLD};font-size:18px;font-weight:normal;">A note from your coach</h2>
<p style="margin:0 0 32px;white-space:pre-line;">${escapeHtml(note)}</p>` : ''}
<h2 style="margin:0 0 12px;color:${GOLD};font-size:18px;font-weight:normal;">${lessonHeading}</h2>
${lessonBlocks}
${
  manageRidersUrl
    ? `<p style="margin:20px 0 8px;">You can use the following link to add or update rider information:</p>
<p style="margin:0 0 16px;"><a href="${escapeHtml(manageRidersUrl)}" style="color:${GOLD};">Manage Rider Info</a></p>`
    : ''
}
<p style="margin:20px 0 0;">Thanks for using <a href="${escapeHtml(siteUrl)}">${escapeHtml(siteHost)}</a>!</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    heading,
    '',
    `Hi ${firstName},`,
    '',
    intro,
    '',
    ...(!cancelled ? changes.map((c) => `${c.field}: was ${valueText(c.from)}, now ${valueText(c.to)}`) : []),
    ...(!cancelled && changes.length ? [''] : []),
    ...(note ? ['A note from your coach:', note, ''] : []),
    `${lessonHeading}:`,
    ...lessons.flatMap((l: any) => [
      l.name,
      ...(l.when ? [`Date/Time: ${l.when}`] : []),
      ...(l.location ? [`Location: ${l.location}`] : []),
      ...(l.coach ? [`${l.providerLabel}: ${l.coach}`] : []),
      '',
    ]),
    ...(manageRidersUrl
      ? ['You can use the following link to add or update rider information:', `Manage Rider Info: ${manageRidersUrl}`, '']
      : []),
    `Thanks for using ${siteHost}!`,
  ].join('\n');

  const status = await sendEmail(supabase, {
    to: recipient,
    recipientName: fullName || null,
    subject,
    html,
    text,
    emailType: cancelled ? 'order_cancelled' : 'order_updated',
    label: cancelled ? 'Order Cancelled' : 'Order Updated',
    orderId: o.id,
    organizationId: organizationOfOrder(o),
    extraDetails: { order_number: o.order_number },
  });

  const customerName = fullName || 'the customer';
  await notifyProviders(supabase, {
    orderId: o.id,
    subject: `Order #${o.order_number} ${cancelled ? 'cancelled' : 'updated'}`,
    headline: cancelled
      ? `Order #${o.order_number} for ${customerName} has been cancelled, and they've been told.`
      : `Order #${o.order_number} for ${customerName} has been changed, and they've been told.`,
    details: [
      ...changes.map((c): [string, string] => [`Changed: ${c.field}`, `${valueText(c.from)} → ${valueText(c.to)}`]),
      ...(message ? [['Message to the customer', String(message)] as [string, string]] : []),
    ],
    label: cancelled ? 'Order Cancelled' : 'Order Updated',
    organizationId: organizationOfOrder(o),
    customerEmailStatus: status,
  });

  return jsonSuccess({ status });
});
