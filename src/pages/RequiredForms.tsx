import { useEffect, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabaseClient';
import { getFunctionErrorMessage } from '../lib/functionError';
import SignaturePad from '../components/SignaturePad';
import FormDocument from '../components/FormDocument';
import { addressOf, isAddress } from '../lib/emailAddress';
import { resolveFormsOrganization, type FormsOrganization } from '../lib/formsOrganization';
import { fetchCurrentFormTexts, validityPhrase, type CurrentFormText } from '../lib/formText';

// Public page — reachable from the site nav by anyone, with or without a
// booking. name/email prefill from URL params (convenience) but always
// editable.
//
// Two entry modes:
//   1. Default (/required-forms): name/email prompt → status check → pick
//      a form to complete. Unchanged from before.
//   2. Direct entry (/required-forms?form=<slug>, e.g. ?form=waiver), used
//      by the Forms nav dropdown's per-form sub-items AND by
//      BookingFlow.tsx's "Complete Waiver"/"Complete Consent" popup
//      buttons: skips the status-check step entirely and opens straight
//      into that form. name/email ARE prefilled from ?name=/?email= if
//      present (changed from an earlier version that deliberately never
//      prefilled here — that was the right call for the Forms-menu case,
//      where the clicker isn't necessarily the named person, but
//      BookingFlow.tsx already knows exactly who's filling this out, so
//      withholding it there was just extra typing for no real benefit).
//      Still always editable either way.
//
// Which forms there are is the organization's own list (migration
// configurable_forms): every form it requires, in its order. A form signed
// for one order (validity 'per_order') is offered only when the link names
// that order (?order=, from the order's forms email), since that is what the
// signature is for.
//
// The wording — the document itself, and the statement the signer ticks or
// approves — is the organization's current published version
// (migration 20260926163921, edited on the Required Forms admin page). The
// submission names that version, and is refused if it has been replaced in
// the meantime, in which case the new text is loaded to read and sign.
//
// A form asks for one of two things, per its response setting. An
// 'acknowledge' form (the waiver) has a single checkbox for its statement
// and no decision to record. A 'choice' form (the consent form: "Social Media
// Consent and Release (approval is NOT required to attend lessons)") has NO
// checkbox — instead an explicit approve/decline radio whose choice is stored
// (form_submissions.media_consent_approved), since declining is a valid,
// recorded outcome that still completes the form.
//
// Minor path (confirmed for both forms): a conditional "Parent or
// Guardian Name"/"Email" pair appears, and the signature relabels from
// "Rider Signature" to "Parent Signature" (the parent signs, not the
// minor). The consent form's adult-path signature label isn't confirmed
// from a captured snapshot — assumed to follow the same "Rider
// Signature"/"Parent Signature" pattern as the waiver, which uses an
// identical age-radio component.
//
// Remounted whenever the query string changes. Everything above is read from
// it once, on mount, and the Forms menu moves straight from one coach's
// Waiver to another's: without a fresh mount the page would keep the first
// organization and take a signature for the wrong one's document.
export default function RequiredForms() {
  const { search } = useLocation();
  return <RequiredFormsPage key={search} />;
}

function RequiredFormsPage() {
  const [params] = useSearchParams();
  const directForm = params.get('form');
  // The order a per-order form is for, from the order's forms link.
  const orderId = params.get('order');

  const [firstName, setFirstName] = useState(params.get('name')?.split(' ')[0] ?? '');
  const [lastName, setLastName] = useState(
    params.get('name')?.split(' ').slice(1).join(' ') ?? '',
  );
  const [email, setEmail] = useState(params.get('email') ?? '');
  const [status, setStatus] = useState<Record<string, boolean> | null>(null);

  // Whose documents these are. ?org= when a link names one (the booking flow
  // sends the coach's organization); otherwise the organization whose site
  // this is. Nothing can be signed or checked until it is known, because a
  // signature is only ever worth something to one organization.
  const [organization, setOrganization] = useState<FormsOrganization | null>(null);
  // The organization's required forms that can be signed here: all of them,
  // less any signed per order when no order is named.
  const [texts, setTexts] = useState<CurrentFormText[] | null>(null);

  const [activeForm, setActiveForm] = useState<string | null>(directForm);
  const [ageStatus, setAgeStatus] = useState<'minor' | 'adult' | null>(null);
  const [parentFirstName, setParentFirstName] = useState('');
  const [parentLastName, setParentLastName] = useState('');
  const [parentEmail, setParentEmail] = useState('');
  const [acknowledged, setAcknowledged] = useState(false); // an 'acknowledge' form
  const [consentChoice, setConsentChoice] = useState<'approve' | 'decline' | null>(null); // a 'choice' form
  const [signature, setSignature] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [justSubmitted, setJustSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string>();

  const fullName = [firstName, lastName].filter(Boolean).join(' ');
  const parentFullName = [parentFirstName, parentLastName].filter(Boolean).join(' ');
  const isMinor = ageStatus === 'minor';

  useEffect(() => {
    let cancelled = false;
    resolveFormsOrganization(params.get('org')).then((found) => {
      if (!cancelled) setOrganization(found);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (organization) loadTexts(organization.id);
  }, [organization]);

  // Direct-entry mode skips the status check entirely — the person came
  // here to fill out a specific form, not to see a status list.
  useEffect(() => {
    if (!directForm && email && fullName && texts) checkStatus();
  }, [texts]);

  async function loadTexts(organizationId: string) {
    const forms = await fetchCurrentFormTexts(organizationId, 'required');
    setTexts(forms.filter((f) => f.validity !== 'per_order' || !!orderId));
  }

  // Name as well as email: households share an email address, so the name is
  // half of who this rider is — checking on email alone would report a
  // sibling's waiver as this rider's own.
  async function checkStatus() {
    if (!email || !fullName || !organization || !texts) return;
    const results = await Promise.all(
      texts.map((form) =>
        supabase.rpc('has_valid_form', {
          p_name: fullName,
          p_email: email,
          p_form_slug: form.slug,
          p_organization_id: organization.id,
          p_order_id: orderId,
        }),
      ),
    );
    setStatus(Object.fromEntries(texts.map((form, i) => [form.slug, !!results[i].data])));
  }

  function resetFormState() {
    setSignature(null);
    setAcknowledged(false);
    setConsentChoice(null);
    setAgeStatus(null);
    setParentFirstName('');
    setParentLastName('');
    setParentEmail('');
  }

  async function handleSubmit(formSlug: string) {
    const text = texts?.find((f) => f.slug === formSlug);
    if (!signature || !fullName || !email || !ageStatus || !organization || !text) return;
    if (isMinor && (!parentFullName.trim() || !isAddress(parentEmail))) return;
    if (text.response === 'acknowledge' && !acknowledged) return;
    if (text.response === 'choice' && !consentChoice) return;

    setSubmitting(true);
    setSubmitError(undefined);
    const { error } = await supabase.functions.invoke('submit-form', {
      body: {
        name: fullName,
        email,
        form_slug: formSlug,
        signature_data: { image: signature },
        is_minor: isMinor,
        parent_name: isMinor ? parentFullName : undefined,
        parent_email: isMinor ? parentEmail : undefined,
        media_consent_approved: text.response === 'choice' ? consentChoice === 'approve' : undefined,
        organization_id: organization.id,
        form_version_id: text.form_version_id,
        order_id: text.validity === 'per_order' ? orderId : undefined,
      },
    });
    setSubmitting(false);
    if (error) {
      setSubmitError(await getFunctionErrorMessage(error, 'Something went wrong submitting this form.'));
      // If the text was republished meanwhile, this shows the new version.
      loadTexts(organization.id);
      return;
    }
    setActiveForm(null);
    resetFormState();
    setJustSubmitted(true);
    if (!directForm) checkStatus();

    // If this page was opened as a popup from another page (the Riders
    // step's "Complete …" buttons for each form do this), let
    // that opener know immediately rather than making it wait for the
    // popup to close or the user to click a manual recheck button — then
    // close the popup itself, since its job is done. Only when
    // window.opener genuinely exists — never closes a normal tab someone
    // navigated to directly.
    if (window.opener) {
      window.opener.postMessage(
        { type: 'required-form-submitted', formSlug },
        window.location.origin,
      );
      window.close();
    }
  }

  const activeText = activeForm ? texts?.find((f) => f.slug === activeForm) : undefined;
  // Everything yearly (as it was): say so once; otherwise each form says.
  const allYearly = !!texts && texts.every((f) => f.validity === 'calendar_year');

  const canSubmit =
    !!activeText &&
    !!signature &&
    !!fullName &&
    !!email &&
    !!ageStatus &&
    (!isMinor || (!!parentFullName.trim() && isAddress(parentEmail))) &&
    (activeText.response === 'choice' ? !!consentChoice : acknowledged);

  return (
    <div className="max-w-xl mx-auto px-6 py-16">
      <h1 className="text-2xl font-semibold mb-2">Required Forms</h1>
      <p className="text-sm text-gray-500 mb-6">
        {organization && <>{organization.name}. </>}
        {allYearly
          ? 'Complete these once per calendar year to be cleared for lessons and events.'
          : 'Complete these to be cleared for lessons and events.'}
      </p>

      {justSubmitted && !activeForm && (
        <div className="border border-green-600 bg-green-50 text-green-700 rounded p-4 mb-6">
          Thanks — your form has been submitted.
        </div>
      )}

      {!directForm && (
        <>
          <div className="grid gap-2 mb-4">
            <div className="grid grid-cols-2 gap-2">
              <input
                className="border rounded px-3 py-2"
                placeholder="First name"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
              />
              <input
                className="border rounded px-3 py-2"
                placeholder="Last name"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
              />
            </div>
            <input
              className="border rounded px-3 py-2"
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onBlur={(e) => setEmail(addressOf(e.target.value))}
            />
            <button
              className="px-4 py-2 bg-black text-white rounded self-start disabled:opacity-50"
              disabled={!fullName.trim() || !isAddress(email)}
              onClick={checkStatus}
            >
              Check Status
            </button>
          </div>

          {status &&
            texts?.map(({ slug, form_name, validity }) => (
              <div key={slug} className="border rounded p-4 mb-4 flex items-center justify-between gap-4">
                <span>
                  {form_name}
                  {!allYearly && <span className="block text-xs text-gray-500">Signed {validityPhrase(validity)}</span>}
                </span>
                {status[slug] ? (
                  <span className="text-green-600 font-medium">Completed</span>
                ) : (
                  <button
                    className="px-4 py-2 bg-black text-white rounded"
                    onClick={() => {
                      resetFormState();
                      setJustSubmitted(false);
                      setActiveForm(slug);
                    }}
                  >
                    Complete Now
                  </button>
                )}
              </div>
            ))}
        </>
      )}

      {activeForm && (
        <div className="border rounded p-4 mt-6">
          <h2 className="font-medium mb-4">{activeText?.form_name ?? 'Form'}</h2>

          {activeText ? (
            <FormDocument text={activeText} />
          ) : (
            <p className="text-sm text-gray-500 mb-6">
              {!texts
                ? 'Loading…'
                : orderId === null && directForm
                  ? "This form is signed for an order. Please open it from your order's forms link."
                  : "This form isn't available yet. Please check back soon."}
            </p>
          )}

          <p className="text-sm font-medium mb-2">Rider Name</p>
          <div className="grid grid-cols-2 gap-2 mb-4">
            <input
              className="border rounded px-3 py-2"
              placeholder="First name"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
            />
            <input
              className="border rounded px-3 py-2"
              placeholder="Last name"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
            />
          </div>

          <p className="text-sm font-medium mb-2">Rider Email</p>
          <input
            className="border rounded px-3 py-2 w-full mb-4"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onBlur={(e) => setEmail(addressOf(e.target.value))}
          />

          <fieldset className="mb-4">
            <legend className="text-sm font-medium mb-2">
              Parent or Guardian Signature Required?
            </legend>
            <label className="flex items-center gap-2 mb-1">
              <input
                type="radio"
                name="age-status"
                checked={ageStatus === 'minor'}
                onChange={() => setAgeStatus('minor')}
              />
              I am under 18 years old
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="age-status"
                checked={ageStatus === 'adult'}
                onChange={() => setAgeStatus('adult')}
              />
              I am over 18 years old
            </label>
          </fieldset>

          {/* An approve/decline form — no checkbox */}
          {activeText?.response === 'choice' && (
            <fieldset className="mb-4">
              <legend className="text-sm font-medium mb-2">{activeText?.agreement_label}</legend>
              <label className="flex items-center gap-2 mb-1">
                <input
                  type="radio"
                  name="consent-choice"
                  checked={consentChoice === 'approve'}
                  onChange={() => setConsentChoice('approve')}
                />
                I approve
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name="consent-choice"
                  checked={consentChoice === 'decline'}
                  onChange={() => setConsentChoice('decline')}
                />
                I do not approve
              </label>
            </fieldset>
          )}

          {isMinor && (
            <div className="mb-4">
              <p className="text-sm font-medium mb-2">Parent or Guardian Name</p>
              <div className="grid grid-cols-2 gap-2 mb-2">
                <input
                  className="border rounded px-3 py-2"
                  placeholder="First name"
                  value={parentFirstName}
                  onChange={(e) => setParentFirstName(e.target.value)}
                />
                <input
                  className="border rounded px-3 py-2"
                  placeholder="Last name"
                  value={parentLastName}
                  onChange={(e) => setParentLastName(e.target.value)}
                />
              </div>
              <p className="text-sm font-medium mb-2">Parent or Guardian Email</p>
              <input
                className="border rounded px-3 py-2 w-full"
                value={parentEmail}
                onChange={(e) => setParentEmail(e.target.value)}
                onBlur={(e) => setParentEmail(addressOf(e.target.value))}
              />
            </div>
          )}

          {/* An acknowledgment form — no approve/decline */}
          {activeText?.response === 'acknowledge' && (
            <label className="flex items-center gap-2 mb-4">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
              />
              {activeText?.agreement_label}
            </label>
          )}

          <p className="text-sm text-gray-600 mb-2">
            {isMinor ? 'Parent Signature:' : 'Rider Signature:'}
          </p>
          <SignaturePad onChange={setSignature} />

          {submitError && <p className="text-sm text-red-600 mt-2">{submitError}</p>}

          <button
            className="mt-4 px-4 py-2 bg-brand-gold text-brand-black font-display font-extrabold rounded hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={!canSubmit || submitting}
            onClick={() => handleSubmit(activeForm)}
          >
            {submitting ? 'Submitting…' : 'Submit'}
          </button>
        </div>
      )}
    </div>
  );
}
