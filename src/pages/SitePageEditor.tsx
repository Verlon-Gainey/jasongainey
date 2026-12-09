import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '../components/ui/button';
import Section from '../components/sections/Section';
import { ItemsEditor, MediaField } from '../components/pageEditor/editorParts';
import { previewHref, smallButton, type EditorItem } from '../lib/pageEditor';
import { callAdmin, inputClass } from '../lib/adminApi';
import type { MenuItemData, SectionData, SectionKind } from '../lib/sitePages';
import type { PagesListData } from './SitePagesAdmin';
import { useProviderTypes } from '../lib/coaches';

interface DraftSection {
  key: number;
  section_template_key: string;
  title: string;
  body: string;
  media_path: string | null;
  media_alt: string | null;
  settings: Record<string, string>;
  items: EditorItem[];
}

// The page's own fields the editor changes.
interface Details {
  title: string;
  slug: string;
  description: string;
  framed: boolean;
  summary_media_path: string | null;
  summary_text: string;
}

const EMPTY_DETAILS: Details = { title: '', slug: '', description: '', framed: false, summary_media_path: null, summary_text: '' };

interface PageDetails {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  framed: boolean;
  summary_media_path: string | null;
  summary_text: string | null;
  organization_id: string | null;
  provider_id: string | null;
  is_home: boolean;
  is_organization_home: boolean;
  status: 'draft' | 'published';
}

let nextKey = 0;

// The page editor (manage-pages): a page's details and its sections in order.
// Saving replaces the page's sections with these; the preview draws them with
// the site's own section components, so it shows what the page will look like.
export default function SitePageEditor() {
  const { pageId = '' } = useParams();
  const navigate = useNavigate();
  const [choices, setChoices] = useState<PagesListData>();
  const [page, setPage] = useState<PageDetails>();
  const [details, setDetails] = useState<Details>(EMPTY_DETAILS);
  const [sections, setSections] = useState<DraftSection[]>([]);
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState('');
  const [preview, setPreview] = useState(false);

  async function load() {
    try {
      const [list, got] = await Promise.all([
        callAdmin<PagesListData>('manage-pages', { action: 'list' }),
        callAdmin<{ page: PageDetails; sections: (Omit<DraftSection, 'key' | 'title' | 'body'> & { title: string | null; body: string | null })[] }>(
          'manage-pages',
          { action: 'get', page_id: pageId },
        ),
      ]);
      setChoices(list);
      setPage(got.page);
      const nextDetails: Details = {
        title: got.page.title,
        slug: got.page.slug,
        description: got.page.description ?? '',
        framed: got.page.framed,
        summary_media_path: got.page.summary_media_path,
        summary_text: got.page.summary_text ?? '',
      };
      const nextSections = got.sections.map((s) => ({
        key: nextKey++,
        section_template_key: s.section_template_key,
        title: s.title ?? '',
        body: s.body ?? '',
        media_path: s.media_path,
        media_alt: s.media_alt,
        settings: s.settings ?? {},
        items: s.items ?? [],
      }));
      setDetails(nextDetails);
      setSections(nextSections);
      setSaved(snapshot(nextDetails, nextSections));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    load();
  }, [pageId]);

  const templateOf = (key: string) => choices?.section_templates.find((t) => t.key === key);
  const changed = !!page && snapshot(details, sections) !== saved;

  const setSection = (i: number, patch: Partial<DraftSection>) => {
    setStatus(undefined);
    setSections(sections.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  };
  const move = (i: number, by: number) => {
    const next = [...sections];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    setSections(next);
  };

  async function run(label: string, action: () => Promise<unknown>, done?: string) {
    setBusy(true);
    setStatus(undefined);
    try {
      await action();
      if (done) setStatus({ ok: true, text: done });
      return true;
    } catch (e) {
      setStatus({ ok: false, text: `${label}: ${(e as Error).message}` });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const save = () =>
    run(
      "Couldn't save",
      async () => {
        await callAdmin('manage-pages', {
          action: 'save',
          page_id: pageId,
          page: {
            ...details,
            sections: sections.map(withoutKey),
          },
        });
        await load();
      },
      'Saved.',
    );

  const setPageStatus = (next: 'draft' | 'published') =>
    run(
      next === 'published' ? "Couldn't publish" : "Couldn't unpublish",
      async () => {
        if (changed) await callAdmin('manage-pages', { action: 'save', page_id: pageId, page: { ...details, sections: sections.map(withoutKey) } });
        await callAdmin('manage-pages', { action: 'set_status', page_id: pageId, status: next });
        await load();
      },
      next === 'published' ? 'Published.' : 'Unpublished: only the editor shows it now.',
    );

  const previewSections: SectionData[] = useMemo(
    () =>
      sections.map((s) => {
        const template = choices?.section_templates.find((t) => t.key === s.section_template_key);
        const toItem = (item: EditorItem): MenuItemData => ({
          label: item.label || '(no label)',
          target: item.target as MenuItemData['target'],
          style: item.style ?? 'link',
          media_path: item.media_path ?? null,
          href: previewHref(item, choices?.pages ?? []),
          booking_page: item.booking_page_key ?? null,
          provider_type_id: item.provider_type_id ?? null,
          items: item.items?.map(toItem) ?? null,
        });
        return {
          id: String(s.key),
          kind: (template?.kind ?? 'content') as SectionKind,
          layout: template?.layout ?? 'text',
          title: s.title || null,
          body: s.body || null,
          media_path: s.media_path,
          media_alt: s.media_alt,
          settings: s.settings,
          items: s.items.map(toItem),
        };
      }),
    [sections, choices],
  );

  if (error) {
    return (
      <div className="max-w-4xl mx-auto px-6 py-16">
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the page: {error}
        </p>
      </div>
    );
  }
  if (!page || !choices) return <p className="max-w-4xl mx-auto px-6 py-16 text-sm text-gray-400">Loading…</p>;

  // A page an organization owns, other than a provider's, can be the page its
  // Organizations menu entry opens (migration organization_landing_pages).
  const organizationName = choices.organizations.find((o) => o.id === page.organization_id)?.name ?? 'The organization';
  const canBeOrganizationPage = !!page.organization_id && !page.provider_id;

  const hasNavigation = sections.some((s) => templateOf(s.section_template_key)?.kind === 'navigation' && s.items.length > 0);

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <p className="text-sm mb-2">
        <Link to="/pages" className="text-brand-gold hover:underline">
          ← Pages
        </Link>
      </p>
      <h1 className="text-xl font-semibold mb-1">{page.title}</h1>
      <p className="text-sm text-gray-400 mb-6">
        {page.status === 'published' ? 'Published' : 'Draft'}
        {page.is_home && ' · the home page'}
        {page.is_organization_home && ` · ${organizationName}'s page in the Organizations menu`}
        {page.status === 'published' && (
          <>
            {' · '}
            <a href={page.is_home ? '/' : `/${page.slug}`} target="_blank" rel="noreferrer" className="text-brand-gold hover:underline">
              View on the site
            </a>
          </>
        )}
      </p>

      <section className="border border-white/15 rounded p-4 mb-6 grid gap-3" aria-label="Page details">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Title</span>
            <input className={inputClass} value={details.title} onChange={(e) => setDetails({ ...details, title: e.target.value })} />
          </label>
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Address</span>
            <input className={inputClass} value={details.slug} onChange={(e) => setDetails({ ...details, slug: e.target.value })} />
            <span className="text-xs text-gray-400">{page.is_home ? 'The home page is at /, and here too.' : `/${details.slug}`}</span>
          </label>
        </div>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Description</span>
          <span className="text-xs text-gray-400">A sentence about the page, for search engines and link previews.</span>
          <input className={inputClass} value={details.description} onChange={(e) => setDetails({ ...details, description: e.target.value })} />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={details.framed} onChange={(e) => setDetails({ ...details, framed: e.target.checked })} />
          Draw the page inside one bordered card
        </label>
        <details className="text-sm">
          <summary className="cursor-pointer text-gray-300">Summary, for cards that link here (such as the coach cards)</summary>
          <div className="grid gap-3 mt-3">
            <MediaField
              label="Summary photo"
              withAlt={false}
              path={details.summary_media_path}
              onChange={({ path }) => setDetails({ ...details, summary_media_path: path })}
            />
            <label className="grid gap-1">
              <span>Summary text</span>
              <span className="text-xs text-gray-400">Blank: the page's first words. The description is the card's tagline.</span>
              <textarea
                className="border rounded px-3 py-2 min-h-[4rem] w-full min-w-0"
                value={details.summary_text}
                onChange={(e) => setDetails({ ...details, summary_text: e.target.value })}
              />
            </label>
          </div>
        </details>
      </section>

      <div className="flex flex-wrap items-center gap-2 mb-4" role="tablist" aria-label="View">
        {(['Edit', 'Preview'] as const).map((label) => (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={(label === 'Preview') === preview}
            onClick={() => setPreview(label === 'Preview')}
            className={`px-3 py-1.5 rounded text-sm border ${
              (label === 'Preview') === preview ? 'border-brand-gold text-brand-gold' : 'border-white/20 text-gray-300'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {preview ? (
        <div className="border border-white/15 rounded overflow-hidden mb-6 bg-brand-black">
          {previewSections.map((section) => (
            <Section key={section.id} section={section} organizationId={page.organization_id} />
          ))}
          {previewSections.length === 0 && <p className="p-6 text-sm text-gray-400">No sections yet.</p>}
        </div>
      ) : (
        <div className="grid gap-4 mb-6">
          {sections.map((section, i) => {
            const template = templateOf(section.section_template_key);
            return (
              <section key={section.key} className="border border-white/15 rounded p-4 grid gap-3" aria-label={`Section ${i + 1}`}>
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span className="font-medium">
                    {i + 1}. {template?.name ?? section.section_template_key}
                  </span>
                  <span className="flex gap-3 ml-auto">
                    <button type="button" className={smallButton} disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move section ${i + 1} up`}>
                      ↑
                    </button>
                    <button
                      type="button"
                      className={smallButton}
                      disabled={i === sections.length - 1}
                      onClick={() => move(i, 1)}
                      aria-label={`Move section ${i + 1} down`}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className={smallButton}
                      onClick={() => setSections([...sections.slice(0, i + 1), { ...structuredClone(section), key: nextKey++ }, ...sections.slice(i + 1)])}
                    >
                      Duplicate
                    </button>
                    <button type="button" className="text-xs text-red-400 hover:underline" onClick={() => setSections(sections.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </span>
                </div>
                <SectionFields section={section} kind={template?.kind ?? 'content'} layout={template?.layout ?? ''} choices={choices} onChange={(patch) => setSection(i, patch)} />
              </section>
            );
          })}
          <div className="flex flex-wrap items-center gap-2">
            <select className={inputClass} aria-label="Section to add" value={adding} onChange={(e) => setAdding(e.target.value)}>
              <option value="">Add a section…</option>
              {choices.section_templates.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.name}
                  {t.description ? ` — ${t.description}` : ''}
                </option>
              ))}
            </select>
            <Button
              variant="outline"
              isDisabled={!adding}
              onClick={() => {
                setSections([
                  ...sections,
                  { key: nextKey++, section_template_key: adding, title: '', body: '', media_path: null, media_alt: null, settings: {}, items: [] },
                ]);
                setAdding('');
              }}
            >
              Add
            </Button>
          </div>
        </div>
      )}

      {!hasNavigation && (
        <p className="text-sm text-amber-300 mb-3">
          Add a navigation section with at least one button before publishing: every published page needs a way on.
        </p>
      )}
      {status && (
        <p className={`text-sm mb-3 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3 sticky bottom-0 bg-brand-black py-3 border-t border-white/10">
        <Button onClick={save} isDisabled={busy || !changed}>
          {busy ? 'Working…' : changed ? 'Save' : 'Saved'}
        </Button>
        {page.status === 'draft' ? (
          <Button variant="outline" onClick={() => setPageStatus('published')} isDisabled={busy}>
            {changed ? 'Save and publish' : 'Publish'}
          </Button>
        ) : (
          !page.is_home && (
            <Button variant="outline" onClick={() => setPageStatus('draft')} isDisabled={busy}>
              Unpublish
            </Button>
          )
        )}
        {choices.can_edit_site && page.status === 'published' && !page.is_home && (
          <button
            type="button"
            className="text-sm text-gray-300 hover:text-brand-gold hover:underline"
            disabled={busy}
            onClick={() =>
              window.confirm(`Make "${page.title}" the home page, shown at /?`) &&
              run("Couldn't set the home page", async () => {
                await callAdmin('manage-pages', { action: 'set_home', page_id: pageId });
                await load();
              }, 'This is the home page now.')
            }
          >
            Make this the home page
          </button>
        )}
        {canBeOrganizationPage && page.status === 'published' && !page.is_organization_home && (
          <button
            type="button"
            className="text-sm text-gray-300 hover:text-brand-gold hover:underline"
            disabled={busy}
            onClick={() =>
              window.confirm(`Make "${page.title}" ${organizationName}'s page, opened from the Organizations menu?`) &&
              run("Couldn't set the organization's page", async () => {
                await callAdmin('manage-pages', { action: 'set_organization_home', page_id: pageId });
                await load();
              }, `This is ${organizationName}'s page now.`)
            }
          >
            Make this {organizationName}'s page
          </button>
        )}
        {!page.is_home && (
          <button
            type="button"
            className="text-sm text-red-400 hover:underline ml-auto"
            disabled={busy}
            onClick={async () => {
              if (!window.confirm(`Delete "${page.title}"? Buttons that open it are removed too.`)) return;
              const ok = await run("Couldn't delete", () => callAdmin('manage-pages', { action: 'delete', page_id: pageId }));
              if (ok) navigate('/pages');
            }}
          >
            Delete page
          </button>
        )}
      </div>
    </div>
  );
}

// A section as it is saved: the key is only the editor's.
function withoutKey(section: DraftSection) {
  const { key, ...rest } = section;
  void key;
  return rest;
}

// What changed, compared as text; the draft's keys are the editor's own.
function snapshot(details: Details, sections: DraftSection[]) {
  return JSON.stringify([details, sections.map(withoutKey)]);
}

function SectionFields({
  section,
  kind,
  layout,
  choices,
  onChange,
}: {
  section: DraftSection;
  kind: string;
  layout: string;
  choices: PagesListData;
  onChange: (patch: Partial<DraftSection>) => void;
}) {
  const providerTypes = useProviderTypes() ?? [];
  // A blank setting is left out, so it reads as never set.
  const setting = (key: string, value: string) => {
    const settings = { ...section.settings, [key]: value };
    if (!value) delete settings[key];
    onChange({ settings });
  };
  const text = (key: string, label: string, help?: string, placeholder?: string) => (
    <label className="grid gap-1 text-sm">
      <span>{label}</span>
      {help && <span className="text-xs text-gray-400">{help}</span>}
      <input className={inputClass} placeholder={placeholder} value={section.settings[key] ?? ''} onChange={(e) => setting(key, e.target.value)} />
    </label>
  );
  const flag = (key: string, label: string) => (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={section.settings[key] === 'true'} onChange={(e) => setting(key, e.target.checked ? 'true' : '')} />
      {label}
    </label>
  );
  const bookingSelect = (key: string, label: string, empty: string) => (
    <label className="grid gap-1 text-sm">
      <span>{label}</span>
      <select className={inputClass} value={section.settings[key] ?? ''} onChange={(e) => setting(key, e.target.value)}>
        <option value="">{empty}</option>
        {choices.booking_pages.map((b) => (
          <option key={b.key} value={b.key}>
            {b.label}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <>
      <label className="grid gap-1 text-sm">
        <span>{kind === 'document' ? 'Title (blank: the document’s own)' : 'Title'}</span>
        <textarea
          className="border rounded px-3 py-2 text-sm w-full min-w-0"
          rows={section.title.includes('\n') ? 3 : 1}
          value={section.title}
          onChange={(e) => onChange({ title: e.target.value })}
        />
      </label>
      {layout === 'text' && text('subtitle', 'Subtitle', 'A second heading under the title.')}
      {layout === 'feature' && text('quote', 'Quote', 'Shown in italics under the photo.')}
      {layout === 'photo_headline' && (
        <div className="grid gap-3 sm:grid-cols-3">
          {text('kicker', 'Kicker', 'A small label above.')}
          <label className="grid gap-1 text-sm">
            <span>Photo shape</span>
            <select className={inputClass} value={section.settings.photo ?? 'wide'} onChange={(e) => setting('photo', e.target.value)}>
              <option value="wide">Wide</option>
              <option value="tall">Tall</option>
              <option value="square">Square</option>
              <option value="natural">As it is</option>
            </select>
          </label>
          <div className="self-end">{flag('size', 'Large headline')}</div>
        </div>
      )}
      {layout === 'banner' && (
        <div className="flex flex-wrap gap-6">
          {flag('tall', 'Tall, with the title at the foot')}
          {flag('overlay', 'Darken the photo')}
        </div>
      )}
      {layout === 'video_embed' && (
        <div className="grid gap-3 sm:grid-cols-2">
          {text('embed_url', 'Video address', 'A YouTube or Vimeo link.', 'https://youtu.be/…')}
          {text('link', 'Title links to', undefined, 'https://…')}
        </div>
      )}
      {layout === 'video_hero' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <MediaField label="Video (WebM)" withAlt={false} path={section.settings.video_webm} onChange={({ path }) => setting('video_webm', path ?? '')} />
          <MediaField label="Video (MP4, for Safari)" withAlt={false} path={section.settings.video_mp4} onChange={({ path }) => setting('video_mp4', path ?? '')} />
        </div>
      )}
      {kind === 'provider_cards' && (
        <label className="grid gap-1 text-sm">
          <span>Whose cards</span>
          <select className={inputClass} value={section.settings.provider_type_id ?? ''} onChange={(e) => setting('provider_type_id', e.target.value)}>
            <option value="">Every provider</option>
            {providerTypes.map((t) => (
              <option key={t.id} value={t.id}>
                Only {t.name_plural.toLowerCase()}
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === 'document' && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={section.settings.tone === 'muted'} onChange={(e) => setting('tone', e.target.checked ? 'muted' : '')} />
          Muted colours (grey text, bronze headings)
        </label>
      )}
      {kind !== 'document' && (
        <label className="grid gap-1 text-sm">
          <span>Text</span>
          <span className="text-xs text-gray-400">
            A blank line between paragraphs; "- " starts a bullet; **bold**; [words](/page-address) or [words](https://…) for a link.
          </span>
          <textarea
            className="border rounded px-3 py-2 text-sm min-h-[6rem] w-full min-w-0"
            value={section.body}
            onChange={(e) => onChange({ body: e.target.value })}
          />
        </label>
      )}
      {kind === 'content' && !['text', 'centered', 'video_embed'].includes(layout) && (
        <MediaField
          label={layout === 'video_hero' ? 'Photo (shown before the video plays)' : 'Photo'}
          path={section.media_path}
          alt={section.media_alt}
          onChange={({ path, alt }) => onChange({ media_path: path, media_alt: alt ?? null })}
        />
      )}
      {kind === 'content' && (
        <div className="grid gap-3 sm:grid-cols-4 border-t border-white/10 pt-3">
          {text('cta_label', 'Button', 'Optional.', 'Buy Now')}
          {bookingSelect('cta_booking_page', 'Button opens Buy Now for', 'Not Buy Now')}
          {text('cta_href', 'Or goes to', undefined, '/about or https://…')}
          <label className="grid gap-1 text-sm">
            <span>Arrow</span>
            <select className={inputClass} value={section.settings.cta_icon ?? ''} onChange={(e) => setting('cta_icon', e.target.value)}>
              <option value="">None</option>
              <option value="circle">Circled →</option>
              <option value="right">→</option>
              <option value="left">←</option>
              <option value="up">↑</option>
            </select>
          </label>
        </div>
      )}
      {kind === 'navigation' && layout === 'buttons' && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={section.settings.align === 'center'} onChange={(e) => setting('align', e.target.checked ? 'center' : '')} />
          Centre the buttons
        </label>
      )}
      {kind === 'navigation' && (
        <div className="grid gap-1 text-sm">
          <span>{layout === 'logos' ? 'Logos' : layout === 'cards' ? 'Cards' : 'Buttons'}</span>
          <ItemsEditor
            items={section.items}
            onChange={(items) => onChange({ items })}
            choices={choices}
            withMedia={layout !== 'buttons'}
            withStyle={layout === 'buttons'}
          />
        </div>
      )}
      {kind === 'document' && (
        <label className="grid gap-1 text-sm">
          <span>Document</span>
          <select className={inputClass} value={section.settings.document ?? ''} onChange={(e) => setting('document', e.target.value)}>
            <option value="">Choose…</option>
            {choices.documents.map((d) => (
              <option key={d.slug} value={d.slug}>
                {d.name}
              </option>
            ))}
          </select>
          <span className="text-xs text-gray-400">
            Shown in the page's organization's own wording, or the site organization's for a site page.
          </span>
        </label>
      )}
      {kind === 'booking' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            <span>Services offered</span>
            <select className={inputClass} value={section.settings.booking_page ?? ''} onChange={(e) => setting('booking_page', e.target.value)}>
              <option value="">The menu's list</option>
              {choices.booking_pages.map((b) => (
                <option key={b.key} value={b.key}>
                  {b.label}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 text-sm">
            <span>Button label</span>
            <input className={inputClass} placeholder="Buy Now" value={section.settings.button_label ?? ''} onChange={(e) => setting('button_label', e.target.value)} />
          </label>
        </div>
      )}
    </>
  );
}
