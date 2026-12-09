import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import PolicyPage from '../components/PolicyPage';
import PageDocument from '../components/PageDocument';
import { fetchCurrentFormTexts, type CurrentFormText } from '../lib/formText';
import { resolveFormsOrganization } from '../lib/formsOrganization';

// A website page: a form with placement 'page' (migration configurable_forms),
// such as the Terms and Conditions, served at /<its slug>. Whose page it is
// follows the forms pages: ?org= when a link names the organization (checkout
// links to the seller's), otherwise the organization whose site this is.
export default function DocumentPage() {
  const { slug = '' } = useParams();
  const [params] = useSearchParams();
  const requestedOrg = params.get('org');
  const [page, setPage] = useState<CurrentFormText | null>();

  useEffect(() => {
    let active = true;
    setPage(undefined);
    resolveFormsOrganization(requestedOrg)
      .then((organization) => (organization ? fetchCurrentFormTexts(organization.id, 'page') : []))
      .then((pages) => {
        if (active) setPage(pages.find((p) => p.slug === slug) ?? null);
      });
    return () => {
      active = false;
    };
  }, [slug, requestedOrg]);

  if (page === undefined) return <p className="max-w-3xl mx-auto px-6 py-16 text-sm text-gray-400">Loading…</p>;
  if (page === null) {
    return (
      <div className="max-w-3xl mx-auto px-6 py-16">
        <h1 className="text-2xl font-semibold mb-2">Page not found</h1>
        <p className="text-sm text-gray-400">There's no page at this address.</p>
      </div>
    );
  }

  // Shown when no website page is at this address; a page built on the
  // Pages screen (a banner and a Document section) gives it a banner.
  return (
    <PolicyPage bannerTitle={page.form_name} title={page.title} subtitle={page.subtitle}>
      <PageDocument text={page} linkSearch={requestedOrg ? `?org=${encodeURIComponent(requestedOrg)}` : ''} />
    </PolicyPage>
  );
}
