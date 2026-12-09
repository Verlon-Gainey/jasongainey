// update-organization-settings
//
// Writes organization settings with real authorization. Reading them happens
// through organizations_public directly (they're not sensitive) — anyone
// could otherwise set their own booking-advance window to 10 years.
//
// Every action is for org admins (migration 0033): site admins for any
// organization, org admin coaches for their own.
//
// POST actions:
//   (none)                 — scheduling settings { organization_id,
//                            booking_max_advance_days?, booking_min_notice_hours?,
//                            booking_slot_interval_minutes?, cancellation_cutoff_hours?,
//                            package_validity_days? }. Package validity (1–3650
//                            days) applies to packages bought from then on.
//   list_settings          — the organizations the caller manages, with their
//                            scheduling settings
//   list_checkout_messages — the organizations the caller manages, with their
//                            Checkout Page Message
//   save_checkout_message  — { organization_id, checkout_message }. Blank
//                            removes the message, so checkout shows none.
//   list_profiles          — the organizations the caller manages, with their
//                            profile: timezone, contact and reply-to
//                            addresses, email sign-off, legal name and
//                            mailing address
//   save_profile           — { organization_id, timezone, contact_email,
//                            reply_to_email, email_signoff, legal_name,
//                            mailing_address_lines }. Blank clears an
//                            optional field.
//
// Each save that actually changes something is recorded in the admin audit
// log with the old and new values.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess } from '../_shared/staffAccess.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { EMAIL_PATTERN } from '../_shared/emailAddress.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface UpdateSettingsRequest {
  action?: string;
  organization_id?: string;
  booking_max_advance_days?: number;
  booking_min_notice_hours?: number;
  booking_slot_interval_minutes?: number;
  cancellation_cutoff_hours?: number;
  package_validity_days?: number;
  checkout_message?: string | null;
  timezone?: string;
  contact_email?: string | null;
  reply_to_email?: string | null;
  email_signoff?: string | null;
  legal_name?: string | null;
  mailing_address_lines?: string[];
}

const SETTING_LABELS = {
  booking_max_advance_days: 'Max days in advance a lesson can be booked',
  booking_min_notice_hours: 'Minimum notice before a lesson (hours)',
  booking_slot_interval_minutes: 'Time slot interval (minutes)',
  cancellation_cutoff_hours: 'Cancellation/reschedule cutoff (hours)',
  package_validity_days: 'Package validity (days)',
} as const;

type SettingKey = keyof typeof SETTING_LABELS;

const CHECKOUT_MESSAGE_MAX = 500;

// The organization's profile (migration site_settings). legal_name and
// mailing_address_lines are the billing_name and billing_address_lines
// columns, which the commission invoices read too.
const PROFILE_SELECT =
  'id, name, timezone, contact_email, reply_to_email, email_signoff, legal_name:billing_name, mailing_address_lines:billing_address_lines';

const PROFILE_LABELS = {
  timezone: 'Timezone',
  contact_email: 'Contact email',
  reply_to_email: 'Reply-to email',
  email_signoff: 'Email sign-off',
  billing_name: 'Legal name',
  billing_address_lines: 'Mailing address',
} as const;

type ProfileKey = keyof typeof PROFILE_LABELS;

function validTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// An optional address: blank is none; anything else must be one address.
function optionalEmail(value: unknown, label: string): { value: string | null } | { error: string } {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return { value: null };
  if (!EMAIL_PATTERN.test(text)) return { error: `Enter a valid ${label}, like info@example.com.` };
  return { value: text };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service' || !staff.isOrgAdmin) return jsonError('Org admin access required', 403);

  const body: UpdateSettingsRequest = await req.json();
  const audit = async (summary: string, area: string, organizationId: string, organizationName: string, changes: ConfigChange[]) => {
    const actor = await getActorProfile(supabase, staff.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: staff.userId,
      // Not staff.role directly: it can be 'service', which audit_log's own
      // check constraint rejects — the row would be refused and the event
      // lost. A service-role caller is not a person, which is what null says.
      actor_role: staff.role === 'service' ? null : staff.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area, organization_id: organizationId, organization_name: organizationName, changes },
    });
  };

  if (body.action === 'list_settings') {
    let query = supabase
      .from('organizations')
      .select(`id, name, ${Object.keys(SETTING_LABELS).join(', ')}`)
      .order('name');
    if (staff.organizationId) query = query.eq('id', staff.organizationId);
    const { data, error } = await query;
    if (error) return jsonError(error.message, 500);
    return jsonSuccess({ organizations: data ?? [] });
  }

  if (body.action === 'list_checkout_messages') {
    let query = supabase.from('organizations').select('id, name, checkout_message').order('name');
    if (staff.organizationId) query = query.eq('id', staff.organizationId);
    const { data, error } = await query;
    if (error) return jsonError(error.message, 500);
    return jsonSuccess({ organizations: data ?? [] });
  }

  if (body.action === 'list_profiles') {
    let query = supabase.from('organizations').select(PROFILE_SELECT).order('name');
    if (staff.organizationId) query = query.eq('id', staff.organizationId);
    const { data, error } = await query;
    if (error) return jsonError(error.message, 500);
    return jsonSuccess({ organizations: data ?? [] });
  }

  if (body.action === 'save_profile') {
    if (!body.organization_id) return jsonError('organization_id is required', 400);
    if (!canManageOrganization(staff, body.organization_id)) {
      return jsonError("You can only change your own organization's profile.", 403);
    }
    const timezone = String(body.timezone ?? '').trim();
    if (!validTimezone(timezone)) return jsonError('Choose a valid timezone.', 400);
    const contact = optionalEmail(body.contact_email, 'contact email');
    if ('error' in contact) return jsonError(contact.error, 400);
    const replyTo = optionalEmail(body.reply_to_email, 'reply-to email');
    if ('error' in replyTo) return jsonError(replyTo.error, 400);
    const signoff = String(body.email_signoff ?? '').replace(/\r\n/g, '\n').trim() || null;
    if (signoff && signoff.length > 300) return jsonError('Keep the email sign-off to 300 characters.', 400);
    const legalName = String(body.legal_name ?? '').trim() || null;
    const addressLines = (Array.isArray(body.mailing_address_lines) ? body.mailing_address_lines : [])
      .map((line: unknown) => String(line ?? '').trim())
      .filter(Boolean);
    if (addressLines.length > 6) return jsonError('Keep the mailing address to 6 lines.', 400);

    const next: Record<ProfileKey, unknown> = {
      timezone,
      contact_email: contact.value,
      reply_to_email: replyTo.value,
      email_signoff: signoff,
      billing_name: legalName,
      billing_address_lines: addressLines,
    };

    const { data: before } = await supabase
      .from('organizations')
      .select(`name, ${Object.keys(PROFILE_LABELS).join(', ')}`)
      .eq('id', body.organization_id)
      .maybeSingle();
    if (!before) return jsonError('Organization not found', 404);

    const shown = (value: unknown) => (Array.isArray(value) ? value.join(', ') || null : value ?? null);
    const changes: ConfigChange[] = (Object.keys(PROFILE_LABELS) as ProfileKey[])
      .filter((key) => JSON.stringify((before as any)[key] ?? null) !== JSON.stringify(next[key] ?? null))
      .map((key) => ({ field: PROFILE_LABELS[key], from: shown((before as any)[key]), to: shown(next[key]) }));

    if (changes.length > 0) {
      const { error } = await supabase.from('organizations').update(next).eq('id', body.organization_id);
      if (error) return jsonError(error.message, 500);
      const organizationName = (before as any).name as string;
      await audit(`Organization profile updated for ${organizationName}`, 'organization_profile', body.organization_id, organizationName, changes);
    }

    const { data: saved } = await supabase.from('organizations').select(PROFILE_SELECT).eq('id', body.organization_id).single();
    return jsonSuccess({ saved: true, organization: saved });
  }

  if (body.action === 'save_checkout_message') {
    if (!body.organization_id) return jsonError('organization_id is required', 400);
    if (!canManageOrganization(staff, body.organization_id)) {
      return jsonError("You can only change your own organization's checkout page message.", 403);
    }
    const message = String(body.checkout_message ?? '').trim();
    if (message.length > CHECKOUT_MESSAGE_MAX) {
      return jsonError(`The checkout page message can be at most ${CHECKOUT_MESSAGE_MAX} characters.`, 400);
    }

    const { data: before } = await supabase
      .from('organizations')
      .select('name, checkout_message')
      .eq('id', body.organization_id)
      .maybeSingle();
    if (!before) return jsonError('Organization not found', 404);

    const next = message || null;
    if ((before.checkout_message ?? null) === next) return jsonSuccess({ saved: true, checkout_message: next });

    const { error } = await supabase.from('organizations').update({ checkout_message: next }).eq('id', body.organization_id);
    if (error) return jsonError(error.message, 500);

    const verb = !next ? 'removed' : before.checkout_message ? 'updated' : 'added';
    await audit(`Checkout page message ${verb} for ${before.name}`, 'checkout_message', body.organization_id, before.name, [
      { field: 'Checkout Page Message', from: before.checkout_message ?? null, to: next },
    ]);
    return jsonSuccess({ saved: true, checkout_message: next });
  }

  // Scheduling settings.
  if (!body.organization_id) return jsonError('organization_id is required', 400);
  if (!canManageOrganization(staff, body.organization_id)) {
    return jsonError("You can only change your own organization's scheduling settings.", 403);
  }

  const updates: Partial<Record<SettingKey, number>> = {};
  for (const key of Object.keys(SETTING_LABELS) as SettingKey[]) {
    if (body[key] !== undefined) {
      if (!Number.isInteger(body[key]) || body[key]! < 0) {
        return jsonError(`${SETTING_LABELS[key]} must be a whole number of 0 or more.`, 400);
      }
      if (key === 'package_validity_days' && (body[key]! < 1 || body[key]! > 3650)) {
        return jsonError('Package validity must be between 1 and 3650 days.', 400);
      }
      updates[key] = body[key]!;
    }
  }
  if (Object.keys(updates).length === 0) {
    return jsonError('No valid settings provided', 400);
  }

  const { data: before, error: beforeError } = await supabase
    .from('organizations')
    .select(`name, ${Object.keys(SETTING_LABELS).join(', ')}`)
    .eq('id', body.organization_id)
    .single();
  if (beforeError || !before) return jsonError('Organization not found', 404);

  const { error } = await supabase
    .from('organizations')
    .update(updates)
    .eq('id', body.organization_id);
  if (error) return jsonError(error.message, 500);

  const changes: ConfigChange[] = (Object.keys(updates) as SettingKey[])
    .filter((key) => (before as any)[key] !== updates[key])
    .map((key) => ({ field: SETTING_LABELS[key], from: (before as any)[key], to: updates[key] }));

  if (changes.length > 0) {
    const organizationName = (before as any).name as string;
    await audit(`Scheduling settings updated for ${organizationName}`, 'scheduling_settings', body.organization_id, organizationName, changes);
  }

  return jsonSuccess({ saved: true });
});
