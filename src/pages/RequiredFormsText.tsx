import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../components/ui/button';
import FormDocument from '../components/FormDocument';
import PageDocument from '../components/PageDocument';
import { callAdmin, inputClass } from '../lib/adminApi';
import {
  bodyToPlainText,
  fillPlaceholders,
  PLACEHOLDERS,
  plainTextToBody,
  sameFormText,
  validityPhrase,
  type FormPlacement,
  type FormResponse,
  type FormText,
  type FormValidity,
} from '../lib/formText';

// What kind of form it is, fixed when the form is made (manage-form-text).
interface FormKind {
  placement: FormPlacement;
  response: FormResponse;
}

// What may change afterwards.
interface FormSettings {
  validity: FormValidity | null;
  checkout_acceptance: boolean;
  position: number;
  active: boolean;
}

interface FormVersion {
  id: string;
  version: number;
  created_at: string;
  created_by_name: string | null; // null: generated from the template
  text: FormText;
}

interface OrganizationForm extends FormKind, FormSettings {
  form_type_id: string;
  slug: string;
  form_name: string;
  /** Null: a form the organization added itself. */
  template_slug: string | null;
  versions: FormVersion[]; // newest first
}

interface Organization {
  id: string;
  name: string;
  /** What each template placeholder becomes for this organization. */
  placeholders: Record<string, string>;
  forms: OrganizationForm[];
}

interface Template extends FormKind, FormSettings {
  slug: string;
  form_name: string;
  updated_at: string;
  updated_by_name: string | null;
  text: FormText;
}

interface FormTextData {
  can_edit_templates: boolean;
  templates: Template[];
  organizations: Organization[];
}

// What the signer affirms, named for the admin by what it is on the form.
const AGREEMENT_LABEL: Record<'acknowledge' | 'choice', { label: string; help: string }> = {
  acknowledge: { label: 'Acknowledgment checkbox', help: 'The checkbox the signer ticks before signing.' },
  choice: {
    label: 'Approve or decline question',
    help: 'Answered "I approve" or "I do not approve". Either answer completes the form.',
  },
};

// The kinds a new form can be, as an admin chooses them.
const KINDS: { value: string; label: string; kind: FormKind }[] = [
  { value: 'acknowledge', label: 'Signed: the rider ticks a statement (like the waiver)', kind: { placement: 'required', response: 'acknowledge' } },
  { value: 'choice', label: 'Signed: the rider approves or declines (like the consent form)', kind: { placement: 'required', response: 'choice' } },
  { value: 'page', label: 'A page on the website, read rather than signed (like a policy)', kind: { placement: 'page', response: 'none' } },
];

const VALIDITIES: { value: FormValidity; label: string }[] = [
  { value: 'calendar_year', label: 'Every calendar year' },
  { value: 'once', label: 'Once' },
  { value: 'per_order', label: 'For each order' },
];

function describeKind(form: FormKind & FormSettings) {
  if (form.placement === 'page') return form.checkout_acceptance ? 'Website page · agreed to at checkout' : 'Website page';
  return `${form.response === 'choice' ? 'Approve or decline' : 'Acknowledgment'} · signed ${validityPhrase(form.validity)}`;
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Forms (migrations 20260926163921 and configurable_forms): each
// organization's forms — the ones riders sign, such as the waiver and consent
// form, and the pages the website shows, such as its policies — their
// settings and their wording. Org admins manage their own organization's, and
// may add forms of their own; site admins any organization's, and they also
// add and edit the templates every organization's copies come from.
//
// Whose forms: an org admin's own organization. A site admin's comes from the
// organization chosen at the top of the admin dashboard, handed over as ?org=
// (as the Forms QR Codes page does); this page has no picker of its own.
//
// A published version is never changed. Publishing adds the next version, and
// riders sign that one from then on; signatures already given this year stay
// valid. Everything goes through the manage-form-text Edge Function, which
// checks who may change which organization and records it in the audit log.
export default function RequiredFormsText() {
  const [data, setData] = useState<FormTextData>();
  const [error, setError] = useState<string>();
  const [params] = useSearchParams();
  const requestedOrg = params.get('org') ?? '';
  const [view, setView] = useState<'forms' | 'templates'>('forms');
  // The form being edited; '' is the first, NEW is the add-a-form panel.
  const [slug, setSlug] = useState('');

  async function load() {
    try {
      setData(
        await callAdmin<FormTextData>('manage-form-text', {
          action: 'list',
          ...(requestedOrg ? { organization_id: requestedOrg } : {}),
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    load();
  }, [requestedOrg]);

  // The organization asked for, or the only one the caller manages. Never a
  // guess between several: publishing to the wrong organization's waiver is
  // not something to leave to a default.
  const organization =
    data?.organizations.find((o) => o.id === requestedOrg) ??
    (data?.organizations.length === 1 ? data.organizations[0] : undefined);
  const list = view === 'forms' ? organization?.forms ?? [] : data?.templates ?? [];
  const chosen = slug === NEW ? NEW : list.some((f) => f.slug === slug) ? slug : list[0]?.slug ?? NEW;
  const form = organization?.forms.find((f) => f.slug === chosen);
  const template = data?.templates.find((t) => t.slug === (view === 'forms' ? form?.template_slug : chosen));

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Forms</h1>
      <p className="text-sm text-gray-400 mb-6">
        The forms riders sign, such as the waiver and consent form, and the pages the website shows, such as the
        policies. Publishing saves a new version, which is used from then on. Earlier versions are kept exactly as they
        were signed, and riders who have already signed are not asked to sign again.
      </p>

      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the forms: {error}
        </p>
      )}

      {data && (
        <>
          {data.can_edit_templates && (
            <Tabs
              label="What to edit"
              value={view}
              onChange={setView}
              options={[
                { value: 'forms', label: 'Organization forms' },
                { value: 'templates', label: 'Templates' },
              ]}
            />
          )}

          {view === 'forms' && organization && (
            <p className="text-sm text-gray-400 mb-4">
              Forms for <strong className="text-white">{organization.name}</strong>.
              {data.can_edit_templates && (
                <>
                  {' '}
                  <Link to={`/admin?org=${encodeURIComponent(organization.id)}`} className="text-brand-gold hover:underline">
                    Change organization
                  </Link>
                </>
              )}
            </p>
          )}
          {view === 'forms' && !organization && (
            <p className="text-sm text-gray-400 mb-4" role="status">
              {data.organizations.length === 0 ? (
                'There are no organizations yet.'
              ) : (
                <>
                  Each organization has its own forms.{' '}
                  <Link to="/admin" className="text-brand-gold hover:underline">
                    Choose an organization on the admin dashboard
                  </Link>
                  , then open Required Forms from there.
                </>
              )}
            </p>
          )}

          {(view === 'templates' || organization) && (
            <Tabs
              label="Form"
              value={chosen}
              onChange={setSlug}
              options={[
                ...list.map((f) => ({ value: f.slug, label: f.active ? f.form_name : `${f.form_name} (off)` })),
                { value: NEW, label: view === 'forms' ? '+ Add a form' : '+ Add a template' },
              ]}
            />
          )}

          {chosen === NEW && (view === 'templates' || organization) && (
            <NewForm
              key={`${view}:${organization?.id}`}
              organization={view === 'forms' ? organization : undefined}
              onCreated={async (created) => {
                await load();
                setSlug(created);
              }}
            />
          )}
          {view === 'forms' && organization && form && (
            <>
              <SettingsEditor
                key={`settings:${form.form_type_id}`}
                subject={form}
                describe={template ? `From the site-wide ${template.form_name} template.` : `${organization.name}'s own form.`}
                onSave={(settings) => callAdmin('manage-form-text', { action: 'save_settings', form_type_id: form.form_type_id, ...settings })}
                onSaved={load}
              />
              <OrganizationFormEditor
                key={`${organization.id}:${form.form_type_id}`}
                organization={organization}
                form={form}
                template={template}
                onPublished={load}
              />
            </>
          )}
          {view === 'templates' && template && (
            <>
              <SettingsEditor
                key={`settings:${template.slug}`}
                subject={template}
                describe="What a new organization's copy starts with. Each organization's own copy keeps its settings."
                onSave={(settings) => callAdmin('manage-form-text', { action: 'save_template_settings', slug: template.slug, ...settings })}
                onSaved={load}
              />
              <TemplateEditor key={template.slug} template={template} onSaved={load} />
            </>
          )}
        </>
      )}
    </div>
  );
}

const NEW = '\u0000new';

function slugOf(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

// A form's name and the settings that may change after it is made.
function SettingsEditor({
  subject,
  describe,
  onSave,
  onSaved,
}: {
  subject: FormKind & FormSettings & { form_name: string; slug: string };
  describe: string;
  onSave: (settings: FormSettings & { name: string }) => Promise<unknown>;
  onSaved: () => void;
}) {
  const initial = {
    name: subject.form_name,
    validity: subject.validity,
    checkout_acceptance: subject.checkout_acceptance,
    position: subject.position,
    active: subject.active,
  };
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const changed = JSON.stringify(form) !== JSON.stringify(initial);
  const set = (patch: Partial<typeof form>) => {
    setStatus(undefined);
    setForm({ ...form, ...patch });
  };

  async function save() {
    if (!form.active && subject.active && !window.confirm(`Switch off ${subject.form_name}? Riders will no longer be asked for it.`)) return;
    setSaving(true);
    setStatus(undefined);
    try {
      await onSave(form);
      setStatus({ ok: true, text: 'Saved.' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-6 grid gap-3" aria-label="Form settings">
      <p className="text-sm text-gray-400">
        {describeKind(subject)} · <code>{subject.slug}</code>. {describe}
      </p>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Name</span>
          <input className={inputClass} value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Order</span>
          <input
            type="number"
            min={0}
            className={inputClass}
            value={form.position}
            onChange={(e) => set({ position: Number(e.target.value) })}
          />
        </label>
      </div>
      {subject.placement === 'required' ? (
        <label className="grid gap-1 text-sm">
          <span className="font-medium">A signature lasts</span>
          <select className={inputClass} value={form.validity ?? 'calendar_year'} onChange={(e) => set({ validity: e.target.value as FormValidity })}>
            {VALIDITIES.map((v) => (
              <option key={v.value} value={v.value}>
                {v.label}
              </option>
            ))}
          </select>
          {form.validity === 'per_order' && (
            <span className="text-xs text-gray-400">
              Signed from the forms link in each order's email; it isn't asked for before checkout.
            </span>
          )}
        </label>
      ) : (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.checkout_acceptance} onChange={(e) => set({ checkout_acceptance: e.target.checked })} />
          Customers agree to this page at checkout
        </label>
      )}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.active} onChange={(e) => set({ active: e.target.checked })} />
        In use
      </label>
      {status && (
        <p className={`text-sm ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div>
        <Button onClick={save} isDisabled={saving || !changed || !form.name.trim()}>
          {saving ? 'Saving…' : 'Save settings'}
        </Button>
      </div>
    </section>
  );
}

// A new form: for one organization (organization given), or a site-wide
// template every organization gets a copy of.
function NewForm({ organization, onCreated }: { organization?: Organization; onCreated: (slug: string) => void }) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [kind, setKind] = useState(KINDS[0].value);
  const [validity, setValidity] = useState<FormValidity>('calendar_year');
  const [checkout, setCheckout] = useState(false);
  const [draft, setDraft] = useState(() => toDraft(emptyText()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const chosenKind = KINDS.find((k) => k.value === kind)!.kind;
  const text = useMemo(() => fromDraft(draft, chosenKind.response), [draft, chosenKind.response]);

  async function create() {
    setSaving(true);
    setError(undefined);
    const settings = { ...chosenKind, validity: chosenKind.placement === 'required' ? validity : null, checkout_acceptance: checkout };
    try {
      await callAdmin('manage-form-text', {
        action: organization ? 'create_form' : 'create_template',
        ...(organization ? { organization_id: organization.id } : {}),
        slug,
        name,
        settings,
        position: 100,
        text,
      });
      onCreated(slug);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="New form">
      <p className="text-sm text-gray-400 mb-4">
        {organization
          ? `A form only ${organization.name} uses. Its kind can't change once it's made, since that decides what its signatures mean.`
          : "Every organization gets its own copy, with the placeholders below filled in with its details, which its admins can then reword. Its kind can't change once it's made."}
      </p>
      <div className="grid gap-3 mb-4">
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Name</span>
          <input
            className={inputClass}
            value={name}
            placeholder="Trail Rules"
            onChange={(e) => {
              setName(e.target.value);
              if (!slugTouched) setSlug(slugOf(e.target.value));
            }}
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span className="font-medium">Web name</span>
          <span className="text-xs text-gray-400">In its links, e.g. ?form=trail-rules. Lowercase letters, numbers and hyphens.</span>
          <input
            className={inputClass}
            value={slug}
            onChange={(e) => {
              setSlugTouched(true);
              setSlug(e.target.value);
            }}
          />
        </label>
        <fieldset className="grid gap-1 text-sm">
          <legend className="font-medium mb-1">Kind</legend>
          {KINDS.map((k) => (
            <label key={k.value} className="flex items-center gap-2">
              <input type="radio" name="form-kind" checked={kind === k.value} onChange={() => setKind(k.value)} />
              {k.label}
            </label>
          ))}
        </fieldset>
        {chosenKind.placement === 'required' ? (
          <label className="grid gap-1 text-sm">
            <span className="font-medium">A signature lasts</span>
            <select className={inputClass} value={validity} onChange={(e) => setValidity(e.target.value as FormValidity)}>
              {VALIDITIES.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={checkout} onChange={(e) => setCheckout(e.target.checked)} />
            Customers agree to this page at checkout
          </label>
        )}
      </div>

      <FormTextFields response={chosenKind.response} draft={draft} onChange={setDraft} />

      {error && (
        <p className="text-sm text-red-400 mb-2" role="alert">
          {error}
        </p>
      )}
      <Button onClick={create} isDisabled={saving || !name.trim() || !slug.trim()}>
        {saving ? 'Creating…' : organization ? `Create and publish for ${organization.name}` : 'Create template'}
      </Button>
      <Preview text={text} page={chosenKind.placement === 'page'} />
    </section>
  );
}

function Tabs<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <div role="tablist" aria-label={label} className="flex flex-wrap gap-2 mb-4">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="tab"
          aria-selected={value === option.value}
          className={`px-3 py-1.5 rounded text-sm border ${
            value === option.value ? 'border-brand-gold text-brand-gold' : 'border-white/20 text-gray-300 hover:border-white/40'
          }`}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function OrganizationFormEditor({
  organization,
  form,
  template,
  onPublished,
}: {
  organization: Organization;
  form: OrganizationForm;
  template: Template | undefined;
  onPublished: () => void;
}) {
  const current = form.versions[0];
  const [draft, setDraft] = useState(() => toDraft(current?.text ?? emptyText()));
  const [publishing, setPublishing] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const [viewing, setViewing] = useState<string>();

  // Reload after publishing: the new version is the one to edit from.
  useEffect(() => setDraft(toDraft(current?.text ?? emptyText())), [current?.id]);

  const text = useMemo(() => fromDraft(draft, form.response), [draft, form.response]);
  const changed = !current || !sameFormText(text, current.text);
  const nextVersion = (current?.version ?? 0) + 1;

  async function publish() {
    if (
      !window.confirm(
        `Publish this as version ${nextVersion} of ${organization.name}'s ${form.form_name}? ` +
          'Riders will read and sign this text from now on.',
      )
    ) {
      return;
    }
    setPublishing(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ published: boolean; version: number }>('manage-form-text', {
        action: 'publish',
        form_type_id: form.form_type_id,
        text,
      });
      setStatus({
        ok: true,
        text: result.published ? `Published version ${result.version}.` : 'Nothing changed, so nothing was published.',
      });
      onPublished();
    } catch (e) {
      setStatus({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setPublishing(false);
    }
  }

  return (
    <section aria-label={`${organization.name} ${form.form_name}`}>
      <p className="text-sm text-gray-400 mb-4">
        {current ? (
          <>
            Riders sign <strong className="text-white">version {current.version}</strong>, published{' '}
            {formatDate(current.created_at)}
            {current.created_by_name ? ` by ${current.created_by_name}` : ' from the template'}.
          </>
        ) : (
          'Nothing is published yet, so this form cannot be signed.'
        )}
      </p>

      <FormTextFields response={form.response} draft={draft} onChange={setDraft} />

      <div className="flex flex-wrap items-center gap-3 mb-2">
        <Button onClick={publish} isDisabled={publishing || !changed}>
          {publishing ? 'Publishing…' : `Publish version ${nextVersion}`}
        </Button>
        {changed && current && (
          <Button variant="outline" onClick={() => setDraft(toDraft(current.text))} isDisabled={publishing}>
            Discard changes
          </Button>
        )}
        {template && (
          <button
            type="button"
            className="text-sm text-gray-300 hover:text-brand-gold hover:underline disabled:opacity-50"
            disabled={publishing}
            onClick={() => {
              if (!changed || window.confirm('Replace your changes with the template text?')) {
                setDraft(toDraft(fillPlaceholders(template.text, organization.placeholders)));
                setStatus({ ok: true, text: `Loaded the template with ${organization.name}'s details. Review it, then publish.` });
              }
            }}
          >
            Start from template
          </button>
        )}
      </div>
      {status && (
        <p className={`text-sm mb-2 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}

      <Preview text={text} page={form.placement === 'page'} />

      <h2 className="font-display font-extrabold text-lg mt-8 mb-3">Version history</h2>
      <ul className="grid gap-2">
        {form.versions.map((v) => (
          <li key={v.id} className="border border-white/15 rounded p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>
                <strong>Version {v.version}</strong>
                {v.id === current?.id && <span className="ml-2 text-brand-gold">current</span>}
                <span className="text-gray-400">
                  {' '}
                  · {formatDate(v.created_at)} · {v.created_by_name ?? 'from the template'}
                </span>
              </span>
              <span className="flex gap-3">
                <button
                  type="button"
                  className="text-gray-300 hover:text-brand-gold hover:underline"
                  aria-expanded={viewing === v.id}
                  onClick={() => setViewing(viewing === v.id ? undefined : v.id)}
                >
                  {viewing === v.id ? 'Hide' : 'View'}
                </button>
                {v.id !== current?.id && (
                  <button
                    type="button"
                    className="text-gray-300 hover:text-brand-gold hover:underline"
                    onClick={() => {
                      if (!changed || window.confirm('Replace your changes with this version?')) {
                        setDraft(toDraft(v.text));
                        setStatus({ ok: true, text: `Loaded version ${v.version} into the editor. Publish to make it current again.` });
                      }
                    }}
                  >
                    Edit from this
                  </button>
                )}
              </span>
            </div>
            {viewing === v.id && <FormDocument text={v.text} className="mt-3 mb-0" />}
          </li>
        ))}
      </ul>
    </section>
  );
}

function TemplateEditor({ template, onSaved }: { template: Template; onSaved: () => void }) {
  const [draft, setDraft] = useState(() => toDraft(template.text));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  useEffect(() => setDraft(toDraft(template.text)), [template.updated_at]);

  const text = useMemo(() => fromDraft(draft, template.response), [draft, template.response]);
  const changed = !sameFormText(text, template.text);

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ saved: boolean }>('manage-form-text', {
        action: 'save_template',
        slug: template.slug,
        text,
      });
      setStatus({ ok: true, text: result.saved ? 'Template saved.' : 'Nothing changed.' });
      onSaved();
    } catch (e) {
      setStatus({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label={`${template.form_name} template`}>
      <p className="text-sm text-gray-400 mb-4">
        A new organization's {template.form_name} is generated from this template, with{' '}
        the placeholders below filled in with the organization's details. Org admins
        can also start a rewrite from it. Saving changes no organization's published form.
        {template.updated_by_name && (
          <>
            {' '}
            Last changed {formatDate(template.updated_at)} by {template.updated_by_name}.
          </>
        )}
      </p>

      <FormTextFields response={template.response} draft={draft} onChange={setDraft} />

      <div className="flex flex-wrap items-center gap-3 mb-2">
        <Button onClick={save} isDisabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save template'}
        </Button>
        {changed && (
          <Button variant="outline" onClick={() => setDraft(toDraft(template.text))} isDisabled={saving}>
            Discard changes
          </Button>
        )}
      </div>
      {status && (
        <p className={`text-sm mb-2 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}

      <Preview text={text} page={template.placement === 'page'} />
    </section>
  );
}

// page: a website page, shown as the site shows it (with its bold and links).
function Preview({ text, page }: { text: FormText; page: boolean }) {
  return (
    <div className="mt-6">
      <p className="text-xs uppercase tracking-wide text-gray-400 mb-1">
        {page ? 'Preview: what the page shows' : 'Preview: what riders read'}
      </p>
      {page ? (
        <div className="bg-white text-black rounded p-4 max-h-96 overflow-y-auto text-sm [&_h3]:font-bold [&_h3]:mt-4 [&_p]:mb-3 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:mb-3 [&_a]:underline">
          <h2 className="font-semibold text-lg">{text.title}</h2>
          {text.subtitle && <p className="font-semibold">{text.subtitle}</p>}
          <PageDocument text={text} />
        </div>
      ) : (
        <FormDocument text={text} />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────
// The editor's fields
// ─────────────────────────────────────────────

// Sections are edited as plain text (see plainTextToBody) and converted back
// for the preview and the save, so a half-typed list is not reformatted under
// the cursor.
interface DraftSection {
  key: number;
  heading: string;
  body: string;
}

interface Draft {
  title: string;
  subtitle: string;
  agreement_label: string;
  sections: DraftSection[];
}

let nextSectionKey = 0;

function emptyText(): FormText {
  return { title: '', subtitle: null, agreement_label: '', sections: [{ heading: null, body: [] }] };
}

function toDraft(text: FormText): Draft {
  return {
    title: text.title,
    subtitle: text.subtitle ?? '',
    agreement_label: text.agreement_label ?? '',
    sections: text.sections.map((s) => ({ key: nextSectionKey++, heading: s.heading ?? '', body: bodyToPlainText(s.body) })),
  };
}

// The same trimming the server does, so "changed" means what it will mean
// there. A page has no agreement statement.
function fromDraft(draft: Draft, response: FormResponse): FormText {
  return {
    title: draft.title.trim(),
    subtitle: draft.subtitle.trim() || null,
    agreement_label: response === 'none' ? null : draft.agreement_label.trim(),
    sections: draft.sections.map((s) => ({ heading: s.heading.trim() || null, body: plainTextToBody(s.body) })),
  };
}

function FormTextFields({ response, draft, onChange }: { response: FormResponse; draft: Draft; onChange: (draft: Draft) => void }) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  const setSection = (i: number, patch: Partial<DraftSection>) =>
    set({ sections: draft.sections.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, by: number) => {
    const sections = [...draft.sections];
    [sections[i], sections[i + by]] = [sections[i + by], sections[i]];
    set({ sections });
  };

  return (
    <div className="grid gap-4 mb-4">
      <label className="grid gap-1 text-sm">
        <span className="font-medium">Title</span>
        <input className="border rounded px-3 py-2" value={draft.title} onChange={(e) => set({ title: e.target.value })} />
      </label>
      <label className="grid gap-1 text-sm">
        <span className="font-medium">Subtitle (optional)</span>
        <input
          className="border rounded px-3 py-2"
          value={draft.subtitle}
          onChange={(e) => set({ subtitle: e.target.value })}
        />
      </label>

      <fieldset className="grid gap-3">
        <legend className="text-sm font-medium mb-1">Sections</legend>
        <p className="text-xs text-gray-400 -mt-1">
          Leave a blank line between paragraphs. Start a line with "- " to make it a bullet point.
          {response === 'none' && ' On a page, **bold** makes text bold and [text](/privacy-policy) or [text](https://…) makes a link.'}
        </p>
        <p className="text-xs text-gray-400 -mt-1">
          Placeholders, which become the organization's details:{' '}
          {PLACEHOLDERS.map((p, i) => (
            <span key={p.placeholder}>
              {i > 0 && '; '}
              <code className="text-brand-gold">{p.placeholder}</code> {p.meaning}
            </span>
          ))}
          .
        </p>
        {draft.sections.map((section, i) => (
          <div key={section.key} className="border border-white/15 rounded p-3 grid gap-2">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="font-medium">Section {i + 1}</span>
              <span className="flex gap-3 text-gray-300">
                <button type="button" className="hover:text-brand-gold disabled:opacity-30" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move section ${i + 1} up`}>
                  ↑
                </button>
                <button
                  type="button"
                  className="hover:text-brand-gold disabled:opacity-30"
                  disabled={i === draft.sections.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label={`Move section ${i + 1} down`}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="text-red-400 hover:underline disabled:opacity-30"
                  disabled={draft.sections.length === 1}
                  onClick={() => set({ sections: draft.sections.filter((_, j) => j !== i) })}
                >
                  Remove
                </button>
              </span>
            </div>
            <input
              className="border rounded px-3 py-2 text-sm"
              placeholder="Heading (optional)"
              aria-label={`Section ${i + 1} heading`}
              value={section.heading}
              onChange={(e) => setSection(i, { heading: e.target.value })}
            />
            <textarea
              className="border rounded px-3 py-2 text-sm min-h-[8rem] w-full min-w-0"
              aria-label={`Section ${i + 1} text`}
              value={section.body}
              onChange={(e) => setSection(i, { body: e.target.value })}
            />
          </div>
        ))}
        <button
          type="button"
          className="justify-self-start text-sm text-gray-300 hover:text-brand-gold hover:underline"
          onClick={() => set({ sections: [...draft.sections, { key: nextSectionKey++, heading: '', body: '' }] })}
        >
          + Add section
        </button>
      </fieldset>

      {response !== 'none' && (
        <label className="grid gap-1 text-sm">
          <span className="font-medium">{AGREEMENT_LABEL[response].label}</span>
          <span className="text-xs text-gray-400">{AGREEMENT_LABEL[response].help}</span>
          <input
            className="border rounded px-3 py-2"
            value={draft.agreement_label}
            onChange={(e) => set({ agreement_label: e.target.value })}
          />
        </label>
      )}
    </div>
  );
}
