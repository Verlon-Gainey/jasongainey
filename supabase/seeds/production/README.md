# Production-only seed rows

Empty by design. Add rows that must exist in production and nowhere else as
`NN_name.sql`; `npm run seed:prod` applies `../common/` and then this
directory. The rule in `../README.md` applies here too: one organization,
one painter, nothing else.
