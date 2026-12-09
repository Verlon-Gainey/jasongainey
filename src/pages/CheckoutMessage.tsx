import { useEffect, useState } from 'react';
import { supabase } from '../lib/supabaseClient';
import { Button } from '../components/ui/button';
import { getFunctionErrorMessage } from '../lib/functionError';

interface OrganizationMessage {
  id: string;
  name: string;
  checkout_message: string | null;
}

const MAX_LENGTH = 500;

// Checkout Page Message (migration 0031): each organization's message, shown
// in a gold frame on the checkout page for its lessons — e.g. how far out
// scheduling is. Org admins change their own organization's; site admins any.
// Leaving it blank or removing it means checkout shows no message or frame.
// Saves go through update-organization-settings, which checks who may change
// which organization and records the change in the audit log.
export default function CheckoutMessage() {
  const [organizations, setOrganizations] = useState<OrganizationMessage[]>();
  const [error, setError] = useState<string>();

  async function load() {
    const { data, error: invokeError } = await supabase.functions.invoke('update-organization-settings', {
      body: { action: 'list_checkout_messages' },
    });
    if (invokeError) setError(await getFunctionErrorMessage(invokeError));
    else setOrganizations(data.organizations ?? []);
  }

  useEffect(() => {
    load();
  }, []);

  return (
    <div className="max-w-3xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-2">Checkout Page Message</h1>
      <p className="text-sm text-gray-400 mb-6">
        Shown in a gold frame on the checkout page for {organizations && organizations.length > 1 ? "each organization's" : "your organization's"}{' '}
        orders. Leave it blank or remove it, and checkout shows no message at all.
      </p>

      {!organizations && !error && <p className="text-sm text-gray-400">Loading…</p>}
      {error && (
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the message: {error}
        </p>
      )}
      {organizations?.map((organization) => (
        <MessageForm key={organization.id} organization={organization} onSaved={load} />
      ))}
    </div>
  );
}

function MessageForm({ organization, onSaved }: { organization: OrganizationMessage; onSaved: () => void }) {
  const saved = organization.checkout_message ?? '';
  const [message, setMessage] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  useEffect(() => setMessage(organization.checkout_message ?? ''), [organization]);

  const preview = message.trim();
  const changed = preview !== saved.trim();

  async function save(next: string) {
    setSaving(true);
    setStatus(undefined);
    const { error } = await supabase.functions.invoke('update-organization-settings', {
      body: { action: 'save_checkout_message', organization_id: organization.id, checkout_message: next },
    });
    setSaving(false);
    if (error) {
      setStatus({ ok: false, text: await getFunctionErrorMessage(error) });
      return;
    }
    setStatus({ ok: true, text: next.trim() ? 'Saved!' : 'Message removed. Checkout shows no message.' });
    onSaved();
  }

  return (
    <section className="border border-white/15 rounded p-4 mb-4" aria-label={organization.name}>
      <h2 className="font-display font-extrabold text-lg mb-3">{organization.name}</h2>

      <label className="grid gap-1 text-sm mb-3">
        <span className="font-medium">Checkout Page Message</span>
        <textarea
          className="border rounded px-3 py-2 min-h-[5rem] w-full min-w-0"
          maxLength={MAX_LENGTH}
          value={message}
          placeholder="No message — nothing is shown at checkout"
          onChange={(e) => {
            setStatus(undefined);
            setMessage(e.target.value);
          }}
        />
        <span className="text-xs text-gray-400 justify-self-end">
          {message.length}/{MAX_LENGTH}
        </span>
      </label>

      {preview ? (
        <div className="mb-3">
          <p className="text-xs uppercase tracking-wide text-gray-400 mb-1">Checkout preview</p>
          <div className="border-2 border-brand-gold rounded p-5" role="note" aria-label="Checkout preview">
            <p className="font-display font-extrabold text-2xl text-brand-gold whitespace-pre-line break-words">{preview}</p>
          </div>
        </div>
      ) : (
        <p className="text-sm text-gray-400 mb-3">Nothing will be shown at checkout.</p>
      )}

      {status && (
        <p className={`text-sm mb-2 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => save(message)} isDisabled={saving || !changed}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        {saved.trim() && (
          <button
            type="button"
            className="text-sm text-red-400 hover:underline disabled:opacity-50"
            disabled={saving}
            onClick={() => {
              setMessage('');
              save('');
            }}
          >
            Remove message
          </button>
        )}
      </div>
    </section>
  );
}
