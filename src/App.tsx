import { useEffect, useLayoutEffect, useRef } from 'react';
import { BrowserRouter, Routes, Route, Link, Navigate, Outlet, useLocation, useNavigationType, useParams } from 'react-router-dom';

import RequiredForms from './pages/RequiredForms';
import BookingFlow from './pages/Booking/BookingFlow';
import Cart from './pages/Cart';
import Checkout from './pages/Checkout';
import Confirmation from './pages/Confirmation';
import InvoicePay from './pages/InvoicePay';
import ManageRiders from './pages/ManageRiders';
import Events from './pages/Events';
import EventDetail from './pages/EventDetail';
import GoogleConnect from './pages/GoogleConnect';
import QuickBooks from './pages/QuickBooks';
import QuickBooksConnect from './pages/QuickBooksConnect';
import AdminSettings from './pages/AdminSettings';
import AdminCheckPayments from './pages/AdminCheckPayments';
import AdminAuditLog from './pages/AdminAuditLog';
import AdminCustomAccess from './pages/AdminCustomAccess';
import AdminPaymentMethods from './pages/AdminPaymentMethods';
import AdminUsers from './pages/AdminUsers';
import AdminOrganizations from './pages/AdminOrganizations';
import AdminCoach from './pages/AdminCoach';
import AdminLocations from './pages/AdminLocations';
import AdminLessons from './pages/AdminLessons';
import AdminLessonCategories from './pages/AdminLessonCategories';
import AdminBikeTypes from './pages/AdminBikeTypes';
import AdminProviderTypes from './pages/AdminProviderTypes';
import AdminOrders from './pages/AdminOrders';
import NewInvoice from './pages/NewInvoice';
import AdminCustomers from './pages/AdminCustomers';
import AdminPayments from './pages/AdminPayments';
import CheckoutMessage from './pages/CheckoutMessage';
import DocumentPage from './pages/DocumentPage';
import SitePage from './pages/SitePage';
import NotFound from './pages/NotFound';
import SitePagesAdmin from './pages/SitePagesAdmin';
import SitePageEditor from './pages/SitePageEditor';
import SiteMenusAdmin from './pages/SiteMenusAdmin';
import SiteSetup from './pages/SiteSetup';
import { isMenuGroup, mediaUrl, useSiteMenu } from './lib/sitePages';
import OrganizationProfile from './pages/OrganizationProfile';
import AdminSiteSettings from './pages/AdminSiteSettings';
import RequiredFormsText from './pages/RequiredFormsText';
import Commissions from './pages/Commissions';
import CommissionReport from './pages/CommissionReport';
import LessonPricing from './pages/LessonPricing';
import Packages from './pages/Packages';
import Coupons from './pages/Coupons';
import Fees from './pages/Fees';
import FormsStatus from './pages/FormsStatus';
import FormsQrCodes from './pages/FormsQrCodes';
import Login from './pages/Login';
import SignUp from './pages/SignUp';
import SignUpSuccess from './pages/SignUpSuccess';
import ForgotPassword from './pages/ForgotPassword';
import UpdatePassword from './pages/UpdatePassword';
import AuthCallback from './pages/AuthCallback';
import Account from './pages/Account';
import DashboardHome from './pages/DashboardHome';
import LessonCalendar from './pages/LessonCalendar';
import DashboardLayout from './components/dashboard/DashboardLayout';
import SiteFooter from './components/SiteFooter';
import CookieNotice from './components/CookieNotice';
import CommunicationPreferences from './pages/CommunicationPreferences';
import NavDropdown from './components/NavDropdown';
import MobileNav from './components/MobileNav';
import { RequireAuth } from './components/auth/RequireAuth';
import { RequireRole } from './components/auth/RequireRole';
import { RedirectIfAuthenticated } from './components/auth/RedirectIfAuthenticated';
import { AuthProvider, useAuth } from './lib/authContext';
import { dashboardPathForRole } from './lib/dashboardNav';
import { clearCart, isBookingFlowPath } from './lib/bookingCart';
import { useSiteSettings, useSiteTheme } from './lib/siteSettings';

// Role-aware account entry in the header: Sign In when signed out, and a
// Dashboard link once signed in (menus live in the dashboard sidebar): a
// staff home, or a customer's lessons. Uses the same shared session as the
// rest of the site, so however someone signed in, they're recognized here.
function AccountNavLink() {
  const { user, role, loading } = useAuth();
  if (loading) return null;

  if (!user) {
    return (
      <Link to="/login" className="hover:text-brand-gold transition-colors">
        Sign In
      </Link>
    );
  }

  // Signed in, role still loading: show nothing rather than the wrong link.
  if (!role) return null;

  return (
    <Link to={dashboardPathForRole(role)} className="hover:text-brand-gold transition-colors">
      Dashboard
    </Link>
  );
}


// Every navigation to a page — a link, Back/Forward, a redirect to another
// page — starts at the top. BrowserRouter keeps the window's scroll position
// otherwise, so a page opened from a link low on another page loaded
// scrolled down. Replacing the current entry without changing the page
// (e.g. updating the booking flow's URL in place) leaves the scroll alone.
// Lives outside Layout so dashboard pages and popups get it too.
if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';

function ScrollToTop() {
  const { key, pathname } = useLocation();
  const navigationType = useNavigationType();
  const previousPathname = useRef(pathname);

  useLayoutEffect(() => {
    if (navigationType !== 'REPLACE' || previousPathname.current !== pathname) window.scrollTo(0, 0);
    previousPathname.current = pathname;
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}

// Leaving the booking flow (any page outside /booking, /cart, /checkout)
// abandons the in-progress booking — clear it so a later visit can't
// resurrect a stale, half-finished one. Lives in Layout, so the
// required-forms popup window (outside Layout) never clears anything.
function BookingFlowGuard() {
  const { pathname } = useLocation();

  useEffect(() => {
    if (!isBookingFlowPath(pathname)) clearCart();
  }, [pathname]);

  return null;
}


// The header: the logo (or the site's name), the site's header menu
// (migration site_pages, edited on the Menus page) with the account link
// before any filled buttons such as Book Now, and the phone menu.
function Layout() {
  const site = useSiteSettings();
  const headerMenu = useSiteMenu('header') ?? [];
  // A header logo hangs below the bar on desktop (196px), so every screen
  // leaves room under it; a website page opening on a hero or banner lets it
  // sit over that instead (SitePage).
  const hasBadge = !!site?.header_logo_path;

  return (
    <div className="min-h-screen flex flex-col bg-brand-black text-white">
      <BookingFlowGuard />
      {/* On desktop the header is a slim nav bar and the logo hangs below it
          over the top-left of the page (196px, 95px from the left, 96px from
          the top). On tablet and mobile the logo shrinks into the bar. */}
      <header className="relative z-40 border-b border-white/20 lg:border-b-0 px-6 py-3 lg:py-0 lg:h-[66px] flex flex-wrap items-center justify-between lg:justify-end gap-4">
        {/* The header logo is a Site Setting; with none, the site's name. */}
        {mediaUrl(site?.header_logo_path) ? (
          <Link to="/" className="block lg:absolute lg:left-[95px] lg:top-[96px]">
            <img
              src={mediaUrl(site?.header_logo_path)!}
              alt={site?.site_name ?? ''}
              className="w-10 h-10 md:w-[57px] md:h-[57px] lg:w-[196px] lg:h-[196px] object-contain"
            />
          </Link>
        ) : (
          <Link to="/" className="font-display font-extrabold text-lg text-brand-gold lg:absolute lg:left-[95px] lg:top-5">
            {site?.site_name}
          </Link>
        )}
        {/* Desktop nav (1025px+); below that, MobileNav's hamburger menu. */}
        <nav aria-label="Main" className="hidden lg:flex flex-wrap items-center gap-4 text-sm">
          {headerMenu.filter((entry) => isMenuGroup(entry) || entry.style !== 'button').map((entry) =>
            isMenuGroup(entry) ? (
              <NavDropdown key={entry.label} label={entry.label} items={entry.items} />
            ) : (
              <Link key={entry.label} to={entry.to} className="hover:text-brand-gold transition-colors">
                {entry.label}
              </Link>
            ),
          )}
          <AccountNavLink />
          {headerMenu.filter((entry) => !isMenuGroup(entry) && entry.style === 'button').map((entry) => (
            <Link
              key={entry.label}
              to={(entry as { to: string }).to}
              className="px-4 py-2 bg-brand-gold text-brand-black font-display font-extrabold rounded"
            >
              {entry.label}
            </Link>
          ))}
        </nav>
        <MobileNav />
      </header>
      <main className={`flex-1 ${hasBadge ? 'lg:pt-[196px]' : ''}`}>
        <Outlet />
      </main>
      <SiteFooter />
      <CookieNotice />
    </div>
  );
}

export default function App() {
  useSiteTheme();
  return (
    <BrowserRouter>
      <ScrollToTop />
      <AuthProvider>
        <Routes>
          {/* Popup-only route, deliberately OUTSIDE Layout — no header/
              footer. Used by BookingFlow.tsx's "Complete Waiver"/"Complete
              Consent" buttons, which open this in a real popup window; the
              normal /required-forms route (inside Layout, full site
              chrome) stays exactly as it was for regular nav access. */}
          <Route path="required-forms-popup" element={<RequiredForms />} />

          <Route element={<Layout />}>
            {/* Every public page is a website page (migration site_pages):
                the home page, About Us, a coach's page, or any other at
                /<address>, the last route below. */}
            <Route index element={<SitePage fallback={<NotFound home />} />} />
            <Route path="about" element={<SitePage slug="about" fallback={<NotFound />} />} />
            {/* A provider's page: /<their type's segment>/<their slug>, e.g. /coaches/jason. */}
            <Route path=":segment/:slug" element={<SitePage provider fallback={<NotFound />} />} />
            <Route path="required-forms" element={<SitePage slug="required-forms" fallback={<RequiredForms />} />} />
            <Route path="booking/*" element={<BookingFlow />} />
            {/* Services that aren't scheduled: chosen here, then the cart. */}
            <Route path="order" element={<OrderRedirect />} />
            <Route path="cart" element={<Cart />} />
            <Route path="checkout" element={<Checkout />} />
            <Route path="confirmation/:orderId" element={<Confirmation />} />
            <Route path="invoice/:token" element={<InvoicePay />} />
            <Route path="manage-riders" element={<ManageRiders />} />
            <Route path="events" element={<Events />} />
            <Route path="events/:eventId" element={<EventDetail />} />

            {/* Customer auth — redirect away from these if already signed in */}
            <Route element={<RedirectIfAuthenticated />}>
              <Route path="login" element={<Login />} />
              <Route path="sign-up" element={<SignUp />} />
              <Route path="forgot-password" element={<ForgotPassword />} />
            </Route>
            <Route path="sign-up-success" element={<SignUpSuccess />} />
            <Route path="update-password" element={<UpdatePassword />} />
            <Route path="auth/callback" element={<AuthCallback />} />
            <Route path="setup" element={<SiteSetup />} />

            {/* A website page at its own address (migration site_pages), or
                failing that an organization's document there, such as its
                Terms. Every fixed route wins over it; reserved_page_slugs()
                stops a page taking one. */}
            <Route path=":slug" element={<SitePage fallback={<DocumentPage />} />} />

            {/* Any signed-in account. Admins and coaches see it inside their
                dashboard; customers see it on its own. */}
            <Route element={<RequireAuth />}>
              <Route element={<DashboardLayout />}>
                <Route path="account" element={<Account />} />
                {/* Marketing email opt-in (migration communication_preferences) */}
                <Route path="account/communications" element={<CommunicationPreferences />} />
                <Route path="calendar" element={<LessonCalendar />} />
              </Route>
            </Route>

            {/* Admin and Coach dashboards (see lib/dashboardNav.ts). Page
                URLs predate the dashboards and are kept, since calendar
                events, emails and Google's sign-in return link point at them. */}
            <Route element={<RequireRole allow={['provider', 'admin']} />}>
              <Route element={<DashboardLayout />}>
                {/* Coach connects their own calendar; admin can connect any coach's */}
                <Route path="google-connect" element={<GoogleConnect />} />
                {/* Coaches see their organization's orders; admins see every organization's */}
                <Route path="orders" element={<AdminOrders />} />
                <Route path="invoices/new" element={<NewInvoice />} />
                {/* Admin only — a legacy person belongs to no organization, so
                    there is no honest way to scope one to a coach. */}
                <Route path="customers" element={<AdminCustomers />} />
                <Route path="payments" element={<AdminPayments />} />
                <Route path="forms-status" element={<FormsStatus />} />
                <Route path="forms-qr-codes" element={<FormsQrCodes />} />
              </Route>
            </Route>

            {/* Org admins: an organization's own settings — site admins for any
                organization, org admin coaches for their own (the server checks) */}
            <Route element={<RequireRole allow={['provider', 'admin']} orgAdmin />}>
              <Route element={<DashboardLayout />}>
                <Route path="lesson-pricing" element={<LessonPricing />} />
                <Route path="packages" element={<Packages />} />
                {/* Codes customers enter at checkout (migration coupons) */}
                <Route path="coupons" element={<Coupons />} />
                {/* Amounts added on top of the price, such as a card fee (migration fee_rules) */}
                <Route path="fees" element={<Fees />} />
                <Route path="scheduling" element={<AdminSettings />} />
                <Route path="check-payments" element={<AdminCheckPayments />} />
                <Route path="checkout-message" element={<CheckoutMessage />} />
                <Route path="organization-profile" element={<OrganizationProfile />} />
                <Route path="pages" element={<SitePagesAdmin />} />
                <Route path="pages/:pageId" element={<SitePageEditor />} />
                {/* Each organization's forms: settings and wording (configurable_forms) */}
                <Route path="required-forms-text" element={<RequiredFormsText />} />
                {/* Commission plans and their reports (migrations 0044-0046) */}
                <Route path="commissions" element={<Commissions />} />
                <Route path="commissions/:reportId" element={<CommissionReport />} />
                {/* QuickBooks Online: connect, accounts, what's been sent (quickbooks_sync) */}
                <Route path="quickbooks" element={<QuickBooks />} />
                <Route path="quickbooks-connect" element={<QuickBooksConnect />} />
              </Route>
            </Route>
            <Route path="admin/settings" element={<Navigate to="/scheduling" replace />} />
            <Route path="admin/check-payments" element={<Navigate to="/check-payments" replace />} />
            {/* Coaches became providers: the old dashboard addresses still land. */}
            <Route path="coach" element={<Navigate to="/provider" replace />} />
            <Route path="admin/coaches/:providerId" element={<LegacyProviderRedirect />} />

            <Route element={<RequireRole allow={['provider']} />}>
              <Route element={<DashboardLayout />}>
                <Route path="provider" element={<DashboardHome />} />
              </Route>
            </Route>

            {/* Site admin only — business-wide settings, people and catalog */}
            <Route element={<RequireRole allow={['admin']} />}>
              <Route element={<DashboardLayout />}>
                <Route path="admin" element={<DashboardHome />} />
                <Route path="admin/organizations" element={<AdminOrganizations />} />
                <Route path="admin/providers/:coachId" element={<AdminCoach />} />
                <Route path="admin/users" element={<AdminUsers />} />
                <Route path="admin/lessons" element={<AdminLessons />} />
                <Route path="admin/locations" element={<AdminLocations />} />
                <Route path="admin/bike-types" element={<AdminBikeTypes />} />
                <Route path="admin/provider-types" element={<AdminProviderTypes />} />
                <Route path="admin/payment-methods" element={<AdminPaymentMethods />} />
                <Route path="admin/site-settings" element={<AdminSiteSettings />} />
                <Route path="admin/menus" element={<SiteMenusAdmin />} />
                <Route path="admin/audit-log" element={<AdminAuditLog />} />
                <Route path="admin/lesson-categories" element={<AdminLessonCategories />} />
                <Route path="admin/lesson-access" element={<AdminCustomAccess />} />
                {/* Older link to the same page, from when only Custom was restricted */}
                <Route path="admin/custom-lessons" element={<AdminCustomAccess />} />
              </Route>
            </Route>
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}

// /order, from before a service that isn't scheduled was bought through Buy
// Now like any other: the same ?service=, ?provider= and ?organization=.
function OrderRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/booking${search}`} replace />;
}

// /admin/coaches/:id from before coaches became providers.
function LegacyProviderRedirect() {
  const { providerId } = useParams();
  return <Navigate to={`/admin/providers/${providerId}`} replace />;
}
