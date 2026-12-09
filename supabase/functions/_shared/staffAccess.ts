import { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { getAuthContext } from './auth.ts';

// Who may act on orders as staff: an admin (every organization) or a coach
// (their own organization only). Other Edge Functions calling with the
// service role key are trusted as staff too — manage-orders re-checks a
// reschedule through get-availability that way.
export interface StaffAccess {
  userId: string | null;
  role: 'admin' | 'provider' | 'service';
  organizationId: string | null; // null = every organization
  coachId: string | null; // the login's own coach record: always for a coach, optional for an admin
  // May manage the organization's settings, pricing, packages and check
  // payments (migration 0033): site admins, and active org admin coaches.
  isOrgAdmin: boolean;
}

export async function getStaffAccess(req: Request, supabase: SupabaseClient): Promise<StaffAccess | null> {
  const bearer = req.headers.get('Authorization')?.replace('Bearer ', '');
  if (bearer && bearer === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')) {
    return { userId: null, role: 'service', organizationId: null, coachId: null, isOrgAdmin: true };
  }

  const auth = await getAuthContext(req, supabase);
  if (auth.role === 'admin') {
    // An admin may also be a coach (profiles.provider_id): still every
    // organization, but the coach record is theirs.
    return { userId: auth.userId, role: 'admin', organizationId: null, coachId: auth.coachId, isOrgAdmin: true };
  }
  if (auth.role === 'provider' && auth.coachId) {
    const { data: coach } = await supabase
      .from('providers')
      .select('organization_id, is_org_admin, active')
      .eq('id', auth.coachId)
      .single();
    if (!coach?.organization_id) return null;
    return {
      userId: auth.userId,
      role: 'provider',
      organizationId: coach.organization_id,
      coachId: auth.coachId,
      isOrgAdmin: coach.is_org_admin && coach.active,
    };
  }
  return null;
}

// Whether staff may manage this organization's settings: a site admin for
// any organization, an org admin coach for their own.
export function canManageOrganization(staff: StaffAccess | null, organizationId: string | null | undefined) {
  if (!staff || !organizationId || !staff.isOrgAdmin) return false;
  return !staff.organizationId || staff.organizationId === organizationId;
}

// Organizations an order belongs to, through its lessons' coaches and its
// events, or the one an imported order names. Expects
// order_items.bookings.providers.organization_id,
// event_registrations.events.organization_id and imported_organization_id in
// the order's select.
export function organizationsOfOrder(order: any): string[] {
  const ids = new Set<string>();
  if (order.imported_organization_id) ids.add(order.imported_organization_id);
  for (const item of order.order_items ?? []) {
    for (const b of item.bookings ?? []) if (b.providers?.organization_id) ids.add(b.providers.organization_id);
    // A service that isn't scheduled names its provider on the line.
    if (item.providers?.organization_id) ids.add(item.providers.organization_id);
  }
  for (const reg of order.event_registrations ?? []) if (reg.events?.organization_id) ids.add(reg.events.organization_id);
  return [...ids];
}

// A coach can see or act on an order only when everything on it belongs to
// their organization; admins can for any order.
export function orderInScope(order: any, staff: StaffAccess) {
  if (!staff.organizationId) return true;
  const orgs = organizationsOfOrder(order);
  return orgs.length > 0 && orgs.every((id) => id === staff.organizationId);
}

// The booking a staff member is rescheduling, if they're allowed to move it:
// availability then leaves that booking out, so it doesn't block its own
// new time. Ignored (null) for anyone else.
export async function resolveExcludedBooking(
  req: Request,
  supabase: SupabaseClient,
  bookingId: string | undefined,
  coachId: string,
): Promise<string | null> {
  if (!bookingId) return null;
  const staff = await getStaffAccess(req, supabase);
  if (!staff) return null;
  const { data: booking } = await supabase
    .from('bookings')
    .select('id, provider_id, providers(organization_id)')
    .eq('id', bookingId)
    .maybeSingle();
  if (!booking || booking.provider_id !== coachId) return null;
  if (staff.organizationId && (booking as any).providers?.organization_id !== staff.organizationId) return null;
  return booking.id;
}
