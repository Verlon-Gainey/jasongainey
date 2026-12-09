import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../lib/authContext';
import { isNavGroup, type NavItem } from '../lib/navItems';
import { dashboardPathForRole } from '../lib/dashboardNav';
import { isMenuGroup, useSiteMenu } from '../lib/sitePages';

interface NavLinkItem {
  label: string;
  to: string;
}

type MenuEntry = NavLinkItem | { label: string; items: NavItem[] };

const ITEM_CLASS =
  'flex w-full items-center justify-center gap-2 px-5 py-2.5 font-hero text-lg transition-colors';
// Matches the live menu: the expanded group and the current page's link get
// a gray band with white text; everything else is gold on black.
const HIGHLIGHT_CLASS = 'bg-brand-gray text-white';
const DEFAULT_CLASS = 'text-brand-gold hover:bg-white/5';

/**
 * Tablet/mobile menu (below 1025px), matching the live site's Elementor
 * hamburger: a toggle in the header bar opens a full-width black panel
 * directly under it, with centered gold Cardo items in the live order
 * (Book Now first), and dropdown groups expanding in place. Closes on
 * navigation, Escape (returning focus to the toggle), or a click outside.
 *
 * Positioned against the <header> (which is `relative`), so it must be
 * rendered inside it.
 */
export default function MobileNav() {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  // A group inside an expanded entry: a coach in the Forms menu.
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const location = useLocation();
  const { user, role, loading } = useAuth();
  const containerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const currentUrl = location.pathname + location.search;

  function close() {
    setOpen(false);
    setExpanded(null);
    setExpandedGroup(null);
  }

  useEffect(close, [currentUrl]);

  useEffect(() => {
    if (!open) return;
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        close();
        toggleRef.current?.focus();
      }
    }
    function handlePointerDown(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) close();
    }
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handlePointerDown);
    };
  }, [open]);

  // Same role-aware account entry as the desktop header's AccountNavLink.
  const accountEntries: MenuEntry[] =
    loading || (user && !role)
      ? []
      : !user
        ? [{ label: 'Sign In', to: '/login' }]
        : [{ label: 'Dashboard', to: dashboardPathForRole(role!) }];

  // The site's header menu (Menus page), filled buttons such as Book Now
  // first, then the account entry.
  const headerMenu = useSiteMenu('header') ?? [];
  const entries: MenuEntry[] = [
    ...headerMenu.filter((e) => !isMenuGroup(e) && e.style === 'button'),
    ...headerMenu.filter((e) => isMenuGroup(e) || e.style !== 'button'),
    ...accountEntries,
  ];

  // Second level: a coach's forms, on a lighter band under the coach so the
  // cascade reads at a glance.
  function renderItem(item: NavItem) {
    if (!isNavGroup(item)) return renderLink(item);
    const isExpanded = expandedGroup === item.label;
    return (
      <li key={`group:${item.label}`}>
        <button
          type="button"
          aria-expanded={isExpanded}
          onClick={() => setExpandedGroup(isExpanded ? null : item.label)}
          className={`${ITEM_CLASS} ${isExpanded ? 'text-white' : DEFAULT_CLASS}`}
        >
          {item.label}
          <ChevronIcon className={`text-brand-gold transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
        </button>
        {isExpanded && <ul className="bg-white/5">{item.items.map(renderLink)}</ul>}
      </li>
    );
  }

  function renderLink(item: NavLinkItem) {
    const current = item.to === currentUrl;
    return (
      <li key={item.to}>
        <Link
          to={item.to}
          onClick={close}
          aria-current={current ? 'page' : undefined}
          className={`${ITEM_CLASS} ${current ? HIGHLIGHT_CLASS : DEFAULT_CLASS}`}
        >
          {item.label}
        </Link>
      </li>
    );
  }

  return (
    <div ref={containerRef} className="lg:hidden">
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={open ? 'Close menu' : 'Open menu'}
        onClick={() => (open ? close() : setOpen(true))}
        className="flex h-10 w-10 items-center justify-center text-white hover:text-brand-gold transition-colors"
      >
        {open ? <CloseIcon /> : <MenuIcon />}
      </button>

      <nav id={panelId} aria-label="Main" hidden={!open} className="absolute left-0 right-0 top-full bg-brand-black">
        <ul>
          {entries.map((entry) => {
            if (!('items' in entry)) return renderLink(entry);
            const isExpanded = expanded === entry.label;
            return (
              <li key={entry.label}>
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => {
                    setExpanded(isExpanded ? null : entry.label);
                    setExpandedGroup(null);
                  }}
                  className={`${ITEM_CLASS} ${isExpanded ? HIGHLIGHT_CLASS : DEFAULT_CLASS}`}
                >
                  {entry.label}
                  <ChevronIcon className={`text-brand-gold transition-transform ${isExpanded ? 'rotate-180' : ''}`} />
                </button>
                {isExpanded && <ul>{entry.items.map(renderItem)}</ul>}
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}

function MenuIcon() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

function ChevronIcon({ className }: { className?: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
