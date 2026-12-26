-- The statements production still needs. Idempotent: safe to re-run. Delete each one after production has it.
--
-- Run OUTSIDE a transaction (CREATE and DROP INDEX CONCURRENTLY forbid one):
--   psql -v ON_ERROR_STOP=1 -d ding -f migrate.sql
-- psql autocommits each statement; do NOT add BEGIN/COMMIT. Without ON_ERROR_STOP it goes on after an error and exits 0.

-- One reaction per signing key: a foreign author has a null created_by, which com_reaction_once never matches.
-- A failed concurrent build leaves an invalid index that `if not exists` would keep, so each run builds it again.
drop index concurrently if exists com_reaction_once_key;
create unique index concurrently com_reaction_once_key on com (parent_cid, author_id, body) where char_length(body) = 1;

-- The same view as in db.sql. It counts public root posts only. A do block is one statement, so the live server never
-- finds the view missing: refresh_score and refreshStats wait on the drop's lock until the new view is in place.
do $$ begin
  drop materialized view if exists stat_domain;
  create materialized view stat_domain as
  select d.domain,
    count(*) filter (where r.body = '▲')::int as ups_received,
    count(*) filter (where r.body = '▼')::int as downs_received
  from (select unnest(domains) as domain, cid from com
         where domains <> '{}' and parent_cid is null and orgs = '{}' and usrs = '{}') d
  join com r on r.parent_cid = d.cid and char_length(r.body) = 1
  group by d.domain;
  create unique index stat_domain_domain_idx on stat_domain (domain);
end $$;
