import { supabase } from './supabaseClient';

// Whose forms the public required-forms pages are presenting.
//
// The required forms name the organization being released and are written in
// its words, so a signature is only ever worth something to one organization.
// The pages therefore have to be explicit about which, rather than treating
// "the waiver" as a single document the whole installation shares.
//
// A link may name the organization (?org=…), which is how the booking flow
// sends somebody to sign for the coach they are booking. Otherwise it is the
// organization whose site this is — exactly one row carries the flag, set
// when the first organization was created.

export interface FormsOrganization {
  id: string;
  name: string;
}

let siteOrganization: Promise<FormsOrganization | null> | null = null;

async function fetchSiteOrganization(): Promise<FormsOrganization | null> {
  const { data } = await supabase
    .from('organizations_public')
    .select('id, name')
    .eq('is_site_organization', true)
    .maybeSingle();
  return data ? { id: data.id, name: data.name } : null;
}

function loadSiteOrganization(): Promise<FormsOrganization | null> {
  // Cached for the life of the page: it cannot change while somebody is
  // filling in a form, and every forms view asks for it.
  siteOrganization ??= fetchSiteOrganization();
  return siteOrganization;
}

export async function resolveFormsOrganization(
  organizationId: string | null,
): Promise<FormsOrganization | null> {
  if (!organizationId) return loadSiteOrganization();
  const { data } = await supabase
    .from('organizations_public')
    .select('id, name')
    .eq('id', organizationId)
    .maybeSingle();
  // A link naming an organization that does not exist falls back to the
  // site's rather than leaving somebody on a form that cannot be submitted.
  return data ? { id: data.id, name: data.name } : loadSiteOrganization();
}

// Every organization, for a site admin choosing whose forms to post: a site
// admin belongs to none of them, so there is no right default.
export async function listFormsOrganizations(): Promise<FormsOrganization[]> {
  const { data } = await supabase.from('organizations_public').select('id, name').order('name');
  return (data ?? []).map((o) => ({ id: o.id, name: o.name }));
}

// The organization a coach is posting forms for: their own. (A site admin
// chooses one from listFormsOrganizations instead.)
export async function staffFormsOrganization(
  coachId: string | null,
): Promise<FormsOrganization | null> {
  if (!coachId) return loadSiteOrganization();
  const { data } = await supabase
    .from('providers_public')
    .select('organization_id')
    .eq('id', coachId)
    .maybeSingle();
  return resolveFormsOrganization(data?.organization_id ?? null);
}
