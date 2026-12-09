// manage-pages
//
// The website's pages and menus (migrations site_pages and page_editor), for
// the page editor.
//
// Site admins manage every page, the home page, and the header and footer
// menus. An org admin manages their own organization's pages, such as its
// coaches' pages; the site's own pages and the menus are the site admin's.
// "Not found" and "not yours" read the same.
//
// POST actions:
//   list        — what the editor needs: the pages the caller may edit (and
//                 every page, as button targets), section and page templates,
//                 Book Now lists, documents, and the organizations and
//                 providers (with the types they hold) a page can belong to
//   get         — { page_id } → the page with its sections and buttons
//   create      — { slug, title, page_template_key?, organization_id?,
//                 provider_id?, provider_type_id? } a provider's page is for
//                 one type they hold, and they have one per type
//   save        — { page_id, page: { slug, title, description, framed,
//                 summary_media_path, summary_text, sections } }
//                 replaces the page's sections with those sent (save_page)
//   set_status  — { page_id, status: 'draft' | 'published' }
//   set_home    — { page_id } site admins only
//   set_organization_home — { page_id } the page its organization's entry in
//                 the Organizations menu opens (migration
//                 organization_landing_pages): a published page the
//                 organization owns that isn't a provider's
//   delete      — { page_id }
//   upload_url  — { file_name } → { path, token }: a one-time signed upload
//                 into the site-media bucket, which the browser uses directly
//   get_menus / save_menu — { menu, items } site admins only
//
// Every change is recorded in the admin audit log.

import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsResponse, jsonError, jsonSuccess } from '../_shared/http.ts';
import { getStaffAccess, type StaffAccess } from '../_shared/staffAccess.ts';
import { getActorProfile, recordAuditEvent } from '../_shared/audit.ts';

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const PAGE_COLUMNS =
  'id, slug, title, description, page_template_key, organization_id, provider_id, provider_type_id, is_home, is_organization_home, status, updated_at, framed, summary_media_path, summary_text';
const ITEM_COLUMNS = 'id, parent_id, position, label, target, target_page_id, target_route, target_url, booking_page_key, provider_type_id, media_path, style, icon';
const MEDIA_TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm',
};

// The database's own messages, said the way an admin would want to read them.
function pageError(error: { code?: string; message: string }) {
  if (error.code === '23505') return jsonError('Another page already has that address.', 409);
  if (error.message.includes('pages_slug_check')) {
    return jsonError('That address is not allowed: use lowercase words joined by hyphens, and not one the site already uses (like checkout).', 400);
  }
  if (error.code === '23514' || error.code === '22023' || error.code === '23502') return jsonError(error.message, 400);
  return jsonError(error.message, 500);
}

// deno-lint-ignore no-explicit-any
function canEdit(staff: StaffAccess, page: any) {
  if (staff.role === 'admin') return true;
  return !!page.organization_id && page.organization_id === staff.organizationId;
}

// Rows → the nested shape the editor edits (a group's items under it).
// deno-lint-ignore no-explicit-any
function nest(items: any[]) {
  const children = (id: string) => items.filter((i) => i.parent_id === id).sort((a, b) => a.position - b.position);
  // deno-lint-ignore no-explicit-any
  const shape = (i: any): Record<string, unknown> => ({
    label: i.label,
    target: i.target,
    target_page_id: i.target_page_id,
    target_route: i.target_route,
    target_url: i.target_url,
    booking_page_key: i.booking_page_key,
    provider_type_id: i.provider_type_id,
    media_path: i.media_path,
    style: i.style,
    icon: i.icon,
    items: i.target === 'group' ? children(i.id).map(shape) : undefined,
  });
  return items.filter((i) => !i.parent_id).sort((a, b) => a.position - b.position).map(shape);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();

  const staff = await getStaffAccess(req, supabase);
  if (!staff || staff.role === 'service' || !staff.isOrgAdmin) return jsonError('Org admin access required', 403);
  const isSiteAdmin = staff.role === 'admin';
  const body = await req.json();

  const audit = async (summary: string, details: Record<string, unknown>) => {
    const actor = await getActorProfile(supabase, staff.userId);
    await recordAuditEvent(supabase, {
      event_type: 'config_change',
      summary,
      actor_user_id: staff.userId,
      actor_role: staff.role === 'service' ? null : staff.role,
      actor_name: actor.name,
      actor_email: actor.email,
      details: { area: 'pages', ...details },
    });
  };

  // A page the caller may edit, or null.
  const editablePage = async (pageId: unknown) => {
    if (typeof pageId !== 'string' || !pageId) return null;
    const { data } = await supabase.from('pages').select(PAGE_COLUMNS).eq('id', pageId).maybeSingle();
    return data && canEdit(staff, data) ? data : null;
  };

  if (body.action === 'list') {
    const [pages, sectionTemplates, pageTemplates, pageTemplateSections, bookingPages, documents, organizations, coaches, providerTypes] = await Promise.all([
      supabase.from('pages').select(PAGE_COLUMNS).order('is_home', { ascending: false }).order('title'),
      supabase.from('section_templates').select('key, name, kind, layout, description, built_in').order('position').order('name'),
      supabase.from('page_templates').select('key, name, description').order('position').order('name'),
      supabase.from('page_template_sections').select('page_template_key, section_template_key').order('position'),
      supabase.from('booking_pages').select('key, label').order('sort_order'),
      supabase.from('form_types').select('slug, name').eq('placement', 'page').eq('active', true).not('organization_id', 'is', null),
      supabase.from('organizations').select('id, name').order('name'),
      supabase.from('providers').select('id, name, person_id, organization_id, provider_positions(provider_type_id)').order('name'),
      supabase.from('provider_types').select('id, name, page_template_key').order('sort_order').order('created_at'),
    ]);
    const error = pages.error ?? sectionTemplates.error ?? pageTemplates.error;
    if (error) return jsonError(error.message, 500);
    const scopedOrgs = (organizations.data ?? []).filter((o) => isSiteAdmin || o.id === staff.organizationId);
    return jsonSuccess({
      can_edit_site: isSiteAdmin,
      own_organization_id: staff.organizationId,
      // Every page, since any may be a button's target; editable says which
      // this caller may change.
      pages: (pages.data ?? []).map((p) => ({ ...p, editable: canEdit(staff, p) })),
      section_templates: sectionTemplates.data ?? [],
      page_templates: (pageTemplates.data ?? []).map((t) => ({
        ...t,
        sections: (pageTemplateSections.data ?? []).filter((s) => s.page_template_key === t.key).map((s) => s.section_template_key),
      })),
      booking_pages: bookingPages.data ?? [],
      documents: [...new Map((documents.data ?? []).map((d) => [d.slug, d])).values()],
      organizations: scopedOrgs,
      coaches: (coaches.data ?? [])
        .filter((c) => scopedOrgs.some((o) => o.id === c.organization_id))
        .map(({ provider_positions, ...c }) => ({
          ...c,
          type_ids: ((provider_positions ?? []) as { provider_type_id: string }[]).map((p) => p.provider_type_id),
        })),
      provider_types: providerTypes.data ?? [],
    });
  }

  if (body.action === 'get') {
    const page = await editablePage(body.page_id);
    if (!page) return jsonError('Page not found', 404);
    const { data: sections, error } = await supabase
      .from('page_sections')
      .select('id, position, section_template_key, title, body, media_path, media_alt, settings')
      .eq('page_id', page.id)
      .order('position');
    if (error) return jsonError(error.message, 500);
    const { data: items } = await supabase
      .from('navigation_items')
      .select(`${ITEM_COLUMNS}, page_section_id`)
      .in('page_section_id', (sections ?? []).map((s) => s.id).concat(['00000000-0000-0000-0000-000000000000']));
    const all = items ?? [];
    // Children of groups carry no page_section_id; gather them too.
    const groupIds = all.filter((i) => i.target === 'group').map((i) => i.id);
    const { data: children } = groupIds.length
      ? await supabase.from('navigation_items').select(`${ITEM_COLUMNS}, page_section_id`).in('parent_id', groupIds)
      : { data: [] };
    const every = [...all, ...(children ?? [])];
    return jsonSuccess({
      page,
      sections: (sections ?? []).map((s) => {
        const own = every.filter((i) => i.page_section_id === s.id);
        const kids = every.filter((i) => own.some((o) => o.id === i.parent_id));
        return { ...s, items: nest([...own, ...kids]) };
      }),
    });
  }

  if (body.action === 'create') {
    const organizationId = isSiteAdmin ? body.organization_id || null : staff.organizationId;
    if (!isSiteAdmin && !organizationId) return jsonError('Org admin access required', 403);
    if (body.provider_id) {
      const { data: coach } = await supabase.from('providers').select('organization_id').eq('id', body.provider_id).maybeSingle();
      if (!coach || (!isSiteAdmin && coach.organization_id !== staff.organizationId)) return jsonError('Provider not found', 404);
      // A provider's page is for one type they hold.
      const { data: position } = await supabase
        .from('provider_positions')
        .select('provider_type_id')
        .eq('provider_id', body.provider_id)
        .eq('provider_type_id', body.provider_type_id ?? '')
        .maybeSingle();
      if (!position) return jsonError('Choose one of the types this provider holds.', 400);
    }
    const { data: page, error } = await supabase.rpc('create_page', {
      p_slug: String(body.slug ?? '').trim().toLowerCase(),
      p_title: String(body.title ?? '').trim() || 'Untitled page',
      p_page_template_key: body.page_template_key || null,
      p_organization_id: organizationId,
      p_provider_id: body.provider_id || null,
      p_provider_type_id: body.provider_id ? body.provider_type_id : null,
      p_user: staff.userId,
    });
    if (error) return pageError(error);
    await audit(`Page created: ${page.title}`, { page_id: page.id, changes: [{ field: 'Page', from: null, to: `${page.title} (/${page.slug})` }] });
    return jsonSuccess({ page });
  }

  if (body.action === 'save') {
    const page = await editablePage(body.page_id);
    if (!page) return jsonError('Page not found', 404);
    const next = body.page ?? {};
    const { data: saved, error } = await supabase.rpc('save_page', {
      p_page_id: page.id,
      p_page: { ...next, slug: String(next.slug ?? '').trim().toLowerCase() },
      p_user: staff.userId,
    });
    if (error) return pageError(error);
    await audit(`Page saved: ${saved.title}`, {
      page_id: page.id,
      changes: page.title !== saved.title || page.slug !== saved.slug
        ? [{ field: 'Page', from: `${page.title} (/${page.slug})`, to: `${saved.title} (/${saved.slug})` }]
        : [{ field: 'Content', from: null, to: `${(next.sections ?? []).length} sections` }],
    });
    return jsonSuccess({ page: saved });
  }

  if (body.action === 'set_status') {
    const page = await editablePage(body.page_id);
    if (!page) return jsonError('Page not found', 404);
    const status = body.status === 'published' ? 'published' : 'draft';
    if (status === 'draft' && page.is_home) return jsonError('The home page must stay published. Make another page the home page first.', 400);
    const { error } = await supabase.from('pages').update({ status, updated_at: new Date().toISOString(), updated_by: staff.userId }).eq('id', page.id);
    if (error) return pageError(error);
    await audit(`Page ${status === 'published' ? 'published' : 'unpublished'}: ${page.title}`, {
      page_id: page.id,
      changes: [{ field: 'Status', from: page.status, to: status }],
    });
    return jsonSuccess({ status });
  }

  if (body.action === 'set_home') {
    if (!isSiteAdmin) return jsonError('Only a site admin can choose the home page.', 403);
    const page = await editablePage(body.page_id);
    if (!page) return jsonError('Page not found', 404);
    if (page.status !== 'published') return jsonError('Publish the page before making it the home page.', 400);
    await supabase.from('pages').update({ is_home: false }).eq('is_home', true);
    const { error } = await supabase.from('pages').update({ is_home: true }).eq('id', page.id);
    if (error) return pageError(error);
    await audit(`Home page set: ${page.title}`, { page_id: page.id, changes: [{ field: 'Home page', from: null, to: page.title }] });
    return jsonSuccess({ home: true });
  }

  if (body.action === 'set_organization_home') {
    const page = await editablePage(body.page_id);
    if (!page) return jsonError('Page not found', 404);
    if (!page.organization_id || page.provider_id) {
      return jsonError("Only a page an organization owns, and not a provider's page, can be its page.", 400);
    }
    if (page.status !== 'published') return jsonError("Publish the page before making it the organization's page.", 400);
    await supabase.from('pages').update({ is_organization_home: false }).eq('organization_id', page.organization_id).eq('is_organization_home', true);
    const { error } = await supabase.from('pages').update({ is_organization_home: true }).eq('id', page.id);
    if (error) return pageError(error);
    await audit(`Organization page set: ${page.title}`, {
      page_id: page.id,
      changes: [{ field: 'Organization page', from: null, to: page.title }],
    });
    return jsonSuccess({ organization_home: true });
  }

  if (body.action === 'delete') {
    const page = await editablePage(body.page_id);
    if (!page) return jsonError('Page not found', 404);
    if (page.is_home) return jsonError('The home page can’t be deleted. Make another page the home page first.', 400);
    const { error } = await supabase.from('pages').delete().eq('id', page.id);
    if (error) return pageError(error);
    await audit(`Page deleted: ${page.title}`, { page_id: page.id, changes: [{ field: 'Page', from: `${page.title} (/${page.slug})`, to: null }] });
    return jsonSuccess({ deleted: true });
  }

  if (body.action === 'upload_url') {
    const extension = String(body.file_name ?? '').split('.').pop()?.toLowerCase() ?? '';
    if (!MEDIA_TYPES[extension]) return jsonError('Upload a JPEG, PNG, WebP, GIF or SVG image, or an MP4 or WebM video.', 400);
    const path = `pages/${crypto.randomUUID()}.${extension}`;
    const { data, error } = await supabase.storage.from('site-media').createSignedUploadUrl(path);
    if (error || !data) return jsonError(error?.message ?? 'Could not prepare the upload', 500);
    return jsonSuccess({ path, token: data.token, content_type: MEDIA_TYPES[extension] });
  }

  if (body.action === 'get_menus' || body.action === 'save_menu') {
    if (!isSiteAdmin) return jsonError('Only a site admin can change the site menus.', 403);
  }

  if (body.action === 'get_menus') {
    // header, footer, and the sponsors band's logo links.
    const { data, error } = await supabase.from('navigation_items').select(`${ITEM_COLUMNS}, menu`).or('menu.not.is.null,parent_id.not.is.null');
    if (error) return jsonError(error.message, 500);
    const all = data ?? [];
    const withKids = (menu: string) => {
      const top = all.filter((i) => i.menu === menu);
      return nest([...top, ...all.filter((i) => top.some((t) => t.id === i.parent_id))]);
    };
    return jsonSuccess({ header: withKids('header'), footer: withKids('footer'), sponsors: withKids('sponsors') });
  }

  if (body.action === 'save_menu') {
    if (!['header', 'footer', 'sponsors'].includes(body.menu)) return jsonError('Unknown menu', 400);
    const { error } = await supabase.rpc('save_menu', { p_menu: body.menu, p_items: Array.isArray(body.items) ? body.items : [] });
    if (error) return pageError(error);
    await audit(`${body.menu === 'header' ? 'Header' : body.menu === 'footer' ? 'Footer' : 'Sponsors'} menu saved`, {
      changes: [{ field: `${body.menu} menu`, from: null, to: `${(body.items ?? []).length} items` }],
    });
    return jsonSuccess({ saved: true });
  }

  return jsonError('Unknown action', 400);
});
