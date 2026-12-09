-- A commission cannot be switched on without somewhere to send the invoice.
--
-- A template may legitimately leave the payee's address blank: the Webmaster
-- template names Verlon Gainey but has no mailing address, because that is
-- the kind of detail whoever copies it should be supplying. What must not
-- happen is that the blank survives all the way to an invoice, where the
-- From block would simply print a name floating above nothing.
--
-- So the address is required at the moment of activation, not before. A
-- template stays inert and unfinished for as long as it likes; a plan that is
-- actually billing somebody has to say who and where.
--
-- Written as a conditional check rather than enforced in the function that
-- saves plans, so nothing — a fix-up script, an import, a future endpoint —
-- can switch on a plan that could not produce a valid invoice.

alter table commission_plans
  add constraint commission_plans_payee_complete_when_active
  check (
    not active
    or (
      btrim(coalesce(payee ->> 'name', '')) <> ''
      and jsonb_array_length(coalesce(payee -> 'lines', '[]'::jsonb)) > 0
    )
  );

comment on constraint commission_plans_payee_complete_when_active on commission_plans is
  'An active plan bills somebody, so its payee needs a name and at least one '
  'address line for the invoice''s From block. Templates are never active and '
  'so may be left incomplete on purpose.';
