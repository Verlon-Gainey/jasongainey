import { useState } from 'react';
import { callAdmin, inputClass } from '../../lib/adminApi';
import { supabase } from '../../lib/supabaseClient';
import { isVideo, mediaUrl } from '../../lib/sitePages';
import { useProviderTypes } from '../../lib/coaches';
import { smallButton, type EditorChoices, type EditorItem } from '../../lib/pageEditor';

// Pieces shared by the page editor and the menus editor (manage-pages).

const TARGETS: { value: string; label: string; nested: boolean }[] = [
  { value: 'page', label: 'A page', nested: true },
  { value: 'route', label: 'A screen of the site (e.g. /events)', nested: true },
  { value: 'url', label: 'An outside address', nested: true },
  { value: 'booking', label: 'Buy Now', nested: true },
  { value: 'group', label: 'A dropdown of links', nested: false },
  { value: 'provider_pages', label: "The providers' pages (builds itself)", nested: false },
  { value: 'required_forms', label: 'The required forms (builds itself)', nested: false },
  { value: 'document_pages', label: 'The policy pages (builds itself)', nested: false },
  { value: 'events', label: 'Events (shown when there are any)', nested: false },
  { value: 'organizations', label: 'Each organization with something to buy (builds itself)', nested: false },
];

/** A photo or video in the site-media bucket: a preview, an upload button, and (optionally) its description. */
export function MediaField({
  path,
  alt,
  onChange,
  label = 'Photo',
  withAlt = true,
}: {
  path: string | null | undefined;
  alt?: string | null;
  onChange: (value: { path: string | null; alt?: string | null }) => void;
  label?: string;
  withAlt?: boolean;
}) {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string>();
  const url = mediaUrl(path);

  async function upload(file: File) {
    setUploading(true);
    setError(undefined);
    try {
      const { path: newPath, token, content_type } = await callAdmin<{ path: string; token: string; content_type: string }>(
        'manage-pages',
        { action: 'upload_url', file_name: file.name },
      );
      const { error: uploadError } = await supabase.storage
        .from('site-media')
        .uploadToSignedUrl(newPath, token, file, { contentType: content_type });
      if (uploadError) throw uploadError;
      onChange({ path: newPath, alt });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="grid gap-1 text-sm">
      <span className="font-medium">{label}</span>
      <div className="flex flex-wrap items-center gap-3">
        {url && path && (isVideo(path) ? <video src={url} className="h-16 rounded" muted /> : <img src={url} alt="" className="h-16 rounded object-cover" />)}
        <label className="cursor-pointer text-brand-gold hover:underline">
          {uploading ? 'Uploading…' : url ? 'Replace' : 'Upload'}
          <input
            type="file"
            accept="image/*,video/mp4,video/webm"
            className="sr-only"
            disabled={uploading}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) upload(file);
              e.target.value = '';
            }}
          />
        </label>
        {url && (
          <button type="button" className="text-red-400 hover:underline" onClick={() => onChange({ path: null, alt })}>
            Remove
          </button>
        )}
      </div>
      {withAlt && url && (
        <input
          className={inputClass}
          placeholder="Describe the photo for people who can't see it"
          value={alt ?? ''}
          onChange={(e) => onChange({ path: path ?? null, alt: e.target.value })}
        />
      )}
      {error && (
        <span className="text-red-400" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * A list of buttons or menu items. nested: inside a dropdown, where only plain
 * links go. withMedia: logos and cards carry a picture each.
 */
export function ItemsEditor({
  items,
  onChange,
  choices,
  nested = false,
  withMedia = false,
  withStyle = true,
}: {
  items: EditorItem[];
  onChange: (items: EditorItem[]) => void;
  choices: EditorChoices;
  nested?: boolean;
  withMedia?: boolean;
  withStyle?: boolean;
}) {
  const set = (i: number, patch: Partial<EditorItem>) => onChange(items.map((item, j) => (j === i ? { ...item, ...patch } : item)));
  const move = (i: number, by: number) => {
    const next = [...items];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    onChange(next);
  };
  const targets = TARGETS.filter((t) => !nested || t.nested);
  const providerTypes = useProviderTypes() ?? [];

  return (
    <div className="grid gap-2">
      {items.map((item, i) => (
        <div key={i} className="border border-white/15 rounded p-3 grid gap-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              className={inputClass}
              aria-label="Label"
              placeholder="Label"
              value={item.label}
              onChange={(e) => set(i, { label: e.target.value })}
            />
            <select
              className={inputClass}
              aria-label="Goes to"
              value={item.target}
              onChange={(e) =>
                set(i, {
                  target: e.target.value,
                  target_page_id: null,
                  target_route: null,
                  target_url: null,
                  booking_page_key: e.target.value === 'booking' ? choices.booking_pages[0]?.key ?? null : null,
                  provider_type_id: null,
                  items: e.target.value === 'group' ? item.items ?? [] : undefined,
                })
              }
            >
              {targets.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
          {item.target === 'page' && (
            <select
              className={inputClass}
              aria-label="Page"
              value={item.target_page_id ?? ''}
              onChange={(e) => set(i, { target_page_id: e.target.value || null })}
            >
              <option value="">Choose a page…</option>
              {choices.pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title} ({p.is_home ? '/' : `/${p.slug}`}){p.status === 'draft' ? ' — draft, hidden until published' : ''}
                </option>
              ))}
            </select>
          )}
          {item.target === 'route' && (
            <input
              className={inputClass}
              aria-label="Screen"
              placeholder="/events"
              value={item.target_route ?? ''}
              onChange={(e) => set(i, { target_route: e.target.value })}
            />
          )}
          {item.target === 'url' && (
            <input
              className={inputClass}
              aria-label="Address"
              placeholder="https://… or mailto:…"
              value={item.target_url ?? ''}
              onChange={(e) => set(i, { target_url: e.target.value })}
            />
          )}
          {item.target === 'booking' && (
            <select
              className={inputClass}
              aria-label="Buy Now list"
              value={item.booking_page_key ?? ''}
              onChange={(e) => set(i, { booking_page_key: e.target.value })}
            >
              {choices.booking_pages.map((b) => (
                <option key={b.key} value={b.key}>
                  Services offered on: {b.label}
                </option>
              ))}
            </select>
          )}
          {item.target === 'provider_pages' && (
            <select
              className={inputClass}
              aria-label="Which providers"
              value={item.provider_type_id ?? ''}
              onChange={(e) => set(i, { provider_type_id: e.target.value || null })}
            >
              <option value="">Every provider, by type</option>
              {providerTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  Only {t.name_plural.toLowerCase()}
                </option>
              ))}
            </select>
          )}
          {item.target === 'group' && (
            <div className="pl-4 border-l border-white/15">
              <ItemsEditor items={item.items ?? []} onChange={(children) => set(i, { items: children })} choices={choices} nested withStyle={false} />
            </div>
          )}
          {withMedia && (
            <MediaField path={item.media_path} withAlt={false} label="Picture" onChange={({ path }) => set(i, { media_path: path })} />
          )}
          <div className="flex flex-wrap items-center gap-4">
            {withStyle && !['group', 'provider_pages', 'required_forms', 'document_pages', 'organizations'].includes(item.target) && (
              <>
                <label className="flex items-center gap-2 text-xs">
                  Look
                  <select className="border rounded px-2 py-1" value={item.style ?? 'link'} onChange={(e) => set(i, { style: e.target.value as EditorItem['style'] })}>
                    <option value="link">Outlined</option>
                    <option value="button">Filled</option>
                    <option value="light">Light</option>
                  </select>
                </label>
                <label className="flex items-center gap-2 text-xs">
                  Arrow
                  <select className="border rounded px-2 py-1" value={item.icon ?? ''} onChange={(e) => set(i, { icon: e.target.value || null })}>
                    <option value="">None</option>
                    <option value="left">←</option>
                    <option value="up">↑</option>
                    <option value="right">→</option>
                    <option value="circle">Circled →</option>
                  </select>
                </label>
              </>
            )}
            <span className="flex gap-3 ml-auto">
              <button type="button" className={smallButton} disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up">
                ↑
              </button>
              <button type="button" className={smallButton} disabled={i === items.length - 1} onClick={() => move(i, 1)} aria-label="Move down">
                ↓
              </button>
              <button type="button" className="text-xs text-red-400 hover:underline" onClick={() => onChange(items.filter((_, j) => j !== i))}>
                Remove
              </button>
            </span>
          </div>
        </div>
      ))}
      <button
        type="button"
        className="justify-self-start text-sm text-brand-gold hover:underline"
        onClick={() => onChange([...items, { label: '', target: 'page', style: 'link' }])}
      >
        + Add {nested ? 'a link' : 'a button'}
      </button>
    </div>
  );
}
