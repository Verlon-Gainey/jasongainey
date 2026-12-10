// The dashboards' menus: sections of links shown in the dashboard sidebar and,
// for admins and coaches, as cards on the dashboard's home page. Existing page
// URLs are kept (calendar events, emails and Google's sign-in return link
// point at /forms-status, /manage-riders and /google-connect). Scheduling and
// Check Payments moved out of /admin when org admins got them; their old
// addresses redirect.

import type { Role } from './authContext';
import type { DashboardOfferings } from './dashboardOfferings';

export interface DashboardLink {
  label: string;
  to: string;
  description: string;
  // Only the exact path counts as this page (a home page).
  end?: boolean;
  // Other paths that belong to this page, e.g. a coach's own page under
  // Organizations & Coaches.
  match?: string[];
  // Works on one organization at a time, so the dashboard home hands over its
  // organization choice (?org=) when a site admin has made one.
  orgScoped?: boolean;
  // Only shown when it applies to what's offered (dashboardOfferings):
  // 'lessons' — scheduled services (a calendar, times, locations, packages);
  // 'riders' — riders who sign forms, at lessons or events.
  needs?: 'lessons' | 'riders';
}

export interface DashboardSection {
  title?: string;
  links: DashboardLink[];
}

const MY_ACCOUNT: DashboardLink = { label: 'My Account', to: '/account', end: true, description: 'Your profile and password.' };
const COMMUNICATIONS: DashboardLink = {
  label: 'Communications',
  to: '/account/communications',
  description: 'Choose whether you get news and offers by email.',
};

// An organization's own settings, for org admins (migration 0033): site
// admins manage every organization's, org admin coaches their own.
function organizationSection(scope: 'every' | 'own'): DashboardSection {
  const whose = scope === 'every' ? "each organization's" : "your organization's";
  return {
    title: 'Organization',
    links: [
      {
        label: 'Pages',
        to: '/pages',
        match: ['/pages/'],
        description: scope === 'every' ? "The website's pages: build them from sections, and publish them." : "Your organization's pages on the website, such as your coaches' pages.",
      },
      {
        label: 'Organization Profile',
        to: '/organization-profile',
        description: `${scope === 'every' ? "Each organization's" : "Your organization's"} timezone, contact and reply-to addresses, email sign-off, legal name and address.`,
      },
      { label: 'Service Pricing', to: '/lesson-pricing', description: `Which services ${scope === 'every' ? 'each organization offers' : 'your organization offers'} at its own price, and the price.` },
      { label: 'Packages', to: '/packages', needs: 'lessons', description: `Lesson bundles sold at one price, for ${whose} customers.` },
      { label: 'Coupons', to: '/coupons', description: `Codes customers enter at checkout for money off ${whose} services, packages and events.` },
      { label: 'Fees', to: '/fees', description: `Amounts added on top of the price of ${whose} orders, such as a credit card fee.` },
      { label: 'Scheduling', to: '/scheduling', needs: 'lessons', match: ['/admin/settings'], description: `Booking window, notice, time slots and package validity for ${whose} lessons.` },
      { label: 'Check Payments', to: '/check-payments', match: ['/admin/check-payments'], description: 'Which services, packages and buyers are offered check payment.' },
      { label: 'Checkout Page Message', to: '/checkout-message', description: `The message shown on ${whose} checkout page.` },
      {
        label: 'Forms',
        to: '/required-forms-text',
        orgScoped: true,
        description: `${scope === 'every' ? "Each organization's" : "Your organization's"} forms riders sign and pages the site shows: add them, set them up, and word them.`,
      },
      {
        label: 'Commissions',
        to: '/commissions',
        description: `Shares owed to somebody else on qualifying bookings, and the reports each period produces for ${whose} organization.`,
      },
      {
        label: 'QuickBooks',
        to: '/quickbooks',
        match: ['/quickbooks-connect'],
        description: `Send ${whose} sales to QuickBooks Online as they're paid.`,
      },
    ],
  };
}

export const ADMIN_DASHBOARD: DashboardSection[] = [
  {
    links: [
      { label: 'Home', to: '/admin', end: true, description: 'Your dashboard.' },
      { label: 'Forms QR Codes', to: '/forms-qr-codes', needs: 'riders', description: 'QR codes riders scan to open the required forms.' },
      { label: 'Calendar', to: '/calendar', needs: 'lessons', description: 'Scheduled lessons by month, filtered by coach or customer.' },
      { label: 'Orders', to: '/orders', description: "Every organization's orders: reschedule, manage riders, cancel." },
      {
        label: 'New Invoice',
        to: '/invoices/new',
        needs: 'lessons',
        description: 'Schedule sessions for a customer, from your calendar or new times, and email them an invoice.',
      },
      {
        label: 'Customers',
        to: '/customers',
        description: 'Everyone who has bought, ridden or signed a form, with their history and family links.',
      },
      { label: 'Payments', to: '/payments', description: "Every card payment attempt, with the processor's response." },
      { label: 'Forms Status', to: '/forms-status', needs: 'riders', description: "Every rider's required forms for an order." },
    ],
  },
  {
    title: 'People',
    links: [
      {
        label: 'Organizations & Providers',
        to: '/admin/organizations',
        match: ['/admin/providers'],
        description: "Organizations, provider invites, and each provider's services, locations and hours.",
      },
      { label: 'Users & Roles', to: '/admin/users', description: 'Every account and its role.' },
    ],
  },
  {
    title: 'Catalog',
    links: [
      {
        label: 'Services',
        to: '/admin/lessons',
        description: 'Every service, such as lessons or custom painting, shared by every organization.',
      },
      {
        label: 'Categories',
        to: '/admin/lesson-categories',
        description: 'Service categories and their settings, the categories in each, and which categories each Buy Now link offers.',
      },
      {
        label: 'Provider Types',
        to: '/admin/provider-types',
        description: 'Who provides services, such as coaches and painters, and where their pages live.',
      },
      {
        label: 'Bike Types',
        to: '/admin/bike-types',
        needs: 'lessons',
        description: 'The bikes customers choose between when booking, such as MTB and E-MTB.',
      },
      {
        label: 'Locations',
        to: '/admin/locations',
        needs: 'riders',
        description: 'Trail locations, and the lessons and bike types each one offers.',
      },
    ],
  },
  organizationSection('every'),
  {
    title: 'Settings',
    links: [
      {
        label: 'Menus',
        to: '/admin/menus',
        description: 'The header and footer menus on every page.',
      },
      {
        label: 'Site Settings',
        to: '/admin/site-settings',
        description: "The site's name, who its email comes from, its social links and default timezone.",
      },
      { label: 'Payment Methods', to: '/admin/payment-methods', description: 'Card processors and checks for each organization.' },
      {
        label: 'Restricted Access',
        to: '/admin/lesson-access',
        match: ['/admin/custom-lessons'],
        description: 'Customers who can see and buy each invitation-only service.',
      },
    ],
  },
  {
    title: 'Records',
    links: [
      { label: 'Audit Log', to: '/admin/audit-log', description: 'Logins, purchases, emails and changes.' },
      { label: 'Calendars', to: '/google-connect', needs: 'lessons', description: "Connect coaches' Google Calendars." },
    ],
  },
  { links: [MY_ACCOUNT] },
];

// Coaches: org admin sections are added in dashboardSections.
export const COACH_DASHBOARD: DashboardSection[] = [
  {
    links: [
      { label: 'Home', to: '/provider', end: true, description: 'Your dashboard.' },
      { label: 'Forms QR Codes', to: '/forms-qr-codes', needs: 'riders', description: 'QR codes riders scan to open the required forms.' },
      { label: 'Calendar', to: '/calendar', needs: 'lessons', description: 'Your scheduled lessons by month, or any coach or customer in your organization.' },
      { label: 'Orders', to: '/orders', description: "Your organization's orders: reschedule, manage riders, cancel." },
      {
        label: 'New Invoice',
        to: '/invoices/new',
        needs: 'lessons',
        description: 'Schedule sessions for a customer, from your calendar or new times, and email them an invoice.',
      },
      { label: 'Payments', to: '/payments', description: "Your organization's card payment attempts, with the processor's response." },
      { label: 'Forms Status', to: '/forms-status', needs: 'riders', description: "Every rider's required forms for an order." },
    ],
  },
  {
    title: 'Calendar',
    links: [{ label: 'Connect My Calendar', to: '/google-connect', needs: 'lessons', description: 'Connect your Google Calendar.' }],
  },
  { links: [MY_ACCOUNT] },
];

// Customers (buyers and riders) get a small dashboard: their lessons and
// their account. Signing in still lands them back on the site, not here.
export const CUSTOMER_DASHBOARD: DashboardSection[] = [
  {
    links: [
      { label: 'My Lessons', to: '/calendar', description: 'Lessons you booked or ride in.' },
      MY_ACCOUNT,
      COMMUNICATIONS,
    ],
  },
];

// The dashboard for a role, or null while the role is unknown. Org admin
// coaches also get their organization's settings. With offerings known, links
// that don't apply to what's offered are left out, and sections left empty
// with them; unknown, every link is shown.
export function dashboardSections(
  role: Role | null | undefined,
  isOrgAdmin = false,
  offerings?: DashboardOfferings,
): DashboardSection[] | null {
  const sections =
    role === 'admin'
      ? ADMIN_DASHBOARD
      : role === 'provider'
        ? isOrgAdmin
          ? [COACH_DASHBOARD[0], organizationSection('own'), ...COACH_DASHBOARD.slice(1)]
          : COACH_DASHBOARD
        : role === 'customer'
          ? CUSTOMER_DASHBOARD
          : null;
  if (!sections || !offerings) return sections;
  const applies = (link: DashboardLink) =>
    link.needs === 'lessons'
      ? offerings.lessons
      : link.needs === 'riders'
        ? offerings.lessons || offerings.events
        : true;
  return sections
    .map((section) => ({ ...section, links: section.links.filter(applies) }))
    .filter((section) => section.links.length > 0);
}

// The header's Dashboard link: a staff home, or a customer's lessons.
export function dashboardPathForRole(role: Role): string {
  return role === 'customer' ? '/calendar' : homePathForRole(role);
}

// Where someone lands after signing in when nothing else asked for a page.
export function homePathForRole(role: string | null | undefined): string {
  if (role === 'admin') return '/admin';
  if (role === 'provider') return '/provider';
  return '/';
}

export function isLinkActive(link: DashboardLink, pathname: string): boolean {
  if (link.end) return pathname === link.to;
  const matches = [link.to, ...(link.match ?? [])];
  return matches.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}
