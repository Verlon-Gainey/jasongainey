// Categories on Buy Now links (migration 0024; called Book Now until
// migration buy_now). Every Buy Now link names its page (?page=): the menu,
// the footer, a page's Buy Now button. Admins choose which categories each
// page offers on the Categories dashboard page. A plain /booking link (the
// menu's own link, an empty cart's "Buy Now", a typed URL) is the menu, and
// a link to one organization's offer (?organization=, the Organizations
// menu) offers every category, narrowed to that organization.
//
// Invitation-only lessons aren't chosen per page: the database only returns
// them to customers granted that lesson (migration 0034), and for them the
// booking flow offers them on every page. Older ?lessons=riding,coaching
// links still work, by category slug.

// A Book Now list's key (booking_pages): 'menu', 'footer', 'home', or any an
// admin adds on the Categories page. The database holds the list; the
// code only knows the menu's, which a plain /booking link offers.
export type BookingPageKey = string;

const DEFAULT_BOOKING_PAGE: BookingPageKey = 'menu';

// With a provider, Buy Now starts with that provider selected (a provider's
// own page and About Us card). With an organization, it offers only what
// that organization sells (a page the organization owns).
export function bookingPath(page: BookingPageKey, providerId?: string, organizationId?: string | null) {
  const params = new URLSearchParams();
  if (page !== DEFAULT_BOOKING_PAGE) params.set('page', page);
  if (providerId) params.set('provider', providerId);
  else if (organizationId) params.set('organization', organizationId);
  const query = params.toString();
  return query ? `/booking?${query}` : '/booking';
}

interface CategoryRow {
  id: string;
  slug: string;
  restricted: boolean;
}

interface PageCategoryRow {
  page_key: string;
  category_id: string;
}

// The categories a booking flow URL offers: the page's chosen categories, or
// the legacy ?lessons= slugs, or the menu's. Invitation-only lessons are
// added by the booking flow itself, whatever page they came from.
// bookingPageKeys: every Book Now list there is (booking_pages).
export function offeredCategoryIds(
  search: string,
  categories: CategoryRow[],
  pageCategories: PageCategoryRow[],
  bookingPageKeys: string[],
): Set<string> {
  const params = new URLSearchParams(search);
  const offered = new Set<string>();
  const page = params.get('page') as BookingPageKey | null;
  const legacySlugs = (params.get('lessons') ?? '')
    .split(',')
    .map((slug) => slug.trim())
    .filter(Boolean);

  const addPage = (key: BookingPageKey) =>
    pageCategories.filter((row) => row.page_key === key).forEach((row) => offered.add(row.category_id));

  if (page && bookingPageKeys.includes(page)) addPage(page);
  else if (params.get('organization')) categories.forEach((c) => offered.add(c.id));
  else if (legacySlugs.length > 0) categories.filter((c) => legacySlugs.includes(c.slug)).forEach((c) => offered.add(c.id));
  else addPage(DEFAULT_BOOKING_PAGE);

  return offered;
}
