# claude.md

## What is ding

A minimalist Slack alternative. Threaded replies and tags. Details: readme.md.

## Commands

```bash
deno serve --watch -A --env server.tsx   # dev server, reads .env
deno test -A                       # tests (in-memory PGlite)
deno task bot hn                   # one bot; needs DATABASE_URL, COOKIE_SECRET, EMAIL_TOKEN_SECRET, KEY_WRAP_SECRET, BOT_<NAME>_EMAIL/_PASSWORD
deno task ding msg "hi" "#tag"     # sign a post with ~/.ding/key.json
deno task status                   # grade production
jj ci -m "..."                      # commit; runs .githooks/pre-commit first
jj push                            # runs .githooks/pre-push, moves main to @-, and pushes; a push to main deploys
```

## Architecture

- `server.tsx`: Hono, postgres.js, server-rendered JSX, Resend. Sections: IMPORTS, TYPES, CONSTANTS & HELPERS, LABEL
  PARSING, EMAIL TOKEN, POSTGRES, DHT, RESEND, STRIPE, COMPONENTS, HONO, BOT FLEET, STATUS.
- `dht.ts`: signing and canonical serialization. Server, CLI, node, and tests import it.
- `ding.ts`: CLI. `node.tsx`: replica node. `bots.ts`, `bots/`: bots. `db.sql`: schema. `public/client.js`: client JS,
  served statically.
- Production is the `ding` systemd unit on `pc` (127.0.0.1:8052, behind cloudflared). A push to `main` deploys.
- Secrets live in `/var/lib/ding/env` (0600). Logs: `journalctl -u ding`.
- sharp needs `LD_LIBRARY_PATH` set to gcc's lib on NixOS. The unit and `.githooks/pre-commit` set it.
- Postgres is local: `DATABASE_URL=postgres:///ding`, `PGHOST=/run/postgresql` (postgres.js reads a socket only from
  `PGHOST`).
- postgres.js uses `prepare: false`, because with named statements DDL that changes a result type breaks cached plans
  until each connection closes. Keep it off. Also `max: 3` (plus one connection for the live-tail `LISTEN`),
  `idle_timeout: 20`, `statement_timeout: 15s`.
- The server transcodes no video.
- Crons run in-server (`Deno.cron`). Cron name, schedule, and period live in `CRONS`.
- The in-server checkmark cron and bot fleet call `ingestMsg` and `botApi` directly. They never fetch their own origin.

## Load-bearing rules

- `visibleTo` is the ACL. Apply it at every nesting level (children and grandchildren). Emit `orgs = '{}'`, not
  `orgs <@ '{}'`: gin cannot seek `<@`.
- `GET /` and `GET /c` share `visibleTo`, `aggCols`/`aggPairs`, `checkedCol`, `orderBy`. `GET /` must not select
  `child_comments`.
- `?sort=top` orders on `reaction_total(c_reactions)`, the expression of `com_top_idx`, never on a per-row subquery.
- Label links stack filters only for a logged-in reader. For anyone else each link replaces them, or crawlers never
  finish.
- `db.ding.bar` answers GET only on `/` and `/challenge`.
- `wireRow` is the single NDJSON wire format (WS and HTTP drain).
- `notifWhere` is the single notification predicate (badge, `/n`, `/n/unread`).
- `pageParam` is the single `?p=` parser. An offset past `paging.maxOffset` is a 400.
- `assetRe` early-return stays above `botRe`. Assets link as `?v=${DENO_DEPLOYMENT_ID}` (`assetUrl`) and cache immutable
  only on a matching `?v=`. Tests use `setAssetV`, not the env var.
- Only `publicPageRe` pages are shared-cacheable, and only without a `name` cookie or an `Authorization` header. The
  Cloudflare Cache Rule in readme.md repeats that test and the crawler list. Change both together.
- `botRe` (search engines): 403 only with a query string. `AI_CRAWLERS`: 403 on every page of ding.bar, api and rss.
  Assets and the `db` and `i` hosts are not checked. No `AI_CRAWLERS` entry may overlap a search engine.
  `Google-Extended` and `Applebot-Extended` belong in `ROBOTS` only.
- `ROBOTS` joins an array with real newlines. A test rejects a literal `\n`.
- `stat_tag` and `stat_domain` are materialized and public-only. They never use `visibleTo`. Tests call `refreshStats()`
  after seeding content they expect to be scored.
- `PREF_WINDOW` stays a multiple of 25 and never depends on the page. Normalize `s` once (`new`/`top`/else `hot`).
- Normalize `~domain` through `normHost` on write and on read.
- Fetch a user-chosen URL only through `fetchPublic` (in `bots.ts`). `fetchPage` is the single page fetch.
- `dht.ts`: golden vectors in `server.test.ts` pin `canon`, hash, and signature. `buildMsg` sorts tags.
- Private posts (`*org`, `@user`) stay out of the public log unless id-scoped and served auth-gated.
- Deferred: lease-wrapping of register links, mark revocation tombstones.
- `DING_ORG_SK` lives on the main server. It signs checkmarks.

## Bots

- Each bot is `export default (api: Api) => ...`. No top-level side effects. `bots/mod.ts` is the registry. Keys
  uppercase to the `BOT_<NAME>_EMAIL`/`_PASSWORD` prefix.
- Bots call the database through `botApi()` (`feedPosts`, `createPost`, `verifiedUsers`). Put ACL and validation checks
  in those functions, never in route handlers.
- A bot never calls `Deno.exit`. It throws.
- Dedup uses a window: `DEDUP_WINDOW_MS` for URLs, `MAX_AGE_MS` for replies and votes. Voting bots dedup with
  `getReactedCids`.
- Mention bots fetch `/c?mention=<bot>` twice (comments and roots).
- A bot that attempts work and lands nothing throws.
- `fitSharp` lives in `bots/images.ts`. `noiseRects` rng draw order is load-bearing.
- `bots/checkmark.ts` is not in the fleet.
- Image fetches of `i.ding.bar` go through `directImageUrl`.
- Verdict bots exclude `bot_%` authors and keep POSTs per run under the 10/min post rate.

## Status

- `GET /status` grades every condition in `checks`. Grade = actual / threshold, floored to 2 decimals. Below 1.0 returns
  503. A check that throws or runs over 5s grades 0.
- snitch runs `deno task status` hourly. ding keeps no status history.
- `beat(name)` records the last time X happened. Every cron and every finished bot beats.
- Run `migrate.sql` before a deploy.

## Testing

- `pgtest(f)` in `server.test.ts` boots an ephemeral PGlite (`jsr:@surprisetalk/pgtemp`), calls `setSql`, resets rate
  limiters, and stubs `Deno.resolveDns`.
- Schema and seed run once into a snapshot. Add fixtures to `setup`/`seedSql`.
- PGlite has no `pgcrypto`. `setup` mocks `gen_salt`/`crypt`. Seeded passwords are `hashed:<password>`.
- Tests serve fixtures on 127.0.0.1 and add it to `fetchGuard.allow`. `server.test.ts` rejects a fetch of any other
  host. A test that needs a remote answer stubs `globalThis.fetch`.
- `.githooks/pre-commit` makes no network call. It runs deno with `--cached-only`, so after a dependency change run
  `deno install` once. `.githooks/pre-push` runs `deno audit`, which needs the network.
- Suite floor: about 19 s wall on pc (`deno test -A`). Bottleneck: each top-level `pgtest` restores its own PGlite
  snapshot (about 0.25 s), and the test work runs single-threaded in wasm. `--parallel` helps only across files, and two
  concurrent halves of `server.test.ts` each took 9 s, so a split buys about 40%. Do not chase it further.
