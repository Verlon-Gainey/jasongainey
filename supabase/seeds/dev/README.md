# Dev-only seed rows

Empty today. `npm run seed:dev` applies `../common/` and then this directory,
in filename order. Add a file here (`NN_name.sql`) only for rows that must
exist on dev and not in production, such as test fixtures. The idempotency
rules in `../README.md` apply: `seed:dev` runs against a database that
already holds real data.
