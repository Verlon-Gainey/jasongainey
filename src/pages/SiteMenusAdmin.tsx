import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { ItemsEditor } from '../components/pageEditor/editorParts';
import type { EditorItem } from '../lib/pageEditor';
import { callAdmin } from '../lib/adminApi';
import type { PagesListData } from './SitePagesAdmin';

type MenuName = 'header' | 'footer' | 'sponsors';

// Menus (migration site_pages): the header and footer menus every page and
// app screen shows. Site admins only. Until a menu is saved the site shows its
// built-in one.
export default function SiteMenusAdmin() {
  const [choices, setChoices] = useState<PagesListData>();
  const [menus, setMenus] = useState<Record<MenuName, EditorItem[]>>();
  const [error, setError] = useState<string>();

  async function load() {
    try {
      const [list, got] = await Promise.all([
        callAdmin<PagesListData>('manage-pages', { action: 'list' }),
        callAdmin<Record<MenuName, EditorItem[]>>('manage-pages', { action: 'get_menus' }),
      ]);
      setChoices(list);
      setMenus(got);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Menus</h1>
      <p className="text-sm text-gray-400 mb-6">
        The header and footer menus, shown on every page and screen of the site. The header also shows the sign-in or
        dashboard link, before any filled buttons. An empty menu shows the site's built-in menu instead. Pages are made
        on the{' '}
        <Link to="/pages" className="text-brand-gold hover:underline">
          Pages
        </Link>{' '}
        page.
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the menus: {error}
        </p>
      )}
      {!menus && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {menus &&
        choices &&
        (['header', 'footer', 'sponsors'] as MenuName[]).map((menu) => (
          <MenuEditor key={menu} menu={menu} initial={menus[menu]} choices={choices} />
        ))}
    </div>
  );
}

function MenuEditor({ menu, initial, choices }: { menu: MenuName; initial: EditorItem[]; choices: PagesListData }) {
  const [items, setItems] = useState(initial);
  const [saved, setSaved] = useState(JSON.stringify(initial));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const changed = JSON.stringify(items) !== saved;

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      await callAdmin('manage-pages', { action: 'save_menu', menu, items });
      setSaved(JSON.stringify(items));
      setStatus({ ok: true, text: 'Saved. The site shows it on the next page load.' });
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-6 grid gap-3" aria-label={`${menu} menu`}>
      <h2 className="font-medium">{menu === 'header' ? 'Header menu' : menu === 'footer' ? 'Footer menu' : 'Sponsors band'}</h2>
      {menu === 'sponsors' && (
        <p className="text-xs text-gray-400">
          Logos above the footer on every page, each linking to the sponsor. Its heading is on Site Settings; with no
          logos, the band isn't shown.
        </p>
      )}
      <ItemsEditor
        items={items}
        onChange={setItems}
        choices={choices}
        withStyle={menu === 'header'}
        withMedia={menu === 'sponsors'}
      />
      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div>
        <Button onClick={save} isDisabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save menu'}
        </Button>
      </div>
    </section>
  );
}
