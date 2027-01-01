-- The statements production still needs. Idempotent: safe to re-run. Delete each one after production has it.
--
-- Run OUTSIDE a transaction (CREATE and DROP INDEX CONCURRENTLY forbid one):
--   psql -v ON_ERROR_STOP=1 -d ding -f migrate.sql
-- psql autocommits each statement; do NOT add BEGIN/COMMIT. Without ON_ERROR_STOP it goes on after an error and exits 0.

create or replace function reaction_total(h hstore) returns bigint language sql immutable as $$
  select coalesce(sum(v::int), 0) from public.each(h) as e(k, v)
$$;
-- A build that failed leaves an invalid index, which "if not exists" would keep.
drop index concurrently if exists com_top_idx;
create index concurrently com_top_idx on com (reaction_total(c_reactions) desc, created_at desc)
  where parent_cid is null and orgs = '{}' and usrs = '{}';
