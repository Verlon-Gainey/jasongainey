# Local-only seed rows

Empty today. `npx supabase db reset` applies `../common/` and then this
directory, in filename order. Add a file here (`NN_name.sql`) only for rows
that must exist locally and nowhere else. The idempotency rules in
`../README.md` apply here as well.
