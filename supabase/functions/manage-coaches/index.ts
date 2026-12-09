// manage-coaches
//
// Admin-only. Backs the Organizations & Providers page and each provider's page.
//
// POST actions:
//   list               — organizations, and coaches with login and calendar status
//   save_organization  — { organization_id?, name, active? } create, rename, or
//                        switch on or off: an inactive organization's coaches
//                        leave the booking page and the site
//   get_provider          — { provider_id } profile, login, types held, services,
//                        locations, hours
//   save_provider         — { provider_id?, name, email, timezone, organization_id, active,
//                        is_org_admin, slug, provider_type_ids }. A provider holds
//                        one or more provider types (Coach, Painter…), and may
//                        provide only the services of types they hold. Every organization with an active
//                        coach keeps an active org admin (migration 0033): its
//                        first coach becomes one, and losing the last is refused.
//   add_record         — { provider_id, organization_id, provider_type_ids } the
//                        same person providing for another organization: a
//                        new record there, sharing their name, email, web
//                        address, timezone, calendar and login
//                        (migration 20261205140616)
//   delete_provider       — { provider_id } deletes a coach who has never been
//                        booked; one with bookings is retired instead —
//                        made inactive and no longer an org admin — so the
//                        orders behind those bookings stay intact
//                        (delete_provider, migration 0038)
//   invite             — { provider_id } email the coach a link to their login
//   save_teaching      — { provider_id, service_ids, location_ids, hours }
//
// Every active provider of an active organization is on the public site, at
// /<type segment>/<slug> for each type they hold (e.g. /coaches/jane-doe);
// the first type's address is the canonical one. slug is left blank, the
// database makes one from the name (migration 20261205134510).
//
// Invites: the coach's email gets a sign-in link sent through Resend (so it
// matches the site's other emails and shows in the audit log), and the
// account is linked to the coach record straight away. Someone with no
// account yet gets a Supabase invite link and lands on "set your password";
// an existing customer account is turned into the coach login and gets a
// sign-in link. Admin accounts and logins already linked to another coach
// are refused. Every change is recorded in the audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getAuthContext } from '../_shared/auth.ts';
import { ConfigChange, getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import { findAuthUserByEmail, listAuthUsers, loginStatus } from '../_shared/authUsers.ts';
import { escapeHtml, sendEmail } from '../_shared/email.ts';
import { getSiteSettings } from '../_shared/siteSettings.ts';
import { getSiteUrl } from '../_shared/siteUrl.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface ProviderType {
  id: string;
  name: string;
  name_plural: string;
  slug: string;
  sort_order: number;
}

async function providerTypes(): Promise<ProviderType[]> {
  const { data } = await supabase
    .from('provider_types')
    .select('id, name, name_plural, slug, sort_order')
    .order('sort_order')
    .order('created_at');
  return data ?? [];
}

// A provider's address under the first of these types, in type order. None
// while they hold no type.
function pathFor(types: ProviderType[], typeIds: string[], slug: string): string | null {
  const primary = types.find((t) => typeIds.includes(t.id));
  return primary ? `/${primary.slug}/${slug}` : null;
}

interface ServiceCategoryEmbed {
  name: string;
  scheduled: boolean;
  provider_type_id: string;
  sort_order: number;
}

// PostgREST types a to-one embed as an array; it is one object.
function serviceCategoryOf(service: { lesson_categories: unknown }): ServiceCategoryEmbed | undefined {
  const category = service.lesson_categories as { service_categories: ServiceCategoryEmbed } | null;
  return category?.service_categories;
}

function validTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// The ids of every record of the person this record belongs to.
async function recordsOfPerson(coachId: string): Promise<string[]> {
  const { data: me } = await supabase.from('providers').select('person_id').eq('id', coachId).maybeSingle();
  if (!me) return [coachId];
  const { data } = await supabase.from('providers').select('id').eq('person_id', me.person_id);
  return (data ?? []).map((r) => r.id);
}

// A person has one login, pointing at whichever of their records they are
// working as now.
async function loginForCoach(coachId: string) {
  const { data: profile } = await supabase
    .from('profiles')
    .select('id, email')
    .in('provider_id', await recordsOfPerson(coachId))
    .limit(1)
    .maybeSingle();
  if (!profile) return { status: 'none' as const, email: null, last_sign_in_at: null };
  const { data } = await supabase.auth.admin.getUserById(profile.id);
  return {
    status: loginStatus(data?.user),
    email: data?.user?.email ?? profile.email,
    last_sign_in_at: data?.user?.last_sign_in_at ?? null,
  };
}

function inviteEmail(opts: { coachName: string; role: string; organizationName: string; siteName: string; accent: string; link: string; newAccount: boolean }) {
  const GOLD = opts.accent;
  const firstName = opts.coachName.trim().split(/\s+/)[0] || 'there';
  const intro = opts.newAccount
    ? `You've been invited to join ${opts.organizationName} on ${opts.siteName} as ${opts.role}. Use the button below to set up your account and choose a password.`
    : `Your ${opts.siteName} account is now set up as ${opts.role} for ${opts.organizationName}. Use the button below to sign in.`;
  const button = opts.newAccount ? 'Set up your account' : 'Sign in';
  const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f7f7f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f7f7;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e5e5e5;font-family:Helvetica,Arial,sans-serif;color:#636363;">
<tr><td style="background:${GOLD};padding:36px 48px;color:#ffffff;font-size:28px;line-height:1.2;">${opts.newAccount ? `You're invited to join ${escapeHtml(opts.organizationName)}` : `You're set up as ${escapeHtml(opts.role)}`}</td></tr>
<tr><td style="padding:40px 48px;font-size:14px;line-height:1.5;">
<p style="margin:0 0 16px;">Hi ${escapeHtml(firstName)},</p>
<p style="margin:0 0 24px;">${escapeHtml(intro)}</p>
<p style="margin:0 0 24px;"><a href="${escapeHtml(opts.link)}" style="display:inline-block;background:${GOLD};color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:4px;font-weight:bold;">${button}</a></p>
<p style="margin:0 0 8px;">This link works once and expires soon. If it stops working, ask an admin to send a new invite.</p>
</td></tr></table>
</td></tr></table>
</body></html>`;
  const text = `Hi ${firstName},\n\n${intro}\n\n${button}: ${opts.link}\n\nThis link works once and expires soon. If it stops working, ask an admin to send a new invite.`;
  return { html, text, subject: opts.newAccount ? `You're invited to join ${opts.organizationName} on ${opts.siteName}` : `You're set up as ${opts.role} for ${opts.organizationName}` };
}

function describeHours(hours: { day_of_week: number; start_time: string; end_time: string }[]) {
  return [...hours]
    .sort((a, b) => a.day_of_week - b.day_of_week || a.start_time.localeCompare(b.start_time))
    .map((h) => `${DAY_NAMES[h.day_of_week]} ${h.start_time.slice(0, 5)}–${h.end_time.slice(0, 5)}`);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const auth = await getAuthContext(req, supabase);
  if (auth.role !== 'admin') return jsonError('Admin access required', 403);

  const body = await req.json();
  const actor = await getActorProfile(supabase, auth.userId);
  const audit = (area: string, summary: string, details: Record<string, unknown>) =>
    recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: auth.userId,
      actor_role: auth.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area, ...details },
    });

  if (body.action === 'list') {
    const [orgsResult, coachesResult, profilesResult, users] = await Promise.all([
      supabase.from('organizations').select('id, name, active, timezone').order('name'),
      supabase
        .from('providers')
        .select('id, name, email, timezone, active, is_org_admin, organization_id, slug, person_id, google_refresh_token, google_calendar_id')
        .order('name'),
      supabase.from('profiles').select('id, provider_id').not('provider_id', 'is', null),
      listAuthUsers(supabase),
    ]);
    const [types, positions] = await Promise.all([providerTypes(), supabase.from('provider_positions').select('provider_id, provider_type_id')]);
    const typeIdsOf = (id: string) => (positions.data ?? []).filter((p) => p.provider_id === id).map((p) => p.provider_type_id);
    const usersById = new Map(users.map((u) => [u.id, u]));
    // A login belongs to the person, so it shows on each of their records.
    const personOf = new Map((coachesResult.data ?? []).map((c) => [c.id, c.person_id]));
    const loginByPerson = new Map((profilesResult.data ?? []).map((p) => [personOf.get(p.provider_id), usersById.get(p.id)]));
    const coaches = (coachesResult.data ?? []).map((c) => {
      const user = loginByPerson.get(c.person_id);
      return {
        id: c.id,
        name: c.name,
        email: c.email,
        timezone: c.timezone,
        active: c.active,
        is_org_admin: c.is_org_admin,
        organization_id: c.organization_id,
        slug: c.slug,
        person_id: c.person_id,
        type_ids: typeIdsOf(c.id),
        // This record's page: the one for its first type (a person has a
        // page per type), or else the person's first.
        path:
          pathFor(types, typeIdsOf(c.id), c.slug) ??
          pathFor(
            types,
            (coachesResult.data ?? []).filter((o) => o.person_id === c.person_id).flatMap((o) => typeIdsOf(o.id)),
            c.slug,
          ),
        calendar_connected: !!c.google_refresh_token && !!c.google_calendar_id,
        login: { status: loginStatus(user), email: user?.email ?? null, last_sign_in_at: user?.last_sign_in_at ?? null },
      };
    });
    const organizations = (orgsResult.data ?? []).map((o) => ({
      ...o,
      provider_count: coaches.filter((c) => c.organization_id === o.id).length,
    }));
    return jsonSuccess({ organizations, coaches, provider_types: types });
  }

  if (body.action === 'save_organization') {
    const name = String(body.name ?? '').trim();
    if (!name) return jsonError('An organization needs a name.', 400);
    // Left out: unchanged, or active for a new organization.
    const active = typeof body.active === 'boolean' ? body.active : undefined;
    if (body.organization_id) {
      const { data: before } = await supabase.from('organizations').select('name, active').eq('id', body.organization_id).maybeSingle();
      if (!before) return jsonError('Organization not found', 404);
      const changes: ConfigChange[] = [
        { field: 'Name', from: before.name, to: name },
        { field: 'Active', from: before.active ? 'Yes' : 'No', to: (active ?? before.active) ? 'Yes' : 'No' },
      ].filter((c) => c.from !== c.to);
      if (!changes.length) return jsonSuccess({ organization_id: body.organization_id, updated: false });
      const { error } = await supabase
        .from('organizations')
        .update({ name, ...(active !== undefined ? { active } : {}) })
        .eq('id', body.organization_id);
      if (error) return jsonError(error.message, 500);
      const summary =
        changes.length === 1 && changes[0].field === 'Active'
          ? `Organization ${active ? 'activated' : 'deactivated'}: ${name}`
          : `Organization updated: ${name}`;
      await audit('organizations', summary, { organization_id: body.organization_id, changes });
      return jsonSuccess({ organization_id: body.organization_id, updated: true });
    }
    const { data: created, error } = await supabase.from('organizations').insert({ name, active: active ?? true }).select('id').single();
    if (error) return jsonError(error.message, 500);
    await audit('organizations', `Organization added: ${name}`, {
      organization_id: created.id,
      changes: [{ field: 'Organization', from: null, to: name }],
    });
    return jsonSuccess({ organization_id: created.id, updated: true });
  }

  if (body.action === 'get_provider') {
    const { data: coach } = await supabase
      .from('providers')
      .select('id, name, email, timezone, active, is_org_admin, organization_id, slug, person_id, google_refresh_token, google_calendar_id, organizations(name, active)')
      .eq('id', body.provider_id)
      .maybeSingle();
    if (!coach) return jsonError('Provider not found', 404);
    const { data: recordRows } = await supabase
      .from('providers')
      .select('id, active, organization_id, organizations(name), provider_positions(provider_type_id)')
      .eq('person_id', coach.person_id);

    const [orgs, services, offerings, taught, locations, coachLocations, hours, login, types, positions] = await Promise.all([
      supabase.from('organizations').select('id, name').order('name'),
      // Every service, with the type that provides it; the page offers those
      // of the types this provider holds (migration 20261205134510).
      supabase
        .from('services')
        .select('id, name, category_id, active, lesson_categories!inner(name, service_categories!inner(name, scheduled, provider_type_id, sort_order))')
        .order('name'),
      supabase.from('organization_services').select('service_id, price_cents, active').eq('organization_id', coach.organization_id ?? ''),
      supabase.from('provider_services').select('service_id').eq('provider_id', coach.id),
      supabase.from('locations').select('id, name, status').order('sort_order').order('name'),
      supabase.from('provider_locations').select('location_id').eq('provider_id', coach.id),
      supabase.from('provider_weekly_hours').select('day_of_week, start_time, end_time').eq('provider_id', coach.id).order('day_of_week').order('start_time'),
      loginForCoach(coach.id),
      providerTypes(),
      supabase.from('provider_positions').select('provider_type_id').eq('provider_id', coach.id),
    ]);
    const typeIds = (positions.data ?? []).map((p) => p.provider_type_id);
    const offered = new Map((offerings.data ?? []).filter((o) => o.active).map((o) => [o.service_id, o.price_cents]));
    const taughtIds = new Set((taught.data ?? []).map((t) => t.service_id));
    const locationIds = new Set((coachLocations.data ?? []).map((l) => l.location_id));

    return jsonSuccess({
      coach: {
        id: coach.id,
        name: coach.name,
        email: coach.email,
        timezone: coach.timezone,
        active: coach.active,
        is_org_admin: coach.is_org_admin,
        organization_id: coach.organization_id,
        organization_name: (coach as any).organizations?.name ?? null,
        organization_active: (coach as any).organizations?.active ?? true,
        slug: coach.slug,
        type_ids: typeIds,
        // This record's page: the one for its first type (a person has a
        // page per type), or else the person's first.
        path:
          pathFor(types, typeIds, coach.slug) ??
          pathFor(
            types,
            (recordRows ?? []).flatMap((r) => ((r.provider_positions ?? []) as { provider_type_id: string }[]).map((p) => p.provider_type_id)),
            coach.slug,
          ),
        calendar_connected: !!coach.google_refresh_token && !!coach.google_calendar_id,
      },
      login,
      organizations: orgs.data ?? [],
      provider_types: types,
      // Every record of this person, one per organization (this one included).
      records: (recordRows ?? [])
        .map((r) => ({
          id: r.id,
          active: r.active,
          organization_id: r.organization_id,
          organization_name: (r.organizations as unknown as { name: string } | null)?.name ?? null,
          type_ids: ((r.provider_positions ?? []) as { provider_type_id: string }[]).map((p) => p.provider_type_id),
        }))
        .sort((a, b) => (a.organization_name ?? '').localeCompare(b.organization_name ?? '')),
      lessons: (services.data ?? [])
        .filter((s) => s.active || taughtIds.has(s.id))
        .map((s) => ({ s, sc: serviceCategoryOf(s) }))
        .sort((a, b) => (a.sc?.sort_order ?? 0) - (b.sc?.sort_order ?? 0))
        .map(({ s, sc }) => ({
          id: s.id,
          name: s.name,
          category_id: s.category_id,
          service_category_name: sc?.name ?? '',
          provider_type_id: sc?.provider_type_id ?? null,
          scheduled: sc?.scheduled ?? true,
          active: s.active,
          offered: offered.has(s.id),
          price_cents: offered.get(s.id) ?? null,
          teaches: taughtIds.has(s.id),
        })),
      locations: (locations.data ?? []).map((l) => ({ ...l, teaches: locationIds.has(l.id) })),
      hours: (hours.data ?? []).map((h) => ({ ...h, start_time: h.start_time.slice(0, 5), end_time: h.end_time.slice(0, 5) })),
    });
  }

  if (body.action === 'save_provider') {
    const name = String(body.name ?? '').trim();
    const email = String(body.email ?? '').trim().toLowerCase();
    const timezone = String(body.timezone ?? '').trim();
    if (!name) return jsonError('A provider needs a name.', 400);
    if (!EMAIL_PATTERN.test(email)) return jsonError('Enter a valid email address for the provider.', 400);
    if (!validTimezone(timezone)) return jsonError('Choose a valid timezone.', 400);
    const { data: org } = await supabase.from('organizations').select('id, name').eq('id', body.organization_id ?? '').maybeSingle();
    if (!org) return jsonError('Choose the organization this provider belongs to.', 400);

    // Types held: left out, unchanged; a new provider needs at least one.
    const typeIds: string[] | undefined = Array.isArray(body.provider_type_ids)
      ? [...new Set<string>(body.provider_type_ids.map(String))]
      : undefined;
    if (typeIds !== undefined && !typeIds.length) return jsonError('Choose at least one provider type, such as Coach.', 400);
    if (!body.provider_id && !typeIds) return jsonError('Choose at least one provider type, such as Coach.', 400);
    const types = await providerTypes();
    const typeNames = (ids: string[]) => types.filter((t) => ids.includes(t.id)).map((t) => t.name);
    if (typeIds?.some((id) => !types.some((t) => t.id === id))) return jsonError('That provider type no longer exists.', 400);

    // Web address: as typed; blank, the database makes one from the name;
    // left out (e.g. the Add coach form), unchanged or made from the name.
    let slug: string | null | undefined;
    if (typeof body.slug === 'string') {
      slug = body.slug.trim().toLowerCase() || null;
      if (slug && !SLUG_PATTERN.test(slug)) {
        return jsonError('A web address may use only lowercase letters, numbers and single hyphens, like jane-doe.', 400);
      }
    }

    const values = {
      name,
      email,
      timezone,
      organization_id: org.id,
      active: body.active !== false,
      // Left out (e.g. the Add coach form): unchanged, or false for a new
      // coach, who still becomes org admin if their organization has none.
      ...(typeof body.is_org_admin === 'boolean' ? { is_org_admin: body.is_org_admin } : {}),
      ...(slug !== undefined ? { slug } : {}),
    };
    // The database keeps an active org admin in every organization with an
    // active coach, and explains which one when a save would lose it.
    const saveError = (error: { code?: string; message: string }) =>
      error.code === '23505' && error.message.includes('providers_one_record_per_organization')
        ? jsonError(`${name} already provides for ${org.name}. Open that record instead.`, 409)
        : error.code === '23505'
          ? jsonError(`Another provider already uses the web address "${slug}".`, 409)
          : jsonError(error.message, error.code === '23514' || error.code === '22023' ? 409 : 500);

    if (body.provider_id) {
      const { data: before } = await supabase
        .from('providers')
        .select('name, email, timezone, active, is_org_admin, organization_id, slug, organizations(name)')
        .eq('id', body.provider_id)
        .maybeSingle();
      if (!before) return jsonError('Provider not found', 404);
      const { data: heldBefore } = await supabase.from('provider_positions').select('provider_type_id').eq('provider_id', body.provider_id);
      const typesBefore = (heldBefore ?? []).map((p) => p.provider_type_id);
      // Types first: the database refuses dropping one still providing services,
      // and then nothing else has changed either.
      if (typeIds) {
        const { error: typeError } = await supabase.rpc('save_provider_positions', { p_provider_id: body.provider_id, p_type_ids: typeIds });
        if (typeError) return jsonError(typeError.message, typeError.code === '22023' ? 409 : 500);
      }
      const typesAfter = typeIds ?? typesBefore;
      const { error } = await supabase.from('providers').update(values).eq('id', body.provider_id);
      if (error) return saveError(error);
      // A coach moved into, or reactivated in, an organization without an
      // org admin is made one (promote_first_org_admin).
      const { data: saved } = await supabase.from('providers').select('is_org_admin, slug').eq('id', body.provider_id).single();
      const changes: ConfigChange[] = [
        { field: 'Name', from: before.name, to: name },
        { field: 'Email', from: before.email, to: email },
        { field: 'Timezone', from: before.timezone, to: timezone },
        { field: 'Organization', from: (before as any).organizations?.name ?? null, to: org.name },
        { field: 'Active', from: before.active ? 'Yes' : 'No', to: values.active ? 'Yes' : 'No' },
        { field: 'Org admin', from: before.is_org_admin ? 'Yes' : 'No', to: saved?.is_org_admin ? 'Yes' : 'No' },
        { field: 'Provider types', from: typeNames(typesBefore).join(', '), to: typeNames(typesAfter).join(', ') },
        { field: 'Web address', from: pathFor(types, typesBefore, before.slug), to: pathFor(types, typesAfter, saved?.slug ?? '') },
      ].filter((c) => c.from !== c.to);
      if (changes.length) {
        await audit('providers', `Provider updated: ${name}`, { provider_id: body.provider_id, changes });
      }
      return jsonSuccess({ provider_id: body.provider_id, updated: changes.length > 0 });
    }

    const { data: created, error } = await supabase.from('providers').insert(values).select('id, is_org_admin, slug').single();
    if (error) return saveError(error);
    // Taking a first type also gives them their web page.
    const { error: typeError } = await supabase.rpc('save_provider_positions', { p_provider_id: created.id, p_type_ids: typeIds! });
    if (typeError) {
      await supabase.from('providers').delete().eq('id', created.id);
      return jsonError(typeError.message, 400);
    }
    await audit('providers', `Provider added: ${name}`, {
      provider_id: created.id,
      changes: [
        { field: 'Provider', from: null, to: `${name} (${org.name})` },
        { field: 'Provider types', from: null, to: typeNames(typeIds!).join(', ') },
        ...(created.is_org_admin ? [{ field: 'Org admin', from: null, to: 'Yes' }] : []),
        { field: 'Web address', from: null, to: pathFor(types, typeIds!, created.slug) },
      ],
    });
    return jsonSuccess({ provider_id: created.id, updated: true });
  }

  if (body.action === 'add_record') {
    const { data: source } = await supabase
      .from('providers')
      .select('id, name, timezone, slug, person_id')
      .eq('id', body.provider_id ?? '')
      .maybeSingle();
    if (!source) return jsonError('Provider not found', 404);
    const { data: org } = await supabase.from('organizations').select('id, name').eq('id', body.organization_id ?? '').maybeSingle();
    if (!org) return jsonError('Choose the organization they will provide for.', 400);
    const typeIds: string[] = Array.isArray(body.provider_type_ids) ? [...new Set<string>(body.provider_type_ids.map(String))] : [];
    if (!typeIds.length) return jsonError('Choose at least one provider type, such as Coach.', 400);
    const types = await providerTypes();
    if (typeIds.some((id) => !types.some((t) => t.id === id))) return jsonError('That provider type no longer exists.', 400);

    // Name, email, web address, timezone and calendar come from the person
    // (copy_person_to_new_record); the values here only satisfy the columns.
    const { data: created, error } = await supabase
      .from('providers')
      .insert({ person_id: source.person_id, organization_id: org.id, name: source.name, timezone: source.timezone, slug: source.slug, active: true })
      .select('id, is_org_admin')
      .single();
    if (error) {
      return error.code === '23505'
        ? jsonError(`${source.name} already provides for ${org.name}.`, 409)
        : jsonError(error.message, 500);
    }
    const { error: typeError } = await supabase.rpc('save_provider_positions', { p_provider_id: created.id, p_type_ids: typeIds });
    if (typeError) {
      await supabase.from('providers').delete().eq('id', created.id);
      return jsonError(typeError.message, 400);
    }
    await audit('providers', `Provider added to ${org.name}: ${source.name}`, {
      provider_id: created.id,
      changes: [
        { field: 'Provider', from: null, to: `${source.name} (${org.name})` },
        { field: 'Provider types', from: null, to: types.filter((t) => typeIds.includes(t.id)).map((t) => t.name).join(', ') },
        ...(created.is_org_admin ? [{ field: 'Org admin', from: null, to: 'Yes' }] : []),
      ],
    });
    return jsonSuccess({ provider_id: created.id, updated: true });
  }

  if (body.action === 'delete_provider') {
    const { data: before } = await supabase
      .from('providers')
      .select('name, email, active, is_org_admin, organizations(name)')
      .eq('id', body.provider_id ?? '')
      .maybeSingle();
    if (!before) return jsonError('Provider not found', 404);

    const { data: result, error } = await supabase.rpc('delete_provider', { p_provider_id: body.provider_id });
    // 23514 is the org-admin rule (migration 0033) refusing to leave an
    // organization without one — the same code save_provider maps to 409.
    if (error) {
      return jsonError(error.message, error.code === '23514' ? 409 : error.code === 'P0002' ? 404 : 500);
    }

    const outcome = (result as { outcome: 'deleted' | 'retired' }).outcome;
    const bookings = (result as { bookings: number }).bookings;
    // PostgREST types an embedded relation as an array even where it can only
    // be one row, so read it as either rather than asserting a shape the
    // types disagree with.
    const embedded = (before as { organizations?: { name: string } | { name: string }[] }).organizations;
    const organizationName = (Array.isArray(embedded) ? embedded[0]?.name : embedded?.name) ?? null;

    if (outcome === 'deleted') {
      await audit('providers', `Provider deleted: ${before.name}`, {
        provider_id: body.provider_id,
        changes: [
          { field: 'Provider', from: organizationName ? `${before.name} (${organizationName})` : before.name, to: null },
          { field: 'Email', from: before.email, to: null },
        ],
      });
    } else {
      await audit('providers', `Provider retired: ${before.name}`, {
        provider_id: body.provider_id,
        changes: [
          { field: 'Active', from: before.active ? 'Yes' : 'No', to: 'No' },
          { field: 'Org admin', from: before.is_org_admin ? 'Yes' : 'No', to: 'No' },
        ].filter((c) => c.from !== c.to),
      });
    }
    return jsonSuccess({ outcome, bookings, name: before.name });
  }

  if (body.action === 'invite') {
    const { data: coach } = await supabase
      .from('providers')
      .select('id, name, email, organization_id, organizations(name)')
      .eq('id', body.provider_id)
      .maybeSingle();
    if (!coach) return jsonError('Provider not found', 404);
    if (!coach.email || !EMAIL_PATTERN.test(coach.email)) return jsonError('Add a valid email address for this provider first.', 400);
    const email = coach.email.trim().toLowerCase();

    let siteUrl: string;
    let siteName: string;
    let accent: string;
    try {
      siteUrl = getSiteUrl();
      const site = await getSiteSettings(supabase);
      siteName = site.site_name;
      accent = site.accent_color;
    } catch (e) {
      return jsonError((e as Error).message, 500);
    }
    const organizationName = (coach as any).organizations?.name ?? siteName;

    const existing = await findAuthUserByEmail(supabase, email);
    const { data: existingProfile } = existing
      ? await supabase.from('profiles').select('id, role, provider_id').eq('id', existing.id).maybeSingle()
      : { data: null };
    const personRecords = await recordsOfPerson(coach.id);
    if (existingProfile?.provider_id && !personRecords.includes(existingProfile.provider_id)) {
      return jsonError('That email is already the login for another provider.', 409);
    }
    const { data: otherLogin } = await supabase
      .from('profiles')
      .select('email')
      .in('provider_id', personRecords)
      .neq('id', existing?.id ?? '00000000-0000-0000-0000-000000000000')
      .maybeSingle();
    if (otherLogin) return jsonError(`This provider already has a login (${otherLogin.email}).`, 409);

    // A login that has never signed in still needs to choose a password.
    const newAccount = !existing || !existing.last_sign_in_at;
    const next = newAccount ? '/update-password?welcome=provider' : existingProfile?.role === 'admin' ? '/admin' : '/provider';
    const redirectTo = `${siteUrl}/auth/callback?next=${encodeURIComponent(next)}`;

    const { data: linkData, error: linkError } = existing
      ? await supabase.auth.admin.generateLink({ type: 'magiclink', email, options: { redirectTo } })
      : await supabase.auth.admin.generateLink({ type: 'invite', email, options: { redirectTo, data: { full_name: coach.name } } });
    if (linkError || !linkData?.properties?.action_link) {
      return jsonError(`Couldn't create the invite link: ${linkError?.message ?? 'unknown error'}`, 502);
    }
    const userId = existing?.id ?? linkData.user.id;

    // The account's profile (created with the account) becomes the coach
    // login. An admin's stays admin and is linked to the coach as well.
    const { error: profileError } = await supabase
      .from('profiles')
      // A login already working as another of their records keeps it: they
      // switch organizations from their dashboard.
      .update({
        role: existingProfile?.role === 'admin' ? 'admin' : 'provider',
        provider_id: existingProfile?.provider_id && personRecords.includes(existingProfile.provider_id) ? existingProfile.provider_id : coach.id,
      })
      .eq('id', userId);
    if (profileError) return jsonError(profileError.message, 500);

    // What they'll be, from the types they hold: "a coach", "a coach and painter".
    const [types, { data: held }] = await Promise.all([
      providerTypes(),
      supabase.from('provider_positions').select('provider_type_id').eq('provider_id', coach.id),
    ]);
    const heldNames = types.filter((t) => (held ?? []).some((h) => h.provider_type_id === t.id)).map((t) => t.name.toLowerCase());
    const roleWords = heldNames.length > 1 ? `${heldNames.slice(0, -1).join(', ')} and ${heldNames.at(-1)}` : heldNames[0] ?? 'provider';
    const role = `${/^[aeiou]/.test(roleWords) ? 'an' : 'a'} ${roleWords}`;
    const message = inviteEmail({ coachName: coach.name, role, organizationName, siteName, accent, link: linkData.properties.action_link, newAccount });
    const status = await sendEmail(supabase, {
      to: email,
      recipientName: coach.name,
      subject: message.subject,
      html: message.html,
      text: message.text,
      emailType: 'provider_invite',
      label: 'Provider Invite',
      organizationId: coach.organization_id,
      extraDetails: { provider_id: coach.id },
    });
    await audit('providers', `Provider login ${newAccount ? 'invite' : 'sign-in link'} sent to ${email} for ${coach.name}`, {
      provider_id: coach.id,
      changes: [{ field: `Login for ${coach.name}`, from: existingProfile?.provider_id === coach.id ? email : null, to: email }],
      email_status: status,
    });

    return jsonSuccess({ sent: status === 'sent', email, new_account: newAccount });
  }

  if (body.action === 'save_teaching') {
    const { provider_id } = body;
    const serviceIds: string[] = Array.isArray(body.service_ids) ? body.service_ids : [];
    const locationIds: string[] = Array.isArray(body.location_ids) ? body.location_ids : [];
    const hours: { day_of_week: number; start_time: string; end_time: string }[] = Array.isArray(body.hours) ? body.hours : [];

    const snapshot = async () => {
      const [lessons, locations, weekly] = await Promise.all([
        supabase.from('provider_services').select('services(name)').eq('provider_id', provider_id),
        supabase.from('provider_locations').select('locations(name)').eq('provider_id', provider_id),
        supabase.from('provider_weekly_hours').select('day_of_week, start_time, end_time').eq('provider_id', provider_id),
      ]);
      return {
        lessons: (lessons.data ?? []).map((r: any) => r.services?.name).sort(),
        locations: (locations.data ?? []).map((r: any) => r.locations?.name).sort(),
        hours: describeHours(weekly.data ?? []),
      };
    };

    const { data: coach } = await supabase.from('providers').select('name').eq('id', provider_id).maybeSingle();
    if (!coach) return jsonError('Provider not found', 404);
    const before = await snapshot();
    const { error } = await supabase.rpc('save_provider_teaching', {
      p_provider_id: provider_id,
      p_service_ids: serviceIds,
      p_location_ids: locationIds,
      p_hours: hours,
    });
    if (error) return jsonError(error.message, 400);
    const after = await snapshot();

    const changes: ConfigChange[] = [
      { field: 'Services provided', from: before.lessons, to: after.lessons },
      { field: 'Locations', from: before.locations, to: after.locations },
      { field: 'Weekly hours', from: before.hours, to: after.hours },
    ].filter((c) => JSON.stringify(c.from) !== JSON.stringify(c.to));
    if (changes.length) {
      await audit('providers', `Services updated for ${coach.name}`, { provider_id, changes });
    }
    return jsonSuccess({ updated: changes.length > 0 });
  }

  return jsonError('Unknown action', 400);
});
