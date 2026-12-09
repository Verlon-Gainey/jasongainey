import { Link } from 'react-router-dom';
import NavDropdown from './NavDropdown';
import { useSiteOrganization, useSiteSettings } from '../lib/siteSettings';
import { SOCIAL_PLATFORMS } from '../lib/socialLinks';
import { isMenuGroup, mediaUrl, useSiteMenu, useSiteMenuItems } from '../lib/sitePages';

// The WordPress source duplicates this entire block on every single page.
// Centralized here instead — one footer, rendered once by the Layout in
// App.tsx. Structure confirmed against a full screenshot: gold "Supported
// By" band with the partners' logo images, a 3-column black section
// (logo+socials / description / email+address with icon badges), a full
// nav bar repeated at the very bottom, and the photo credit.

export default function SiteFooter() {
  const footerMenu = useSiteMenu('footer');
  const sponsors = useSiteMenuItems('sponsors');
  // The name, social links, contact address and legal details are the Site
  // Settings and the site organization's profile, not code.
  const site = useSiteSettings();
  const organization = useSiteOrganization();
  const links = site?.social_links ?? [];
  // The legal name heads the address, as a letter would be addressed.
  const addressLines = organization?.mailing_address_lines.length
    ? [organization.legal_name ?? organization.name, ...organization.mailing_address_lines]
    : [];

  return (
    <footer>
      {/* The sponsors band: the 'sponsors' menu's logo links (Menus page),
          under the heading Site Settings gives it. Nothing when it's empty. */}
      {sponsors.length > 0 && (
        <div className="bg-brand-gold px-6 py-10 text-center">
          {site?.sponsors_title && (
            <h3 className="font-display font-extrabold uppercase tracking-widest text-brand-black text-2xl mb-8">
              {site.sponsors_title}
            </h3>
          )}
          <div className="flex flex-wrap justify-center items-center gap-x-12 gap-y-8">
            {sponsors.map((sponsor, i) => (
              <a
                key={i}
                href={sponsor.href ?? '#'}
                target="_blank"
                rel="noreferrer"
                className="hover:opacity-80 transition-opacity"
              >
                {mediaUrl(sponsor.media_path) ? (
                  <img src={mediaUrl(sponsor.media_path)!} alt={sponsor.label} className="h-auto w-auto max-h-28 max-w-[200px]" />
                ) : (
                  <span className="font-display font-extrabold text-brand-black">{sponsor.label}</span>
                )}
              </a>
            ))}
          </div>
        </div>
      )}

      <div className="border-b border-white/20 px-6 py-10">
        <div className="max-w-5xl mx-auto grid grid-cols-1 md:grid-cols-[auto_1fr_auto] gap-8 md:gap-x-12">
          <div>
            {mediaUrl(site?.footer_logo_path) ? (
              <img src={mediaUrl(site?.footer_logo_path)!} alt={site?.site_name ?? ''} className="h-24 w-auto mb-4" />
            ) : (
              <p className="font-display font-extrabold text-xl text-brand-gold mb-4">{site?.site_name}</p>
            )}
            {links.length > 0 && (
              <div className="flex gap-2">
                {links.map((link, i) => (
                  <a
                    key={link.platform}
                    href={link.url}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={SOCIAL_PLATFORMS[link.platform]?.label ?? link.platform}
                    className={
                      i === 0
                        ? 'w-9 h-9 flex items-center justify-center rounded bg-white text-brand-black'
                        : 'w-9 h-9 flex items-center justify-center rounded bg-brand-black border border-white/30 text-white'
                    }
                  >
                    {SOCIAL_PLATFORMS[link.platform]?.icon}
                  </a>
                ))}
              </div>
            )}
          </div>

          <p className="text-sm text-brand-cream-muted whitespace-pre-line">{site?.footer_text}</p>

          <div className="flex flex-col gap-6">
            {organization?.contact_email && (
              <div className="flex items-start gap-3">
                <span className="w-9 h-9 flex-shrink-0 flex items-center justify-center rounded bg-brand-gold text-brand-black">
                  <EmailIcon />
                </span>
                <div>
                  <p className="text-xs uppercase text-brand-gray mb-0.5">Email</p>
                  <a href={`mailto:${organization.contact_email}`} className="text-sm hover:text-brand-gold">
                    {organization.contact_email}
                  </a>
                </div>
              </div>
            )}
            {addressLines.length > 0 && (
              <div className="flex items-start gap-3">
                <span className="w-9 h-9 flex-shrink-0 flex items-center justify-center rounded bg-brand-gold text-brand-black">
                  <PinIcon />
                </span>
                <div>
                  <p className="text-xs uppercase text-brand-gray mb-0.5">Address</p>
                  <a
                    href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(organization!.mailing_address_lines.join(', '))}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm hover:text-brand-gold"
                  >
                    {addressLines.map((line, i) => (
                      <span key={i}>
                        {i > 0 && <br />}
                        {line}
                      </span>
                    ))}
                  </a>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* The site's footer menu (Menus page). */}
      <nav className="px-6 py-6 flex flex-wrap justify-center items-center gap-6 text-sm">
        {footerMenu?.map((entry) =>
          isMenuGroup(entry) ? (
            <NavDropdown
              key={entry.label}
              label={entry.label}
              items={entry.items}
              triggerClassName="flex items-center gap-1 text-brand-gold hover:text-white"
            />
          ) : (
            <Link key={entry.label} to={entry.to} className="text-brand-gold hover:text-white">
              {entry.label}
            </Link>
          ),
        )}
      </nav>

      <p className="text-center text-xs text-brand-gray pb-6">
        {site?.credit_line && (
          <>
            {site.credit_line}
            <br />
          </>
        )}
        © {new Date().getFullYear()} {site?.site_name} · All Rights Reserved
        {/* The trademark notice (Site Settings): nothing when it's empty. */}
        {site?.trademark_notice && (
          <>
            <br />
            <span className="inline-block max-w-3xl mt-2 px-6 whitespace-pre-line">{site.trademark_notice}</span>
          </>
        )}
      </p>
    </footer>
  );
}

function EmailIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <rect x="3" y="5" width="18" height="14" rx="2" stroke="currentColor" strokeWidth="1.8" />
      <path d="M3 7l9 6 9-6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
function PinIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path
        d="M12 22s7-7.4 7-12.5A7 7 0 105 9.5C5 14.6 12 22 12 22z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="9.5" r="2.3" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  );
}
