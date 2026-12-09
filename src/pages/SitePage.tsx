import { useEffect, useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import Section from '../components/sections/Section';
import { FramedContext } from '../components/sections/framed';
import { useSiteSettings } from '../lib/siteSettings';
import { fetchCoachPage, fetchSitePage, type SitePageData } from '../lib/sitePages';

// A website page built from sections (migration site_pages): the home page at
// /, any other at /<slug> — or at an address the app gives it (slug, e.g.
// /about), or a provider's page at /<type segment>/<slug> (provider), with a
// canonical link to their first type's address. When there is no
// published page there, what was there before is shown instead (fallback):
// the built-in page, or an organization's document such as its Terms.
export default function SitePage({ fallback, slug: fixedSlug, provider }: { fallback: ReactNode; slug?: string; provider?: boolean }) {
  const params = useParams();
  const slug = fixedSlug ?? params.slug ?? null;
  const [page, setPage] = useState<(SitePageData & { canonical_path?: string }) | null>();
  const site = useSiteSettings();

  useEffect(() => {
    let active = true;
    setPage(undefined);
    (provider ? fetchCoachPage(params.segment ?? '', params.slug ?? '') : fetchSitePage(slug)).then((found) => {
      if (active) setPage(found);
    });
    return () => {
      active = false;
    };
  }, [slug, provider, params.segment, params.slug]);

  useEffect(() => {
    if (page?.title) document.title = page.title;
  }, [page?.title]);

  // One address for search engines when a provider answers at several.
  useEffect(() => {
    if (!page?.canonical_path) return;
    const link = document.createElement('link');
    link.rel = 'canonical';
    link.href = new URL(page.canonical_path, window.location.origin).href;
    document.head.appendChild(link);
    return () => link.remove();
  }, [page?.canonical_path]);

  if (page === undefined) return null;
  if (page === null) return <>{fallback}</>;

  // The layout leaves room under the header's logo on desktop; a page that
  // opens on a hero, a banner or its card lets the logo sit over that instead.
  const heroFirst = ['hero', 'video_hero', 'banner'].includes(page.sections[0]?.layout ?? '') || !!page.framed;
  const room = heroFirst && site?.header_logo_path ? 'lg:-mt-[196px]' : '';

  const sections = page.sections.map((section) => (
    <Section key={section.id} section={section} organizationId={page.organization_id} coachId={page.provider_id} />
  ));
  return (
    <div className={room}>
      {page.framed ? (
        // The Crafts pages' look: the whole page in one gold-bordered card,
        // whose top-left corner the header's badge overlays on desktop.
        <div className="px-[15px] py-3">
          <div className="border-2 border-brand-gold rounded-2xl p-6 md:p-12 lg:pt-16">
            <FramedContext.Provider value={true}>{sections}</FramedContext.Provider>
          </div>
        </div>
      ) : (
        sections
      )}
    </div>
  );
}
