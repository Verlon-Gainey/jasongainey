-- Removes the per-provider payment details tables and their public view
-- (migration 0019), replaced by payment_types, payment_type_fields and
-- organization_payment_values (migration 0026). Applied separately, after
-- the site stopped reading the old view.

drop view organization_payment_methods_public;
drop table authnet_payment_details;
drop table stripe_payment_details;
