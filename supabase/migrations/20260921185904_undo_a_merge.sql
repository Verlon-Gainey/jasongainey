-- Undo a merge.
--
-- merge_person_identities does more than record "these two are one person":
-- it deletes the merged-away person, moves their order lines, guardian links,
-- aliases and any account claim onto the kept person, and — when the other
-- spelling was chosen as correct — renames the kept person. Removing the
-- alias afterwards (unlink_rider_identity) undoes none of that: the merged
-- record reappears with no person behind it and its history stays attached
-- to somebody else.
--
-- So a merge now writes down exactly what it changed, in person_merges, and
-- undo_person_merge puts each of those things back. Nothing is inferred at
-- undo time; a merge made before this migration has no record and cannot be
-- undone from the page.
--
-- Undo is newest-first per person. A later merge into the same person may
-- have renamed them or taken over a guardian link the earlier one moved, and
-- only undoing in reverse order restores each step exactly.

create table person_merges (
  id uuid primary key default gen_random_uuid(),
  -- Order of merges, for newest-first undo. Not created_at: two merges in one
  -- transaction share a now().
  seq bigint generated always as identity unique,
  -- No foreign key: a later merge can delete the kept person, and the record
  -- of this merge must outlive that. Undo checks the person still exists.
  kept_person_id uuid not null,
  merged_norm_email text not null,
  merged_norm_name text not null,
  -- The merged-away persons row, whole, as it was. Null when the merged
  -- identity had no person of its own (nothing was deleted).
  merged_person jsonb,
  -- The kept person's row before the merge; null when the merge created it.
  kept_before jsonb,
  kept_created boolean not null,
  -- What moved from the merged person to the kept one.
  moved_order_riders uuid[] not null default '{}',
  moved_order_buyers uuid[] not null default '{}',
  guardians_before jsonb not null default '[]',
  guardians_added jsonb not null default '[]',
  aliases_moved jsonb not null default '[]',
  claim_moved boolean not null default false,
  -- The alias rows for the keys the merge rewrote (kept, merged, and the
  -- kept person's name before a rename), as they were.
  alias_keys jsonb not null default '[]',
  alias_rows_before jsonb not null default '[]',
  reason text not null,
  actor text,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_reason text,
  undone_by text,
  constraint person_merges_undo_complete
    check ((undone_at is null) = (undone_reason is null)),
  constraint person_merges_undo_reason
    check (undone_reason is null or btrim(undone_reason) <> '')
);

create index person_merges_open_by_kept on person_merges (kept_person_id, seq desc)
  where undone_at is null;

-- Deny-by-default like every table here; read and written only by the
-- functions below, on the service role.
alter table person_merges enable row level security;

-- ─────────────────────────────────────────────
-- The merge, now recording what it does
-- ─────────────────────────────────────────────
-- Behaviour is 20260920211000's, step for step. What is new is that every
-- step keeps what it replaced.
create or replace function merge_person_identities(
  p_keep_name text,
  p_keep_email text,
  p_merge_name text,
  p_merge_email text,
  p_reason text,
  p_actor text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_person uuid;
  v_existing uuid;
  v_created boolean := false;
  v_kept_before jsonb;
  v_merged_person jsonb;
  v_old_name text;
  v_old_email text;
  v_alias_keys jsonb;
  v_alias_rows jsonb;
  v_riders uuid[] := '{}';
  v_buyers uuid[] := '{}';
  v_guardians_before jsonb := '[]';
  v_guardians_added jsonb := '[]';
  v_aliases_moved jsonb := '[]';
  v_claim_moved boolean := false;
  v_keep_key text := norm_email(p_keep_email) || '|' || norm_person_name(p_keep_name);
  v_merge_key text := norm_email(p_merge_email) || '|' || norm_person_name(p_merge_name);
begin
  if norm_email(p_keep_email) = '' or norm_person_name(p_keep_name) = ''
     or norm_email(p_merge_email) = '' or norm_person_name(p_merge_name) = '' then
    raise exception 'Both identities need a name and an email address' using errcode = 'P0001';
  end if;
  if v_keep_key = v_merge_key then
    raise exception 'Those are the same identity' using errcode = 'P0001';
  end if;
  if btrim(coalesce(p_reason, '')) = '' then
    raise exception 'Say why they are the same person' using errcode = 'P0001';
  end if;

  v_person := resolve_person_key(p_keep_name, p_keep_email);
  if v_person is null then
    insert into persons (id, display_name, email, source)
    values (gen_random_uuid(), btrim(p_keep_name), lower(btrim(p_keep_email)), 'app')
    returning id into v_person;
    v_created := true;
  else
    select to_jsonb(p) into v_kept_before from persons p where p.id = v_person;
  end if;

  -- Already the same person is allowed: that is choosing the other spelling
  -- of a merged record as the correct one, and nothing moves but the name.
  v_existing := resolve_person_key(p_merge_name, p_merge_email);

  -- Every alias key this merge may rewrite, and those rows as they are now.
  select display_name, email into v_old_name, v_old_email from persons where id = v_person;
  v_alias_keys := jsonb_build_array(
    jsonb_build_object('norm_email', norm_email(p_keep_email), 'norm_name', norm_person_name(p_keep_name)),
    jsonb_build_object('norm_email', norm_email(p_merge_email), 'norm_name', norm_person_name(p_merge_name)),
    jsonb_build_object('norm_email', norm_email(v_old_email), 'norm_name', norm_person_name(v_old_name))
  );
  select coalesce(jsonb_agg(to_jsonb(a)), '[]') into v_alias_rows
    from person_aliases a
   where exists (select 1 from jsonb_array_elements(v_alias_keys) k
                  where k->>'norm_email' = a.norm_email and k->>'norm_name' = a.norm_name);

  if v_existing is not null and v_existing <> v_person then
    if exists (
      select 1 from persons a, persons b
      where a.id = v_existing and b.id = v_person
        and a.profile_id is not null and b.profile_id is not null
        and a.profile_id <> b.profile_id
    ) then
      raise exception 'Both identities have been claimed by different accounts. Sort that out first.'
        using errcode = '55000';
    end if;

    select to_jsonb(p) into v_merged_person from persons p where p.id = v_existing;

    with moved as (
      update legacy_order_riders set person_id = v_person where person_id = v_existing returning id
    ) select coalesce(array_agg(id), '{}') into v_riders from moved;
    with moved as (
      update legacy_orders set buyer_person_id = v_person where buyer_person_id = v_existing returning id
    ) select coalesce(array_agg(id), '{}') into v_buyers from moved;

    -- Guardian links as they were, then the ones re-pointed at the kept
    -- person. Undo deletes the second set and restores the first.
    select coalesce(jsonb_agg(to_jsonb(g)), '[]') into v_guardians_before
      from rider_guardians g
     where g.guardian_person_id = v_existing or g.minor_person_id = v_existing;

    with moved as (
      update rider_guardians set guardian_person_id = v_person
       where guardian_person_id = v_existing and minor_person_id <> v_person
         and not exists (select 1 from rider_guardians g
                          where g.guardian_person_id = v_person and g.minor_person_id = rider_guardians.minor_person_id)
      returning guardian_person_id, minor_person_id
    ) select v_guardians_added || coalesce(jsonb_agg(to_jsonb(moved)), '[]') into v_guardians_added from moved;
    with moved as (
      update rider_guardians set minor_person_id = v_person
       where minor_person_id = v_existing and guardian_person_id <> v_person
         and not exists (select 1 from rider_guardians g
                          where g.minor_person_id = v_person and g.guardian_person_id = rider_guardians.guardian_person_id)
      returning guardian_person_id, minor_person_id
    ) select v_guardians_added || coalesce(jsonb_agg(to_jsonb(moved)), '[]') into v_guardians_added from moved;
    delete from rider_guardians where guardian_person_id = v_existing or minor_person_id = v_existing;

    with moved as (
      update person_aliases set person_id = v_person where person_id = v_existing
      returning norm_email, norm_name
    ) select coalesce(jsonb_agg(to_jsonb(moved)), '[]') into v_aliases_moved from moved;

    with moved as (
      update persons p set profile_id = q.profile_id, claimed_at = q.claimed_at
        from persons q
       where p.id = v_person and q.id = v_existing
         and p.profile_id is null and q.profile_id is not null
      returning p.id
    ) select exists (select 1 from moved) into v_claim_moved;

    delete from persons where id = v_existing;
  end if;

  if norm_email(v_old_email) <> norm_email(p_keep_email)
     or norm_person_name(v_old_name) <> norm_person_name(p_keep_name) then
    update persons
       set display_name = btrim(p_keep_name), email = lower(btrim(p_keep_email))
     where id = v_person;

    insert into person_aliases (norm_email, norm_name, person_id, reason)
    values (
      norm_email(v_old_email),
      norm_person_name(v_old_name),
      v_person,
      'Previously the record''s own name; kept as an alias when '
        || btrim(p_keep_name) || ' <' || lower(btrim(p_keep_email)) || '> was chosen as correct'
        || case when p_actor is null then '' else ' — ' || p_actor end
    )
    on conflict (norm_email, norm_name) do update set person_id = excluded.person_id;
  end if;

  delete from person_aliases
   where norm_email = norm_email(p_keep_email) and norm_name = norm_person_name(p_keep_name);

  insert into person_aliases (norm_email, norm_name, person_id, reason)
  values (
    norm_email(p_merge_email),
    norm_person_name(p_merge_name),
    v_person,
    btrim(p_reason) || case when p_actor is null then '' else ' — ' || p_actor end
  )
  on conflict (norm_email, norm_name) do update
    set person_id = excluded.person_id, reason = excluded.reason;

  insert into person_merges (
    kept_person_id, merged_norm_email, merged_norm_name, merged_person, kept_before, kept_created,
    moved_order_riders, moved_order_buyers, guardians_before, guardians_added, aliases_moved,
    claim_moved, alias_keys, alias_rows_before, reason, actor
  ) values (
    v_person, norm_email(p_merge_email), norm_person_name(p_merge_name), v_merged_person, v_kept_before,
    v_created, v_riders, v_buyers, v_guardians_before, v_guardians_added, v_aliases_moved,
    v_claim_moved, v_alias_keys, v_alias_rows, btrim(p_reason), p_actor
  );

  return v_person;
end;
$$;

revoke execute on function merge_person_identities(text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function merge_person_identities(text, text, text, text, text, text) to service_role;

-- ─────────────────────────────────────────────
-- Undo
-- ─────────────────────────────────────────────
create or replace function undo_person_merge(p_merge_id uuid, p_reason text, p_actor text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  m person_merges%rowtype;
  v_loser uuid;
begin
  if btrim(coalesce(p_reason, '')) = '' then
    raise exception 'Say why the merge was wrong' using errcode = 'P0001';
  end if;

  select * into m from person_merges where id = p_merge_id for update;
  if not found or m.undone_at is not null then
    raise exception 'That merge is not there to undo' using errcode = 'P0002';
  end if;

  -- The kept person has to still be the person this merge made.
  perform 1 from persons where id = m.kept_person_id for update;
  if not found then
    raise exception 'This record has since been merged into another. Undo that merge first.'
      using errcode = '55000';
  end if;
  if exists (
    select 1 from person_merges later
     where later.kept_person_id = m.kept_person_id and later.undone_at is null
       and later.seq > m.seq
  ) then
    raise exception 'A later merge into this record has to be undone first.' using errcode = '55000';
  end if;
  if m.claim_moved and exists (
    select 1 from persons p where p.id = m.kept_person_id
       and p.profile_id is distinct from (m.merged_person->>'profile_id')::uuid
  ) then
    raise exception 'The account on this record has changed since the merge. Sort that out first.'
      using errcode = '55000';
  end if;

  -- 1. The alias rows the merge rewrote go away; they are restored in step 5.
  delete from person_aliases a
   where exists (select 1 from jsonb_array_elements(m.alias_keys) k
                  where k->>'norm_email' = a.norm_email and k->>'norm_name' = a.norm_name);

  -- 2. The kept person gets their own name back — and, if the merge brought
  --    an account over, loses it — before the merged person needs that key.
  if m.kept_created then
    null;  -- removed in step 7, once nothing points at it
  else
    update persons
       set display_name = m.kept_before->>'display_name',
           email = m.kept_before->>'email',
           profile_id = case when m.claim_moved then null else profile_id end,
           claimed_at = case when m.claim_moved then null else claimed_at end
     where id = m.kept_person_id;
  end if;

  -- 3. The merged person comes back with the id they had, so every row that
  --    pointed at them before can point at them again.
  if m.merged_person is not null then
    v_loser := (m.merged_person->>'id')::uuid;
    insert into persons (id, display_name, email, profile_id, claimed_at, source, created_at)
    values (
      v_loser,
      m.merged_person->>'display_name',
      m.merged_person->>'email',
      (m.merged_person->>'profile_id')::uuid,
      (m.merged_person->>'claimed_at')::timestamptz,
      m.merged_person->>'source',
      (m.merged_person->>'created_at')::timestamptz
    );

    update legacy_order_riders set person_id = v_loser
     where id = any (m.moved_order_riders) and person_id = m.kept_person_id;
    update legacy_orders set buyer_person_id = v_loser
     where id = any (m.moved_order_buyers) and buyer_person_id = m.kept_person_id;

    -- 4. Guardian links: the re-pointed ones go, the originals return.
    delete from rider_guardians g
     where exists (select 1 from jsonb_array_elements(m.guardians_added) x
                    where (x->>'guardian_person_id')::uuid = g.guardian_person_id
                      and (x->>'minor_person_id')::uuid = g.minor_person_id);
    insert into rider_guardians (guardian_person_id, minor_person_id, source_submission_id)
    select (x->>'guardian_person_id')::uuid, (x->>'minor_person_id')::uuid, (x->>'source_submission_id')::uuid
      from jsonb_array_elements(m.guardians_before) x
      -- A person a later merge removed cannot be linked to; skip rather than fail.
     where exists (select 1 from persons where id = (x->>'guardian_person_id')::uuid)
       and exists (select 1 from persons where id = (x->>'minor_person_id')::uuid)
    on conflict do nothing;

    update person_aliases a set person_id = v_loser
      from jsonb_array_elements(m.aliases_moved) x
     where a.norm_email = x->>'norm_email' and a.norm_name = x->>'norm_name'
       and a.person_id = m.kept_person_id;
  end if;

  -- 5. The alias rows as they were before the merge.
  insert into person_aliases (norm_email, norm_name, person_id, reason)
  select x->>'norm_email', x->>'norm_name', (x->>'person_id')::uuid, x->>'reason'
    from jsonb_array_elements(m.alias_rows_before) x
   where exists (select 1 from persons where id = (x->>'person_id')::uuid)
  on conflict (norm_email, norm_name) do update
    set person_id = excluded.person_id, reason = excluded.reason;

  -- 6. Recorded before 7 so the record of the undo survives even if the
  --    person it names is removed.
  update person_merges
     set undone_at = now(), undone_reason = btrim(p_reason), undone_by = p_actor
   where id = m.id;

  -- 7. A person that only existed because of this merge goes, provided
  --    nothing has come to depend on it since.
  if m.kept_created
     and not exists (select 1 from legacy_order_riders where person_id = m.kept_person_id)
     and not exists (select 1 from legacy_orders where buyer_person_id = m.kept_person_id)
     and not exists (select 1 from person_aliases where person_id = m.kept_person_id)
     and not exists (select 1 from persons where id = m.kept_person_id and profile_id is not null) then
    delete from persons where id = m.kept_person_id;
  end if;

  return m.kept_person_id;
end;
$$;

revoke execute on function undo_person_merge(uuid, text, text) from public, anon, authenticated;
grant execute on function undo_person_merge(uuid, text, text) to service_role;

-- ─────────────────────────────────────────────
-- What can be undone, for one person
-- ─────────────────────────────────────────────
-- Each open merge into the person, the identities it brought in (so the page
-- can put the Undo beside the right "also recorded as" line), and whether it
-- is the newest — the only one undo will accept.
create or replace function person_merge_log(p_name text, p_email text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with me as (select resolve_person_key(p_name, p_email) id)
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id,
    'created_at', m.created_at,
    -- The identity that was merged in; the Undo sits beside it.
    'merged_norm_email', m.merged_norm_email,
    'merged_norm_name', m.merged_norm_name,
    'reason', m.reason,
    'actor', m.actor,
    'undoable', not exists (
      select 1 from person_merges later
       where later.kept_person_id = m.kept_person_id and later.undone_at is null
         and later.seq > m.seq),
    -- Every identity this merge made part of the record: the one merged,
    -- the aliases that came with it, and the kept person's own name if the
    -- merge renamed them.
    'identities', (
      select jsonb_agg(distinct k) from (
        select jsonb_build_object('norm_email', m.merged_norm_email, 'norm_name', m.merged_norm_name) k
        union all
        select jsonb_build_object('norm_email', x->>'norm_email', 'norm_name', x->>'norm_name')
          from jsonb_array_elements(m.aliases_moved) x
        union all
        select jsonb_build_object('norm_email', m.merged_person->>'norm_email', 'norm_name', m.merged_person->>'norm_name')
         where m.merged_person is not null
        union all
        select jsonb_build_object('norm_email', m.kept_before->>'norm_email', 'norm_name', m.kept_before->>'norm_name')
         where m.kept_before is not null
           and not exists (select 1 from persons p
                            where p.id = m.kept_person_id
                              and p.norm_email = m.kept_before->>'norm_email'
                              and p.norm_name = m.kept_before->>'norm_name')
      ) s
    )
  ) order by m.seq desc), '[]'::jsonb)
  from person_merges m, me
  where m.kept_person_id = me.id and m.undone_at is null;
$$;

revoke execute on function person_merge_log(text, text) from public, anon, authenticated;
grant execute on function person_merge_log(text, text) to service_role;

-- ─────────────────────────────────────────────
-- Unlink stays for links nobody recorded
-- ─────────────────────────────────────────────
-- Deleting the alias of a recorded merge would leave the merge half undone —
-- the record back in the list, its history still attached to somebody else.
create or replace function unlink_rider_identity(p_name text, p_email text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted int;
begin
  if exists (
    select 1 from person_merges m
     where m.undone_at is null
       and m.merged_norm_email = norm_email(p_email)
       and m.merged_norm_name = norm_person_name(p_name)
  ) then
    raise exception 'That link is a merge. Undo it from the Customers page, so everything it moved goes back.'
      using errcode = '55000';
  end if;
  delete from person_aliases
   where norm_email = norm_email(p_email) and norm_name = norm_person_name(p_name);
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;
