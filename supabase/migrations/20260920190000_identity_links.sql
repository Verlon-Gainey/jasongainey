-- Let a person say "that signature is mine", and have it count.
--
-- A rider is matched to their waiver by normalized email AND name, because
-- households share one address and matching on email alone reported one
-- member's waiver as everybody's. The cost of that rule shows up on legacy
-- order 4661: of 26 riders, 16 matched exactly, 2 never signed, and EIGHT
-- signed under the same name at a different email — an old address, a
-- parent's, whatever they typed on the day. All eight are currently counted
-- as unwaivered, which is a false negative on half that order.
--
-- The answer is not to loosen the rule. It is to let somebody who can tell
-- record the fact: these two identities are one person. person_aliases has
-- existed since the legacy import for exactly this and has never been
-- consulted by anything.
--
-- So:
--   * resolve_person_key() turns an (email, name) into the person it belongs
--     to, following an alias if there is one.
--   * has_valid_form() accepts a signature that resolves to the same person.
--     With no alias, nothing changes — the exact match is still the first
--     thing it tries, and an identity nobody has linked behaves exactly as
--     before.
--   * link_rider_identity() records the decision, with who made it and why.
--
-- There is still no fuzzy matching anywhere. Nothing is linked automatically;
-- a near-miss is shown to a human and stays a near-miss until one acts.

create or replace function resolve_person_key(p_name text, p_email text)
returns uuid
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select p.id from persons p
      where p.norm_email = norm_email(p_email) and p.norm_name = norm_person_name(p_name)),
    (select a.person_id from person_aliases a
      where a.norm_email = norm_email(p_email) and a.norm_name = norm_person_name(p_name))
  );
$$;

comment on function resolve_person_key(text, text) is
  'The person an (email, name) belongs to, following person_aliases. Null '
  'when nobody has ever linked or imported that identity.';

-- ─────────────────────────────────────────────
-- The gate, now alias-aware
-- ─────────────────────────────────────────────
-- Same header as 20260920012659 and deliberately so: STABLE, SECURITY
-- DEFINER (form_submissions is deny-by-default RLS and this is called from
-- the browser on the anon key), search_path pinned.
create or replace function has_valid_form(p_name text, p_email text, p_form_slug text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  with target as (select resolve_person_key(p_name, p_email) as person_id)
  select norm_email(p_email) <> ''
     and norm_person_name(p_name) <> ''
     and (
       -- The rule as it has always been: this exact identity signed.
       exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where norm_email(fs.rider_email) = norm_email(p_email)
           and norm_person_name(fs.rider_name) = norm_person_name(p_name)
           and ft.slug = p_form_slug
           and fs.calendar_year = extract(year from now() at time zone 'America/Los_Angeles')::int
       )
       -- Or somebody with authority has said another identity is the same
       -- person, and THAT identity signed.
       or exists (
         select 1 from form_submissions fs
         join form_types ft on ft.id = fs.form_type_id
         where ft.slug = p_form_slug
           and fs.calendar_year = extract(year from now() at time zone 'America/Los_Angeles')::int
           and (select person_id from target) is not null
           and resolve_person_key(fs.rider_name, fs.rider_email) = (select person_id from target)
       )
     );
$$;

revoke execute on function has_valid_form(text, text, text) from public;
grant execute on function has_valid_form(text, text, text) to anon, authenticated, service_role;
revoke execute on function resolve_person_key(text, text) from public;
grant execute on function resolve_person_key(text, text) to anon, authenticated, service_role;

-- ─────────────────────────────────────────────
-- Recording the decision
-- ─────────────────────────────────────────────
-- The canonical identity is the one that SIGNED: that is the identity on a
-- legal document, and it is the one a rider will use again. The order's
-- identity becomes the alias pointing at it.
--
-- Refuses to move a key that already belongs to somebody else, because
-- silently re-pointing one person's identity at another is how two people
-- become one and a waiver covers somebody who never signed.
create or replace function link_rider_identity(
  p_signed_name text,
  p_signed_email text,
  p_listed_name text,
  p_listed_email text,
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
  v_signed_key text := norm_email(p_signed_email) || '|' || norm_person_name(p_signed_name);
  v_listed_key text := norm_email(p_listed_email) || '|' || norm_person_name(p_listed_name);
begin
  if norm_email(p_signed_email) = '' or norm_person_name(p_signed_name) = ''
     or norm_email(p_listed_email) = '' or norm_person_name(p_listed_name) = '' then
    raise exception 'Both identities need a name and an email address' using errcode = 'P0001';
  end if;
  if v_signed_key = v_listed_key then
    raise exception 'Those are the same identity' using errcode = 'P0001';
  end if;
  if btrim(coalesce(p_reason, '')) = '' then
    raise exception 'Say why they are the same person' using errcode = 'P0001';
  end if;

  -- The person who signed, created if this is the first time anybody has
  -- had cause to name them.
  v_person := resolve_person_key(p_signed_name, p_signed_email);
  if v_person is null then
    insert into persons (id, display_name, email, source)
    values (gen_random_uuid(), btrim(p_signed_name), lower(btrim(p_signed_email)), 'app')
    returning id into v_person;
  end if;

  -- The listed identity usually has a person of its own: the import saw two
  -- identities and had no way to know they were one human. Linking them is
  -- therefore a MERGE, not just an alias — everything pointing at the loser
  -- has to move, or a rider's orders and guardian links quietly disappear.
  v_existing := resolve_person_key(p_listed_name, p_listed_email);
  if v_existing = v_person then
    return v_person;
  end if;

  if v_existing is not null then
    -- Two accounts, two different people: that is not a merge, it is a
    -- collision, and a human has to sort it out before anything moves.
    if exists (
      select 1 from persons a, persons b
      where a.id = v_existing and b.id = v_person
        and a.profile_id is not null and b.profile_id is not null
        and a.profile_id <> b.profile_id
    ) then
      raise exception 'Both identities have been claimed by different accounts. Sort that out first.'
        using errcode = '55000';
    end if;

    update legacy_order_riders set person_id = v_person where person_id = v_existing;
    update legacy_orders set buyer_person_id = v_person where buyer_person_id = v_existing;

    -- Guardian links move, minus the duplicates and the self-link a merge
    -- can create when a parent and child turn out to be the same record.
    update rider_guardians set guardian_person_id = v_person
     where guardian_person_id = v_existing and minor_person_id <> v_person
       and not exists (select 1 from rider_guardians g
                        where g.guardian_person_id = v_person and g.minor_person_id = rider_guardians.minor_person_id);
    update rider_guardians set minor_person_id = v_person
     where minor_person_id = v_existing and guardian_person_id <> v_person
       and not exists (select 1 from rider_guardians g
                        where g.minor_person_id = v_person and g.guardian_person_id = rider_guardians.guardian_person_id);
    delete from rider_guardians where guardian_person_id = v_existing or minor_person_id = v_existing;

    -- Aliases already pointing at the loser follow it.
    update person_aliases set person_id = v_person where person_id = v_existing;

    -- A claim is a customer's link to their own history and must survive.
    update persons p set profile_id = q.profile_id, claimed_at = q.claimed_at
      from persons q
     where p.id = v_person and q.id = v_existing
       and p.profile_id is null and q.profile_id is not null;

    delete from persons where id = v_existing;
  end if;

  insert into person_aliases (norm_email, norm_name, person_id, reason)
  values (
    norm_email(p_listed_email),
    norm_person_name(p_listed_name),
    v_person,
    btrim(p_reason) || case when p_actor is null then '' else ' — ' || p_actor end
  );

  return v_person;
end;
$$;

-- Undoing one, because a link made by mistake would otherwise let a waiver
-- cover somebody who never signed.
create or replace function unlink_rider_identity(p_name text, p_email text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted int;
begin
  delete from person_aliases
   where norm_email = norm_email(p_email) and norm_name = norm_person_name(p_name);
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

revoke execute on function link_rider_identity(text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function link_rider_identity(text, text, text, text, text, text) to service_role;
revoke execute on function unlink_rider_identity(text, text) from public, anon, authenticated;
grant execute on function unlink_rider_identity(text, text) to service_role;

-- ─────────────────────────────────────────────
-- Finding the near misses
-- ─────────────────────────────────────────────
-- Signatures that are probably this rider's but do not match their listed
-- identity. Only ever offered to a human: this returns candidates, and
-- nothing acts on them until somebody presses the button.
--
-- Two shapes, and they mean different things:
--
--   same_name   the same person at another address. Eight of the 26 riders
--               on legacy order 4661 look like this, and every one of them
--               is almost certainly the rider.
--   same_email  somebody else at this address — a household member. Often
--               the parent who signed, or a sibling. NOT to be linked
--               without looking, because that is precisely the mistake the
--               name-and-email rule exists to prevent.
create or replace function form_signature_candidates(p_name text, p_email text, p_year int)
returns table (
  kind text,
  rider_name text,
  rider_email text,
  slug text,
  signed_at timestamptz,
  already_linked boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    case when norm_person_name(fs.rider_name) = norm_person_name(p_name)
         then 'same_name' else 'same_email' end,
    fs.rider_name,
    fs.rider_email,
    ft.slug,
    fs.signed_at,
    resolve_person_key(fs.rider_name, fs.rider_email) is not null
      and resolve_person_key(fs.rider_name, fs.rider_email) = resolve_person_key(p_name, p_email)
  from form_submissions fs
  join form_types ft on ft.id = fs.form_type_id
  where fs.calendar_year = p_year
    and norm_email(p_email) <> '' and norm_person_name(p_name) <> ''
    -- One side matches and the other does not; an exact match is not a
    -- candidate, it is an answer.
    and (
      (norm_person_name(fs.rider_name) = norm_person_name(p_name) and norm_email(fs.rider_email) <> norm_email(p_email))
      or (norm_email(fs.rider_email) = norm_email(p_email) and norm_person_name(fs.rider_name) <> norm_person_name(p_name))
    )
    -- Nothing to resolve for a form this rider has already signed properly.
    and not exists (
      select 1 from form_submissions e
      join form_types eft on eft.id = e.form_type_id
      where eft.slug = ft.slug and e.calendar_year = p_year
        and norm_email(e.rider_email) = norm_email(p_email)
        and norm_person_name(e.rider_name) = norm_person_name(p_name)
    )
  order by 1, 5 desc;
$$;

revoke execute on function form_signature_candidates(text, text, int) from public, anon, authenticated;
grant execute on function form_signature_candidates(text, text, int) to service_role;
