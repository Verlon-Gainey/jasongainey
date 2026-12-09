import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass } from '../lib/adminApi';

export interface PagesListData {
  can_edit_site: boolean;
  own_organization_id: string | null;
  pages: {
    id: string;
    slug: string;
    title: string;
    organization_id: string | null;
    provider_id: string | null;
    /** A provider's page: the one for this of their types. */
    provider_type_id: string | null;
    is_home: boolean;
    // The page its organization's Organizations menu entry opens.
    is_organization_home: boolean;
    status: 'draft' | 'published';
    updated_at: string;
    editable: boolean;
  }[];
  section_templates: { key: string; name: string; kind: string; layout: string; description: string | null; built_in: boolean }[];
  page_templates: { key: string; name: string; description: string | null; sections: string[] }[];
  booking_pages: { key: string; label: string }[];
  documents: { slug: string; name: string }[];
  organizations: { id: string; name: string }[];
  /** Providers, with the types they hold: one page each. */
  coaches: { id: string; name: string; person_id: string; organization_id: string; type_ids: string[] }[];
  provider_types: { id: string; name: string; page_template_key: string }[];
}

// Each type a provider holds that their person has no page for yet (one
// page per person per type, across their records).
function missingProviderPages(data: PagesListData) {
  const personOf = new Map(data.coaches.map((c) => [c.id, c.person_id]));
  const has = (personId: string, typeId: string) =>
    data.pages.some((p) => p.provider_type_id === typeId && p.provider_id && personOf.get(p.provider_id) === personId);
  const seen = new Set<string>();
  return data.coaches.flatMap((coach) =>
    data.provider_types
      .filter((type) => coach.type_ids.includes(type.id) && !has(coach.person_id, type.id))
      .filter((type) => !seen.has(`${coach.person_id}:${type.id}`) && !!seen.add(`${coach.person_id}:${type.id}`))
      .map((type) => ({ coach, type })),
  );
}

const slugOf = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

// Pages (migration site_pages): the website's pages. Site admins see and add
// every page; an org admin their own organization's, such as its providers'
// pages, one for each type a provider holds. Everything goes through manage-pages.
export default function SitePagesAdmin() {
  const [data, setData] = useState<PagesListData>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    callAdmin<PagesListData>('manage-pages', { action: 'list' })
      .then(setData)
      .catch((e) => setError((e as Error).message));
  }, []);

  const mine = data?.pages.filter((p) => p.editable) ?? [];
  const ownerName = (page: PagesListData['pages'][number]) => {
    if (page.provider_id) {
      const type = data?.provider_types.find((t) => t.id === page.provider_type_id)?.name ?? 'Provider';
      return `${type}: ${data?.coaches.find((c) => c.id === page.provider_id)?.name ?? '—'}`;
    }
    if (page.organization_id) return data?.organizations.find((o) => o.id === page.organization_id)?.name ?? 'An organization';
    return 'The site';
  };

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Pages</h1>
      <p className="text-sm text-gray-400 mb-6">
        The website's pages, built from sections. A page shows on the site once it's published, and every published page
        needs a navigation section with at least one button, so no page is a dead end.
        {data?.can_edit_site && (
          <>
            {' '}
            The header and footer menus are on the{' '}
            <Link to="/admin/menus" className="text-brand-gold hover:underline">
              Menus
            </Link>{' '}
            page.
          </>
        )}
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the pages: {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}

      {data && (
        <>
          {data.can_edit_site && data.pages.length === 0 && (
            <p className="text-sm border border-brand-gold/60 rounded px-4 py-3 mb-6">
              There are no pages yet, so the site shows its built-in ones.{' '}
              <Link to="/setup" className="text-brand-gold hover:underline">
                Make the starting pages
              </Link>{' '}
              — Home, About Us, Required Forms, Buy Now, the policies and a page per provider — or build your own below.
            </p>
          )}
          <ul className="divide-y divide-white/10 border border-white/15 rounded mb-8">
            {mine.length === 0 && <li className="px-4 py-3 text-sm text-gray-400">No pages yet.</li>}
            {mine.map((page) => (
              <li key={page.id} className="px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                <Link to={`/pages/${page.id}`} className="font-medium text-brand-gold hover:underline">
                  {page.title}
                </Link>
                <span className="text-gray-400">{page.is_home ? '/' : `/${page.slug}`}</span>
                {page.is_home && <span className="rounded px-2 py-0.5 text-xs bg-brand-gold text-brand-black">Home</span>}
                {page.is_organization_home && (
                  <span className="rounded px-2 py-0.5 text-xs bg-brand-gold text-brand-black">Organization page</span>
                )}
                <span
                  className={`rounded px-2 py-0.5 text-xs ${page.status === 'published' ? 'bg-green-700/80 text-white' : 'bg-white/10'}`}
                >
                  {page.status === 'published' ? 'Published' : 'Draft'}
                </span>
                <span className="text-gray-500 text-xs ml-auto">{ownerName(page)}</span>
              </li>
            ))}
          </ul>
          <NewPage data={data} />
        </>
      )}
    </div>
  );
}

function NewPage({ data }: { data: PagesListData }) {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [template, setTemplate] = useState(data.page_templates[0]?.key ?? '');
  // Whose: the site (site admins), an organization, or one of its providers
  // as one of their types (provider:<record>:<type>).
  const [owner, setOwner] = useState(data.can_edit_site ? 'site' : `org:${data.own_organization_id}`);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function create(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(undefined);
    const [kind, id, typeId] = owner.split(':');
    try {
      const { page } = await callAdmin<{ page: { id: string } }>('manage-pages', {
        action: 'create',
        title,
        slug,
        page_template_key: template || null,
        organization_id: kind === 'org' ? id : null,
        provider_id: kind === 'provider' ? id : null,
        provider_type_id: kind === 'provider' ? typeId : null,
      });
      navigate(`/pages/${page.id}`);
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  const chosen = data.page_templates.find((t) => t.key === template);
  const sectionName = (key: string) => data.section_templates.find((s) => s.key === key)?.name ?? key;

  return (
    <form onSubmit={create} className="border border-white/15 rounded p-4 grid gap-3" aria-label="New page">
      <h2 className="font-medium">New page</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          <span>Title</span>
          <input
            className={inputClass}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              if (!slugTouched) setSlug(slugOf(e.target.value));
            }}
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Address</span>
          <input
            className={inputClass}
            value={slug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value);
            }}
          />
          <span className="text-xs text-gray-400">/{slug || 'address'}</span>
        </label>
      </div>
      <label className="grid gap-1 text-sm">
        <span>Start from</span>
        <select className={inputClass} value={template} onChange={(e) => setTemplate(e.target.value)}>
          <option value="">A blank page</option>
          {data.page_templates.map((t) => (
            <option key={t.key} value={t.key}>
              {t.name}
            </option>
          ))}
        </select>
        {chosen && (
          <span className="text-xs text-gray-400">
            {chosen.description ? `${chosen.description} ` : ''}Sections: {chosen.sections.map(sectionName).join(', ') || 'none'}.
          </span>
        )}
      </label>
      <label className="grid gap-1 text-sm">
        <span>Whose page</span>
        <select className={inputClass} value={owner} onChange={(e) => setOwner(e.target.value)}>
          {data.can_edit_site && <option value="site">The site's</option>}
          {data.organizations.map((o) => (
            <option key={o.id} value={`org:${o.id}`}>
              {o.name}'s
            </option>
          ))}
          {missingProviderPages(data).map(({ coach, type }) => (
            <option key={`${coach.id}:${type.id}`} value={`provider:${coach.id}:${type.id}`}>
              {coach.name}'s {type.name.toLowerCase()} page
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <div>
        <Button type="submit" isDisabled={saving || !title.trim() || !slug.trim()}>
          {saving ? 'Creating…' : 'Create page'}
        </Button>
      </div>
    </form>
  );
}
