import { ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import OrganizationSelect, {
  useSelectedOrganization,
} from "../components/dashboard/OrganizationSelect";
import {
  callAdmin,
  centsToDollars,
  dollarsToCents,
  inputClass,
} from "../lib/adminApi";

// Fees: amounts an organization adds to its orders on top of the price, such
// as a 3% credit card fee (migration fee_rules, manage-fees). Each fee is its
// own line on the order. For org admins (their own organization) and site
// admins (any). Orders keep the fees they were priced with, so editing a fee
// only changes orders from now on. A fee an order has can be turned off but
// not deleted.

interface FeeRule {
  id: string;
  organization_id: string;
  name: string;
  percent_bps: number | null;
  flat_cents: number | null;
  applies_to: "all" | "chosen";
  service_ids: string[];
  lesson_category_ids: string[];
  service_category_ids: string[];
  condition: "always" | "card";
  skip_debit_and_prepaid: boolean;
  min_purchase_cents: number | null;
  max_purchase_cents: number | null;
  active: boolean;
  deletable: boolean;
}

interface Option {
  id: string;
  name: string;
  active?: boolean;
}

interface Organization {
  id: string;
  name: string;
  card_processor: "authnet" | "stripe" | null;
  card_funding_reported: boolean;
}

interface FeeData {
  organizations: Organization[];
  rules: FeeRule[];
  services: Option[];
  lesson_categories: Option[];
  service_categories: Option[];
}

const PROCESSOR_NAMES = { authnet: "Authorize.net", stripe: "Stripe" };

function amountText(rule: Pick<FeeRule, "percent_bps" | "flat_cents">) {
  return [
    rule.percent_bps ? `${rule.percent_bps / 100}%` : null,
    rule.flat_cents ? `$${centsToDollars(rule.flat_cents)}` : null,
  ]
    .filter(Boolean)
    .join(" + ");
}

function whenText(rule: FeeRule) {
  if (rule.condition === "always") return "Every order";
  return rule.skip_debit_and_prepaid
    ? "Paying by credit card (not debit or prepaid)"
    : "Paying by card";
}

export default function Fees() {
  const [data, setData] = useState<FeeData>();
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      setData(await callAdmin<FeeData>("manage-fees", { action: "list" }));
      setError(undefined);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const [selected, setSelected] = useSelectedOrganization(data?.organizations);
  const organization = data?.organizations.find((o) => o.id === selected);
  const [editing, setEditing] = useState<string | "new">();
  const [notice, setNotice] = useState<string>();
  const rules = (data?.rules ?? []).filter(
    (r) => r.organization_id === selected,
  );

  function done(message: string) {
    setEditing(undefined);
    setNotice(message);
    load();
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Fees</h1>
      <p className="text-sm text-gray-400 mb-4">
        Amounts added to an order on top of its price, such as a credit card
        fee. Each fee shows as its own line at checkout, on the order and in its
        emails. A coupon can be set to waive them. Changes apply to new orders
        only.
      </p>
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load fees: {error}
        </p>
      )}
      {!data && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {data && organization && (
        <>
          <OrganizationSelect
            organizations={data.organizations}
            value={selected}
            onChange={(id) => {
              setEditing(undefined);
              setNotice(undefined);
              setSelected(id);
            }}
          />
          {notice && (
            <p className="text-sm mb-4" role="status">
              {notice}
            </p>
          )}

          {editing === "new" ? (
            <FeeEditor
              data={data}
              organization={organization}
              onCancel={() => setEditing(undefined)}
              onDone={done}
            />
          ) : (
            <div className="mb-4">
              <Button
                onClick={() => {
                  setNotice(undefined);
                  setEditing("new");
                }}
              >
                + Add fee
              </Button>
            </div>
          )}

          <ul className="grid gap-3">
            {rules.map((rule) =>
              editing === rule.id ? (
                <li key={rule.id}>
                  <FeeEditor
                    data={data}
                    organization={organization}
                    rule={rule}
                    onCancel={() => setEditing(undefined)}
                    onDone={done}
                  />
                </li>
              ) : (
                <FeeCard
                  key={rule.id}
                  data={data}
                  organization={organization}
                  rule={rule}
                  onEdit={() => {
                    setNotice(undefined);
                    setEditing(rule.id);
                  }}
                />
              ),
            )}
            {rules.length === 0 && editing !== "new" && (
              <li className="text-sm text-gray-400 border border-white/15 rounded px-4 py-3">
                No fees.
              </li>
            )}
          </ul>
        </>
      )}
    </div>
  );
}

// Why a card fee that skips debit cards is never charged, when it isn't.
function neverChargedNote(
  organization: Organization,
  rule: Pick<FeeRule, "condition" | "skip_debit_and_prepaid">,
) {
  if (
    rule.condition !== "card" ||
    !rule.skip_debit_and_prepaid ||
    organization.card_funding_reported
  )
    return null;
  return organization.card_processor
    ? `${PROCESSOR_NAMES[organization.card_processor]} doesn't say whether a card is credit, debit or prepaid, and this site's card lookup isn't set up yet, so this fee isn't charged. Ask the site's administrator.`
    : "Card payments are off, so this fee is never charged.";
}

function FeeCard({
  data,
  organization,
  rule,
  onEdit,
}: {
  data: FeeData;
  organization: Organization;
  rule: FeeRule;
  onEdit: () => void;
}) {
  const names = (options: Option[], ids: string[]) =>
    ids
      .map((id) => options.find((o) => o.id === id)?.name ?? "Removed")
      .join(", ");
  const appliesTo =
    rule.applies_to === "all"
      ? "Everything bought"
      : [
          rule.service_category_ids.length > 0 &&
            names(data.service_categories, rule.service_category_ids),
          rule.lesson_category_ids.length > 0 &&
            names(data.lesson_categories, rule.lesson_category_ids),
          rule.service_ids.length > 0 && names(data.services, rule.service_ids),
        ]
          .filter(Boolean)
          .join(" · ");
  const range = [
    rule.min_purchase_cents !== null &&
      `from $${centsToDollars(rule.min_purchase_cents)}`,
    rule.max_purchase_cents !== null &&
      `up to $${centsToDollars(rule.max_purchase_cents)}`,
  ].filter(Boolean);
  const note = neverChargedNote(organization, rule);

  return (
    <li className="border border-white/15 rounded p-4" aria-label={rule.name}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium break-words">
            {rule.name}
            <span
              className={`ml-2 rounded px-2 py-0.5 text-xs ${rule.active ? "bg-brand-gold text-brand-black" : "bg-white/10"}`}
            >
              {rule.active ? "On" : "Off"}
            </span>
          </p>
          <p className="text-sm">
            {amountText(rule)} · {whenText(rule)}
          </p>
          <p className="text-sm text-gray-400 break-words">
            {appliesTo}
            {range.length > 0 && ` · purchases ${range.join(" ")}`}
          </p>
          {note && rule.active && (
            <p className="text-sm text-amber-300 mt-1">{note}</p>
          )}
        </div>
        <Button variant="outline" onClick={onEdit}>
          Edit
        </Button>
      </div>
    </li>
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <fieldset className="grid gap-2 border-t border-white/10 pt-4">
      <legend className="font-medium pr-2">{title}</legend>
      {hint && <p className="text-xs text-gray-400 -mt-1">{hint}</p>}
      {children}
    </fieldset>
  );
}

function PickList({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Option[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  if (options.length === 0) return null;
  const toggle = (id: string, on: boolean) =>
    onChange(on ? [...value, id] : value.filter((v) => v !== id));
  return (
    <details
      className="border border-white/15 rounded px-3 py-2"
      open={value.length > 0}
    >
      <summary className="cursor-pointer text-sm">
        {label}:{" "}
        <span className="text-gray-400">
          {value.length === 0 ? "none" : `${value.length} chosen`}
        </span>
      </summary>
      <div className="grid gap-1 mt-2 max-h-60 overflow-y-auto sm:grid-cols-2">
        {options.map((o) => (
          <label key={o.id} className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={value.includes(o.id)}
              onChange={(e) => toggle(o.id, e.target.checked)}
            />
            <span className="break-words">
              {o.name}
              {o.active === false && (
                <span className="text-gray-400"> · inactive</span>
              )}
            </span>
          </label>
        ))}
      </div>
    </details>
  );
}

interface Form {
  name: string;
  active: boolean;
  percent: string;
  flat: string;
  applies_to: "all" | "chosen";
  service_ids: string[];
  lesson_category_ids: string[];
  service_category_ids: string[];
  condition: "always" | "card";
  skip_debit_and_prepaid: boolean;
  min_purchase: string;
  max_purchase: string;
}

function toForm(r?: FeeRule): Form {
  return {
    name: r?.name ?? "",
    active: r?.active ?? true,
    percent: r?.percent_bps ? String(r.percent_bps / 100) : "",
    flat: r?.flat_cents ? centsToDollars(r.flat_cents) : "",
    applies_to: r?.applies_to ?? "all",
    service_ids: r?.service_ids ?? [],
    lesson_category_ids: r?.lesson_category_ids ?? [],
    service_category_ids: r?.service_category_ids ?? [],
    condition: r?.condition ?? "always",
    skip_debit_and_prepaid: r?.skip_debit_and_prepaid ?? false,
    min_purchase:
      r?.min_purchase_cents !== null && r?.min_purchase_cents !== undefined
        ? centsToDollars(r.min_purchase_cents)
        : "",
    max_purchase: r?.max_purchase_cents
      ? centsToDollars(r.max_purchase_cents)
      : "",
  };
}

function FeeEditor({
  data,
  organization,
  rule,
  onCancel,
  onDone,
}: {
  data: FeeData;
  organization: Organization;
  rule?: FeeRule;
  onCancel: () => void;
  onDone: (message: string) => void;
}) {
  const [form, setForm] = useState<Form>(() => toForm(rule));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const set = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  // What's still sold, plus anything already chosen so it can be unticked.
  const services = data.services.filter(
    (o) => o.active !== false || form.service_ids.includes(o.id),
  );
  const note = neverChargedNote(organization, form);

  const optionalCents = (
    value: string,
    label: string,
  ): number | null | string => {
    if (!value.trim()) return null;
    const cents = dollarsToCents(value);
    return cents === null
      ? `Enter ${label} as a dollar amount, e.g. 25.00.`
      : cents;
  };

  async function save() {
    setError(undefined);
    let percentBps: number | null = null;
    if (form.percent.trim()) {
      const percent = Number(form.percent);
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
        return setError("Enter a percentage between 0 and 100, e.g. 3.");
      }
      percentBps = Math.round(percent * 100);
    }
    const flat = optionalCents(form.flat, "the flat amount");
    if (typeof flat === "string") return setError(flat);
    const min = optionalCents(form.min_purchase, "the minimum purchase");
    if (typeof min === "string") return setError(min);
    const max = optionalCents(form.max_purchase, "the maximum purchase");
    if (typeof max === "string") return setError(max);

    setSaving(true);
    try {
      await callAdmin("manage-fees", {
        action: "save",
        rule: {
          id: rule?.id,
          organization_id: organization.id,
          name: form.name.trim(),
          active: form.active,
          percent_bps: percentBps,
          flat_cents: flat,
          applies_to: form.applies_to,
          service_ids: form.service_ids,
          lesson_category_ids: form.lesson_category_ids,
          service_category_ids: form.service_category_ids,
          condition: form.condition,
          skip_debit_and_prepaid: form.skip_debit_and_prepaid,
          min_purchase_cents: min,
          max_purchase_cents: max,
        },
      });
      onDone(
        `${form.name.trim()} ${rule ? "saved" : "added"} for ${organization.name}.`,
      );
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  async function remove() {
    if (!rule || !window.confirm(`Delete the fee ${rule.name}?`)) return;
    setSaving(true);
    setError(undefined);
    try {
      await callAdmin("manage-fees", { action: "delete", rule_id: rule.id });
      onDone(`${rule.name} deleted.`);
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  const radio = "flex items-center gap-2 text-sm";

  return (
    <div className="border border-brand-gold/60 rounded p-4 grid gap-4 mb-4">
      <h2 className="font-semibold">
        {rule ? `Edit ${rule.name}` : "New fee"}
      </h2>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm sm:col-span-2">
          <span>Name</span>
          <input
            className={`${inputClass} sm:max-w-sm`}
            value={form.name}
            maxLength={80}
            onChange={(e) => set("name", e.target.value)}
            placeholder="Credit card fee"
          />
          <span className="text-xs text-gray-400">
            Customers see this on the fee's line.
          </span>
        </label>
        <label className={radio}>
          <input
            type="checkbox"
            checked={form.active}
            onChange={(e) => set("active", e.target.checked)}
          />
          On
        </label>
      </div>

      <Section
        title="Amount"
        hint="A percentage of what the fee applies to, a flat amount once per order, or both."
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            <span>Percentage</span>
            <input
              className={inputClass}
              inputMode="decimal"
              value={form.percent}
              onChange={(e) => set("percent", e.target.value)}
              placeholder="e.g. 3"
            />
          </label>
          <label className="grid gap-1 text-sm">
            <span>Flat amount ($)</span>
            <input
              className={inputClass}
              inputMode="decimal"
              value={form.flat}
              onChange={(e) => set("flat", e.target.value)}
              placeholder="None"
            />
          </label>
        </div>
      </Section>

      <Section title="When">
        <label className={radio}>
          <input
            type="radio"
            checked={form.condition === "always"}
            onChange={() => set("condition", "always")}
          />
          On every order
        </label>
        <label className={radio}>
          <input
            type="radio"
            checked={form.condition === "card"}
            onChange={() => set("condition", "card")}
          />
          Only when paying by card
        </label>
        {form.condition === "card" && (
          <label className={`${radio} ml-6`}>
            <input
              type="checkbox"
              checked={form.skip_debit_and_prepaid}
              onChange={(e) => set("skip_debit_and_prepaid", e.target.checked)}
            />
            Not on debit or prepaid cards
          </label>
        )}
        {note && <p className="text-sm text-amber-300">{note}</p>}
        <p className="text-xs text-gray-400">
          A card fee is added when the card is charged, and the checkout page
          tells the customer about it first.
        </p>
      </Section>

      <Section title="Applies to">
        <label className={radio}>
          <input
            type="radio"
            checked={form.applies_to === "all"}
            onChange={() => set("applies_to", "all")}
          />
          Everything bought, packages included
        </label>
        <label className={radio}>
          <input
            type="radio"
            checked={form.applies_to === "chosen"}
            onChange={() => set("applies_to", "chosen")}
          />
          Only the services chosen here
        </label>
        {form.applies_to === "chosen" && (
          <div className="grid gap-2">
            <PickList
              label="Service categories"
              options={data.service_categories}
              value={form.service_category_ids}
              onChange={(ids) => set("service_category_ids", ids)}
            />
            <PickList
              label="Categories"
              options={data.lesson_categories}
              value={form.lesson_category_ids}
              onChange={(ids) => set("lesson_category_ids", ids)}
            />
            <PickList
              label="Services"
              options={services}
              value={form.service_ids}
              onChange={(ids) => set("service_ids", ids)}
            />
          </div>
        )}
      </Section>

      <Section
        title="Purchase amount"
        hint="Only charge the fee when what it applies to, after any coupon, is within this range. Leave blank for no limit."
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            <span>At least ($)</span>
            <input
              className={inputClass}
              inputMode="decimal"
              value={form.min_purchase}
              onChange={(e) => set("min_purchase", e.target.value)}
              placeholder="No minimum"
            />
          </label>
          <label className="grid gap-1 text-sm">
            <span>At most ($)</span>
            <input
              className={inputClass}
              inputMode="decimal"
              value={form.max_purchase}
              onChange={(e) => set("max_purchase", e.target.value)}
              placeholder="No maximum"
            />
          </label>
        </div>
      </Section>

      {error && (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} isDisabled={saving}>
          {saving ? "Saving…" : rule ? "Save fee" : "Add fee"}
        </Button>
        <button
          type="button"
          className="text-sm text-gray-400 hover:text-white"
          onClick={onCancel}
        >
          Cancel
        </button>
        {rule &&
          (rule.deletable ? (
            <button
              type="button"
              className="text-sm text-red-400 hover:underline ml-auto"
              onClick={remove}
              disabled={saving}
            >
              Delete fee
            </button>
          ) : (
            <span className="text-xs text-gray-400 ml-auto">
              Orders have this fee, so it can be turned off but not deleted.
            </span>
          ))}
      </div>
    </div>
  );
}
