-- Which of two records is the right one.
--
-- link_rider_identity called its two identities "signed" and "listed", and
-- always kept the signed one. That was a guess baked into the parameter
-- names, and usually the right guess: a rider fills in their own waiver, so
-- the name and address on a signature are their own, while the rider line on
-- a booking was typed by whoever did the booking — a parent, a friend
-- organising a group — and is where the spelling tends to go wrong.
--
-- Usually is not always, and the person doing the merging can see which is
-- which. So the direction is now something they choose, and the parameters
-- say what they mean: p_keep survives, p_merge becomes an alias.
--
-- Keeping a record now also MEANS something it did not before. The kept
-- identity becomes the person's own name and address, even when it was
-- previously only an alias, and whatever the person was called before keeps
-- working as an alias. Otherwise "keep this one" would leave the wrong
-- spelling on the record and only shuffle which alias pointed where.

drop function if exists link_rider_identity(text, text, text, text, text, text);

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
  v_old_name text;
  v_old_email text;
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

  -- The person being kept, created if this is the first time anybody has had
  -- cause to name them.
  v_person := resolve_person_key(p_keep_name, p_keep_email);
  if v_person is null then
    insert into persons (id, display_name, email, source)
    values (gen_random_uuid(), btrim(p_keep_name), lower(btrim(p_keep_email)), 'app')
    returning id into v_person;
  end if;

  -- The other identity usually has a person of its own: the import saw two
  -- identities and had no way to know they were one human. Merging them is
  -- therefore a MERGE, not just an alias — everything pointing at the loser
  -- has to move, or a rider's orders and guardian links quietly disappear.
  v_existing := resolve_person_key(p_merge_name, p_merge_email);

  if v_existing is not null and v_existing <> v_person then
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

    -- Before the unique key on (norm_email, norm_name) can be handed to the
    -- kept identity below, the row holding it has to be gone.
    delete from persons where id = v_existing;
  end if;

  -- Make the kept identity the person's own. It may have been an alias until
  -- now — that is exactly the case where somebody is correcting a record that
  -- was created from a mistyped booking.
  select display_name, email into v_old_name, v_old_email from persons where id = v_person;

  if norm_email(v_old_email) <> norm_email(p_keep_email)
     or norm_person_name(v_old_name) <> norm_person_name(p_keep_name) then
    update persons
       set display_name = btrim(p_keep_name), email = lower(btrim(p_keep_email))
     where id = v_person;

    -- What they used to be called still has to resolve: rider rows, orders
    -- and signatures recorded under it are not rewritten.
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

  -- The kept identity is the record itself now, so it must not also sit in
  -- the alias table pointing at it.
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

  return v_person;
end;
$$;

revoke execute on function merge_person_identities(text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function merge_person_identities(text, text, text, text, text, text) to service_role;
