import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { isNavGroup, type NavItem } from '../lib/navItems';

interface Props {
  label: string;
  items: NavItem[];
  triggerClassName?: string;
}

const LINK_CLASS = 'block px-4 py-2 text-sm text-white hover:text-brand-gold hover:bg-white/5';

/**
 * Click-to-open dropdown (not hover-only) — works uniformly on desktop and
 * touch devices without separate handling. Closes on outside click, Escape,
 * or when an item inside is clicked (i.e. on navigation).
 *
 * A group (e.g. a coach in the Forms menu) cascades by expanding in place
 * under its label, one at a time, rather than flying out sideways: the
 * header's menus sit near the right edge, and in place works the same on a
 * touch screen.
 */
export default function NavDropdown({ label, items, triggerClassName }: Props) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  function close() {
    setOpen(false);
    setExpanded(null);
  }

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        close();
      }
    }
    function handleEscape(e: KeyboardEvent) {
      if (e.key === 'Escape') close();
    }
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, []);

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        className={triggerClassName ?? 'flex items-center gap-1 hover:text-brand-gold transition-colors'}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => (open ? close() : setOpen(true))}
      >
        {label}
        <ChevronDownIcon className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute left-0 top-full mt-2 min-w-[180px] bg-brand-black border border-brand-gold/40 rounded shadow-lg py-2 z-50"
        >
          {items.map((item) =>
            isNavGroup(item) ? (
              <div key={`group:${item.label}`}>
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="true"
                  aria-expanded={expanded === item.label}
                  className={`flex w-full items-center justify-between gap-3 px-4 py-2 text-sm text-left hover:text-brand-gold hover:bg-white/5 ${
                    expanded === item.label ? 'text-brand-gold' : 'text-white'
                  }`}
                  onClick={() => setExpanded(expanded === item.label ? null : item.label)}
                >
                  {item.label}
                  <ChevronDownIcon className={expanded === item.label ? 'rotate-180 transition-transform' : 'transition-transform'} />
                </button>
                {expanded === item.label && (
                  <div role="menu" aria-label={item.label} className="border-l border-brand-gold/40 ml-4">
                    {item.items.map((sub) => (
                      <Link key={sub.to} to={sub.to} role="menuitem" className={LINK_CLASS} onClick={close}>
                        {sub.label}
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <Link key={item.to} to={item.to} role="menuitem" className={LINK_CLASS} onClick={close}>
                {item.label}
              </Link>
            ),
          )}
        </div>
      )}
    </div>
  );
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" className={className}>
      <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
