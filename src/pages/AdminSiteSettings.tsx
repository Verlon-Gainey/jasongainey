import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { callAdmin, inputClass, TIMEZONES } from '../lib/adminApi';
import { Link } from 'react-router-dom';
import { MediaField } from '../components/pageEditor/editorParts';
import { SOCIAL_PLATFORMS } from '../lib/socialLinks';
import type { SocialLink } from '../lib/siteSettings';

interface Settings {
  site_name: string;
  email_from_name: string | null;
  email_from_address: string | null;
  social_links: SocialLink[];
  default_timezone: string;
  header_logo_path: string | null;
  footer_logo_path: string | null;
  footer_text: string | null;
  credit_line: string | null;
  sponsors_title: string | null;
  trademark_notice: string | null;
  favicon_path: string | null;
  accent_color: string;
  background_color: string;
  display_font: string;
  body_font: string;
  headline_font: string;
}

type SenderCheck = { status: 'verified' } | { status: 'unverified' | 'unknown'; message: string } | null;

// Site Settings (migration site_settings): the installation's own name, who
// its email comes from, its social links and the timezone new organizations
// start in. Site admins only. Saves go through manage-site-settings, which
// refuses a sender whose domain Resend hasn't verified and records the change.
export default function AdminSiteSettings() {
  const [saved, setSaved] = useState<Settings>();
  const [form, setForm] = useState<Settings>();
  const [platforms, setPlatforms] = useState<string[]>([]);
  const [fonts, setFonts] = useState<string[]>([]);
  const [sender, setSender] = useState<SenderCheck>(null);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();

  useEffect(() => {
    callAdmin<{ settings: Settings; platforms: string[]; fonts: string[]; sender: SenderCheck }>('manage-site-settings', { action: 'get' })
      .then((data) => {
        setSaved(data.settings);
        setForm(data.settings);
        setPlatforms(data.platforms);
        setFonts(data.fonts);
        setSender(data.sender);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  if (error) {
    return (
      <Page>
        <p className="text-sm text-red-400" role="alert">
          Couldn't load the site settings: {error}
        </p>
      </Page>
    );
  }
  if (!form || !saved) {
    return (
      <Page>
        <p className="text-sm text-gray-400">Loading…</p>
      </Page>
    );
  }

  const set = (values: Partial<Settings>) => {
    setStatus(undefined);
    setForm({ ...form, ...values });
  };
  const setLink = (index: number, values: Partial<SocialLink>) =>
    set({ social_links: form.social_links.map((link, i) => (i === index ? { ...link, ...values } : link)) });
  const unusedPlatforms = platforms.filter((p) => !form.social_links.some((link) => link.platform === p));
  const changed = JSON.stringify(form) !== JSON.stringify(saved);
  const timezones = TIMEZONES.includes(form.default_timezone) ? TIMEZONES : [form.default_timezone, ...TIMEZONES];

  async function save() {
    setSaving(true);
    setStatus(undefined);
    try {
      const result = await callAdmin<{ settings: Settings; sender: SenderCheck }>('manage-site-settings', { action: 'save', ...form });
      setSaved(result.settings);
      setForm(result.settings);
      if (result.sender) setSender(result.sender);
      setStatus(
        result.sender?.status === 'unknown'
          ? { ok: true, text: `Saved. ${result.sender.message}` }
          : { ok: true, text: 'Saved!' },
      );
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Page>
      <section className="border border-white/15 rounded p-4 mb-4 grid gap-3" aria-label="Site">
        <h2 className="font-medium">Site</h2>
        <label className="grid gap-1 text-sm">
          <span>Site name</span>
          <span className="text-xs text-gray-400">In email subjects, payment descriptions and the footer.</span>
          <input className={inputClass} value={form.site_name} onChange={(e) => set({ site_name: e.target.value })} />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Default timezone</span>
          <span className="text-xs text-gray-400">
            Where a new organization starts. Each organization sets its own on its Organization Profile.
          </span>
          <select className={inputClass} value={form.default_timezone} onChange={(e) => set({ default_timezone: e.target.value })}>
            {timezones.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </label>
      </section>

      <section className="border border-white/15 rounded p-4 mb-4 grid gap-3" aria-label="Email sender">
        <h2 className="font-medium">Email sender</h2>
        <p className="text-xs text-gray-400">
          Every email the site sends comes from this address. Its domain has to be verified in Resend, or Resend
          refuses to send. Replies go to each organization's reply-to address, when it has one.
        </p>
        <label className="grid gap-1 text-sm">
          <span>Sender name</span>
          <input
            className={inputClass}
            value={form.email_from_name ?? ''}
            placeholder={form.site_name}
            onChange={(e) => set({ email_from_name: e.target.value || null })}
          />
        </label>
        <label className="grid gap-1 text-sm">
          <span>Sender address</span>
          <input
            type="email"
            className={inputClass}
            value={form.email_from_address ?? ''}
            placeholder="bookings@example.com"
            onChange={(e) => set({ email_from_address: e.target.value || null })}
          />
        </label>
        {!saved.email_from_address && (
          <p className="text-sm text-red-400" role="alert">
            No sender is set, so no email can be sent.
          </p>
        )}
        {saved.email_from_address && sender && sender.status !== 'verified' && (
          <p className="text-sm text-red-400" role="alert">
            {sender.message}
          </p>
        )}
        {saved.email_from_address && sender?.status === 'verified' && (
          <p className="text-sm text-gray-400">{saved.email_from_address.split('@')[1]} is verified with Resend.</p>
        )}
      </section>

      <section className="border border-white/15 rounded p-4 mb-4 grid gap-3" aria-label="Look">
        <h2 className="font-medium">Look</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <MediaField label="Header logo" withAlt={false} path={form.header_logo_path} onChange={({ path }) => set({ header_logo_path: path })} />
          <MediaField label="Footer logo" withAlt={false} path={form.footer_logo_path} onChange={({ path }) => set({ footer_logo_path: path })} />
        </div>
        <p className="text-xs text-gray-400 -mt-1">With no logo, the header and footer show the site's name.</p>
        <MediaField label="Browser tab icon" withAlt={false} path={form.favicon_path} onChange={({ path }) => set({ favicon_path: path })} />
        <p className="text-xs text-gray-400 -mt-1">A square PNG or SVG, at least 192×192. With none, the tab shows the browser's own icon.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {(['accent_color', 'background_color'] as const).map((key) => (
            <label key={key} className="grid gap-1 text-sm">
              <span>{key === 'accent_color' ? 'Accent colour (buttons, headings, links)' : 'Background colour'}</span>
              <span className="flex items-center gap-2">
                <input type="color" aria-label={key} className="h-10 w-14 rounded" value={form[key]} onChange={(e) => set({ [key]: e.target.value.toUpperCase() })} />
                <input className={inputClass} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
              </span>
            </label>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          {(
            [
              ['display_font', 'Heading font'],
              ['body_font', 'Text font'],
              ['headline_font', 'Headline font (heroes and photo headlines)'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="grid gap-1 text-sm">
              <span>{label}</span>
              <select className={inputClass} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} style={{ fontFamily: form[key] }}>
                {fonts.map((font) => (
                  <option key={font} value={font}>
                    {font}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <label className="grid gap-1 text-sm">
          <span>Footer text</span>
          <span className="text-xs text-gray-400">Beside the footer's logo: a sentence or two about you.</span>
          <textarea className="border rounded px-3 py-2 min-h-[4rem] w-full min-w-0" value={form.footer_text ?? ''} onChange={(e) => set({ footer_text: e.target.value || null })} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">
            <span>Credit line</span>
            <span className="text-xs text-gray-400">A small line at the very bottom, e.g. who took the photos.</span>
            <input className={inputClass} value={form.credit_line ?? ''} onChange={(e) => set({ credit_line: e.target.value || null })} />
          </label>
          <label className="grid gap-1 text-sm">
            <span>Sponsors heading</span>
            <span className="text-xs text-gray-400">
              Over the sponsors band; its logos are on the{' '}
              <Link to="/admin/menus" className="text-brand-gold hover:underline">
                Menus
              </Link>{' '}
              page.
            </span>
            <input className={inputClass} placeholder="Supported By" value={form.sponsors_title ?? ''} onChange={(e) => set({ sponsors_title: e.target.value || null })} />
          </label>
        </div>
        <label className="grid gap-1 text-sm">
          <span>Trademark notice</span>
          <span className="text-xs text-gray-400">
            Under the copyright line on every page: which names and logos are your trademarks. Leave empty for none.
          </span>
          <textarea className="border rounded px-3 py-2 min-h-[3rem] w-full min-w-0" value={form.trademark_notice ?? ''} onChange={(e) => set({ trademark_notice: e.target.value || null })} />
        </label>
      </section>

      <section className="border border-white/15 rounded p-4 mb-4 grid gap-3" aria-label="Social links">
        <h2 className="font-medium">Social links</h2>
        <p className="text-xs text-gray-400">Shown as icons in the footer, in this order.</p>
        {form.social_links.map((link, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)_auto] items-center">
            <select
              className={inputClass}
              aria-label="Platform"
              value={link.platform}
              onChange={(e) => setLink(i, { platform: e.target.value })}
            >
              {[link.platform, ...unusedPlatforms].map((p) => (
                <option key={p} value={p}>
                  {SOCIAL_PLATFORMS[p]?.label ?? p}
                </option>
              ))}
            </select>
            <input
              className={inputClass}
              aria-label={`${SOCIAL_PLATFORMS[link.platform]?.label ?? link.platform} address`}
              value={link.url}
              placeholder="https://"
              onChange={(e) => setLink(i, { url: e.target.value })}
            />
            <button
              type="button"
              className="text-sm text-red-400 hover:underline justify-self-start"
              onClick={() => set({ social_links: form.social_links.filter((_, other) => other !== i) })}
            >
              Remove
            </button>
          </div>
        ))}
        {unusedPlatforms.length > 0 && (
          <div>
            <button
              type="button"
              className="text-sm text-brand-gold hover:underline"
              onClick={() => set({ social_links: [...form.social_links, { platform: unusedPlatforms[0], url: '' }] })}
            >
              + Add a link
            </button>
          </div>
        )}
      </section>

      {status && (
        <p className={`text-sm mb-3 ${status.ok ? '' : 'text-red-400'}`} role={status.ok ? 'status' : 'alert'}>
          {status.text}
        </p>
      )}
      <Button onClick={save} isDisabled={saving || !changed || !form.site_name.trim()}>
        {saving ? 'Saving…' : 'Save'}
      </Button>
    </Page>
  );
}

function Page({ children }: { children: React.ReactNode }) {
  return (
    <div className="max-w-2xl mx-auto px-6 py-16">
      <h1 className="text-xl font-semibold mb-6">Site Settings</h1>
      {children}
    </div>
  );
}
