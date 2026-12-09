// manage-form-text
//
// The forms (migrations 20260926163921 and configurable_forms): which forms
// each organization has and how each behaves, their published wording, and
// the site-wide templates every organization's copies come from.
//
// Org admins manage their own organization's forms, and may add forms of
// their own; site admins any organization's, and they alone add and change
// templates. A published version is never edited: publishing adds the next
// version, which becomes the one riders sign. Signatures already given stay
// valid.
//
// A form's placement (signed, or a website page) and response (ticked, or
// approved/declined) are fixed when it is made: they decide what its
// signatures mean. Its name, validity, checkout acceptance, order and whether
// it is in use can change. Forms are switched off, never deleted.
//
// POST actions:
//   list             — { organization_id? } → the templates, and the
//                      organizations the caller manages (just the one named,
//                      if any) with each form's settings and every version,
//                      newest first
//   publish          — { form_type_id, text } → publishes text as the form's
//                      next version. Unchanged text publishes nothing.
//   create_form      — { organization_id, slug, name, settings, position,
//                      text } → a form of the organization's own, published
//                      as version 1
//   save_settings    — { form_type_id, name, validity?, checkout_acceptance?,
//                      position, active }
//   save_template    — { slug, text } → site admins only. Changes what forms
//                      are generated from; no organization's published form
//                      changes.
//   create_template  — { slug, name, settings, position, text } → site
//                      admins only. Every organization gets its own copy,
//                      worded in its name.
//   save_template_settings — { slug, name, validity?, checkout_acceptance?,
//                      position, active } → site admins only. What a new
//                      organization's copy starts with; switching a template
//                      on gives organizations without it their copy.
//
// text is { title, subtitle, sections, agreement_label }; see
// _shared/formText.ts for the shape of sections.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { canManageOrganization, getStaffAccess } from '../_shared/staffAccess.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';
import {
  fillOrgPlaceholders,
  normalizeFormText,
  ORG_PLACEHOLDER_COLUMNS,
  orgPlaceholderValues,
  normalizeSettings,
  sameFormText,
  SLUG_PATTERN,
  type FormResponse,
  type FormText,
} from '../_shared/formText.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

interface ManageFormTextRequest {
  action?: string;
  form_type_id?: string;
  organization_id?: string;
  slug?: string;
  name?: string;
  settings?: unknown;
  validity?: string | null;
  checkout_acceptance?: boolean;
  position?: number;
  active?: boolean;
  text?: unknown;
}

const TEXT_COLUMNS = 'title, subtitle, sections, agreement_label';
const SETTING_COLUMNS = 'placement, response, validity, checkout_acceptance, position, active';

// The settings that may change after a form is made. Validity only on a
// signed form; checkout acceptance only on a page. Returns an error message
// when something is wrong.
function editableSettings(
  body: ManageFormTextRequest,
  placement: string,
): { name: string; validity: string | null; checkout_acceptance: boolean; position: number; active: boolean } | string {
  const name = String(body.name ?? '').trim();
  if (!name) return 'The form needs a name.';
  if (name.length > 100) return 'Keep the name to 100 characters.';
  const position = Number(body.position ?? 0);
  if (!Number.isInteger(position) || position < 0 || position > 1000) return 'The order must be a whole number from 0 to 1000.';
  const settings = normalizeSettings({
    placement,
    response: placement === 'required' ? 'acknowledge' : 'none',
    validity: body.validity,
    checkout_acceptance: body.checkout_acceptance,
  });
  if (typeof settings === 'string') return settings;
  return { name, validity: settings.validity, checkout_acceptance: settings.checkout_acceptance, position, active: body.active !== false };
}

function validSlug(slug: unknown): string | null {
  const text = String(slug ?? '').trim().toLowerCase();
  return SLUG_PATTERN.test(text) && text.length <= 60 ? text : null;
}

const SETTING_LABELS: Record<string, string> = {
  name: 'Name',
  validity: 'Signature lasts',
  checkout_acceptance: 'Agreed to at checkout',
  position: 'Order',
  active: 'In use',
};

// deno-lint-ignore no-explicit-any
function settingChanges(before: any, after: Record<string, unknown>) {
  return Object.keys(SETTING_LABELS)
    .filter((key) => (before[key] ?? null) !== (after[key] ?? null))
    .map((key) => ({ field: SETTING_LABELS[key], from: before[key] ?? null, to: after[key] ?? null }));
}

function textOf(row: FormText): FormText {
  return { title: row.title, subtitle: row.subtitle, sections: row.sections, agreement_label: row.agreement_label };
}

// Display names for the people who wrote versions and templates.
async function namesOf(userIds: (string | null)[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  if (!ids.length) return new Map();
  const { data } = await supabase.from('profiles').select('id, name, email').in('id', ids);
  return new Map((data ?? []).map((p) => [p.id, p.name || p.email || 'Unknown']));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service' || !staff.isOrgAdmin) return jsonError('Org admin access required', 403);
  const isSiteAdmin = staff.role === 'admin';

  const body: ManageFormTextRequest = await req.json();

  const audit = async (summary: string, details: Record<string, unknown>) => {
    const actor = await getActorProfile(supabase, staff.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: staff.userId,
      actor_role: staff.role === 'service' ? null : staff.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details,
    });
  };

  if (body.action === 'list') {
    let orgQuery = supabase.from('organizations').select(`id, ${ORG_PLACEHOLDER_COLUMNS}`).order('name');
    if (staff.organizationId) orgQuery = orgQuery.eq('id', staff.organizationId);
    if (body.organization_id) orgQuery = orgQuery.eq('id', body.organization_id);
    const { data: organizations, error: orgError } = await orgQuery;
    if (orgError) return jsonError(orgError.message, 500);
    const orgIds = (organizations ?? []).map((o) => o.id);

    const [{ data: formTypes, error: typeError }, { data: templates, error: templateError }] = await Promise.all([
      supabase
        .from('form_types')
        .select(
          `id, organization_id, slug, name, template_slug, ${SETTING_COLUMNS}, form_versions (id, version, created_at, created_by, ${TEXT_COLUMNS})`,
        )
        .in('organization_id', orgIds.length ? orgIds : ['00000000-0000-0000-0000-000000000000'])
        .order('position')
        .order('name'),
      supabase
        .from('form_templates')
        .select(`slug, name, updated_at, updated_by, ${SETTING_COLUMNS}, ${TEXT_COLUMNS}`)
        .order('position')
        .order('name'),
    ]);
    if (typeError) return jsonError(typeError.message, 500);
    if (templateError) return jsonError(templateError.message, 500);

    const names = await namesOf([
      ...(formTypes ?? []).flatMap((ft) => ft.form_versions.map((v) => v.created_by)),
      ...(templates ?? []).map((t) => t.updated_by),
    ]);

    return jsonSuccess({
      can_edit_templates: isSiteAdmin,
      templates: (templates ?? []).map((t) => ({
        slug: t.slug,
        form_name: t.name,
        placement: t.placement,
        response: t.response,
        validity: t.validity,
        checkout_acceptance: t.checkout_acceptance,
        position: t.position,
        active: t.active,
        updated_at: t.updated_at,
        updated_by_name: t.updated_by ? names.get(t.updated_by) ?? null : null,
        text: textOf(t),
      })),
      organizations: (organizations ?? []).map((o) => ({
        id: o.id,
        name: o.name,
        // For "Start from template": what each placeholder becomes.
        placeholders: orgPlaceholderValues(o),
        forms: (formTypes ?? [])
          .filter((ft) => ft.organization_id === o.id)
          .map((ft) => ({
            form_type_id: ft.id,
            slug: ft.slug,
            form_name: ft.name,
            template_slug: ft.template_slug,
            placement: ft.placement,
            response: ft.response,
            validity: ft.validity,
            checkout_acceptance: ft.checkout_acceptance,
            position: ft.position,
            active: ft.active,
            versions: [...ft.form_versions]
              .sort((a, b) => b.version - a.version)
              .map((v) => ({
                id: v.id,
                version: v.version,
                created_at: v.created_at,
                // Null created_by means generated from the template.
                created_by_name: v.created_by ? names.get(v.created_by) ?? 'Unknown' : null,
                text: textOf(v),
              })),
          })),
      })),
    });
  }

  if (body.action === 'publish') {
    // "Not found" and "not yours" read the same.
    const { data: formType } = body.form_type_id
      ? await supabase
          .from('form_types')
          .select(`id, name, response, organization_id, organizations (${ORG_PLACEHOLDER_COLUMNS})`)
          .eq('id', body.form_type_id)
          .maybeSingle()
      : { data: null };
    if (!formType || !canManageOrganization(staff, formType.organization_id)) return jsonError('Form not found', 404);

    const normalized = normalizeFormText(body.text, formType.response as FormResponse);
    if (typeof normalized === 'string') return jsonError(normalized, 400);
    // deno-lint-ignore no-explicit-any
    const text = fillOrgPlaceholders(normalized, orgPlaceholderValues(formType.organizations as any));

    const { data: current } = await supabase
      .from('form_versions')
      .select(`version, ${TEXT_COLUMNS}`)
      .eq('form_type_id', formType.id)
      .order('version', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (current && sameFormText(textOf(current), text)) {
      return jsonSuccess({ published: false, version: current.version });
    }

    const { data: published, error } = await supabase.rpc('publish_form_version', {
      p_form_type_id: formType.id,
      p_title: text.title,
      p_subtitle: text.subtitle,
      p_sections: text.sections,
      p_agreement_label: text.agreement_label,
      p_created_by: staff.userId,
    });
    if (error || !published) return jsonError(error?.message ?? 'Could not publish the form', 500);

    // deno-lint-ignore no-explicit-any
    const organizationName = (formType.organizations as any)?.name ?? '';
    await audit(`${formType.name} version ${published.version} published for ${organizationName}`, {
      area: 'form_text',
      organization_id: formType.organization_id,
      organization_name: organizationName,
      form_version_id: published.id,
      changes: [{ field: `${formType.name} version`, from: current?.version ?? null, to: published.version }],
    });
    return jsonSuccess({ published: true, version: published.version });
  }

  if (body.action === 'create_form') {
    if (!body.organization_id || !canManageOrganization(staff, body.organization_id)) return jsonError('Organization not found', 404);
    const slug = validSlug(body.slug);
    if (!slug) return jsonError('The form\'s web name may use only lowercase letters, numbers and single hyphens, like trail-rules.', 400);
    const settings = normalizeSettings(body.settings);
    if (typeof settings === 'string') return jsonError(settings, 400);
    const editable = editableSettings({ ...body, validity: settings.validity, checkout_acceptance: settings.checkout_acceptance }, settings.placement);
    if (typeof editable === 'string') return jsonError(editable, 400);
    const normalized = normalizeFormText(body.text, settings.response);
    if (typeof normalized === 'string') return jsonError(normalized, 400);

    const { data: organization } = await supabase
      .from('organizations')
      .select(ORG_PLACEHOLDER_COLUMNS)
      .eq('id', body.organization_id)
      .maybeSingle();
    if (!organization) return jsonError('Organization not found', 404);
    const text = fillOrgPlaceholders(normalized, orgPlaceholderValues(organization));
    const { data: taken } = await supabase
      .from('form_types')
      .select('id')
      .eq('organization_id', body.organization_id)
      .eq('slug', slug)
      .maybeSingle();
    if (taken) return jsonError(`${organization.name} already has a form called ${slug}.`, 409);

    const { data: created, error } = await supabase
      .from('form_types')
      .insert({ organization_id: body.organization_id, slug, ...settings, ...editable })
      .select('id')
      .single();
    if (error || !created) return jsonError(error?.message ?? 'Could not create the form', 500);
    const { error: publishError } = await supabase.rpc('publish_form_version', {
      p_form_type_id: created.id,
      p_title: text.title,
      p_subtitle: text.subtitle,
      p_sections: text.sections,
      p_agreement_label: text.agreement_label,
      p_created_by: staff.userId,
    });
    if (publishError) {
      await supabase.from('form_types').delete().eq('id', created.id);
      return jsonError(publishError.message, 500);
    }
    await audit(`Form added for ${organization.name}: ${editable.name}`, {
      area: 'forms',
      organization_id: body.organization_id,
      organization_name: organization.name,
      changes: [{ field: 'Form', from: null, to: editable.name }],
    });
    return jsonSuccess({ created: true, form_type_id: created.id });
  }

  if (body.action === 'save_settings') {
    const { data: formType } = body.form_type_id
      ? await supabase
          .from('form_types')
          .select(`id, organization_id, name, ${SETTING_COLUMNS}, organizations (name)`)
          .eq('id', body.form_type_id)
          .maybeSingle()
      : { data: null };
    if (!formType || !canManageOrganization(staff, formType.organization_id)) return jsonError('Form not found', 404);
    const editable = editableSettings(body, formType.placement);
    if (typeof editable === 'string') return jsonError(editable, 400);

    const changes = settingChanges(formType, editable);
    if (changes.length === 0) return jsonSuccess({ saved: false });
    const { error } = await supabase.from('form_types').update(editable).eq('id', formType.id);
    if (error) return jsonError(error.message, 500);
    // deno-lint-ignore no-explicit-any
    const organizationName = (formType.organizations as any)?.name ?? '';
    await audit(`${editable.name} settings changed for ${organizationName}`, {
      area: 'forms',
      organization_id: formType.organization_id,
      organization_name: organizationName,
      changes,
    });
    return jsonSuccess({ saved: true });
  }

  if (body.action === 'create_template' || body.action === 'save_template_settings') {
    if (!isSiteAdmin) return jsonError('Only a site admin can change the form templates.', 403);
  }

  if (body.action === 'create_template') {
    const slug = validSlug(body.slug);
    if (!slug) return jsonError('The form\'s web name may use only lowercase letters, numbers and single hyphens, like trail-rules.', 400);
    const settings = normalizeSettings(body.settings);
    if (typeof settings === 'string') return jsonError(settings, 400);
    const editable = editableSettings({ ...body, validity: settings.validity, checkout_acceptance: settings.checkout_acceptance }, settings.placement);
    if (typeof editable === 'string') return jsonError(editable, 400);
    const text = normalizeFormText(body.text, settings.response);
    if (typeof text === 'string') return jsonError(text, 400);

    const { data: taken } = await supabase.from('form_templates').select('slug').eq('slug', slug).maybeSingle();
    if (taken) return jsonError(`There is already a template called ${slug}.`, 409);
    // An organization that already made its own form under this name keeps
    // it, and doesn't get the template's copy.
    const { error } = await supabase
      .from('form_templates')
      .insert({ slug, ...settings, ...editable, ...text, updated_by: staff.userId });
    if (error) return jsonError(error.message, 500);
    await audit(`Form template added: ${editable.name}`, {
      area: 'form_template',
      slug,
      changes: [{ field: 'Template', from: null, to: editable.name }],
    });
    return jsonSuccess({ created: true });
  }

  if (body.action === 'save_template_settings') {
    const { data: template } = await supabase
      .from('form_templates')
      .select(`slug, name, ${SETTING_COLUMNS}`)
      .eq('slug', body.slug ?? '')
      .maybeSingle();
    if (!template) return jsonError('Template not found', 404);
    const editable = editableSettings(body, template.placement);
    if (typeof editable === 'string') return jsonError(editable, 400);
    const changes = settingChanges(template, editable);
    if (changes.length === 0) return jsonSuccess({ saved: false });
    const { error } = await supabase.from('form_templates').update(editable).eq('slug', template.slug);
    if (error) return jsonError(error.message, 500);
    await audit(`Form template settings changed: ${editable.name}`, { area: 'form_template', slug: template.slug, changes });
    return jsonSuccess({ saved: true });
  }

  if (body.action === 'save_template') {
    if (!isSiteAdmin) return jsonError('Only a site admin can change the form templates.', 403);
    const { data: before } = await supabase
      .from('form_templates')
      .select(`response, ${TEXT_COLUMNS}`)
      .eq('slug', body.slug ?? '')
      .maybeSingle();
    if (!before) return jsonError('Template not found', 404);
    const text = normalizeFormText(body.text, before.response as FormResponse);
    if (typeof text === 'string') return jsonError(text, 400);
    if (sameFormText(textOf(before), text)) return jsonSuccess({ saved: false });

    const { error } = await supabase
      .from('form_templates')
      .update({ ...text, updated_at: new Date().toISOString(), updated_by: staff.userId })
      .eq('slug', body.slug!);
    if (error) return jsonError(error.message, 500);

    await audit(`Form template updated: ${body.slug}`, {
      area: 'form_template',
      slug: body.slug,
      changes: [{ field: `${body.slug} template`, from: textOf(before), to: text }],
    });
    return jsonSuccess({ saved: true });
  }

  return jsonError('Unknown action', 400);
});
