# ding

a minimalist slack alternative

## api

```bash
https ding.bar              # home page

https ding.bar/c            # all posts
https ding.bar/c?p=1        # second page
https ding.bar/c?q=hello    # search posts
https ding.bar/c?usr=jane_doe  # posts from jane_doe
https ding.bar/c?tag=misc   # posts tagged

https     ding.bar/c?q=hi   # returns html
https api.ding.bar/c?q=hi   # returns json
https rss.ding.bar/c?q=hi   # returns xml

https ding.bar/c/234        # post replies

https ding.bar/us           # verified users (JSON)
https ding.bar/u/jane_doe   # user profile

https -a you@x.org:pw -f POST api.ding.bar/c body=hi tags='#misc'
https -a you@x.org:pw -f POST api.ding.bar/c/45 body=▲
https -a you@x.org:pw -f POST api.ding.bar/p label='#humor' vote=1
https -a you@x.org:pw api.ding.bar/n
```

## content negotiation

- `api.ding.bar` or `Accept: application/json` returns JSON.
- `rss.ding.bar` or `Accept: application/xml` returns RSS/XML. `/c/:cid` is a flat feed of the thread, newest first,
  with at most `?limit=` items (default 25, at most 100).
- Default returns HTML.

Write API (api host, Basic Auth, form in, JSON out). `POST /c` reads its body with `form()`, so a JSON body is a 400.

- `POST /c` returns 201 and the `GET /c/:cid` row array on create. It returns 200 `{kind,parent_cid}` for unreact and
  flag.
- `POST /p` returns 200 `{label,vote,ups}`. `vote: null` means cleared.
- `POST /invite` returns 204, or 409 for an email that already has an account or a pending invite.
- No viewer returns 401 `{error}`. `app.onError` turns every `HTTPException` on api into `{error: message}`.

## authentication

- Signed cookies for browser sessions, `Secure` and `HttpOnly`. A plain-http GET of `ding.bar` gets a 301 to https, by
  the `x-forwarded-proto` header that cloudflared passes on. An https answer carries HSTS for `ding.bar` alone.
- Basic Auth for API access (bots) and feed readers. With bad Basic credentials, `/c`, `/u`, `/n`, `/key` and `/o` are
  a 401. The other pages show nothing private and do not read them.
- `authed` middleware protects private routes. `some()` allows either method.
- `checkPassword` is the one password check for `POST /login` and Basic Auth. `loginRate` allows 30 wrong passwords per
  `clientIp(c)` in 10 minutes, then a 429. A right password and a login cookie never count. `botApi` checks its own
  password, outside the limit.

## signup anti-spam

`POST /signup` checks these in order, cheapest first. No CAPTCHA.

- Honeypot: a hidden `url` input (`.hp`). A filled input gets a fake success (`redirect /signup?ok`) and creates
  nothing.
- Per-IP throttle: `signupRate` (in-memory sliding window, `perHour`/`windowMs`), keyed by `clientIp(c)`
  (`cf-connecting-ip`, then first `x-forwarded-for` hop, then `"unknown"`; an IPv6 address counts as its /64).
  `signupThrottle(c)` returns 429. It also guards `/forgot`, which sends the mail again.
- `badSignupEmail(email)`: rejects throwaway domains (`disposable-domains.txt`) and domains with no MX/A record
  (`hasMailExchange`, `Deno.resolveDns`). It fails open on non-`NotFound` resolver errors.
- Posting needs a verified email. `GET /us` lists verified accounts only. The `ding-prune-unverified` cron deletes
  unverified self-signups older than 7 days (`invited_by = name`) that are in no org and that no DM names: the next
  holder of a freed name could read its DMs.
- Tests stub `Deno.resolveDns` (`fakeResolveDns`) and raise `signupRate.perHour`.

## labels

- `#tag`: public label (`tags` array, GIN indexed).
- `*org`: org label (access by `orgs_r`/`orgs_w`).
- `@user` label: direct message (`usrs` array); only the author and the recipients see it. An `@name` in the body is a
  public mention (`mentions` array).
- `~domain`: synthetic label from the host of each link that `formatBody` renders (`domains` array, GIN indexed).

Exports: `parseLabels()`, `decodeLabels()`, `formatLabels()`.

`decodeLabels()` fills the search box from the filters. `GET /c?search=` parses the box and redirects to the filters. It
needs no client JS. The api and rss hosts ignore `search`.

### label prefs (per-viewer ▲/▼)

A pref is a label plus a vote. Table `pref(uid, kind, val, vote)`, PK `(uid, kind, val)`, `kind` in `tag`/`usr`/`www`.
`POST /p` takes a sigil string (`#humor`, `@jane_doe`, `~arxiv.org`). `*org` is rejected.

- `normHost`/`HOST_RE` define `~domain`. `POST /p`, the `?www=` filter, and the `InfoBlock` all normalize through
  `normHost`. A non-hostname `~` value is rejected.
- ▲ is public. ▼ is private (`prefStat` never selects the ▼ count). ▲ on a user is a follow. Mutual means both ▲.
- The primary key is the toggle. The same vote deletes the row. The opposite vote replaces it. One statement with a
  data-modifying `del` CTE does it.
- Post reactions differ. ▲ and ▼ toggle independently. `com_reaction_once` (partial unique index on
  `(parent_cid, created_by, body)` where `char_length(body) = 1`) counts each once. `createPost` uses
  `on conflict do nothing`. `com_reaction_once_key` does the same per signing key, for authors with no local user.
- `pref` is invisible to `refresh_score` and to `stat_tag`/`stat_domain`. Personalization is a separate ranking stage.
- Only a pref that inserts is validated: the length of its label, and for `usr` that the account exists. `pref.val` has
  no FK. A deleted account leaves its row, and removal must still work.
- Personalization applies to `GET /` on the default `hot` sort only. A logged-in `hot` feed runs a `mine`/`cand`/`pick`
  CTE chain. `cand` takes `PREF_WINDOW` (300) rows by `score desc, cid desc`. `pick` re-sorts them by score plus pref
  boost. `aggCols` applies above the window. A viewer with no prefs gets the global order. `feedWhere` defines what the
  feed selects for both branches.
- The window does not depend on the page, so paging is a slice of one list. Past the window, the feed falls back to the
  global branch. The two meet on a page boundary.
- Prefs feed the compose chips: an explicit ▲ outranks `own`/`affinity`, and a ▼ suppresses the tag everywhere.
- `/c` search, `sort=new`, and `sort=top` are not personalized. Weights are constants scaled by `usr.pref_weight` (0 to
  2, the `/u` slider).
- Surfaces: `LabelVote` on the `/c?tag=`, `/c?usr=`, `/c?www=` `InfoBlock`s and on `/u/:name`. `/u` shows people
  (mutuals) and interests (toggle-off chips).

### tag discovery

Both surfaces render as `.tag-preset` chips.

- Frontpage presets (`GET /`, logged-in, in the compose form): `top_mine` is capped at 12, so `disco` keeps 8 reserved
  slots. Priority: writable `*orgs` (1), explicit ▲ tags `picked` (2), own posted labels `own` and upvoted-post tags
  `affinity` (3). A ▼ tag is filtered from `mine` and `disco`.
- `disco` is a weighted random sample of `stat_tag` (`posts_count >= 3`):
  `order by -ln(greatest(random(), 1e-9)) / greatest(ups_received / ln(posts_count + 2), 0.05)`. Do not use
  `select distinct on (tag)`: it forces `tag` leftmost and keeps the alphabetically-first N.
- Profile top tags (`topTags(name)`, `User` component): ranked by upvotes received, then post count. Chips link to
  `/c?tag=<tag>`.

### pagination

- `pageParam` parses `?p=`. Malformed and negative values become page 0.
- `p * limit` past `paging.maxOffset` (5000) is a 400, because postgres cannot skip an OFFSET.
- `Pagination` hides "next" at the cap. `paging` is an object so tests can shrink it.

### stats views

- `stat_tag` and `stat_domain` are materialized.
- `refreshStats()` refreshes both `CONCURRENTLY` on the `ding-refresh-stats` cron (every 10 min). Their unique indexes
  (`stat_tag_tag_idx`, `stat_domain_domain_idx`) allow it.
- `refresh_score` ranks against a snapshot up to 10 minutes old. A new tag or domain earns no reputation until the next
  tick.
- Both are readable by strangers. They filter to public root posts (`orgs = '{}' and usrs = '{}'`) and never use
  `visibleTo`. Private posts and replies do not count in `tag_ups`/`tag_downs` or `domain_ups`/`domain_downs`.

## body formatting

`formatBody()` renders lightweight markdown and keeps the symbols visible (`_foo_` renders as `<em>_foo_</em>`).
Supported: `_italic_`, `**bold**`, `` `code` ``, `[text](https://...)`, `# heading`, `> blockquote`, `- item` and
`1. item` lists, fenced and 4-space code blocks. Only code blocks use monospace. Styles: `.body`, `.body pre`,
`.body blockquote`, `.body-list` in `public/style.css`.

`BARE_URL` and `trimUrl` (`bots.ts`) are the single bare-link finder. `extractDomains` files a post under the hosts of
the links that `formatBody` renders, so a URL in code or in a link's text counts for no `~domain`.

- `capBody` caps every request body at 1 MB, and `POST /i` at 25 MB plus framing once the user is known (`db.ding.bar`
  has its own cap). It refuses an over-cap `content-length` unread, and counts the bytes of a chunked body as they
  stream: both are a 413. A client that drops mid-upload gets a 400.
- `POST /i` takes 30 file uploads a minute per user, in a bucket apart from posts.
- The upload id comes from the client. `POST /i` uploads with `noOverwrite` (R2 `If-None-Match: *`) and maps the 412 to
  409. `uploadToR2` overwrites by default, because bots reuse keys (`clipart-<date>.svg`).
- Bare or linked `.mp4`/`.webm` URLs render as muted looping autoplay `<video class="pre-img">` above the link. No
  transcoding. `POST /i` accepts the same extensions (`IMG_EXT_RE`/`MIME_BY_EXT`). `resolveThumbnail` skips video URLs.

## account hub (/u)

`GET /u` shows identity (`User` component), bio edit, people (mutual follows), interests (pref chips, each a toggle-off
`POST /p`), orgs (from `orgs_r`, "(read-only)" when not in `orgs_w`), invites (`POST /invite`, "N of 4 used", pending
list), and account actions: logout, custodial `/key` download, and a `<details class="danger">` around
`POST /key/delete`. `/u/:name` shares `User` and stays lean. `/n` stays a separate page.

- The hub runs three queries. The pool is `max: 3`, so a wider `Promise.all` queues.
- An invite makes the account under a random name. Its owner picks the username at `/password`, together with the first
  password, and `POST /password` renames the account in the same transaction. A self-signup already has its name.
- The invite list is a `json_agg` subquery on the `usr` row. Prefs, mutuals, and both follow counts share one pass.
- That pass uses `counts left join mine on true`, so a follower count that is not yours never reads as zero. JS drops
  the all-null sentinel row.

## share (?submit=)

Save this as a bookmark, or use the same URL in an iOS Shortcut's Open URL action:

```
javascript:location='https://ding.bar/?submit='+encodeURIComponent(location.href)
```

`GET /?submit=<url>` prefills compose: `<title>\n<url>` in the textarea, up to 8 images as `GET /img` thumbnails, and up
to 3 `#tags` in the labels input. A logged-out request, also one for `?body=`, redirects to `/u?next=` before any fetch.
An unreadable page prefills the bare link and says that it could not read the page. The reason goes to the log only.

- A browser root post that has no `#tag` or `@user`, or that names an `@user` nobody holds, comes back as compose, and
  the note names each unknown user. `POST /c` answers `home(c, draft)` with 200, so the text never enters a URL,
  history, or the request log. The first http(s) URL runs through the `sharing` pipeline. It never fires for api
  callers, a request with `Authorization`, a reply, or a body over 4096 code points. Those reach `createPost`'s 400.
- `labelled` is the single rule: a `#tag` or an `@user`. `*org` alone fails, because `com_tags_pub_check` wants one of
  those on every root. The labels input has no `required`/`pattern`.
- `fetchPage` is the single foreign-page fetch (3s, `ding/1.0`, first 1 MB, linkedom). Its `images` are `og:image` and
  `twitter:image` only. Readability runs in the `?submit=` path only.
- The strip offers only images that `isImageUrl` accepts, because `formatBody` renders no others.
- Compose previews (`public/client.js`): a row under each `textarea[name=body]` shows each image the post renders, with
  an × that removes its URL. `imagesIn` copies `BARE_URL`, `trimUrl`, and `isImageUrl`. Change them together. Code that
  sets a textarea value goes through `setValue`, which fires `input`. An upload previews its local file (`localSrc`).
- `GET /img` answers with `Content-Security-Policy: sandbox` and `nosniff`. The headers must arrive within 5 s, and the
  whole image within 60 s.
- A thumbnail click copies the image. `client.js` POSTs `url` to `POST /i`. The server fetches through `fetchPublic`,
  takes the extension from `content-type`, draws the id, uploads with `noOverwrite`, and answers the `i.ding.bar` URL.
  On refusal (SVG, over 25 MB, dead or private host) the client adds the original link. Refusals answer one generic
  line. The detail goes to the log. The download has 30 s in all. A copy counts against `postRate`. The button keeps the
  copy in `data-mirror`.
- The tagger is one Haiku call (`claude()`, 3s, temperature 0) after Readability. It picks only candidates: the top 150
  `stat_tag` tags by `human_posts` (at least 2), the viewer's 50 latest public tags, the 30 tags humans use most on the
  same ~domain, and the viewer's ▲ tags, minus ▼ tags. It drops and logs other words. It never picks `*org` or `@user`.
  A failure leaves the labels to the viewer and logs `tags not suggested`.
- `taggerCap` caps Haiku calls per UTC day: `perDay` (200) for the site and `perUser` (50) for one account. Each call
  upserts the `spend` row `(day, 'tagger:<name>', n)`, and then the row `(day, 'tagger', n)`. `n` over a cap throws into
  that catch, and a call over `perUser` does not touch the site's row. The upsert deletes the per-user rows of earlier
  days. `/status` grades today's `tagger` row.
- A brand-new tag is not a candidate until `refreshStats` runs, unless the viewer or the domain already uses it, or the
  viewer ▲'d it.

### fetchPublic

User-chosen URLs go through `fetchPublic` (in `bots.ts`, with `fetchGuard`). Users: `fetchPage`, `fetchFeedText` (the
feed bots, 8 to 15 s, at most 10 MB), `GET /img`, the `POST /i` copy, `imageMentionBot` (15s), `extractArticle` (10s),
and `node.tsx` for discovered peers (30s, through `replicate`).

- Before each hop (first and every redirect, followed by hand, at most 5), it resolves the host. It refuses unless every
  address is public unicast by `ipaddr.js` (`range() === "unicast"`). That blocks loopback, private, link-local, CGNAT,
  and IPv4-mapped addresses.
- Known gap: `fetch` resolves the name again, so DNS rebinding passes.
- Failure text never reaches the user. The detail goes to the log.
- Tests add 127.0.0.1 to `fetchGuard.allow`. Production never does.

## embeddable comments (/embed)

`GET /embed?url=<page>` is a read-only iframe widget (`<iframe src="https://ding.bar/embed?url=PAGE_URL">`). It returns
`c.html` directly, never reads the viewer's cookie, and filters to public root posts (`orgs = '{}' and usrs = '{}'`). A
`domains` GIN prefilter plus a literal URL match selects posts (not `ilike`: URLs contain `%` and `_`). A link that
continues into a longer URL does not match. Headers: `Content-Security-Policy: frame-ancestors *`,
`X-Robots-Tag: noindex`. `EmbedComment` renders absolute ding.bar links and no forms. The empty state links
`/?www=<domain>`. A bad `?url=` returns 400 with the snippet.

## database (`db.sql`)

- `usr`: users with bcrypt passwords, email verification, org memberships (`orgs_r`/`orgs_w`). `pubkey` + `seckey_enc`
  hold the Ed25519 identity (custodial: AES-256-GCM(JWK, `KEY_WRAP_SECRET`); null means self-custody).
- `pref`: per-user ▲/▼ on a label.
- `com`: comments with threading (`parent_cid`), tags/orgs/usrs arrays, full-text search.
  - `com_feed_idx`: partial index for the anonymous default feed
    (`score desc where parent_cid is null and orgs = '{}' and usrs = '{}'`).
  - `com_root_score_idx` (`score desc where parent_cid is null`): the logged-in feed. Its `usrs` predicate is a
    disjunct, so the equality index cannot serve it.
  - `com_by_created_idx`: serves the bots' `?usr=X&sort=new` path.
  - `= any(array_col)` cannot use gin. Write `links @> array[$1]`. A subquery hides its value from the planner: read it
    first and bind it, or write `= any(array(select …))`, as `notifWhere` does.
  - `refresh_score` maintains only `score`.
  - `hash`/`author_id`/`sig`/`parent_hash`/`t` carry the signed DHT identity. `created_by` is null for foreign authors
    (rendered by short hash).
- `dht`: the signed, content-addressed log. It is append-only, except that a key's newer `peer` row deletes its older
  ones. Public signed posts and their flags are also projected into `com`. `usr`, `org`, reactions, private posts from
  the web and replies to legacy posts are not rebuilt from it, and no code rebuilds any table from `dht`, so back up the
  whole database. `seq` (local arrival order) is the replication cursor and the drain order. `seen_at` (local arrival
  time) serves the `?t=` filter and the status check's dht age. Neither is the signed `ts`. Deleting a post blanks its
  `com` row only: a signed public post stays in `dht` and in every replica.

## dht (decentralization)

ding's data is a signed, content-addressed, gossip-replicated event log (Nostr/SSB family, not Kademlia). Identity is an
ed25519 keypair. Content id is `k = sha256(canonical signed bytes)`. Any node verifies a row without trusting the
publisher. ding.bar holds keys for users who do not want to (custodial, AES-256-GCM at rest). Self-managed users publish
directly.

```bash
deno task ding msg "hello world" "#tag"     # sign with ~/.ding/key.json, POST to a node (default $DING_DB or https://db.ding.bar)
deno task ding usr --name=you --links=you.com,github.com/you   # identity register (links get verified)
deno task ding org ...                       # org register
deno task ding flag <content-hash>           # signed flag (3 distinct flaggers suppress a post)
deno task ding mark <id>                     # personally vouch for an identity
deno task ding id                            # print your pubkey + id

https POST db.ding.bar < rows.ndjson         # ingest signed rows (per-row verify; bad rows dropped)
https db.ding.bar q=='$msg #lol'             # drain the log, filtered by kind + labels
https -a you@x.org:pw ding.bar/key           # download your custodial key (POST /key/delete for self-custody)
```

- `dht.ts` exports `canon` (sorted keys; floats and unsafe ints rejected), `signRow`/`verifyRow` (Ed25519,
  `crypto.subtle`), `idOf` (sha256 of pubkey), `buildMsg` (tags lowercased, deduped, sorted), `parseLabels`,
  `unwrapSecret`. Golden vectors in `server.test.ts` (fixed ALICE key) keep server, CLI, and node in step.
- `POST /c` signs public root posts and public replies to signed parents into `dht` in one transaction (dht insert and
  `com` projection commit or roll back together; `ingestMsg`). Reactions and replies to legacy posts stay on the
  unsigned `com` path. Validation drops and rows that break a `db.sql` constraint use `DhtReject` (per row, returns
  `{ok,bad,errors}`). Infrastructure errors propagate as 5xx so peers retry.
- `db.ding.bar` node endpoint (routed by `host()`): `POST` ingests NDJSON (per-row `verifyRow`, content-hash and ts-skew
  checks, Elm-style error messages). `GET /?t=&q=` drains oldest to newest by `seq`; other GET paths but `/challenge`
  are a 404. A signed row holds at most `ROW_MAX` bytes, which fits an org register of about 950 members.
- `/key` downloads the custodial key as the CLI's `~/.ding/key.json` (`{pubkey, jwk}`). `POST /key/delete` nulls
  `seckey_enc`.
- Signed `flag` rows: `ingestMsg` counts distinct flagger pubkeys per target hash, mirrors the count onto `com.c_flags`
  (the `[flagged]` suppression). `ding flag <hash>` emits them, and so does a reply whose whole body is `flag` on a
  public signed post. Private posts and legacy unsigned posts keep the name-based `flaggers` array, because a flag row
  is public and names its target.
- `usr`/`org` registers: signed rows `{name, bio, links[]}` (org adds `members[]`).
- Private content uses auth-gated delivery, not e2e encryption. `@user` DMs and `*org` posts enter the log with
  id-scoped `usrs`/`orgs`. `ingestMsg` accepts them. The `db.ding.bar` drain is default-deny: public rows, plus the DMs
  of an id and the `*org` rows of orgs whose signed `members` register lists it, for a subscriber that proves a key via
  a single-use challenge (`GET db.ding.bar/challenge`, then `Authorization: Ding <pubkey> <nonce> <sig>`). A `Ding`
  proof that fails gets a 401, never the public rows, because their cursor would skip the private ones. The WebSocket
  tail ignores the header and serves public rows only. A DM projects to `com.usrs` as local names, or the raw id for a
  non-local recipient, never `'{}'`. `*org` content is dht-only.
- Checkmarks: issuer-signed `mark` rows endorse a subject id with a TTL'd claim (`buildMark`, no PII). The renderer
  shows a ✓ when a non-expired identity mark (`email`/`payment`/`human`) from `DING_ORG_PK` targets the author's
  `author_id` (`checkedCol`).
- `bots/checkmark.ts` `runCheckmark()` is the only signer with `DING_ORG_SK`. It signs `email` marks for verified users
  (100 years) and `dns:`/`github:` marks (1-day leases) from the first 10 links of a user's `usr` register:
  `_ding.<domain>` TXT `ding_id=<id>`, or the id in a GitHub bio. It runs hourly via `Deno.cron` in `server.tsx`, only
  when `DENO_DEPLOYMENT_ID` is set. The in-server cron passes a `sink` so marks go through `ingestMsg` directly.
  `Deno.cron` needs `unstable: ["cron"]` in `deno.json`. `bots/checkmark.test.ts` mocks DNS and fetch.
- Replication (pull): `dht.seq bigserial` is the local arrival order. `GET db.ding.bar/?after=<seq>` is keyset
  pagination, and returns the next `seq` in the `X-Ding-Cursor` header. A page ends at `DRAIN_MAX_ROWS` rows or at
  `DRAIN_MAX_BYTES` of lines, so only an empty page means that nothing is left. The server reads the log in small
  queries, so one drain does not hold a pool connection. `?t=YYYYMMDDhhmmss` is a coarse manual filter.
  `replicate(bootstrap, queries, cursor, get)` drains, verifies, and ingests each row. It drops bad JSON and `DhtReject`
  rows per line, retries infra errors next tick, and returns the new cursor. `node.tsx` serves the same endpoints and
  mirrors a bootstrap in a 30s non-overlapping `replicate` loop.
- Gossip: `peer` rows advertise a node's dialable origins and served queries. `discoverPeers` reads them, newest first,
  from the first 1 MB of the drain. `publishPeer` announces. `node.tsx` mirrors the bootstrap (trust anchor) and N
  discovered peers, and re-broadcasts hourly. Each node keeps only the newest `peer` row of a key, and rejects one
  without string arrays `ips` and `serves` or over `PEER_ROW_MAX` bytes. `node.tsx` fetches a discovered peer through
  `fetchPublic`, so only `BOOTSTRAP` may be on a private address.
- WebSocket live-tail: `wss://db.ding.bar/?after=<seq>&q=…` drains history, sweeps, then tails via `LISTEN/NOTIFY`
  (`pg_notify` on ingest). `{hb:<seq>}` follows each history page and then comes each minute. It means that every
  matching row up to `seq` went out, so a client saves it as its cursor. It does not mean that the history is over. One
  shared `sql.listen('dht')` (`startDhtListener`/`wsSubs`) starts with the first subscriber, stays for the life of the
  process on its own connection, and fetches each NOTIFY'd row once, one at a time in commit order, and fans out in
  memory (`matchesQ` mirrors `dhtWhere`). Public rows only. Short-poll `replicate` stays the default. When a NOTIFY'd
  row cannot be read, or the LISTEN connection drops and comes back, the server closes every subscriber with 1011, and
  each reconnects from its last cursor. One address (an IPv6 `/64`) may hold `WS_PER_IP` sockets (429 above it) and a
  node `WS_TOTAL` (503), and a stalled socket counts until its TCP connection ends. The history drain waits for a slow
  reader. One that takes nothing for `WS_WAIT_MS`, or falls `WS_MAX_BYTES` behind the tail, gets a 1011. The tests stub
  `sql.listen`, because the test database has no LISTEN/NOTIFY.
- `POST db.ding.bar` rate limit (`dbIngestRate`): per-IP request cap and per-pubkey accepted-row cap, in memory.
  `ingestMsg` takes a post-verify `gate(pubkey)` hook.
- Prod migration: `migrate.sql` holds the statements that production still needs. Each is idempotent. Delete each after
  production has it.
- DHT secrets live in `/var/lib/ding/env` on pc (`KEY_WRAP_SECRET`, `DING_ORG_PK`, `DING_ORG_SK`). Run `keygen.ts` to
  make them.
- `DING_ORG_SK` is on the main server. Moving it to a separate cron project would stop a server breach from forging
  checkmarks.
- Not built: lease-wrapping of register links, mark revocation tombstones (long email marks keep the recycled-address
  weakness), verified-link chips in the UI, weighted-flag trust engine, in-browser WebCrypto signing for self-custody
  web posts, retention and compaction, resolving contested `@name` claims in the web DM compose.

## bots

- Aggregators (HN, Lobsters, arXiv, bubbles, and more) post through `botApi()`.
- LLM bots (the `PERSONAS` in `bots/personas.ts`, the `verdictBot` callers critic, hypebot, replyguy and grouch, and
  tldr and upgoerfive) use `claude()` in `bots.ts` with `claude-haiku-4-5` and need `ANTHROPIC_API_KEY`.
- `Deno.cron("ding-bots")` in `server.tsx` runs the fleet every 5 minutes. `runBotFleet` builds one `Api` per bot and
  runs `BOT_CONCURRENCY` at a time, each with a `BOT_TIMEOUT_MS` deadline and its own try/catch. Missing credentials
  warn and skip.
- Dedup is windowed. `getPostedUrls` defaults to `DEDUP_WINDOW_MS` (30 days). `getAnsweredCids`, `getReactedCids` and
  `myRecent` walk the bot's rows of the last `MAX_AGE_MS` (4 hours), because bots act only on fresh posts. A walk past
  50 pages of 100 throws. `com.links` holds internal cids, so no index answers exact-URL dedup.
- Bots talk to the database. `Api` carries `feed`/`post`/`users`/`posted`, injected by `botApi()` and backed by
  `feedPosts`/`createPost`/`verifiedUsers` and, for `posted`, a query over the bot's own posts. Standalone runs need
  `DATABASE_URL` and the three server secrets (`COOKIE_SECRET`, `EMAIL_TOKEN_SECRET`, `KEY_WRAP_SECRET`). Basic Auth
  costs a bcrypt comparison in Postgres, so `botApi` does one per bot per run and resolves the real `usr.name`.
- `createPost` validates its input for every caller: a blank body, a NUL byte, or a non-int parent id is a 4xx. A reply
  in a DM thread adds the parent's author to `usrs`. A root's `@user` labels resolve to the stored `usr.name`, because
  `visibleTo` and `notifWhere` compare by exact case, and a name nobody holds is a 400. A legacy flag is one
  `update ... where not (author = any(flaggers))`.
- A write that locks two `com` rows locks the lower `cid` first (a parent before its reply), as `refreshScores` does.
- The ACL lives in `visibleTo` (inside `feedPosts`) and in the parent, org-write, self-react, and rate-limit checks
  (inside `createPost`). `postRate` applies to bots.
- `pathToQuery` turns a bot path (`/c?usr=x&sort=new&limit=100&p=2`, `/c/123`) into a `FeedQuery`. It throws on an
  unknown path. `botApi().feed` round-trips rows through `JSON.parse(JSON.stringify(...))`, because bots expect wire
  JSON.
- `i.ding.bar` proxies `${R2_PUBLIC_URL}/i/<seg>`. A fetch of a user-uploaded image from inside the server goes through
  `directImageUrl`. `imageMentionBot` catches per post. It throws when it attempted work and nothing landed.
- Shared harnesses: `personaBot` (driven by `PERSONAS`), `redditBot` (`reddit`, `hmmm`), `categoryRssBot` (`lobsters`,
  `tildes`), `scanBot` (`haiku`, `pentameter`), `rssBot`, `mentionResponderBot`, `imageMentionBot`, `dailyPostBot`
  (`lectures` drips `bots/data/lectures.tsv`; a bad row fails the bot and its status condition), `pickCandidates` (the
  "worth replying to" filter), `myRecent`, `fetchFeedText`, `fitSharp` (in `bots/images.ts`, so `bots.ts` never imports
  sharp), `dupeLayers`/`noiseRects` (`clipart`/`emojiglitch`), `sweepFeeds`, `redditFetch`/`parseRedditEntries`,
  `glitchSvg`/`glitchTwemojiToR2`, `requireLanded`, `atomTitleLink`, `parseTitleLinkComments`, `decodeEntities`.
- `unansweredMentions` is the single mention trigger, with the own-post, answered, and stale filter. It answers a `bot_`
  author only for a bare `@name`, which is what `summoner` posts. It fires two `/c?mention=<bot>` fetches, because
  `comments=1` selects comments instead of roots. `cowsay`, `dice`, `8ball`, `sortinghat`, and `upgoerfive` trigger on
  mentions, not `#tag`.
- `mentionResponderBot`'s `max` bounds successful replies. It throws when replies were attempted and none landed. A
  `respond` that returns null must decide cheaply, because the mention returns every tick for `MAX_AGE_MS`.
- `verdictBot`: one Haiku call judges a batch of posts younger than `JUDGE_MS` (two ticks) into a `verdict -> action`
  map, capped at `maxActions`. Callers: `critic` (earnest ▲/▼), `hypebot`, `replyguy`, `grouch` (at most 2 ▼ per run,
  since ▼ weighs 3x ▲). Action contract: `null` is declined, `false` is a failed POST, else landed. Each cid acts once
  per batch. `getAnsweredCids` uses `comments=1` (`char_length(body) > 1`) and cannot see votes, so voting bots use
  `getReactedCids` (`reactions=1`).
- Credentials live in `/var/lib/ding/env`. `bots.env` (gitignored) is their source. `bot_linkedin` has a `usr` row and
  no bot file.

## crawlers

- `botRe` (search engines) gets a 403 only when the request has a query string. Filtered feeds are an infinite crawl
  space. Content URLs stay indexable.
- `aiBotRe`/`AI_CRAWLERS` (training scrapers) gets a 403 on every page of ding.bar, api and rss, because the heaviest
  ignore `robots.txt`. Assets and the `db` and `i` hosts are not checked.
- `ROBOTS` joins an array with `"\n"`. Check with `curl -s .../robots.txt | od -c`.

## hosting

- `ding-pull` fetches each minute. When main moves, it moves `~/ding` and writes `~/ding/.jj/ding-deployed`, and
  `ding-restart`, which watches that file, restarts the unit. A checkout made by hand restarts nothing.
- `ding-backup` dumps nightly to `~/Developer/ding/nightly.dump`. `r2-backup` copies it to R2.
- Client JS lives in `public/client.js` and is not inlined. Server data reaches it as `data-` attributes on `<body>`
  (`data-unread`, logged in only).
- The `app.use("*")` middleware returns early on asset paths (`assetRe`): no cookie read, no `refreshVerified`, no
  unread query.
- Asset caching: `style.css` and `client.js` carry no content hash. HTML links them as `?v=${DENO_DEPLOYMENT_ID}`
  (`assetUrl`). The middleware sets `cache-control: public, max-age=31536000, immutable` only when `?v=` matches.
  Locally the variable is unset, so nothing caches. Setting it in tests would register the bot fleet cron, so tests use
  `setAssetV`.
- HTML caching: the middleware marks an anonymous 200 of `/`, `/c`, `/c/:cid`, `/u/:name`, or `/embed` as
  `public, max-age=0, s-maxage=60`. Every other page is `private, no-cache`. A new, edited, or deleted post can take 60
  seconds to show for logged-out readers. Logged-in readers always reach the origin.
- Image proxy caching: a second Cache Rule on the `ding.bar` zone caches the path `/img` on the host `ding.bar`, with
  the same settings as the HTML rule below. The path has no file extension and an `<img>` sends no `html` in `Accept`,
  so without the rule each view fetches each image through pc again.
- Cloudflare caches no HTML by default. One Cache Rule on the `ding.bar` zone turns it on. Settings: eligible for cache;
  edge TTL "use cache-control header if present, bypass cache if not"; browser TTL "respect origin". The rule skips
  logins, because Cloudflare ignores `Vary` by default. It skips JSON and RSS clients, because they share URLs with the
  pages. It skips crawlers, because a cache hit never reaches `aiBotRe` or `botRe`. The status check grades it.

```
http.host eq "ding.bar" and http.request.method eq "GET"
  and not http.cookie contains "name="
  and not any(http.request.headers.names[*] eq "authorization")
  and any(http.request.headers["accept"][*] contains "html")
  and not any(http.request.headers["accept"][*] contains "json")
  and not lower(http.user_agent) contains "bot"
  and not lower(http.user_agent) contains "crawl"
  and not lower(http.user_agent) contains "spider"
  and not lower(http.user_agent) contains "slurp"
  and not lower(http.user_agent) contains "bing"
  and not lower(http.user_agent) contains "facebook"
  and not lower(http.user_agent) contains "google"
  and not lower(http.user_agent) contains "yandex"
  and not lower(http.user_agent) contains "baidu"
  and not lower(http.user_agent) contains "duck"
  and not lower(http.user_agent) contains "sogou"
  and not lower(http.user_agent) contains "semrush"
  and not lower(http.user_agent) contains "ahref"
  and not lower(http.user_agent) contains "anthropic"
  and not lower(http.user_agent) contains "cohere"
  and not lower(http.user_agent) contains "externalagent"
```

- Zone settings that differ from Cloudflare's defaults: SSL mode `strict`, minimum TLS 1.2, browser cache TTL "respect
  existing headers". `NOTE:` SSL mode `strict`. Alternative: `flexible`. Http and https then share one cache entry, so
  an http visitor gets the cached page and not the redirect to https.
- A Cloudflare redirect rule sends `www.ding.bar` to the same path on `https://ding.bar` with a 301. `NOTE:` Redirect at
  Cloudflare. Alternative: a tunnel ingress for www. ding then serves every page on two hosts, with a cookie for each.
- Mail: Resend sends from `ding.bar`, signed with DKIM. Cloudflare Email Routing forwards `support@ding.bar`; mail to
  any other address bounces. DMARC is `p=quarantine`, so a new sender needs aligned DKIM or SPF first, or its mail goes
  to spam.
- One WAF custom rule on the `ding.bar` zone blocks a scraper that sends each request from a new address, so no per-IP
  limit sees it. It also blocks a fourth `tag=`, which the server answers with a 400. `NOTE:` Block at Cloudflare.
  Alternative: add Lightpanda to `AI_CRAWLERS`. Each request then still crosses the tunnel.

```
http.host eq "ding.bar" and (http.user_agent contains "Lightpanda"
  or http.request.uri.query wildcard "*tag=*&tag=*&tag=*&tag=*")
```

- The `GET /` and `GET /c` feeds: `GET /` renders roots only (`Post` never touches `child_comments`). Only `GET /c/:cid`
  and the JSON `GET /c` select `child_comments`, and they need `visibleTo` at the child and grandchild levels. The HTML
  and RSS lists of `GET /c` pass `shallow` to `feedPosts` to skip it. `notifWhere` matches an `@user` label naming me,
  or a reply to my post or a body `@mention` of me when the post is not a DM to others. A deleted post has a blank body
  and does not match. The badge count is skipped on `/n/unread` so the 60s poller counts once, and on `/img` because an
  image renders no nav. `visibleTo` emits `orgs = '{}'` for the no-readable-orgs case, because gin's `<@` scans the
  whole index. `?sort=top` orders on `reaction_total(c_reactions)`, which `com_top_idx` serves, because an alias in
  ORDER BY runs the correlated subquery for every candidate row.

## status

```bash
deno task status   # grades production; exits 1 when any condition is below 1.0
```

- `GET /status` grades every condition in `checks` (`server.tsx`). Grade is actual / threshold, unclamped, floored to 2
  decimals. The body maps each condition to `{"0": grade}`. The route answers 503 when any grade is below 1.0. A check
  that throws or exceeds 5s grades 0 and logs expected, received, source, and fix. Requests inside 30s share one grading
  (`gradeMemo`).
- snitch runs `deno task status` (`ding.ts status <url>`) hourly from pc, logs it, and mails the 4:30 report. That run
  is the external uptime ping.
- `beat(name)` upserts "the last time X happened" into the `beat` table. Every `Deno.cron` beats its name after a good
  tick. `runBotFleet` beats `bot:<name>`. `CRONS` defines each cron name, schedule, and period. Keep each period equal
  to its schedule.
- The integration condition counts the keys of `INTEGRATIONS` that are set. Startup and a grade below 1 log each missing
  name and what breaks without it, never a value.
- The bot condition keeps one key. Below 1, it also logs the stale bot names (no `bot:<name>` beat in the past hour).
- Run `migrate.sql` before a deploy.

## local dev

prereqs: [deno](https://deno.com/), `postgresql`, `postgresql-contrib`, & `postgresql-client` (includes the `psql` CLI)

`.env`: refer to `.env.example`

```bash
psql -d postgres -c "create database ding"
psql -d ding -x < db.sql
deno serve --watch -A --env server.tsx
jj ci -m "..."   # commit; the jj alias runs .githooks/pre-commit first
jj push          # the jj alias runs .githooks/pre-push, moves main to @-, and pushes
```

The repo is colocated with jj. jj runs no git hooks, so `jj ci` and `jj push` are aliases that run
`.githooks/pre-commit`, and `jj push` also runs `.githooks/pre-push`. They live in `~/.config/jj/config.toml`, not in
this repo. Without them, run `.githooks/pre-commit` before `jj commit` and `.githooks/pre-push` before a push.

- `.githooks/pre-commit` runs gitleaks, shellcheck, `deno fmt --check`, `deno lint`, a typecheck of every tracked TS
  file, and `deno test`. It makes no network call: deno runs with `--cached-only`. After a dependency change, run
  `deno install` once.
- `.githooks/pre-push` runs `deno audit`, which needs the network.
- NOTE: `package.json` holds one npm override, htmlparser2 12, because linkedom asks for version 10 and that brings a
  vulnerable domutils. Alternative: skip the advisories in `deno audit`. It also hides the next one. Delete the file
  when linkedom takes htmlparser2 11 or later. `nodeModulesDir: none` stops `package.json` from making a `node_modules`.

## tests

```bash
deno test -A
```

`pgtest(f)` in `server.test.ts` boots one ephemeral PGlite (`jsr:@surprisetalk/pgtemp`) per test, swaps it in with
`setSql`, resets the rate limiters, and stubs `Deno.resolveDns`. `await using` tears the backend down on a throw.

- Schema and seed run once at module load into a `snapshot` blob. Add fixtures to `setup`/`seedSql`.
- PGlite has no `pgcrypto`. `setup` mocks `gen_salt`/`crypt` and strips `create extension pgcrypto`. Seeded passwords
  are `hashed:<password>`.
- `server.test.ts` rejects a fetch of any host but loopback. `fakeResolveDns` answers a public address, so without the
  guard `fetchPublic` lets a link post such as `https://nba.com` reach the real site.
