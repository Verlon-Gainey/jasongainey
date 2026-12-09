// Shapes and helpers shared by the page editor and the menus editor
// (manage-pages). The editing components are in components/pageEditor.

export interface EditorPage {
  id: string;
  slug: string;
  title: string;
  is_home: boolean;
  status: 'draft' | 'published';
}

export interface EditorItem {
  label: string;
  target: string;
  target_page_id?: string | null;
  target_route?: string | null;
  target_url?: string | null;
  booking_page_key?: string | null;
  /** A providers' pages list of one provider type only. */
  provider_type_id?: string | null;
  media_path?: string | null;
  style?: 'link' | 'button' | 'light';
  /** An arrow: left, up, right or circle. */
  icon?: string | null;
  items?: EditorItem[];
}

export interface EditorChoices {
  pages: EditorPage[];
  booking_pages: { key: string; label: string }[];
}

export const smallButton = 'text-xs text-gray-300 hover:text-brand-gold disabled:opacity-30';

/** Where a draft item goes, for the preview: the same addresses site_page() would give. */
export function previewHref(item: EditorItem, pages: EditorPage[]): string | null {
  if (item.target === 'page') {
    const page = pages.find((p) => p.id === item.target_page_id);
    return page ? (page.is_home ? '/' : `/${page.slug}`) : null;
  }
  if (item.target === 'route') return item.target_route || null;
  if (item.target === 'url') return item.target_url || null;
  return null;
}
