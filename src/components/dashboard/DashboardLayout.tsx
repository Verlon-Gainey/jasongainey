import { useEffect, useId, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../../lib/authContext';
import { dashboardSections, isLinkActive } from '../../lib/dashboardNav';
import { useDashboardOfferings } from '../../lib/dashboardOfferings';
import { LogoutButton } from '../auth/LogoutButton';

// The Admin, Coach and customer dashboards' frame: a sidebar menu for the signed-in
// role beside the page. On phones and tablets the sidebar folds into a
// "Dashboard menu" button above the page. Pages keep their own width, but
// their outer spacing is reset here so they sit neatly beside the sidebar.
// Until the signed-in role is known this renders the page alone.
export default function DashboardLayout() {
  const { role, user, isOrgAdmin, coachId, providerRecords, switchProviderRecord } = useAuth();
  // Lesson-only links (Calendar, Scheduling, Packages…) only when lessons are
  // offered: across the site for an admin, in their organization for a provider.
  const staff = role === 'admin' || role === 'provider';
  const offerings = useDashboardOfferings(staff && user ? `${user.id}:${coachId ?? ''}` : null);
  const [switchError, setSwitchError] = useState<string>();
  const { pathname } = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuId = useId();

  useEffect(() => setMenuOpen(false), [pathname]);

  const sections = dashboardSections(role, isOrgAdmin, offerings);
  if (!sections) return <Outlet />;

  const current = sections.flatMap((s) => s.links).find((link) => isLinkActive(link, pathname));
  const title = role === 'admin' ? 'Admin dashboard' : role === 'provider' ? 'Provider dashboard' : 'My dashboard';

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 lg:py-10 lg:grid lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-10">
      <aside className="mb-6 lg:mb-0">
        <button
          type="button"
          className="lg:hidden flex w-full items-center justify-between gap-3 border border-white/20 rounded px-4 py-3 text-sm"
          aria-expanded={menuOpen}
          aria-controls={menuId}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <span>
            Dashboard menu
            {current && <span className="text-gray-400"> · {current.label}</span>}
          </span>
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
            className={`transition-transform ${menuOpen ? 'rotate-180' : ''}`}
          >
            <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        <div id={menuId} className={`${menuOpen ? 'block' : 'hidden'} lg:block mt-2 lg:mt-0 lg:sticky lg:top-6`}>
          <nav aria-label="Dashboard" className="border border-white/15 rounded py-3">
            <p className="px-4 pb-2 font-display font-extrabold text-brand-gold">{title}</p>
            {providerRecords.length > 1 && (
              <label className="px-4 pb-3 grid gap-1 text-xs text-gray-400">
                <span>Working for</span>
                <select
                  className="border rounded px-2 py-1.5 text-sm text-white bg-transparent"
                  value={providerRecords.find((r) => r.is_current)?.provider_id ?? ''}
                  onChange={(e) => {
                    setSwitchError(undefined);
                    switchProviderRecord(e.target.value).catch((err: Error) => setSwitchError(err.message));
                  }}
                >
                  {providerRecords.map((r) => (
                    <option key={r.provider_id} value={r.provider_id} className="text-black">
                      {r.organization_name ?? 'No organization'}
                    </option>
                  ))}
                </select>
                {switchError && <span className="text-red-400" role="alert">{switchError}</span>}
              </label>
            )}
            {sections.map((section, i) => (
              <div key={section.title ?? i} className={i > 0 ? 'mt-2 pt-2 border-t border-white/10' : ''}>
                {section.title && (
                  <p className="px-4 py-1 text-xs uppercase tracking-wide text-gray-400">{section.title}</p>
                )}
                <ul>
                  {section.links.map((link) => {
                    const active = isLinkActive(link, pathname);
                    return (
                      <li key={link.to}>
                        <Link
                          to={link.to}
                          aria-current={active ? 'page' : undefined}
                          className={`block px-4 py-1.5 text-sm border-l-2 transition-colors ${
                            active
                              ? 'border-brand-gold bg-white/5 text-brand-gold'
                              : 'border-transparent text-gray-200 hover:text-brand-gold'
                          }`}
                        >
                          {link.label}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>
          <div className="mt-3 grid gap-2">
            {user?.email && <p className="text-xs text-gray-400 truncate px-1">Signed in as {user.email}</p>}
            <LogoutButton />
          </div>
        </div>
      </aside>

      <div className="min-w-0 [&>*]:mx-0 [&>*]:px-0 [&>*]:py-0">
        <Outlet />
      </div>
    </div>
  );
}
