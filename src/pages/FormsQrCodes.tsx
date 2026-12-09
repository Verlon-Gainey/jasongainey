import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { QRCodeCanvas, QRCodeSVG } from 'qrcode.react';
import { Button } from '../components/ui/button';
import { SITE_URL } from '../lib/siteUrl';
import { useAuth } from '../lib/authContext';
import { useSiteSettings } from '../lib/siteSettings';
import {
  listFormsOrganizations,
  staffFormsOrganization,
  type FormsOrganization,
} from '../lib/formsOrganization';
import { fetchCurrentFormTexts, validityPhrase, type CurrentFormText } from '../lib/formText';

interface FormQr {
  slug: string;
  label: string;
  description: string;
  url: string;
}

// The same direct-entry links the Forms menu uses (?form=<slug>):
// scanning opens that one form straight away, skipping the status check, with
// nothing prefilled — the rider fills in their own name and email. Absolute,
// from SITE_URL, since a QR code is scanned off this machine.
//
// &org= names whose documents these are. The required forms name the
// organization being released and are written in its words, so a code posted
// at a trailhead has to open the forms of the organization running the
// session — a rider who signs another one's is not covered.
//
// One code per form the organization requires, except those signed for one
// order: a sign at a trailhead can't say which order it is for, so those come
// only from the order's forms email.
function formsFor(organizationId: string | null, forms: CurrentFormText[]): FormQr[] {
  const link = (slug: string) =>
    `${SITE_URL}/required-forms?form=${slug}` +
    (organizationId ? `&org=${encodeURIComponent(organizationId)}` : '');
  return forms
    .filter((f) => f.validity !== 'per_order')
    .map((f) => ({
      slug: f.slug,
      label: f.form_name,
      description:
        `Required ${validityPhrase(f.validity)} for every rider.` +
        (f.response === 'choice' ? ' Approval is not required to attend — declining still counts as completed.' : ''),
      url: link(f.slug),
    }));
}

// Rendered size of the hidden canvas the PNG download and the printed sign
// come from — large enough to stay sharp on a printed sheet.
const PNG_SIZE = 1024;

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Forms QR Codes: each required form's link as a QR code a coach or admin
// can show on a phone at the trailhead, or print and post. Coaches and admins
// both see this page. The codes ARE organization-specific — they open the
// forms of the coach's own organization. A site admin belongs to no
// organization, so they choose one (kept in the URL as ?org=, which is how
// the dashboard hands over its own choice) before any code is shown.
export default function FormsQrCodes() {
  const { role, coachId } = useAuth();
  const isSiteAdmin = role === 'admin';
  const [params, setParams] = useSearchParams();
  const requestedOrg = params.get('org') ?? '';
  const canvases = useRef<Partial<Record<string, HTMLCanvasElement | null>>>({});
  const [copied, setCopied] = useState<string>();
  const [error, setError] = useState<string>();
  const [coachOrganization, setCoachOrganization] = useState<FormsOrganization | null>(null);
  const [organizations, setOrganizations] = useState<FormsOrganization[]>();

  useEffect(() => {
    if (!role) return;
    let cancelled = false;
    if (isSiteAdmin) {
      listFormsOrganizations().then((found) => {
        if (!cancelled) setOrganizations(found);
      });
    } else {
      staffFormsOrganization(coachId).then((found) => {
        if (!cancelled) setCoachOrganization(found);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [role, isSiteAdmin, coachId]);

  // A site admin's organization is only ever one they picked — or the only
  // one there is, where there is nothing to choose between.
  const organization = isSiteAdmin
    ? (organizations?.find((o) => o.id === requestedOrg) ??
      (organizations?.length === 1 ? organizations[0] : null))
    : coachOrganization;

  // Rendered only once the organization is known, so a code can never be
  // printed pointing at the wrong organization's documents.
  const [texts, setTexts] = useState<CurrentFormText[]>([]);
  useEffect(() => {
    if (organization?.id) fetchCurrentFormTexts(organization.id, 'required').then(setTexts);
  }, [organization?.id]);
  const FORMS = formsFor(organization?.id ?? null, texts);
  const site = useSiteSettings();

  async function copyLink(form: FormQr) {
    setError(undefined);
    try {
      await navigator.clipboard.writeText(form.url);
      setCopied(form.slug);
      setTimeout(() => setCopied((slug) => (slug === form.slug ? undefined : slug)), 2000);
    } catch {
      setError('Copying failed — the link is shown above each code, so it can be selected and copied by hand.');
    }
  }

  function downloadPng(form: FormQr) {
    setError(undefined);
    const canvas = canvases.current[form.slug];
    if (!canvas) return;
    const link = document.createElement('a');
    link.href = canvas.toDataURL('image/png');
    link.download = `dirt-craft-${form.slug}-qr.png`;
    link.click();
  }

  // Prints one sign per page in a new window, from the same high-resolution
  // canvas the download uses, so a printed sign scans as well as the screen.
  // The sign carries the link as text too, for anyone who can't scan it.
  function printSigns(forms: FormQr[]) {
    setError(undefined);
    const images = forms.map((form) => {
      const canvas = canvases.current[form.slug];
      return canvas ? { form, src: canvas.toDataURL('image/png') } : null;
    });
    if (images.some((image) => image === null)) return;

    const signs = images
      .map(
        (image) => `<section class="sign">
            <h1>${escapeHtml(image!.form.label)}</h1>
            <p class="lead">Scan this code to complete your ${escapeHtml(image!.form.label.toLowerCase())}.</p>
            <img src="${image!.src}" alt="QR code for ${escapeHtml(image!.form.label)}" />
            <p class="url">${escapeHtml(image!.form.url)}</p>
            <p class="brand">${escapeHtml(organization?.name ?? site?.site_name ?? '')}</p>
          </section>`,
      )
      .join('');

    const win = window.open('', '_blank', 'width=800,height=1000');
    if (!win) {
      setError('Printing needs a pop-up window — allow pop-ups for this site, then try again.');
      return;
    }
    win.document.write(`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <title>Required forms QR codes</title>
          <style>
            body { margin: 0; font-family: system-ui, sans-serif; color: #000; background: #fff; }
            .sign { min-height: 100vh; box-sizing: border-box; padding: 4vh 6vw; text-align: center;
                    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.5rem; }
            .sign + .sign { page-break-before: always; }
            h1 { font-size: 2rem; margin: 0; }
            .lead { font-size: 1.1rem; margin: 0 0 1rem; }
            img { width: 60vw; max-width: 5in; height: auto; image-rendering: pixelated; }
            .url { font-family: ui-monospace, monospace; font-size: 0.9rem; word-break: break-all; margin: 1rem 0 0; }
            .brand { font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; margin: 0.5rem 0 0; }
            @page { margin: 0.5in; }
            @media print { .sign { min-height: auto; padding: 0; } }
          </style>
        </head>
        <body>${signs}<script>window.onload = function () { window.focus(); window.print(); };</script></body>
      </html>`);
    win.document.close();
  }

  // Nothing is shown until the organization is known: a code printed from a
  // half-loaded page would point at the wrong documents, and a printed sign
  // is exactly the thing nobody goes back and checks.
  if (isSiteAdmin ? !organizations : !organization) {
    return <p className="text-gray-400">Loading…</p>;
  }

  const organizationPicker = isSiteAdmin && organizations!.length > 1 && (
    <label className="text-sm flex flex-wrap items-center gap-2 mb-6">
      <span className="text-gray-400">Organization</span>
      <select
        className="border rounded px-3 py-2 max-w-full"
        value={organization?.id ?? ''}
        onChange={(e) => setParams(e.target.value ? { org: e.target.value } : {}, { replace: true })}
      >
        <option value="">Choose an organization…</option>
        {organizations!.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );

  const heading = (
    <>
      <h1 className="text-xl font-semibold mb-1">Forms QR Codes</h1>
      <p className="text-sm text-gray-400 mb-6">
        Show a code on your phone or print it for riders to scan. Each code opens that form on this site with nothing
        filled in, so riders enter their own name and email. Required forms count for the calendar year of the lesson.
      </p>
    </>
  );

  if (!organization) {
    return (
      <div className="max-w-4xl">
        {heading}
        {organizationPicker}
        <p className="text-sm text-gray-400">
          {organizations!.length === 0
            ? 'There are no organizations yet.'
            : 'Each organization has its own forms. Choose whose forms these codes should open.'}
        </p>
      </div>
    );
  }

  return (
    <div className="max-w-4xl">
      {heading}
      {organizationPicker || (
        <p className="text-sm text-gray-400 -mt-4 mb-6">Forms for {organization.name}.</p>
      )}

      <div className="flex flex-wrap items-center gap-3 mb-6">
        <Button variant="outline" onClick={() => printSigns(FORMS)}>
          Print both signs
        </Button>
      </div>

      {error && (
        <p className="text-sm text-red-400 mb-4" role="alert">
          {error}
        </p>
      )}

      <div className="grid gap-6 sm:grid-cols-2">
        {FORMS.map((form) => (
          <section key={form.slug} className="border border-white/15 rounded p-4" aria-labelledby={`${form.slug}-heading`}>
            <h2 id={`${form.slug}-heading`} className="font-medium text-brand-gold">
              {form.label}
            </h2>
            <p className="text-sm text-gray-400 mt-1">{form.description}</p>

            {/* White panel behind the code: QR codes need a light background
                and dark modules to scan reliably, and the dashboard is dark. */}
            <div className="mt-4 bg-white rounded p-4 flex justify-center">
              <QRCodeSVG
                value={form.url}
                title={`QR code linking to the ${form.label}`}
                level="M"
                marginSize={2}
                className="w-full max-w-[16rem] h-auto"
              />
            </div>

            <p className="mt-3 text-xs font-mono break-all text-gray-300">{form.url}</p>

            <div className="flex flex-wrap gap-2 mt-4">
              <Button variant="outline" onClick={() => copyLink(form)}>
                {copied === form.slug ? 'Copied' : 'Copy link'}
              </Button>
              <Button variant="outline" onClick={() => downloadPng(form)}>
                Download PNG
              </Button>
              <Button variant="outline" onClick={() => printSigns([form])}>
                Print sign
              </Button>
            </div>

            {/* Off-screen, high-resolution copy of the same code: the source
                for the PNG download and the printed sign. It carries the full
                4-module quiet zone the QR spec asks for, since a downloaded
                PNG can land on any background; on screen the white panel
                around the code supplies that margin instead. */}
            <div className="hidden" aria-hidden="true">
              <QRCodeCanvas
                value={form.url}
                size={PNG_SIZE}
                level="M"
                marginSize={4}
                ref={(canvas) => {
                  canvases.current[form.slug] = canvas;
                }}
              />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
