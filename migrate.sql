-- The statements production still needs. Idempotent: safe to re-run. Delete each one after production has it.
--
-- Run OUTSIDE a transaction (CREATE and DROP INDEX CONCURRENTLY forbid one):
--   psql -d ding -f migrate.sql      # psql autocommits each statement; do NOT add BEGIN/COMMIT

-- No query reads com.parent_hash, and the index cost a write on every insert.
drop index concurrently if exists com_parent_hash_idx;
