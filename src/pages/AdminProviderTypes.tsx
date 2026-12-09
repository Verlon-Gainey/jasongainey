import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass } from '../lib/adminApi';

interface ProviderType {
  id: string;
  name: string;
  name_plural: string;
  slug: string;
  page_template_key: string;
  sort_order: number;
  provider_count: number;
  service_category_names: string[];
}

interface PageTemplate {
  key: string;
  name: string;
}

interface TypeForm {
  name: string;
  name_plural: string;
  slug: string;
  page_template_key: string;
}

const formOf = (t?: ProviderType): TypeForm => ({
  name: t?.name ?? '',
  name_plural: t?.name_plural ?? '',
  slug: t?.slug ?? '',
  page_template_key: t?.page_template_key ?? 'provider',
});

// Provider types: who provides services, such as Coach and Painter. Each
// service category is provided by one type (set on Categories), and each
// provider holds one or more types (set on their page). A type's address is
// where its providers' pages live (/coaches/jane-doe), and a new provider's
// page starts from its page template. A provider holding several types has a
// page under each; the first type in this list gives the canonical one.
// Adding a type needs no code: its providers' pages, menus and cards follow.
export default function AdminProviderTypes() {
  const [types, setTypes] = useState<ProviderType[]>();
  const [templates, setTemplates] = useState<PageTemplate[]>([]);
  const [loadError, setLoadError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [editing, setEditing] = useState<{ id?: string; form: TypeForm }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    try {
      const data = await callAdmin<{ provider_types: ProviderType[]; page_templates: PageTemplate[] }>('manage-catalog', {
        action: 'list',
      });
      setTypes(data.provider_types);
      setTemplates(data.page_templates);
      setLoadError(undefined);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function run(body: Record<string, unknown>, message: string) {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await callAdmin('manage-catalog', body);
      setNotice(message);
      await load();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const name = editing.form.name.trim();
    const saved = await run(
      { action: 'save_provider_type', ...(editing.id ? { provider_type_id: editing.id } : {}), ...editing.form },
      editing.id ? `Saved ${name}.` : `Added ${name}. Choose it as "Provided by" on a service category, then give providers the type.`,
    );
    if (saved) setEditing(undefined);
  }

  function move(index: number, direction: -1 | 1) {
    const ids = (types ?? []).map((t) => t.id);
    const target = index + direction;
    [ids[index], ids[target]] = [ids[target], ids[index]];
    run({ action: 'reorder_provider_types', provider_type_ids: ids }, 'Provider types reordered.');
  }

  function remove(type: ProviderType) {
    if (!window.confirm(`Delete ${type.name}? This can't be undone.`)) return;
    run({ action: 'delete_provider_type', provider_type_id: type.id }, `Deleted ${type.name}.`);
  }

  const original = types?.find((t) => t.id === editing?.id);
  const slugChanged = !!original && editing?.form.slug.trim() !== original.slug;

  const editor = editing && (
    <form onSubmit={save} className="border rounded p-4 grid gap-3" aria-label={editing.id ? 'Edit provider type' : 'Add provider type'}>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          <span>One is called</span>
          <input
            className={inputClass}
            value={editing.form.name}
            placeholder="e.g. Painter"
            onChange={(e) => setEditing({ ...editing, form: { ...editing.form, name: e.target.value } })}
            autoFocus
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span>More than one are called</span>
          <input
            className={inputClass}
            value={editing.form.name_plural}
            placeholder="e.g. Painters"
            onChange={(e) => setEditing({ ...editing, form: { ...editing.form, name_plural: e.target.value } })}
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Web address</span>
          <span className="flex items-center gap-1">
            <span className="text-gray-400">/</span>
            <input
              className={inputClass}
              value={editing.form.slug}
              placeholder="made from the plural"
              onChange={(e) => setEditing({ ...editing, form: { ...editing.form, slug: e.target.value } })}
            />
            <span className="text-gray-400">/their-name</span>
          </span>
          {slugChanged && original.provider_count > 0 && (
            <span className="text-xs text-amber-300">
              Changing it moves every {original.name.toLowerCase()}'s page and breaks links to the old addresses.
            </span>
          )}
        </label>
        <label className="grid gap-1 text-sm">
          <span>Page template</span>
          <select
            className="border rounded px-3 py-2"
            value={editing.form.page_template_key}
            onChange={(e) => setEditing({ ...editing, form: { ...editing.form, page_template_key: e.target.value } })}
          >
            {templates.map((t) => (
              <option key={t.key} value={t.key}>
                {t.name}
              </option>
            ))}
          </select>
          <span className="text-xs text-gray-400">A new provider's page starts from it. Pages already made stay as they are.</span>
        </label>
      </div>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" isDisabled={busy || !editing.form.name.trim() || !editing.form.name_plural.trim()}>
          {busy ? 'Saving…' : editing.id ? 'Save' : 'Add provider type'}
        </Button>
        <button
          type="button"
          className="text-sm text-gray-400 hover:text-white"
          onClick={() => {
            setEditing(undefined);
            setError(undefined);
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Provider Types</h1>
      <p className="text-sm text-gray-400 mb-6">
        Who provides your services, such as coaches and painters. Each service category is provided by one type (on{' '}
        <Link to="/admin/lesson-categories" className="text-brand-gold hover:underline">
          Categories
        </Link>
        ), and each provider holds one or more types (on{' '}
        <Link to="/admin/organizations" className="text-brand-gold hover:underline">
          their page
        </Link>
        ). Providers have a web page under each type they hold; the first in this list gives the main address.
      </p>
      {notice && (
        <p className="text-sm mb-4 border border-green-700/60 bg-green-900/30 rounded px-3 py-2" role="status">
          {notice}
        </p>
      )}
      {loadError && <p className="text-sm text-red-400 mb-4">Couldn't load provider types: {loadError}</p>}
      {!types && !loadError && <p className="text-sm text-gray-400">Loading…</p>}
      {error && !editing && (
        <p className="text-sm text-red-400 mb-4" role="alert">
          {error}
        </p>
      )}

      <ul className="grid gap-2 mb-4">
        {(types ?? []).map((type, index) =>
          editing?.id === type.id ? (
            <li key={type.id}>{editor}</li>
          ) : (
            <li key={type.id} className="border rounded px-4 py-2 text-sm flex flex-wrap items-center justify-between gap-3">
              <span>
                <span className="font-medium">{type.name}</span>
                <span className="text-gray-400">
                  {' '}
                  · /{type.slug}/… · {type.provider_count} {type.provider_count === 1 ? 'provider' : 'providers'}
                  {type.service_category_names.length > 0 && ` · provides ${type.service_category_names.join(', ')}`}
                </span>
              </span>
              <span className="flex items-center gap-3">
                <button
                  type="button"
                  aria-label={`Move ${type.name} up`}
                  className="text-gray-400 hover:text-white disabled:opacity-30"
                  disabled={busy || index === 0}
                  onClick={() => move(index, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  aria-label={`Move ${type.name} down`}
                  className="text-gray-400 hover:text-white disabled:opacity-30"
                  disabled={busy || index === (types?.length ?? 0) - 1}
                  onClick={() => move(index, 1)}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="text-brand-gold hover:underline"
                  onClick={() => {
                    setError(undefined);
                    setEditing({ id: type.id, form: formOf(type) });
                  }}
                >
                  Edit
                </button>
                {type.provider_count === 0 && type.service_category_names.length === 0 ? (
                  <button
                    type="button"
                    className="text-red-400 hover:underline disabled:opacity-50"
                    disabled={busy}
                    onClick={() => remove(type)}
                  >
                    Delete
                  </button>
                ) : (
                  <span className="text-xs text-gray-400" title="Only a type nobody holds and no service category uses can be deleted.">
                    In use
                  </span>
                )}
              </span>
            </li>
          ),
        )}
      </ul>
      {editing && !editing.id ? (
        editor
      ) : (
        <Button
          onClick={() => {
            setError(undefined);
            setEditing({ form: formOf() });
          }}
        >
          + Add provider type
        </Button>
      )}
    </div>
  );
}
