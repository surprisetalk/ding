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

-- stat_tag counted deleted posts. One DO block, so no reader finds the view missing.
do $$ begin
  drop materialized view if exists stat_tag;
  create materialized view stat_tag as
  select t.tag,
    count(distinct t.cid)::int as posts_count,
    count(distinct t.cid) filter (where t.created_by is null or t.created_by !~ '^bot_')::int as human_posts,
    count(*) filter (where r.body = '▲')::int as ups_received,
    count(*) filter (where r.body = '▼')::int as downs_received
  from (select unnest(tags) tag, cid, created_by from com
         where tags <> '{}' and body <> '' and parent_cid is null and orgs = '{}' and usrs = '{}') t
  left join com r on r.parent_cid = t.cid and char_length(r.body) = 1
  group by t.tag;
  create unique index stat_tag_tag_idx on stat_tag (tag);
end $$;
