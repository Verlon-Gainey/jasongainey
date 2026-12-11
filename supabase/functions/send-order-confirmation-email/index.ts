// send-order-confirmation-email
//
// Replaces: WooCommerce's "Thank you for your order" customer email.
// Sent to the purchaser once an order is created — by checkout for lessons,
// packages and purchases, and register-event for events — with the order
// number, what was bought, totals, payment method, billing address, riders,
// and (for lessons) a link to manage rider info.
//
// A purchase of a service that isn't scheduled (a Custom Painted Helmet) has
// nothing booked and no riders: it reads as a purchase receipt, with no rider
// section and no "see you at your lesson".
//
// Goes to the email entered at checkout (billing email), falling back to
// the buyer's email. The send is recorded in the admin audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { escapeHtml, sendEmail } from '../_shared/email.ts';
import { notifyProviders } from '../_shared/providerNotices.ts';
import { getOrganizationDetails, getSiteSettings, organizationOfOrder } from '../_shared/siteSettings.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const BORDER = '#e5e5e5';
const TEXT_COLOR = '#636363';

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  authnet: 'Credit card',
  stripe: 'Credit card',
  check: 'Check payments',
  coupon: 'Coupon (nothing to pay)',
};

interface Rider {
  name: string;
  email: string | null;
  phone: string | null;
}

interface LineItem {
  productTitle: string;
  itemName: string;
  startsAt: string | null;
  timezone: string;
  location: string | null;
  coach: string | null;
  /** What the provider is called for this line: Coach, Painter… */
  providerLabel?: string;
  quantity: number;
  priceCents: number;
  isLesson: boolean;
  // Booked on a bike type restricted at its location: what to tell the
  // customer while the coach's approval is outstanding.
  approvalNote?: string;
}

function formatMoney(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatDuration(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// "August 29, 2026 5:30 pm", in the coach's (or event's) local time.
function formatDateTime(iso: string, timeZone: string) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).toLowerCase();
  return `${date} ${time}`;
}

function formatDate(iso: string, timeZone: string) {
  return new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone });
}

const cell = (extra = '') =>
  `style="border:1px solid ${BORDER};padding:12px;text-align:left;vertical-align:top;color:${TEXT_COLOR};${extra}"`;

function buildEmail(data: {
  firstName: string;
  orderNumber: number;
  orderDate: string;
  items: LineItem[];
  subtotalCents: number;
  discountCents: number;
  couponCode: string | null;
  /** The organization's fees on the order, each its own line (migration fee_rules). */
  fees: { name: string; amount_cents: number }[];
  totalCents: number;
  paymentMethod: string;
  billingLines: string[];
  billingPhone: string | null;
  billingEmail: string | null;
  riders: Rider[];
  manageRidersUrl: string | null;
  siteUrl: string;
  /** Who the customer chose: the order's organization, or the site. */
  brandName: string;
  /** The site's accent colour (Site Settings). */
  accent: string;
}) {
  const GOLD = data.accent;
  const siteHost = new URL(data.siteUrl).host;
  // Something to turn up to, or only a purchase.
  const visitNoun = data.items.some((i) => i.isLesson)
    ? 'lesson'
    : data.items.some((i) => i.productTitle === 'Event')
      ? 'event'
      : null;
  const thanks =
    `Thank you for choosing ${data.brandName}! We have received your order #${data.orderNumber}. ` +
    (visitNoun
      ? `We look forward to seeing you at your ${visitNoun}.`
      : "We'll be in touch about the next steps.");
  const showRiders = data.riders.length > 0;

  const itemRows = data.items
    .map((item) => {
      const lines = [
        escapeHtml(item.productTitle),
        '',
        ...(item.isLesson ? ['Appointment Info', '-'] : []),
        `<strong>${escapeHtml(item.itemName)}</strong>`,
        item.startsAt ? `<strong>Date/Time:</strong> ${escapeHtml(formatDateTime(item.startsAt, item.timezone))}` : null,
        item.location ? `<strong>Location:</strong> ${escapeHtml(item.location)}` : null,
        item.coach ? `<strong>${escapeHtml(item.providerLabel ?? 'Coach')}:</strong> ${escapeHtml(item.coach)}` : null,
        item.approvalNote ? `<strong>Bike type restriction:</strong> ${escapeHtml(item.approvalNote)}` : null,
      ].filter((line) => line !== null);
      return `<tr>
  <td ${cell('width:50%;')}>${lines.join('<br>')}</td>
  <td ${cell()}>${item.quantity}</td>
  <td ${cell()}>${formatMoney(item.priceCents)}</td>
</tr>`;
    })
    .join('\n');

  const totalsRow = (label: string, value: string, topBorder = false) =>
    `<tr><th colspan="2" ${cell(`font-weight:bold;${topBorder ? 'border-top-width:4px;' : ''}`)}>${label}</th><td ${cell(topBorder ? 'border-top-width:4px;' : '')}>${escapeHtml(value)}</td></tr>`;

  const billingHtml = [
    ...data.billingLines.map(escapeHtml),
    data.billingPhone ? `<a href="tel:${escapeHtml(data.billingPhone)}" style="color:${TEXT_COLOR};">${escapeHtml(data.billingPhone)}</a>` : null,
    data.billingEmail ? `<a href="mailto:${escapeHtml(data.billingEmail)}" style="color:${TEXT_COLOR};">${escapeHtml(data.billingEmail)}</a>` : null,
  ]
    .filter(Boolean)
    .join('<br>');

  const riderRows = data.riders
    .map(
      (rider, i) => `<tr>
  <td ${cell()}>${i + 1}</td>
  <td ${cell()}>${escapeHtml(rider.name)}</td>
  <td ${cell()}>${rider.email ? `<a href="mailto:${escapeHtml(rider.email)}">${escapeHtml(rider.email)}</a>` : ''}</td>
  <td ${cell()}>${escapeHtml(rider.phone ?? '')}</td>
</tr>`,
    )
    .join('\n');

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f7f7f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f7f7;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid ${BORDER};font-family:Helvetica,Arial,sans-serif;color:${TEXT_COLOR};">
<tr><td style="background:${GOLD};padding:36px 48px;color:#ffffff;font-size:30px;line-height:1.2;">Thank you for your order</td></tr>
<tr><td style="padding:40px 48px;font-size:14px;line-height:1.5;">
<p style="margin:0 0 16px;">Hi ${escapeHtml(data.firstName)},</p>
<p style="margin:0 0 32px;font-weight:bold;">${escapeHtml(thanks)}</p>
<h2 style="margin:0 0 12px;color:${GOLD};font-size:18px;font-weight:normal;">[Order #${data.orderNumber}] (${escapeHtml(data.orderDate)})</h2>
<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;border:1px solid ${BORDER};font-size:14px;margin:0 0 32px;">
<thead><tr><th ${cell('font-weight:bold;')}>Product</th><th ${cell('font-weight:bold;')}>Quantity</th><th ${cell('font-weight:bold;')}>Price</th></tr></thead>
<tbody>
${itemRows}
</tbody>
<tfoot>
${totalsRow('Subtotal:', formatMoney(data.subtotalCents))}
${data.discountCents > 0 ? totalsRow(`Discount (${escapeHtml(data.couponCode ?? 'coupon')}):`, `−${formatMoney(data.discountCents)}`) : ''}
${data.fees.map((fee) => totalsRow(`${escapeHtml(fee.name)}:`, formatMoney(fee.amount_cents))).join('\n')}
${totalsRow('Total:', formatMoney(data.totalCents), true)}
${totalsRow('Payment method:', data.paymentMethod)}
</tfoot>
</table>
<h2 style="margin:0 0 12px;color:${GOLD};font-size:20px;font-weight:bold;">Billing Address</h2>
<address style="font-style:italic;border:1px solid ${BORDER};padding:12px;margin:0 0 32px;color:${TEXT_COLOR};">${billingHtml}</address>
${
  showRiders
    ? `<h2 style="margin:0 0 12px;color:${TEXT_COLOR};font-size:20px;font-weight:bold;">Rider Information</h2>
<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;border:1px solid ${BORDER};font-size:14px;margin:0 0 16px;">
<thead><tr><th ${cell('font-weight:bold;')}>#</th><th ${cell('font-weight:bold;')}>Name</th><th ${cell('font-weight:bold;')}>Email</th><th ${cell('font-weight:bold;')}>Phone</th></tr></thead>
<tbody>
${riderRows}
</tbody>
</table>`
    : ''
}
${
  data.manageRidersUrl
    ? `<p style="margin:0 0 8px;">You can use the following link to add or update rider information:</p>
<p style="margin:0 0 16px;"><a href="${escapeHtml(data.manageRidersUrl)}" style="color:${GOLD};">Manage Rider Info</a></p>`
    : ''
}
<p style="margin:0;">Thanks for using <a href="${escapeHtml(data.siteUrl)}">${escapeHtml(siteHost)}</a>!</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    'Thank you for your order',
    '',
    `Hi ${data.firstName},`,
    '',
    thanks,
    '',
    `[Order #${data.orderNumber}] (${data.orderDate})`,
    '',
    ...data.items.flatMap((item) => [
      item.productTitle,
      ...(item.isLesson ? ['Appointment Info -'] : []),
      item.itemName,
      ...(item.startsAt ? [`Date/Time: ${formatDateTime(item.startsAt, item.timezone)}`] : []),
      ...(item.location ? [`Location: ${item.location}`] : []),
      ...(item.coach ? [`${item.providerLabel ?? 'Coach'}: ${item.coach}`] : []),
      ...(item.approvalNote ? [`Bike type restriction: ${item.approvalNote}`] : []),
      `Quantity: ${item.quantity}   Price: ${formatMoney(item.priceCents)}`,
      '',
    ]),
    `Subtotal: ${formatMoney(data.subtotalCents)}`,
    ...(data.discountCents > 0 ? [`Discount (${data.couponCode ?? 'coupon'}): -${formatMoney(data.discountCents)}`] : []),
    ...data.fees.map((fee) => `${fee.name}: ${formatMoney(fee.amount_cents)}`),
    `Total: ${formatMoney(data.totalCents)}`,
    `Payment method: ${data.paymentMethod}`,
    '',
    'Billing Address',
    ...data.billingLines,
    ...(data.billingPhone ? [data.billingPhone] : []),
    ...(data.billingEmail ? [data.billingEmail] : []),
    '',
    ...(showRiders
      ? [
          'Rider Information',
          ...data.riders.map((r, i) => `${i + 1}. ${[r.name, r.email, r.phone].filter(Boolean).join(' | ')}`),
          '',
        ]
      : []),
    ...(data.manageRidersUrl
      ? ['You can use the following link to add or update rider information:', `Manage Rider Info: ${data.manageRidersUrl}`, '']
      : []),
    `Thanks for using ${siteHost}!`,
  ].join('\n');

  return { html, text };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  let siteUrl: string;
  try {
    siteUrl = getSiteUrl();
  } catch (e) {
    return jsonError((e as Error).message, 500);
  }

  const { order_id } = await req.json();
  if (!order_id) return jsonError('order_id is required', 400);

  const { data: order, error } = await supabase
    .from('orders')
    .select(
      `id, order_number, created_at, subtotal_cents, discount_cents, coupon_code, total_cents, payment_provider,
       order_fees(name, amount_cents, position),
       billing_first_name, billing_last_name, billing_company, billing_address_line1, billing_address_line2,
       billing_city, billing_state, billing_postal_code, billing_country, billing_phone, billing_email,
       customers(name, email, phone),
       package_purchases(package_name, price_cents, expires_at, organization_id,
         package_purchase_items(quantity, services(name))),
       order_items(quantity, unit_price_cents, package_purchase_id,
         services(name, duration_minutes, lesson_categories(service_categories(provider_types(name)))),
         providers!order_items_provider_id_fkey(name, organization_id),
         bookings!bookings_order_item_id_fkey(starts_at, needs_provider_approval, provider_approved_at, providers(name, timezone, organization_id), locations(name), bike_types(name),
           riders(name, email, phone, is_primary, created_at))),
       event_registrations(name, email, phone, events(name, starts_at, organization_id, organizations(timezone), locations(name)))`,
    )
    .eq('id', order_id)
    .single();
  if (error || !order) return jsonError('Order not found', 404);

  const o = order as any;
  const items: LineItem[] = [];
  const riders: Rider[] = [];
  let site;
  try {
    site = await getSiteSettings(supabase);
  } catch (e) {
    return jsonError((e as Error).message, 500);
  }
  const organizationId = organizationOfOrder(o);
  const organization = await getOrganizationDetails(supabase, organizationId);
  // Lessons are in their coach's timezone; anything else, and the order's own
  // date, in the organization's, or failing that the site's.
  const fallbackTimezone = organization?.timezone ?? site.default_timezone;
  let timezone = fallbackTimezone;

  // A package purchase is its own line at the package price; the sessions
  // booked with it are listed under it, included rather than priced. The
  // price is the line's, before any coupon: the discount is its own row.
  const purchase = o.package_purchases;
  const packageLine = (o.order_items ?? []).find((i: any) => i.package_purchase_id);
  if (purchase) {
    items.push({
      productTitle: 'Package',
      itemName: purchase.package_name,
      startsAt: null,
      timezone: fallbackTimezone,
      location: null,
      coach: null,
      quantity: 1,
      priceCents: packageLine?.unit_price_cents ?? purchase.price_cents,
      isLesson: false,
    });
  }

  for (const orderItem of o.order_items ?? []) {
    // A service that isn't scheduled: bought, with no booking. Its line is
    // the service, how many, and who does it.
    if (orderItem.providers && !(orderItem.bookings ?? []).length) {
      items.push({
        productTitle: 'Purchase',
        itemName: orderItem.services?.name ?? 'Service',
        startsAt: null,
        timezone: fallbackTimezone,
        location: null,
        coach: orderItem.providers.name ?? null,
        providerLabel: orderItem.services?.lesson_categories?.service_categories?.provider_types?.name,
        quantity: orderItem.quantity ?? 1,
        priceCents: orderItem.unit_price_cents,
        isLesson: false,
      });
    }
    for (const booking of orderItem.bookings ?? []) {
      timezone = booking.providers?.timezone || timezone;
      const service = orderItem.services;
      items.push({
        productTitle: purchase ? 'Package session' : 'Private Lesson',
        itemName: service
          ? `${lessonLabel(service.name, booking.bike_types?.name)} - ${formatDuration(service.duration_minutes)}`
          : lessonLabel('Private Lesson', booking.bike_types?.name),
        startsAt: booking.starts_at,
        timezone: booking.providers?.timezone || fallbackTimezone,
        location: booking.locations?.name ?? null,
        coach: booking.providers?.name ?? null,
        providerLabel: orderItem.services?.lesson_categories?.service_categories?.provider_types?.name,
        quantity: orderItem.quantity ?? 1,
        priceCents: orderItem.unit_price_cents ?? o.total_cents,
        isLesson: true,
        approvalNote:
          booking.needs_provider_approval && !booking.provider_approved_at
            ? (() => {
                const bike = booking.bike_types?.name ?? 'This bike type';
                const where = booking.locations?.name ?? 'this location';
                return (
                  `${bike}s are not allowed at location: ${where}, but those restrictions are not currently being ` +
                  `enforced, so you can complete your lesson on ${bike} at ${where} if that is your preference. ` +
                  'Your booking is accepted once your coach approves it.'
                );
              })()
            : undefined,
      });
      const sorted = [...(booking.riders ?? [])].sort(
        (a: any, b: any) => Number(b.is_primary) - Number(a.is_primary) || String(a.created_at).localeCompare(String(b.created_at)),
      );
      for (const r of sorted) riders.push({ name: r.name, email: r.email, phone: r.phone });
    }
  }

  for (const registration of o.event_registrations ?? []) {
    const event = registration.events;
    items.push({
      productTitle: 'Event',
      itemName: event?.name ?? 'Event',
      startsAt: event?.starts_at ?? null,
      timezone: event?.organizations?.timezone ?? fallbackTimezone,
      location: event?.locations?.name ?? null,
      coach: null,
      quantity: 1,
      priceCents: o.subtotal_cents,
      isLesson: false,
    });
    riders.push({ name: registration.name, email: registration.email, phone: registration.phone });
  }

  const customer = o.customers ?? {};
  const recipient: string | undefined = o.billing_email || customer.email;
  if (!recipient) return jsonError('Order has no email address to send to', 422);

  const fullName = [o.billing_first_name, o.billing_last_name].filter(Boolean).join(' ') || customer.name || '';
  const firstName = o.billing_first_name || String(customer.name ?? '').trim().split(/\s+/)[0] || 'there';
  const cityLine = [
    [o.billing_city, o.billing_state].filter(Boolean).join(', '),
    o.billing_postal_code,
  ]
    .filter(Boolean)
    .join(' ');
  const billingLines = [fullName, o.billing_company, o.billing_address_line1, o.billing_address_line2, cityLine].filter(Boolean);

  // manage-riders looks orders up by order number plus the buyer's email.
  const hasLessons = items.some((i) => i.isLesson);
  const manageRidersUrl = hasLessons && customer.email
    ? `${siteUrl}/manage-riders?order=${o.order_number}&email=${encodeURIComponent(customer.email)}`
    : null;

  const { html, text } = buildEmail({
    firstName,
    orderNumber: o.order_number,
    orderDate: formatDate(o.created_at, timezone),
    items,
    subtotalCents: o.subtotal_cents,
    discountCents: o.discount_cents ?? 0,
    fees: [...(o.order_fees ?? [])].sort((a: any, b: any) => a.position - b.position),
    couponCode: o.coupon_code ?? null,
    totalCents: o.total_cents,
    paymentMethod: PAYMENT_METHOD_LABELS[o.payment_provider] ?? 'Other',
    billingLines,
    billingPhone: o.billing_phone || customer.phone || null,
    billingEmail: o.billing_email || customer.email || null,
    riders,
    manageRidersUrl,
    siteUrl,
    brandName: organization?.name ?? site.site_name,
    accent: site.accent_color,
  });

  const status = await sendEmail(supabase, {
    to: recipient,
    recipientName: fullName || null,
    subject: hasLessons || items.some((i) => i.productTitle === 'Event')
      ? `Your ${site.site_name} order has been received!`
      : `Thank you for your ${site.site_name} purchase — order #${o.order_number}`,
    html,
    text,
    emailType: 'purchase_confirmation',
    label: 'Order Confirmation',
    orderId: o.id,
    organizationId,
    extraDetails: { order_number: o.order_number },
  });

  await notifyProviders(supabase, {
    orderId: o.id,
    subject: `New order #${o.order_number} from ${fullName || 'a customer'}`,
    headline: `${fullName || 'A customer'} placed order #${o.order_number}. Here's what they ordered and how to reach them.`,
    label: 'New Order',
    organizationId,
    customerEmailStatus: status,
  });

  return jsonSuccess({ status });
});
