// submit-form
//
// Replaces: IvyForms submission + the second FluentCRM webhook (hash
// 0f83fb16…) that updated waiver_signed_date/consent_signed_date. Writes
// directly to form_submissions — no CRM round-trip needed.
//
// No access gate: the waiver/consent forms are public (reachable from the
// site nav, completable by anyone even without a booking — see decisions
// log in docs/schema-design.md). The name/email on the submission are
// exactly what the person typed on the page, same trust model as a paper
// waiver at check-in.
//
// A submission is always AGAINST an organization's document. The required
// forms name the organization being released and are written in its words, so
// a signature is only ever worth something to that one organization. The
// caller may name it (a booking knows its coach's organization); otherwise it
// is the organization whose site this is.
//
// The signer names the form version they were shown (form_versions,
// migration 20260926163921). It has to be the current version: if the text
// was republished while they were filling it in, they are asked to read the
// new one rather than being recorded against words that have been replaced.
//
// Also generates and stores a permanent, exact-copy-as-signed PDF (legal
// text + rider info + signature) — see migration 0003 for why this
// matters. The text comes from that version's row, never from the caller.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { generateSignedDocumentPdf } from '../_shared/generateSignedDocumentPdf.ts';
import type { FormText } from '../_shared/formText.ts';
import { organizationsOfOrder } from '../_shared/staffAccess.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface SubmitFormRequest {
  name: string;
  email: string;
  /** The form's slug within its organization, e.g. 'waiver'. */
  form_slug: string;
  signature_data: { image: string }; // base64 PNG data URL from the signature pad
  is_minor: boolean;
  parent_name?: string;
  parent_email?: string;
  media_consent_approved?: boolean; // the answer; required for an approve/decline form
  /** Whose document is being signed. Defaults to the site's organization. */
  organization_id?: string;
  /** The form_versions row the signer was shown. */
  form_version_id?: string;
  /** The order a per-order form is signed for (orders.id, from the order's forms link). */
  order_id?: string;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const body: SubmitFormRequest = await req.json();

  // Trimmed before anything else looks at them: the database identifies a
  // rider by name AND email, so a stray space is not cosmetic here — it is a
  // different person. norm_email/norm_person_name would see through it on
  // read, but there is no reason to store it crooked. Whitespace-only is
  // truthy in JS, so "   " needs rejecting explicitly; the matching check
  // constraint on form_submissions catches anything that gets past this.
  const riderName = String(body.name ?? '').trim();
  const riderEmail = String(body.email ?? '').trim();
  if (!riderName || !riderEmail) {
    return jsonError('Name and email are required', 400);
  }
  if (body.is_minor && (!body.parent_name || !body.parent_email)) {
    return jsonError('Parent name and email are required for minors', 400);
  }

  // Whose forms these are. An explicit organization wins; otherwise the site
  // belongs to somebody, and that is who the public pages sign for.
  let organizationId = body.organization_id ?? null;
  if (!organizationId) {
    const { data: site } = await supabase
      .from('organizations')
      .select('id')
      .eq('is_site_organization', true)
      .maybeSingle();
    if (!site) return jsonError('No organization is set up to receive this form', 500);
    organizationId = site.id;
  }

  const { data: formType } = await supabase
    .from('form_types')
    .select('id, name, placement, response, validity, active')
    .eq('slug', String(body.form_slug ?? ''))
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (!formType || !formType.active || formType.placement !== 'required') return jsonError('Unknown form type', 400);
  if (formType.response === 'choice' && typeof body.media_consent_approved !== 'boolean') {
    return jsonError(`Choose whether you approve the ${formType.name}.`, 400);
  }

  // A per-order form is signed for one order, opened from that order's link.
  // The order has to be one of this organization's, or a signature could be
  // pinned to somebody else's business.
  let orderId: string | null = null;
  if (formType.validity === 'per_order') {
    if (!body.order_id) return jsonError(`The ${formType.name} is signed for an order. Open it from your order's forms link.`, 400);
    const { data: order } = await supabase
      .from('orders')
      .select(
        'id, order_items(bookings!bookings_order_item_id_fkey(providers(organization_id))), ' +
          'event_registrations(events(organization_id)), package_purchases(organization_id)',
      )
      .eq('id', body.order_id)
      .maybeSingle();
    const purchases = [(order as any)?.package_purchases ?? []].flat();
    const orgs = order ? [...organizationsOfOrder(order), ...purchases.map((p: any) => p.organization_id)] : [];
    if (!order || !orgs.includes(organizationId)) return jsonError("That order couldn't be found.", 400);
    orderId = (order as any).id;
  }

  const { data: current } = await supabase
    .from('form_versions')
    .select('id, version, title, subtitle, sections, agreement_label')
    .eq('form_type_id', formType.id)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!current) return jsonError('This form has not been published yet', 400);
  if (!body.form_version_id) {
    return jsonError('This page is out of date. Please reload it and sign again.', 409);
  }
  if (body.form_version_id !== current.id) {
    return jsonError(
      'This form was updated while you were filling it in. Please reload the page, read the new version and sign again.',
      409,
    );
  }
  const text: FormText = {
    title: current.title,
    subtitle: current.subtitle,
    sections: current.sections,
    agreement_label: current.agreement_label,
  };

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null;
  const signedAt = new Date(); // explicit, so this matches the PDF exactly

  const { data: submission, error } = await supabase
    .from('form_submissions')
    .insert({
      rider_email: riderEmail,
      rider_name: riderName,
      form_type_id: formType.id,
      form_version_id: current.id,
      signed_at: signedAt.toISOString(),
      signature_data: body.signature_data,
      ip_address: ip,
      parent_name: body.is_minor ? body.parent_name : null,
      parent_email: body.is_minor ? body.parent_email : null,
      media_consent_approved: formType.response === 'choice' ? body.media_consent_approved : null,
      order_id: orderId,
    })
    .select('id')
    .single();
  if (error || !submission) return jsonError(error?.message ?? 'Submission failed', 500);

  // Best-effort PDF generation: the structured data above is already saved
  // and the person's submission counts as complete regardless of what
  // happens here, so a PDF failure doesn't block their booking. It DOES
  // leave pdf_storage_path null, which needs monitoring/alerting in
  // production — a signed form with no archival PDF is exactly the gap
  // this feature exists to close.
  try {
    const pdfBytes = await generateSignedDocumentPdf({
      response: formType.response,
      // The same values that were stored, so the archival PDF and the row it
      // documents can never disagree.
      riderName,
      riderEmail,
      signedAt,
      signatureDataUrl: body.signature_data.image,
      isMinor: body.is_minor,
      parentName: body.parent_name,
      parentEmail: body.parent_email,
      mediaConsentApproved: body.media_consent_approved,
      ipAddress: ip,
      text,
      version: current.version,
    });

    const path = `${body.form_slug}/${submission.id}.pdf`;
    const { error: uploadError } = await supabase.storage
      .from('signed-documents')
      .upload(path, pdfBytes, { contentType: 'application/pdf' });

    if (uploadError) {
      console.error('Failed to upload signed document PDF:', uploadError);
    } else {
      await supabase.from('form_submissions').update({ pdf_storage_path: path }).eq('id', submission.id);
    }
  } catch (e) {
    console.error('Failed to generate signed document PDF:', e);
  }

  return jsonSuccess({ submitted: true });
});
