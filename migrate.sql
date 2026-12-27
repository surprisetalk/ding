-- The statements production still needs. Idempotent: safe to re-run. Delete each one after production has it.
--
-- Run OUTSIDE a transaction (CREATE and DROP INDEX CONCURRENTLY forbid one):
--   psql -v ON_ERROR_STOP=1 -d ding -f migrate.sql
-- psql autocommits each statement; do NOT add BEGIN/COMMIT. Without ON_ERROR_STOP it goes on after an error and exits 0.

-- com.domains kept what followed a URL in prose, code, or markup, as in "x.org)", 'x.org",', or "x.org_". An IPv6 host
-- keeps its bracket.
update com set domains = array(
  select distinct t from unnest(domains) d,
    lateral (select case when d like '[%' then d else regexp_replace(d, '[^a-z0-9]*(["<>].*)?$', '') end) x(t) where t <> '')
where exists (select 1 from unnest(domains) d where d not like '[%' and d ~ '["<>]|[^a-z0-9]$');
