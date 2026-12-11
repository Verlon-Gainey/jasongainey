// send-required-forms-email
//
// Replaces: FluentCRM webhook (hash 764df60b…) + Action Scheduler staggered
// per-rider jobs. FluentCRM has been dropped (see decisions log in
// docs/schema-design.md §5) — sends a direct transactional email over SMTP.
//
// The link includes ?name=&email= purely as prefill convenience, same role
// the old ivy-url-prefill-adapter served — NOT an access token. The
// required-forms page is public and un-gated (see decisions log): anyone
// can navigate there from the site menu and self-declare their name/email
// even with no order at all, so there's no identity to verify here.
//
// Every send attempt is recorded in the admin audit log (see
// _shared/email.ts), with whether the mail server actually accepted it.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';
import { escapeHtml, sendEmail } from '../_shared/email.ts';
import { notifyProviders } from '../_shared/providerNotices.ts';
import { getOrganizationDetails, getSiteSettings, signoffLines } from '../_shared/siteSettings.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);
const SUBJECT = 'Required forms for your upcoming lesson';

// The email text approved for this message, as HTML and plain text. forms are
// the names of the forms the organization requires; brandName is whose forms
// they are; signoff is how that organization ends its email.
function buildEmail(riderName: string, formsUrl: string, forms: string[], brandName: string, signoff: string[]) {
  const firstName = riderName.trim().split(/\s+/)[0] || 'there';
  const html = `<p>Hi ${escapeHtml(firstName)},</p>
<p>As part of our participation requirements, all riders must complete the following forms before joining our events or activities.</p>
<ul>
${forms.map((form) => `  <li>${escapeHtml(form)}</li>`).join('\n')}
</ul>
<p>Please take a moment to review and submit the required forms using the link below:</p>
<p><a href="${escapeHtml(formsUrl)}">${escapeHtml(brandName)} Required Forms</a></p>
<p>Please submit it at your earliest convenience to avoid any delays.</p>
<p>${signoff.map(escapeHtml).join('<br>')}</p>`;

  const text = `Hi ${firstName},

As part of our participation requirements, all riders must complete the following forms before joining our events or activities.

${forms.map((form) => `- ${form}`).join('\n')}

Please take a moment to review and submit the required forms using the link below:

${brandName} Required Forms: ${formsUrl}

Please submit it at your earliest convenience to avoid any delays.

${signoff.join('\n')}`;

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

  // rider_emails (optional, with order_id): only email these riders — used by
  // manage-riders so riders added later get the forms link without
  // re-emailing everyone already on the order.
  const { order_id, event_registration_id, rider_emails } = await req.json();

  let recipients: Array<{ name: string; email: string }> = [];
  let auditOrderId: string | null = order_id ?? null;
  // The order the forms are for (an event's registration has one too).
  let formsOrderId: string | null = order_id ?? null;
  // Whose forms to send them to. The required forms name the organization
  // being released and are written in its words, so the link has to open the
  // documents of the organization teaching the lesson — signing another
  // one's would leave the rider no more covered than before.
  let organizationId: string | null = null;

  if (order_id) {
    const { data: riders } = await supabase
      .from('riders')
      .select(
        'name, email, booking_id, ' +
          'bookings!inner(order_item_id, providers(organization_id), ' +
          'order_items!bookings_order_item_id_fkey!inner(order_id))',
      )
      .eq('bookings.order_items.order_id', order_id);
    const riderRows = (riders ?? []) as any[];
    // A rider in several sessions (a series, or an invoice for one) gets one
    // email. A rider is their name and email together: siblings often share
    // a parent's address, and each needs their own forms link.
    const seen = new Set<string>();
    recipients = riderRows
      .map((r) => ({ name: r.name, email: r.email }))
      .filter((r) => {
        const key = `${String(r.name).trim().toLowerCase().replace(/\s+/g, ' ')}|${String(r.email).trim().toLowerCase()}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    organizationId =
      riderRows.find((r) => r.bookings?.providers?.organization_id)?.bookings?.providers?.organization_id ??
      null;
    if (Array.isArray(rider_emails)) {
      const only = new Set(rider_emails.map((e: string) => String(e).toLowerCase().trim()));
      recipients = recipients.filter((r) => only.has(String(r.email).toLowerCase().trim()));
    }
  } else if (event_registration_id) {
    const { data: reg } = await supabase
      .from('event_registrations')
      .select('name, email, order_id, events(organization_id)')
      .eq('id', event_registration_id)
      .single();
    if (reg) {
      recipients = [{ name: reg.name, email: reg.email }];
      auditOrderId = reg.order_id ?? null;
      formsOrderId = reg.order_id ?? null;
      organizationId = (reg as any).events?.organization_id ?? null;
    }
  } else {
    return jsonError('order_id or event_registration_id is required', 400);
  }

  let site;
  try {
    site = await getSiteSettings(supabase);
  } catch (e) {
    return jsonError((e as Error).message, 500);
  }
  const organization = await getOrganizationDetails(supabase, organizationId);
  // The forms this organization requires, in its own order and names.
  const { data: formRows } = organizationId
    ? await supabase
        .from('form_types')
        .select('name')
        .eq('organization_id', organizationId)
        .eq('placement', 'required')
        .eq('active', true)
        .order('position')
        .order('name')
    : { data: [] };
  const forms = (formRows ?? []).map((f: { name: string }) => f.name);
  if (forms.length === 0) return jsonSuccess({ sent: 0, failed: 0, skipped: 'This organization requires no forms.' });
  const brandName = organization?.name ?? site.site_name;
  const signoff = signoffLines(organization, site.site_name);

  let sent = 0;
  let failed = 0;

  for (const rider of recipients) {
    const url =
      `${siteUrl}/required-forms?name=${encodeURIComponent(rider.name)}` +
      `&email=${encodeURIComponent(rider.email)}` +
      (organizationId ? `&org=${encodeURIComponent(organizationId)}` : '') +
      // Names the order, for any form signed once per order.
      (formsOrderId ? `&order=${encodeURIComponent(formsOrderId)}` : '');
    const { html, text } = buildEmail(rider.name, url, forms, brandName, signoff);

    const status = await sendEmail(supabase, {
      to: rider.email,
      recipientName: rider.name,
      subject: SUBJECT,
      html,
      text,
      emailType: 'required_forms',
      label: 'Required Forms',
      orderId: auditOrderId,
      organizationId,
      extraDetails: { event_registration_id: event_registration_id ?? null },
    });
    if (status === 'sent') sent++;
    else failed++;
  }

  if (recipients.length > 0) {
    const names = recipients.map((r) => r.name || r.email).join(', ');
    await notifyProviders(supabase, {
      orderId: auditOrderId,
      subject: `Required forms sent to ${names}`,
      headline:
        `The required forms were emailed to ${names}, so they can sign before the session.` +
        (failed ? ` ${failed} of those emails couldn't be delivered: please make sure they get the forms.` : ''),
      label: 'Required Forms',
      organizationId,
    });
  }

  return jsonSuccess({ sent, failed });
});
