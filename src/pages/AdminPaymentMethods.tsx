import { ReactNode, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';
import { callAdmin, formatDateTime } from '../lib/adminApi';

type Environment = 'sandbox' | 'production';
type ValueScope = Environment | 'all';

interface EnvironmentRule {
  pattern?: string;
  message?: string;
  placeholder?: string;
}

interface PaymentField {
  key: string;
  label: string;
  input: 'text' | 'secret' | 'select';
  options: { value: string; label: string }[] | null;
  required: boolean;
  per_environment: boolean;
  pattern: string | null;
  pattern_message: string | null;
  environment_rules: Partial<Record<Environment, EnvironmentRule>> | null;
  placeholder: string | null;
  help: string | null;
  default_value: string | null;
}

interface PaymentType {
  key: string;
  name: string;
  kind: 'online' | 'offline';
  description: string | null;
  environments: boolean;
  active: boolean;
  // The function that receives this provider's webhooks, if any.
  webhook_path: string | null;
  fields: PaymentField[];
}

interface SavedValue {
  value: string | null;
  saved: boolean;
}

interface PassedTest {
  tested_at: string;
  tested_by_name: string | null;
  message: string | null;
}

interface OrgPayments {
  organization_id: string;
  organization_name: string;
  online_type: string | null;
  online_environment: Environment | null;
  offline_types: string[];
  values: Record<string, Partial<Record<ValueScope, Record<string, SavedValue>>>>;
  tests: Record<string, Partial<Record<ValueScope, PassedTest>>>;
}

interface PaymentSetup {
  types: PaymentType[];
  organizations: OrgPayments[];
}

// Form values per type, then per environment ('all' for shared fields).
type Drafts = Record<string, Partial<Record<ValueScope, Record<string, string>>>>;

interface TestResult {
  // The form values the result applies to; editing them makes it stale.
  snapshot: string;
  passed: boolean;
  message: string;
}

const ENVIRONMENTS: Environment[] = ['production', 'sandbox'];
const ENVIRONMENT_LABELS: Record<Environment, string> = { sandbox: 'Sandbox', production: 'Production' };
const inputClass = 'border rounded px-3 py-2 w-full min-w-0';

const scopesOf = (type: PaymentType): ValueScope[] => (type.environments ? ['all', ...ENVIRONMENTS] : ['all']);
const fieldsIn = (type: PaymentType, scope: ValueScope) =>
  type.fields.filter((f) => f.per_environment === (scope !== 'all'));
const saved = (org: OrgPayments, type: string, scope: ValueScope, field: string) => org.values[type]?.[scope]?.[field];

function draftsOf(org: OrgPayments, types: PaymentType[]): Drafts {
  return Object.fromEntries(
    types.map((type) => [
      type.key,
      Object.fromEntries(
        scopesOf(type).map((scope) => [
          scope,
          Object.fromEntries(
            fieldsIn(type, scope).map((f) => [
              f.key,
              f.input === 'secret' ? '' : (saved(org, type.key, scope, f.key)?.value ?? f.default_value ?? ''),
            ]),
          ),
        ]),
      ),
    ]),
  );
}

// Whether a type's required fields are filled in for an environment, from the
// form (or, with no drafts, from what's saved).
function isComplete(org: OrgPayments, type: PaymentType, environment: Environment | null, drafts?: Drafts) {
  const scopes: ValueScope[] = environment ? ['all', environment] : ['all'];
  return scopes.every((scope) =>
    fieldsIn(type, scope)
      .filter((f) => f.required)
      .every((f) => {
        const typed = drafts?.[type.key]?.[scope]?.[f.key]?.trim();
        const stored = saved(org, type.key, scope, f.key)?.saved;
        if (!drafts) return !!stored;
        return f.input === 'secret' ? !!typed || !!stored : !!typed;
      }),
  );
}

// The values a connection test sends for one environment: shared fields and
// that environment's fields together.
function testValues(type: PaymentType, environment: Environment | null, drafts: Drafts) {
  return { ...(drafts[type.key]?.all ?? {}), ...(environment ? (drafts[type.key]?.[environment] ?? {}) : {}) };
}

// Whether the form differs from what's saved for these scopes.
function changedFromSaved(org: OrgPayments, type: PaymentType, scopes: ValueScope[], drafts: Drafts, types: PaymentType[]) {
  const initial = draftsOf(org, types);
  return scopes.some((scope) =>
    fieldsIn(type, scope).some(
      (f) => (drafts[type.key]?.[scope]?.[f.key] ?? '').trim() !== (initial[type.key]?.[scope]?.[f.key] ?? '').trim(),
    ),
  );
}

// Payment Methods (migration 0026). Each organization's live setup is shown
// read-only; Change opens the form, and Cancel (or leaving the page) drops
// anything unsaved.
//
// In the form, one card payment type is chosen from a dropdown built from the
// payment type definitions, with its Sandbox and Production credentials and
// the environment in use. Values saved for other types and environments are
// kept as they are. Turning on a different type or environment, or changing
// the credentials in use, needs a passing "Test connection" of exactly those
// values first — checked again by save_organization_payments. Secrets are
// write-only: never sent back to the browser, and a blank field keeps them.
export default function AdminPaymentMethods() {
  const [setup, setSetup] = useState<PaymentSetup>();
  const [error, setError] = useState<string>();

  async function load() {
    const { data, error: rpcError } = await supabase.rpc('list_payment_setup');
    if (rpcError) setError(rpcError.message);
    else setSetup(data as PaymentSetup);
  }

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Payment Methods</h1>
      <p className="text-sm text-gray-400 mb-6">
        How each organization takes payment. Each organization uses one card payment type, with Sandbox (testing) and
        Production credentials; a connection test must pass before a change is saved. Who is offered check payment is
        set on{' '}
        <Link to="/admin/check-payments" className="underline hover:text-brand-gold">
          Check Payments
        </Link>
        .
      </p>

      {!setup && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {error && <p className="text-sm text-red-400">Couldn't load payment methods: {error}</p>}

      <div className="grid gap-6">
        {setup?.organizations.map((org) => (
          <OrganizationPayments key={org.organization_id} org={org} types={setup.types} onSaved={load} />
        ))}
      </div>
    </div>
  );
}

function OrganizationPayments({ org, types, onSaved }: { org: OrgPayments; types: PaymentType[]; onSaved: () => void }) {
  const [changing, setChanging] = useState(false);
  const [notice, setNotice] = useState<string>();

  return (
    <section className="border rounded p-4" aria-label={org.organization_name}>
      <h2 className="font-display font-extrabold text-lg mb-4">{org.organization_name}</h2>
      {changing ? (
        <ChangeForm
          org={org}
          types={types}
          onCancel={() => setChanging(false)}
          onSaved={() => {
            setChanging(false);
            setNotice('Saved!');
            onSaved();
          }}
        />
      ) : (
        <Summary
          org={org}
          types={types}
          notice={notice}
          onChange={() => {
            setNotice(undefined);
            setChanging(true);
          }}
        />
      )}
    </section>
  );
}

function Summary({
  org,
  types,
  notice,
  onChange,
}: {
  org: OrgPayments;
  types: PaymentType[];
  notice?: string;
  onChange: () => void;
}) {
  const online = types.find((t) => t.key === org.online_type);
  const environment = org.online_environment;
  const lastTest = online ? org.tests[online.key]?.[environment ?? 'all'] : undefined;
  const setUp = types
    .filter((t) => t.kind === 'online')
    .flatMap((t) =>
      t.environments
        ? ENVIRONMENTS.filter((env) => isComplete(org, t, env)).map((env) => `${t.name} ${ENVIRONMENT_LABELS[env]}`)
        : isComplete(org, t, null) && Object.keys(org.values[t.key] ?? {}).length
          ? [t.name]
          : [],
    );

  return (
    <div className="grid gap-3 text-sm">
      <dl className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
        <dt className="text-gray-400">Card payments</dt>
        <dd>
          {online ? (
            <>
              <span className="font-medium">{online.name}</span>
              {environment && <span> · {ENVIRONMENT_LABELS[environment]}</span>}
              {environment === 'sandbox' && (
                <span className="block mt-1 text-amber-300" role="note">
                  Test mode — customers aren't charged.
                </span>
              )}
            </>
          ) : (
            <span className="text-red-400">Off — customers can't pay by card</span>
          )}
        </dd>

        {online && (
          <>
            <dt className="text-gray-400">Connection</dt>
            <dd>
              {lastTest
                ? `Verified ${formatDateTime(lastTest.tested_at)}${lastTest.tested_by_name ? ` by ${lastTest.tested_by_name}` : ''}`
                : 'Not verified yet'}
            </dd>
          </>
        )}

        {types
          .filter((t) => t.kind === 'offline' && (t.active || org.offline_types.includes(t.key)))
          .map((t) => (
            <FragmentRow key={t.key} label={`${t.name} payments`} value={org.offline_types.includes(t.key) ? 'Accepted' : 'Not accepted'} />
          ))}

        <dt className="text-gray-400">Credentials saved</dt>
        <dd>{setUp.length ? setUp.join(', ') : 'None'}</dd>
      </dl>

      {notice && (
        <p className="text-sm" role="status">
          {notice}
        </p>
      )}
      <div>
        <Button onClick={onChange}>Change</Button>
      </div>
    </div>
  );
}

function FragmentRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-gray-400">{label}</dt>
      <dd>{value}</dd>
    </>
  );
}

function ChangeForm({
  org,
  types,
  onCancel,
  onSaved,
}: {
  org: OrgPayments;
  types: PaymentType[];
  onCancel: () => void;
  onSaved: () => void;
}) {
  const onlineChoices = types.filter((t) => t.kind === 'online' && (t.active || t.key === org.online_type));
  const offlineChoices = types.filter((t) => t.kind === 'offline' && (t.active || org.offline_types.includes(t.key)));

  const [onlineType, setOnlineType] = useState(org.online_type ?? '');
  const [environments, setEnvironments] = useState<Record<string, Environment>>(() =>
    Object.fromEntries(
      onlineChoices
        .filter((t) => t.environments)
        .map((t) => [
          t.key,
          t.key === org.online_type && org.online_environment
            ? org.online_environment
            : isComplete(org, t, 'production') || !isComplete(org, t, 'sandbox')
              ? 'production'
              : 'sandbox',
        ]),
    ),
  );
  const [offlineTypes, setOfflineTypes] = useState<string[]>(org.offline_types);
  const [drafts, setDrafts] = useState<Drafts>(() => draftsOf(org, types));
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const [testing, setTesting] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  const selected = types.find((t) => t.key === onlineType);
  const environment = selected?.environments ? environments[selected.key] : null;
  const testKey = (type: PaymentType, env: Environment | null) => `${type.key}:${env ?? 'all'}`;
  const snapshotOf = (type: PaymentType, env: Environment | null) => JSON.stringify(testValues(type, env, drafts));
  const testFor = (type: PaymentType, env: Environment | null) => {
    const result = tests[testKey(type, env)];
    return result && result.snapshot === snapshotOf(type, env) ? result : undefined;
  };

  // What saving needs: required fields for the environment in use, and a
  // passing test when the type, environment or credentials in use change.
  const liveChanged =
    !!selected &&
    (selected.key !== org.online_type ||
      environment !== (org.online_environment ?? null) ||
      changedFromSaved(org, selected, environment ? ['all', environment] : ['all'], drafts, types));
  const complete = !selected || isComplete(org, selected, environment, drafts);
  const needsTest = !!selected && liveChanged;
  const tested = !!selected && !!testFor(selected, environment)?.passed;
  const blockedReason = !complete
    ? `Fill in every required ${selected?.name}${environment ? ` ${ENVIRONMENT_LABELS[environment]}` : ''} field.`
    : needsTest && !tested
      ? `Test the ${selected?.name}${environment ? ` ${ENVIRONMENT_LABELS[environment]}` : ''} connection to save.`
      : undefined;

  const unsaved = useMemo(
    () =>
      (onlineType || null) !== org.online_type ||
      liveChanged ||
      offlineTypes.slice().sort().join() !== org.offline_types.slice().sort().join() ||
      types.some((t) => changedFromSaved(org, t, scopesOf(t), drafts, types)),
    [onlineType, org, liveChanged, offlineTypes, types, drafts],
  );

  // Leaving the page with unsaved changes asks first.
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  function setValue(typeKey: string, scope: ValueScope, field: string, value: string) {
    setError(undefined);
    setDrafts((prev) => ({ ...prev, [typeKey]: { ...prev[typeKey], [scope]: { ...prev[typeKey]?.[scope], [field]: value } } }));
  }

  async function runTest(type: PaymentType, env: Environment | null) {
    const key = testKey(type, env);
    const snapshot = snapshotOf(type, env);
    setTesting(key);
    setError(undefined);
    try {
      const result = await callAdmin<{ passed: boolean; message: string }>('test-payment-connection', {
        organization_id: org.organization_id,
        payment_type: type.key,
        environment: env,
        values: testValues(type, env, drafts),
      });
      setTests((prev) => ({ ...prev, [key]: { snapshot, passed: result.passed, message: result.message } }));
    } catch (e) {
      setTests((prev) => ({ ...prev, [key]: { snapshot, passed: false, message: (e as Error).message } }));
    } finally {
      setTesting(undefined);
    }
  }

  async function save() {
    const envLabel = environment ? ` ${ENVIRONMENT_LABELS[environment]}` : '';
    const confirmation = !selected
      ? org.online_type
        ? `Turn off card payments for ${org.organization_name}? Customers won't be able to pay by card.`
        : null
      : selected.key !== org.online_type || environment !== org.online_environment
        ? environment === 'sandbox'
          ? `Use ${selected.name} Sandbox for ${org.organization_name}? Customers won't be charged until you switch to Production.`
          : `Switch ${org.organization_name} card payments to ${selected.name}${envLabel}?`
        : null;
    if (confirmation && !window.confirm(confirmation)) return;

    setSaving(true);
    setError(undefined);
    const edited = [selected, ...types.filter((t) => offlineTypes.includes(t.key))].filter(
      (t): t is PaymentType => !!t && t.fields.length > 0,
    );
    const { error: rpcError } = await supabase.rpc('save_organization_payments', {
      p_organization_id: org.organization_id,
      p_online_type: selected?.key ?? null,
      p_environment: environment,
      p_offline_types: offlineTypes,
      p_values: Object.fromEntries(edited.map((t) => [t.key, drafts[t.key] ?? {}])),
    });
    setSaving(false);
    if (rpcError) setError(rpcError.message);
    else onSaved();
  }

  return (
    <div className="grid gap-4">
      <label className="grid gap-1 text-sm max-w-sm">
        <span className="font-medium">Card payment type</span>
        <select
          className="border rounded px-3 py-2"
          value={onlineType}
          onChange={(e) => {
            setError(undefined);
            setOnlineType(e.target.value);
          }}
        >
          <option value="">Off — no card payments</option>
          {onlineChoices.map((type) => {
            const ready = type.environments
              ? ENVIRONMENTS.some((env) => isComplete(org, type, env))
              : isComplete(org, type, null) && !!org.values[type.key];
            return (
              <option key={type.key} value={type.key}>
                {type.name}
                {ready ? ' (set up)' : ''}
              </option>
            );
          })}
        </select>
      </label>

      {selected && (
        <div className="grid gap-4">
          {selected.description && <p className="text-xs text-gray-400 -mt-2">{selected.description}</p>}

          {selected.environments && environment && (
            <fieldset>
              <legend className="text-sm font-medium mb-1">Environment in use</legend>
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
                {ENVIRONMENTS.map((env) => (
                  <label key={env} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name={`environment-${org.organization_id}`}
                      checked={environment === env}
                      onChange={() => {
                        setError(undefined);
                        setEnvironments((prev) => ({ ...prev, [selected.key]: env }));
                      }}
                    />
                    {ENVIRONMENT_LABELS[env]}
                    {env === 'sandbox' && <span className="text-xs text-gray-400">(testing — customers aren't charged)</span>}
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          {fieldsIn(selected, 'all').length > 0 && (
            <FieldGroup
              title={selected.name}
              type={selected}
              scope="all"
              org={org}
              values={drafts[selected.key]?.all ?? {}}
              onChange={(field, value) => setValue(selected.key, 'all', field, value)}
            />
          )}

          {(selected.environments ? [environment!, ...ENVIRONMENTS.filter((e) => e !== environment)] : [null]).map((env) => {
            const scope: ValueScope = env ?? 'all';
            if (env === null && fieldsIn(selected, 'all').length === 0) return null;
            const result = testFor(selected, env);
            const key = testKey(selected, env);
            const lastPassed = org.tests[selected.key]?.[scope];
            return (
              <FieldGroup
                key={scope}
                title={env ? `${selected.name} ${ENVIRONMENT_LABELS[env]}${env === environment ? ' — in use' : ''}` : selected.name}
                type={selected}
                scope={scope}
                org={org}
                values={drafts[selected.key]?.[scope] ?? {}}
                onChange={(field, value) => setValue(selected.key, scope, field, value)}
                footer={
                  <div className="grid gap-1 text-sm">
                    {selected.webhook_path && env && (
                      <p className="text-xs text-gray-400 mb-2">
                        Webhook endpoint — add it in the {selected.name} dashboard, sending payment_intent.succeeded,
                        payment_intent.payment_failed, payment_intent.canceled and charge.refunded:{' '}
                        <code className="break-all select-all text-gray-200">
                          {`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${selected.webhook_path}?organization=${org.organization_id}&environment=${env}`}
                        </code>
                      </p>
                    )}
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        className="border border-brand-gold text-brand-gold rounded px-3 py-1.5 hover:bg-brand-gold hover:text-brand-black disabled:opacity-50"
                        disabled={!!testing || !isComplete(org, selected, env, drafts)}
                        onClick={() => runTest(selected, env)}
                      >
                        {testing === key ? 'Testing…' : `Test ${env ? ENVIRONMENT_LABELS[env] : ''} connection`.replace('  ', ' ')}
                      </button>
                      {!result && lastPassed && (
                        <span className="text-xs text-gray-400">
                          Last verified {formatDateTime(lastPassed.tested_at)}
                        </span>
                      )}
                    </div>
                    {result && (
                      <p className={result.passed ? 'text-green-400' : 'text-red-400'} role={result.passed ? 'status' : 'alert'}>
                        {result.passed ? '✓ ' : '✕ '}
                        {result.message}
                      </p>
                    )}
                  </div>
                }
              />
            );
          })}
        </div>
      )}

      {offlineChoices.map((type) => {
        const on = offlineTypes.includes(type.key);
        return (
          <div key={type.key}>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={on}
                onChange={(e) => {
                  setError(undefined);
                  setOfflineTypes((prev) => (e.target.checked ? [...prev, type.key] : prev.filter((k) => k !== type.key)));
                }}
              />
              Accept {type.name.toLowerCase()} payments
            </label>
            {on && fieldsIn(type, 'all').length > 0 && (
              <div className="mt-3">
                <FieldGroup
                  title={type.name}
                  type={type}
                  scope="all"
                  org={org}
                  values={drafts[type.key]?.all ?? {}}
                  onChange={(field, value) => setValue(type.key, 'all', field, value)}
                />
              </div>
            )}
          </div>
        );
      })}

      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      {blockedReason && <p className="text-sm text-gray-400">{blockedReason}</p>}
      <div className="flex flex-wrap gap-3">
        <Button onClick={save} isDisabled={saving || !!testing || !!blockedReason || !unsaved}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        <button type="button" className="text-sm text-gray-300 hover:text-brand-gold px-2" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function FieldGroup({
  title,
  type,
  scope,
  org,
  values,
  onChange,
  footer,
}: {
  title: string;
  type: PaymentType;
  scope: ValueScope;
  org: OrgPayments;
  values: Record<string, string>;
  onChange: (field: string, value: string) => void;
  footer?: ReactNode;
}) {
  const env = scope === 'all' ? null : scope;
  return (
    <fieldset className="border border-white/15 rounded p-4" aria-label={title}>
      <legend className="font-medium px-1">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {fieldsIn(type, scope).map((field) => {
          const isSaved = !!saved(org, type.key, scope, field.key)?.saved;
          const rule = env ? field.environment_rules?.[env] : undefined;
          const id = `${org.organization_id}-${type.key}-${scope}-${field.key}`;
          return (
            <div key={field.key} className="grid gap-1 text-sm content-start">
              <label htmlFor={id}>
                {field.label}
                {field.required && (
                  <span className="text-gray-400" aria-hidden="true">
                    {' '}
                    *
                  </span>
                )}
              </label>
              {field.input === 'select' ? (
                <select
                  id={id}
                  className="border rounded px-3 py-2"
                  value={values[field.key] ?? ''}
                  onChange={(e) => onChange(field.key, e.target.value)}
                >
                  {!field.required && <option value="">—</option>}
                  {(field.options ?? []).map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={id}
                  type={field.input === 'secret' ? 'password' : 'text'}
                  className={inputClass}
                  value={values[field.key] ?? ''}
                  placeholder={
                    field.input === 'secret'
                      ? isSaved
                        ? 'Saved — leave blank to keep it'
                        : 'Not set'
                      : (rule?.placeholder ?? field.placeholder ?? undefined)
                  }
                  onChange={(e) => onChange(field.key, e.target.value)}
                  autoComplete={field.input === 'secret' ? 'new-password' : 'off'}
                />
              )}
              {field.help && <span className="text-xs text-gray-400">{field.help}</span>}
            </div>
          );
        })}
      </div>
      {footer && <div className="mt-3">{footer}</div>}
    </fieldset>
  );
}
