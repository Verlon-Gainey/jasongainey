// manage-customers
//
// The Customers screen: who the business knows, and everything it knows about
// one of them.
//
// POST { action: 'list', search? }         → the directory
// POST { action: 'get', email, name }      → one person's history
// POST { action: 'same_name', name }       → everyone carrying that name
// POST { action: 'merge', keep_*, merge_*, reason }
//                                          → two records are one person
// POST { action: 'undo_merge', merge_id, name, email, reason }
//                                          → that merge was wrong; put it back
//
// Site admins and org admins. The directory is not scoped by organization:
// the previous website ran one business and the new one will too at go-live,
// so every person in here is that organization's customer. The second
// organization in dev exists to exercise the multi-organization paths, not
// because the customers are shared. If that ever changes, this is the first
// thing to revisit.
//
// A person is identified by normalized email AND normalized name, the same
// rule the forms gate and the legacy import use — email alone is not an
// identity here, because households share one address. That identity work is
// in people_directory() and person_history() (migration 20260920160000)
// rather than here: it is the same definition of "same person" the database
// already enforces, and a second copy in TypeScript would be a second answer.
//
// Site admins and org admins (migration 0033), the same people who decide an
// organization's settings, pricing and check payments.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess } from '../_shared/staffAccess.ts';
import { recordAuditEvent } from '../_shared/audit.ts';
import { lessonLabel } from '../_shared/lessonLabel.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return jsonError('POST only', 405);

  // Site admins and org admins (migration 0033). Merging two records is a
  // judgement about who somebody is and what their waiver covers, so it is
  // limited to the people who already decide an organization's settings,
  // pricing and check payments.
  const staff = await getStaffAccess(req, supabase);
  if (!staff?.isOrgAdmin) return jsonError('Admin access required', 403);

  const body = await req.json();

  // Two records are one person. Everything pointing at the loser moves to
  // the survivor — orders, guardian links, any account claim — and the
  // loser's identity becomes an alias, so a waiver signed under it still
  // counts. Reversible with undo_merge.
  if (body.action === 'merge') {
    const { keep_name, keep_email, merge_name, merge_email, reason } = body;
    if (!keep_name || !keep_email || !merge_name || !merge_email) {
      return jsonError('Both records are required', 400);
    }
    // An org admin merges their own organization's people. Both records have
    // to be ones this organization actually knows — otherwise an org admin
    // could reach into another organization's customers, and a merge is not
    // a small thing: it moves orders and makes one person's waiver cover the
    // other's lessons. Site admins (organizationId null) are unrestricted.
    for (const [name, email] of [[keep_name, keep_email], [merge_name, merge_email]]) {
      const { data: known } = await supabase.rpc('organization_knows_person', {
        p_organization_id: staff.organizationId,
        p_name: name,
        p_email: email,
      });
      // Says nothing about whether the record exists — the same answer an
      // invented one gets.
      if (known !== true) return jsonError('Record not found', 404);
    }

    const actor = staff.role === 'admin' ? 'site admin' : `org admin ${staff.coachId}`;
    const { data, error } = await supabase.rpc('merge_person_identities', {
      p_keep_name: keep_name,
      p_keep_email: keep_email,
      p_merge_name: merge_name,
      p_merge_email: merge_email,
      p_reason: reason,
      p_actor: actor,
    });
    if (error) return jsonError(error.message, 409);

    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary: `Merged ${merge_name} <${merge_email}> into <${keep_email}>`,
      actor_user_id: staff.userId,
      actor_role: staff.role === 'service' ? null : staff.role,
      details: {
        action: 'person_merged',
        person_id: data,
        kept_email: keep_email,
        merged_email: merge_email,
        reason,
      },
    });
    return jsonSuccess({ person_id: data });
  }

  if (body.action === 'list') {
    const { data, error } = await supabase.rpc('people_directory', {
      p_search: typeof body.search === 'string' ? body.search : null,
      // A coach's own organization's people; null for a site admin, which is
      // every organization.
      p_organization_id: staff.organizationId,
    });
    if (error) return jsonError(error.message, 500);
    return jsonSuccess({ people: data ?? [] });
  }

  // Everyone carrying one name, so "why is this person here twice?" can be
  // answered by looking rather than guessing.
  if (body.action === 'same_name') {
    if (!body.name) return jsonError('name is required', 400);
    const { data, error } = await supabase.rpc('people_sharing_name', {
      p_name: body.name,
      p_organization_id: staff.organizationId,
    });
    if (error) return jsonError(error.message, 500);
    return jsonSuccess({ people: data ?? [] });
  }

  if (body.action === 'get') {
    if (!body.email || !body.name) return jsonError('email and name are required', 400);
    const { data, error } = await supabase.rpc('person_history', {
      p_email: body.email,
      p_name: body.name,
      p_organization_id: staff.organizationId,
    });
    if (error) return jsonError(error.message, 500);
    // Somebody this organization has never dealt with is not theirs to look
    // at, and answers the same way an invented name does.
    if (staff.organizationId && ((data as any)?.organizations ?? []).length === 0) {
      return jsonError('Record not found', 404);
    }
    // The merges into this record that are still in effect, so the page can
    // offer Undo beside the identity each one brought in.
    const { data: merges, error: mergesError } = await supabase.rpc('person_merge_log', {
      p_name: body.name,
      p_email: body.email,
    });
    if (mergesError) return jsonError(mergesError.message, 500);
    // person_history names each lesson but not its bike; add it here, so an
    // E-MTB lesson reads as one.
    const bookings = ((data as any)?.bookings ?? []) as any[];
    if (bookings.length > 0) {
      const { data: bikes, error: bikesError } = await supabase
        .from('bookings')
        .select('id, bike_types(name)')
        .in('id', [...new Set(bookings.map((b) => b.id))]);
      if (bikesError) return jsonError(bikesError.message, 500);
      const bikeOf = new Map(((bikes ?? []) as any[]).map((b) => [b.id, b.bike_types?.name ?? null]));
      for (const b of bookings) b.service_name = lessonLabel(b.service_name, bikeOf.get(b.id));
    }
    return jsonSuccess({ person: { ...(data as object), merges: merges ?? [] } });
  }

  // A merge was wrong. Everything it moved goes back to the person it came
  // from, both records take back their own names, and the merge is marked
  // undone rather than deleted, so the history keeps both decisions.
  if (body.action === 'undo_merge') {
    const { merge_id, name, email, reason } = body;
    if (!merge_id || !name || !email) return jsonError('merge_id, name and email are required', 400);
    if (typeof reason !== 'string' || !reason.trim()) return jsonError('Say why the merge was wrong', 400);

    // The merge has to be one into a record this organization knows. Asked
    // through the record rather than the merge id, and an id that is not
    // this record's answers exactly as an invented one does.
    const { data: known } = await supabase.rpc('organization_knows_person', {
      p_organization_id: staff.organizationId,
      p_name: name,
      p_email: email,
    });
    const { data: merges } = await supabase.rpc('person_merge_log', { p_name: name, p_email: email });
    const merge = ((merges ?? []) as { id: string }[]).find((m) => m.id === merge_id);
    if (known !== true || !merge) return jsonError('Merge not found', 404);

    const actor = staff.role === 'admin' ? 'site admin' : `org admin ${staff.coachId}`;
    const { data, error } = await supabase.rpc('undo_person_merge', {
      p_merge_id: merge_id,
      p_reason: reason.trim(),
      p_actor: actor,
    });
    if (error) return jsonError(error.message, 409);

    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary: `Undid a merge into ${name} <${email}>`,
      actor_user_id: staff.userId,
      actor_role: staff.role === 'service' ? null : staff.role,
      details: { action: 'person_merge_undone', merge_id, person_id: data, reason: reason.trim() },
    });
    return jsonSuccess({ person_id: data });
  }

  return jsonError('Unknown action', 400);
});
