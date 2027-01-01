//// IMPORTS ///////////////////////////////////////////////////////////////////

import { Context, Hono, type MiddlewareHandler } from "@hono/hono";
import { Fragment } from "@hono/hono/jsx";
import { HTTPException } from "@hono/hono/http-exception";
import { some } from "@hono/hono/combine";
import { createMiddleware } from "@hono/hono/factory";
import { basicAuth } from "@hono/hono/basic-auth";
import { html, raw } from "@hono/hono/html";
import { deleteCookie, getSignedCookie, setSignedCookie } from "@hono/hono/cookie";
import { serveStatic } from "@hono/hono/deno";
import type { HtmlEscapedString } from "@hono/hono/utils/html";
import pg from "postgres";
import { Resend } from "resend";
import process from "node:process";
// The Resend constructor throws on an empty key, which would crash boot. sendVerify throws on a missing key before it
// sends, so the placeholder never reaches Resend.
export const resend = new Resend(Deno.env.get("RESEND_API_KEY") || "re_missing");
import Stripe from "stripe";
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import ipaddr from "ipaddr.js";
import { timingSafeEqual } from "@std/crypto/timing-safe-equal";
import {
  type Api,
  BARE_URL,
  claude,
  decoderFor,
  extractImageUrl,
  fetchPublic,
  firstLink,
  R2Conflict,
  readCapped,
  trimUrl,
  uploadToR2,
} from "./bots.ts";
import { BOTS } from "./bots/mod.ts";
import { LECTURES_PATH, parseLectures } from "./bots/lectures.ts";
export const r2 = { uploadToR2 };
import { runCheckmark } from "./bots/checkmark.ts";
import {
  buildMsg,
  DhtReject,
  ensureCustodialKey,
  hex,
  idOf,
  type Kind,
  KINDS,
  type Labels,
  nowSec,
  parseLabels,
  PFX,
  type Row,
  signRow,
  unwrapSecret,
  verifyBytes,
  verifyRow,
} from "./dht.ts";

declare module "@hono/hono" {
  interface ContextRenderer {
    (
      content: string | HtmlEscapedString | Promise<string | HtmlEscapedString>,
      props?: { title?: string },
    ): Response | Promise<Response>;
  }
}

//// TYPES /////////////////////////////////////////////////////////////////////

type Usr = { name: string; invited_by: string; bio: string };

type TagStat = { tag: string; posts: number; ups: number };

// A profile's follow state. `vote` is the VIEWER's ▲/▼ on this profile (null = no vote,
// and -1 only ever reaches the viewer's own render — a mute is private). `followers`
// counts ▲ only, so a downvote is invisible in every count.
type Follow = { vote: number | null; followers: number; following: number; follows_me: boolean };

type ChildCom = {
  cid: number;
  parent_cid: number | null;
  body: string;
  created_by: string | null; // null for foreign (dht) authors — render by short author_id
  author_id?: string | null;
  checked?: boolean;
  created_at: string;
  tags?: string[];
  orgs?: string[];
  usrs?: string[];
  c_flags: number;
  comments: number;
  reaction_counts: Record<string, number>;
  user_reactions: string[];
  child_comments?: ChildCom[];
};

type Com = {
  cid: number;
  parent_cid: number | null;
  created_by: string | null;
  author_id?: string | null;
  checked?: boolean;
  tags: string[];
  orgs: string[];
  usrs: string[];
  mentions: string[];
  body: string;
  links: number[];
  thumb: string | null;
  created_at: string;
  c_comments: number;
  c_reactions: Record<string, string>;
  c_flags: number;
  domains: string[];
  score: string;
  comments?: number;
  reaction_counts?: Record<string, number>;
  user_reactions?: string[];
  child_comments?: ChildCom[];
  unread?: boolean;
  kind?: "mention" | "reply";
};

//// CONSTANTS & HELPERS ///////////////////////////////////////////////////////

// XML 1.0 forbids most control characters, even as a reference, so one of them breaks the whole document.
const escapeXml = (s: string) =>
  s.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "").replace(
    /[&<>"']/g,
    (m) => `&${({ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" })[m]};`,
  );
// com.links is int[], so a cid above int4 names no post.
export const extractLinks = (b: string) =>
  [...b.matchAll(/https:\/\/ding\.bar\/c\/(\d+)/g)].map((m) => parseInt(m[1])).filter((n) => n <= 2147483647);
// The part of an email address before the @ ends in a word character, so an address mentions nobody.
const extractMentions = (b: string) => [
  ...new Set(
    [...b.matchAll(/(?<![0-9a-zA-Z_])@([0-9a-zA-Z_]{4,32})(?![0-9a-zA-Z_])/g)].map((m) => m[1].toLowerCase()),
  ),
];

// `com.domains` holds bare lowercase hostnames with `www.` and a final dot stripped, so every path that
// compares against it — the ?www= filter, a ~domain pref — must speak the same form or it
// silently matches nothing. normHost is that single definition; HOST_RE is what it accepts.
const normHost = (h: string) => h.trim().toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// NOTE: The hosts of the links that formatBody renders, so a ~domain page lists only posts that link there.
// Alternative: match hosts in the text. It is a second URL parser, and each markup it read differently was a wrong page.
export const extractDomains = (b: string): string[] => {
  const hrefs: string[] = [];
  formatBody(b, hrefs);
  const hosts = hrefs.map((href) => normHost(URL.parse(href)?.hostname ?? ""));
  return [...new Set(hosts.filter((h) => HOST_RE.test(h) || h.startsWith("[")))];
};

// `links @> array[..]` (not `= any(links)`) so the gin index on links can serve it.
// Never throws: callers run it AFTER the write has committed, so a failure here (statement
// timeout as `com` grows, say) must not report the post as failed. Stale ranking is the
// right degradation; the next write on the same cid refreshes it.
// The array locks the rows by ascending cid before the function updates them in plan order. Each write that holds two
// com rows locks them in that order too (a parent's cid is below its reply's), so two writes do not deadlock.
// NOTE: The locks last while the score is computed, so writes on one hot post wait in line. Alternative: skip locked. It
// is about 2.5 times faster under a flood of reactions, but it leaves scores wrong until the next write on that post.
const refreshScores = (pid: string | number) =>
  sql`select refresh_score(array(
    select cid from com where cid = ${pid} or links @> array[${pid}::int] order by cid for no key update
  ))`.then(() => {}, (err) => console.error(`refresh_score failed for cid=${pid}:`, err));

// stat_tag is materialized, so it needs a hand. CONCURRENTLY keeps readers on the old
// snapshot for the duration instead of locking them out — it needs the unique index on
// (tag) and cannot run inside a transaction. Exported so tests refresh the way the cron
// does rather than reaching for their own SQL.
export const refreshStats = async () => {
  await sql`refresh materialized view concurrently stat_tag`;
  await sql`refresh materialized view concurrently stat_domain`;
};

const FLAG_THRESHOLD = 3;
const shownBody = (c: Pick<Com, "c_flags" | "body">) => c.c_flags >= FLAG_THRESHOLD ? "[flagged]" : c.body;

// The first 1 MB holds the <head> and the article. Reading more lets one big page fill the isolate's memory.
const PAGE_MAX_BYTES = 1_000_000;

// Image sources from a page, made absolute against `base` and deduped. Only http and https survive.
const pageImages = (srcs: string[], base: string) => [
  ...new Set(
    srcs
      .filter((src) => src && URL.canParse(src, base))
      .map((src) => new URL(src, base))
      .filter((u) => u.protocol === "http:" || u.protocol === "https:")
      .map((u) => u.href),
  ),
];

// The one fetch of a foreign page: thumbnails and the ?submit= prefill both read it. Throws on any failure.
// `images` holds the og:image and twitter:image only. ?submit= runs Readability on `document` for the rest.
const fetchPage = async (url: string) => {
  const res = await fetchPublic(url, { headers: { "User-Agent": "ding/1.0" }, signal: AbortSignal.timeout(3000) });
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !type.includes("html")) {
    await res.body?.cancel();
    throw new Error(!res.ok ? `HTTP ${res.status}` : `not an HTML page (content-type: ${type || "none"})`);
  }
  if (!res.body) throw new Error("empty response body");
  const decoder = decoderFor(type);
  const reader = res.body.getReader();
  let html = "";
  try {
    for (let size = 0; size < PAGE_MAX_BYTES;) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const { document } = parseHTML(html);
  const meta = (sel: string) => document.querySelector(sel)?.getAttribute("content")?.trim() ?? "";
  // A post body holds 4096 characters, so one long title must not fill it.
  const title = [
    ...(meta('meta[property="og:title"]') || document.querySelector("title")?.textContent || "")
      .replace(/\s+/g, " ").trim(),
  ].slice(0, 200).join("");
  // res.url is the address after redirects, which is what relative image paths resolve against.
  const base = res.url || url;
  return {
    title,
    images: pageImages([meta('meta[property="og:image"]'), meta('meta[name="twitter:image"]')], base),
    document,
    base,
  };
};

const resolveThumbnail = async (url: string): Promise<string | null> => {
  // firstLink matches text like `https://x.org:y` that URL cannot parse. The post stands; it just gets no thumbnail.
  if (!URL.canParse(url)) return null;
  // never fetch video files as text — fall straight to the favicon
  if (!isVideoUrl(url)) {
    try {
      const [image] = (await fetchPage(url)).images;
      if (image) return image;
    } catch (e) {
      // An unreadable page gets the favicon, like a page without an image.
      console.error(`thumbnail ${url}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return `https://www.google.com/s2/favicons?domain=${new URL(url).hostname}&sz=128`;
};

// Everything com derives from a body: mentions/links/domains, plus (root posts only)
// a thumbnail — which may fetch the first URL, so call OUTSIDE any transaction.
const deriveBody = async (body: string, isRoot: boolean) => {
  const first = firstLink(body);
  return {
    mentions: extractMentions(body),
    links: extractLinks(body),
    domains: extractDomains(body),
    thumb: !isRoot ? null : extractImageUrl(body) || (first ? await resolveThumbnail(first) : null),
  };
};

//// LABEL PARSING /////////////////////////////////////////////////////////////
// parseLabels / Labels / PFX live in dht.ts (shared with the CLI).

// The usr and org name check in db.sql. The HTML pattern attribute and the server share it.
const NAME_PATTERN = "^[0-9a-zA-Z_]{4,32}$";
const NAME_RE = new RegExp(NAME_PATTERN);

// Every reader of a feed renders each label of a post as a link.
const MAX_LABELS = 100;
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const SYM: Record<string, string> = Object.fromEntries(Object.entries(PFX).map(([sym, k]) => [k, sym]));

export const decodeLabels = (p: URLSearchParams) => {
  const res: string[] = [];
  Object.entries(PFX).forEach(([sym, k]) => p.getAll(k).forEach((v) => res.push(sym + v)));
  p.getAll("mention").forEach((v) => res.push(`mention:${v}`));
  ["replies_to", "reactions", "comments", "q"].forEach((k) => {
    const v = p.get(k);
    if (v) {
      res.push(
        k === "q" ? v : (k === "reactions" || k === "comments") && v !== "1" ? "" : `${k}:${v}`,
      );
    }
  });
  return res.filter(Boolean).join(" ");
};

export const formatLabels = (c: {
  tags?: string[];
  orgs?: string[];
  usrs?: string[];
  domains?: string[];
}) => [
  ...(c.tags || []).map((t) => `#${t}`),
  ...(c.orgs || []).map((t) => `*${t}`),
  ...(c.usrs || []).map((t) => `@${t}`),
  ...(c.domains || []).map((t) => `~${t}`),
];

const buildFilterTitle = (p: URLSearchParams) =>
  Object.entries(PFX)
    .filter(([_, k]) => k !== "www")
    .flatMap(([sym, k]) => p.getAll(k).map((v) => sym + v))
    .join(" ");

const buildAdditiveLink = (
  p: URLSearchParams | undefined,
  k: string,
  v: string,
) => {
  const n = new URLSearchParams(p);
  if (!n.getAll(k).includes(v)) n.append(k, v);
  n.delete("p");
  return `/?${n}`;
};

//// EMAIL TOKEN ///////////////////////////////////////////////////////////////

const SECRET = Deno.env.get("EMAIL_TOKEN_SECRET") ||
  (() => {
    throw new Error(
      "EMAIL_TOKEN_SECRET required (it signs verify and reset links). fix: add it to /var/lib/ding/env on pc.",
    );
  })();

export const emailToken = async (ts: Date, email: string) => {
  const epoch = Math.floor(ts.getTime() / 1000);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${epoch}:${email}`),
  );
  return `${epoch}:${hex(new Uint8Array(sig)).slice(0, 32)}`;
};

const EMAIL_TOKEN_MAX_AGE_MS = 48 * 3600_000;
const validateEmailToken = async (token: string, email: string) => {
  const ts = parseInt(token.split(":")[0]) * 1000;
  if (!ts || Date.now() - ts >= EMAIL_TOKEN_MAX_AGE_MS) return false;
  const enc = new TextEncoder();
  const [got, want] = [enc.encode(token), enc.encode(await emailToken(new Date(ts), email))];
  return got.length === want.length && timingSafeEqual(got, want);
};

//// POSTGRES //////////////////////////////////////////////////////////////////

type Sql = ReturnType<typeof pg>;
export let sql: Sql = pg(
  Deno.env.get(`DATABASE_URL`)!,
  // Keep the pool small and let idle connections go. statement_timeout stops one pathological query pinning a slot.
  // REVIEW: Keep prepare:false on pc's direct socket. A migration that changes a result type ("alter table com drop
  // column ...") makes every cached plan fail with `cached plan must not change result type` until its connection
  // closes, and migrate.sql runs while the server is live. Alternative: prepare on, and restart ding after each
  // migration. It saves a parse per query but makes every migration a two-step deploy.
  {
    database: "ding",
    max: 3,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,
    connection: { statement_timeout: 15_000 },
  },
);
export const setSql = (s: Sql) => (dhtListening = null, sql = s);

//// DHT ////////////////////////////////////////////////////////////////////////

const KEY_WRAP_SECRET = Deno.env.get("KEY_WRAP_SECRET") || (() => {
  throw new Error("KEY_WRAP_SECRET required (stable; custodial private keys are encrypted under it)");
})();

// The default trust root: marks signed by this pubkey render a verified ✓. Optional —
// without it, no checkmarks show (the network still works). The matching secret key,
// DING_ORG_SK, is read only by bots/checkmark.ts, which the in-server cron runs.
const DING_ORG_PK = Deno.env.get("DING_ORG_PK") ?? null;

// Verified handles (local names with a live trust-root identity mark), cached ~60s so a ✓ can
// render beside a username anywhere without a per-render query. Refreshed in the "*" middleware.
export const verified = { at: 0, names: new Set<string>() };
// Runs in the middleware on every HTML request, so it is on the critical path for the whole
// site. Two rules follow from that, and both were learned the hard way:
//   - Stamp `at` BEFORE the query, not after. On failure the old code left `at` untouched, so
//     every subsequent request retried immediately — a thundering herd against a database
//     that was already struggling, with each request blocking on its own attempt.
//   - Fail OPEN. A stale (or empty) checkmark set is a cosmetic loss; a throwing or hanging
//     middleware is the entire site down, including routes that need no database at all.
const refreshVerified = async () => {
  if (!DING_ORG_PK || Date.now() - verified.at < 60_000) return;
  verified.at = Date.now();
  try {
    const rows = await sql<{ name: string }[]>`
      select u.name from usr u where exists(
        select 1 from dht m where m.kind = 'mark' and m.target = u.id and m.pubkey = ${DING_ORG_PK}
          and m.val->'mark'->>'v' in ('email','payment','human')
          and (m.val->'mark'->>'exp')::bigint > extract(epoch from now()))`;
    verified.names = new Set(rows.map((r) => r.name.toLowerCase())); // names are citext
  } catch (e) {
    console.error(`refreshVerified failed; serving the previous set: ${e instanceof Error ? e.message : e}`);
  }
};

// Custodial signer for a local user (see ensureCustodialKey in dht.ts).
const ensureKey = async (name: string): Promise<{ priv: CryptoKey; pub: string }> => {
  const key = await ensureCustodialKey(sql, name, KEY_WRAP_SECRET);
  if (!key) {
    throw new HTTPException(409, {
      message:
        `@${name} is self-custody (server holds no key). New public posts and flags: use the ding CLI. It cannot reply.`,
    });
  }
  return key;
};

// A new child bumps its parent's denormalized counters: reactions land in the
// c_reactions hstore, real comments in c_comments.
const bumpCounts = (db: pg.ISql, cid: number | string, body: string) =>
  isReaction(body)
    ? db`update com set c_reactions = c_reactions || hstore(${body}, (coalesce((c_reactions->${body})::int,0)+1)::text) where cid = ${cid}`
    : db`update com set c_comments = c_comments + 1 where cid = ${cid}`;

// True when the parent row went away between its read and the insert, e.g. an un-react deleted the reaction.
const parentGone = (e: unknown) =>
  e instanceof pg.PostgresError && e.code === "23503" && e.constraint_name === "com_parent_cid_fkey";

// A row that Postgres refuses for its content becomes a DhtReject: it breaks a db.sql constraint (23514 check, 23505
// unique), holds text Postgres cannot store (22021, 22P05), a label, URL host or target too large for an index row
// (54000). A retry fails the same way. Any other error passes as infrastructure, a parentGone one too: a retry finds no
// parent and stores the row.
const asReject = (e: unknown, source: string): unknown =>
  e instanceof pg.PostgresError && ["23514", "23505", "22021", "22P05", "54000"].includes(e.code)
    ? new DhtReject(
      `${source}: expected a row that db.sql accepts, received: ${e.message}. fix: correct the value that the database names. For an index row size, shorten the longest label or URL host.`,
      { cause: e },
    )
    : e;

// discoverPeers reads at most PEER_READ_MAX bytes of peer rows in all, so a few large rows would hide the rest. This
// bound fits about 512 of the largest ones. A node.tsx row with one origin takes about 400 bytes.
const PEER_READ_MAX = 1024 * 1024;
const PEER_ROW_MAX = PEER_READ_MAX / 512;
// Every other signed row. A drain page and a replica hold whole rows in memory, so the size of one is bounded.
const ROW_MAX = 64 * 1024;

// Store a signed row in the dht log and project it: msg -> com; flag -> the target's
// distinct-flagger count. com is a projection of the public signed rows,
// so the log insert + projection share ONE transaction (a partial failure rolls back
// the dht row, so replay re-ingests cleanly). on-conflict-do-nothing makes a genuine
// replay a no-op. A msg row scoped to an *org or @usr name is rejected. One scoped to 64-hex
// ids is stored, and the drain serves it only to those ids.
const ingestMsg = async (
  row: Row,
  opts: { verify?: boolean; parentCid?: number | null; gate?: (pubkey: string) => void; comTags?: string[] } = {},
): Promise<{ cid: number | null; isNew: boolean }> => {
  if (opts.verify) {
    try {
      await verifyRow(row);
      if (row.ts > nowSec() + 3600) {
        throw new DhtReject(
          `row ${String(row.k).slice(0, 8)}…: ts ${row.ts} is more than 1h in the future — clock skew or forgery.`,
        );
      }
    } catch (e) {
      throw e instanceof DhtReject ? e : new DhtReject(e instanceof Error ? e.message : String(e));
    }
  }
  // Anyone can replay a public row, so a stored one returns before it uses up its signer's rate limit or fetches a page.
  // A key's newer peer row deletes its older ones, so an older one counts as stored.
  const [stored] = await sql<{ cid: number | null }[]>`
    select (select cid from com where hash = dht.k) as cid from dht
    where k = ${row.k} or (${row.kind} = 'peer' and kind = 'peer' and pubkey = ${row.pubkey} and ts > ${row.ts})
    limit 1`;
  if (stored) return { cid: stored.cid, isNew: false };
  opts.gate?.(row.pubkey); // post-verify policy hook (rate-limit); throws DhtReject to drop the row
  const { k, kind, pubkey, ts, sig, ...payload } = row;
  // JSON.stringify below overflows the stack on a payload that is deep enough. That is no DhtReject, so one signed row
  // would answer 500 on every retry and stop each replica at it.
  let level: unknown[] = [payload];
  for (let depth = 0; level.length; depth++) {
    if (depth > 100)
      throw new DhtReject(`row ${k.slice(0, 8)}…: expected values nested at most 100 deep, received deeper ones.`);
    level = level.flatMap((v) => v && typeof v === "object" ? Object.values(v) : []);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(row)).length;
  if (bytes > ROW_MAX) {
    throw new DhtReject(
      `row ${
        k.slice(0, 8)
      }…: expected a signed row of at most ${ROW_MAX} bytes, received ${bytes}. source: the ${kind} row from key ${
        pubkey.slice(0, 8)
      }…. fix: shorten its longest field, or drop the extra ones.`,
    );
  }
  // Decode every field the queries below read. A shape or a string Postgres refuses is this row's fault, so it drops the row.
  JSON.stringify(payload, (key, v) => {
    if ([key, v].some((s) => typeof s === "string" && (s.includes("\0") || !s.isWellFormed()))) {
      throw new DhtReject(
        `row ${k.slice(0, 8)}…: expected text that Postgres can store, received a NUL or a lone surrogate in "${key}".`,
      );
    }
    return v;
  });
  for (const f of ["body", "parent", "target", "subject"]) {
    if (typeof (payload[f] ?? "") !== "string") {
      throw new DhtReject(
        `row ${k.slice(0, 8)}…: expected ${f} to be a string, received ${JSON.stringify(payload[f]).slice(0, 80)}.`,
      );
    }
  }
  // deriveBody below runs regexes over the body, so its length is checked before them, not only by db.sql.
  const bodyLen = [...(payload.body as string ?? "")].length;
  if (kind === "msg" && bodyLen > 4096) {
    throw new DhtReject(
      `row ${k.slice(0, 8)}…: expected a body of at most 4096 characters, received ${bodyLen}. fix: shorten it.`,
    );
  }
  for (const f of ["tags", "orgs", "usrs", "members", "links"]) {
    const v = payload[f] ?? [];
    if (!isStrings(v)) {
      throw new DhtReject(
        `row ${k.slice(0, 8)}…: expected ${f} to be an array of strings, received ${JSON.stringify(v).slice(0, 80)}.`,
      );
    }
  }
  const tags = (payload.tags as string[]) ?? [];
  const orgs = (payload.orgs as string[]) ?? [];
  const usrs = (payload.usrs as string[]) ?? [];
  const labelCount = tags.length + orgs.length + usrs.length;
  if (kind === "msg" && labelCount > MAX_LABELS) {
    throw new DhtReject(
      `row ${
        k.slice(0, 8)
      }…: expected at most ${MAX_LABELS} labels, received ${labelCount}. fix: remove some tags, orgs or usrs.`,
    );
  }
  const target = (payload.target as string) ?? (payload.subject as string) ?? null;
  if (kind === "msg") {
    // Private *org / @recipients are ids (names aren't key-bound, so couldn't be auth-gated).
    if (orgs.some((o) => !/^[0-9a-f]{64}$/.test(o)))
      throw new DhtReject(`row ${String(k).slice(0, 8)}…: *org recipients must be 64-hex ids, not names. refusing.`);
    if (usrs.some((u) => !/^[0-9a-f]{64}$/.test(u))) {
      throw new DhtReject(
        `row ${String(k).slice(0, 8)}…: private @recipients must be 64-hex ids, not names. refusing.`,
      );
    }
  }
  if (kind === "mark") {
    // exp/v must be well-typed or the feed's `(val->'mark'->>'exp')::bigint` cast would throw.
    const m = payload.mark as { v?: unknown; exp?: unknown } | undefined;
    if (typeof payload.subject !== "string" || !m || typeof m.v !== "string" || !Number.isSafeInteger(m.exp))
      throw new DhtReject(`row ${String(k).slice(0, 8)}…: mark needs {subject, mark:{v:string, exp:int}}. refusing.`);
  }
  if (kind === "peer") {
    // discoverPeers throws on any other shape, so one such row would stop gossip on every replica.
    if (!isStrings(payload.ips) || !isStrings(payload.serves)) {
      throw new DhtReject(
        `row ${k.slice(0, 8)}…: expected a peer row with string arrays ips and serves, received ${
          JSON.stringify(payload).slice(0, 80)
        }. fix: sign both, such as {"ips":["https://1.2.3.4:8443"],"serves":["$msg"]}.`,
      );
    }
    if (bytes > PEER_ROW_MAX) {
      throw new DhtReject(
        `row ${
          k.slice(0, 8)
        }…: expected a peer row of at most ${PEER_ROW_MAX} bytes, received ${bytes}. fix: advertise fewer origins (MY_IPS) or queries.`,
      );
    }
  }

  // Derivations (incl. the network thumbnail fetch) happen OUTSIDE the transaction.
  // An *org msg gets no com row, so nothing is derived from its body, and the server fetches none of its links.
  const body = kind === "msg" && !orgs.length ? (payload.body as string) ?? "" : "";
  // dht.tags stays sorted (canonical); com.tags keeps submission order so the rendered feed
  // is byte-for-byte unchanged for existing users (the local /c path passes the original order).
  const comTags = opts.comTags ?? tags;
  const parentHash = (payload.parent as string) ?? null;
  // Independent lookups — serialized, this was four round trips before the transaction.
  const [author, usrNames, parentCid, author_id] = await Promise.all([
    kind === "msg" ? sql`select name from usr where pubkey = ${pubkey}`.then((r) => r[0]) : null,
    // dht.usrs stays id-scoped (for auth-gated delivery); com.usrs resolves to local names
    // (for the existing name-based feed ACL + rendering). CRITICAL: a DM (usrs non-empty)
    // must NEVER project to com.usrs='{}', or the feed ACL would render it PUBLICLY — so when
    // no recipient is local, fall back to the raw ids (non-empty, matches no local viewer).
    kind === "msg" && usrs.length
      ? sql<{ name: string }[]>`select name from usr where id = any(${usrs})`.then((r) => r.map((x) => x.name))
      : [],
    kind !== "msg"
      ? null
      : opts.parentCid !== undefined
      ? opts.parentCid
      : parentHash
      ? sql`select cid from com where hash = ${parentHash}`.then((r) => r[0]?.cid ?? null)
      : null,
    kind === "msg" ? idOf(pubkey) : null,
  ]);
  const comUsrs = usrNames.length ? usrNames : usrs;
  const { mentions, links, domains, thumb } = await deriveBody(body, kind === "msg" && parentCid == null);

  // delivery scope (orgs/usrs) is meaningful only on msg rows; force '{}' elsewhere so a
  // signed non-msg row can't craft a value that games the drain's visibility gate.
  const dhtOrgs = kind === "msg" ? orgs : [];
  const dhtUsrs = kind === "msg" ? usrs : [];
  const rowId = kind === "usr" || kind === "org" || kind === "peer" ? await idOf(pubkey) : null;
  const members = kind === "org" ? (payload.members as string[]) ?? [] : []; // org register: member ids
  const res = await sql.begin(async (tx) => {
    // dht.seq order must equal commit order, or a drain cursor that already passed a higher seq skips a late commit.
    await tx`select pg_advisory_xact_lock(hashtext('dht'))`;
    const [stored] = await tx`
      insert into dht (k, kind, pubkey, id, ts, sig, val, tags, orgs, usrs, members, target)
      values (${k}, ${kind}, ${pubkey}, ${rowId}, ${ts}, ${sig}, ${
      sql.json(payload as pg.JSONValue)
    }, ${tags}, ${dhtOrgs}, ${dhtUsrs}, ${members}, ${target})
      on conflict (k) do nothing returning k`;
    if (!stored) {
      const [c] = kind === "msg" ? await tx`select cid from com where hash = ${k}` : [];
      return { cid: c?.cid ?? null, isNew: false, scoreTarget: null as number | null };
    }
    if (kind === "peer") {
      // max(ts), not this row's ts: anybody can replay an old signed row, and its k is gone, so it inserts again.
      await tx`delete from dht where kind = 'peer' and pubkey = ${pubkey}
        and ts < (select max(ts) from dht where kind = 'peer' and pubkey = ${pubkey})`;
    }
    await tx`select pg_notify('dht', ${k})`; // wake any live WS subscriber (fires on commit; it skips a deleted row)
    if (kind === "flag" && target) {
      // count DISTINCT flagger pubkeys (replay-/sybil-resistant) and mirror onto the
      // projected com row's c_flags.
      const [{ n }] =
        await tx`select count(distinct pubkey)::int as n from dht where kind = 'flag' and target = ${target}`;
      await tx`update com set c_flags = ${n} where hash = ${target}`;
    }
    if (kind !== "msg") return { cid: null, isNew: true, scoreTarget: null as number | null };
    // *org content is dht-only for now (the web org UI stays on the local name-based ACL).
    if (orgs.length) return { cid: null, isNew: true, scoreTarget: null as number | null };
    const [cm] = await tx`
      insert into com (parent_cid, created_by, hash, author_id, sig, parent_hash, t, body, tags, orgs, usrs, mentions, links, thumb, domains)
      values (${parentCid}, ${
      author?.name ?? null
    }, ${k}, ${author_id}, ${sig}, ${parentHash}, ${ts}, ${body}, ${comTags}, ${orgs}, ${comUsrs}, ${mentions}, ${links}, ${thumb}, ${domains})
      returning cid`;
    // Backfill suppression from any flag rows that arrived before this msg (out-of-order ingest).
    const [{ fn }] = await tx`select count(distinct pubkey)::int as fn from dht where kind = 'flag' and target = ${k}`;
    if (fn > 0) await tx`update com set c_flags = ${fn} where cid = ${cm.cid}`;
    if (parentCid != null) await bumpCounts(tx, parentCid, body);
    return { cid: cm.cid, isNew: true, scoreTarget: parentCid ?? cm.cid };
  }).catch((e) => {
    throw asReject(e, `row ${k.slice(0, 8)}…`);
  });
  if (res.isNew && res.scoreTarget != null) await refreshScores(res.scoreTarget);
  return { cid: res.cid, isNew: res.isNew };
};

// ?t=YYYYMMDDhhmmss is a coarse "since this UTC time" filter on seen_at (human/manual
// drains). The precise, resumable replication cursor is ?after=<seq> (a strictly
// increasing local arrival counter) — immune to clock skew and same-second collisions.
// The drain cursor is a dht.seq (int8). A junk cursor must not replay the whole log as 0 would.
const parseAfter = (a: string | null): bigint => {
  if (a === null) return 0n;
  if (!/^\d{1,19}$/.test(a) || BigInt(a) > 9223372036854775807n) {
    throw new HTTPException(400, {
      message:
        `bad after "${a}": expected a seq cursor (digits, at most int8). fix: pass the x-ding-cursor value from the last drain, e.g. ?after=1234.`,
    });
  }
  return BigInt(a);
};

const parseT = (t: string | null): string => {
  if (t === null) return "1970-01-01T00:00:00.000Z";
  if (!/^\d{14}$/.test(t)) {
    throw new HTTPException(400, {
      message:
        `bad t "${t}": expected YYYYMMDDhhmmss (14 digits), received ${t.length} chars. fix: e.g. ?t=20261118000000.`,
    });
  }
  const iso = t.replace(/^(....)(..)(..)(..)(..)(..)$/, "$1-$2-$3T$4:$5:$6"), d = new Date(iso + "Z");
  // Date rolls Feb 30 over to March, and Postgres has no year 0.
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 19) !== iso || iso < "0001") {
    throw new HTTPException(400, {
      message:
        `bad t "${t}": expected a real UTC date as YYYYMMDDhhmmss, received a date that does not exist. fix: e.g. ?t=20261118000000.`,
    });
  }
  return d.toISOString();
};

// q = "$msg #lol" | "mark @gwern" | "$peer" → { kind, tags, orgs, usrs }. Free text rejected.
const parseQ = (q: string) => {
  const parts = q.trim().split(/\s+/).filter(Boolean);
  const kind = (parts[0] ?? "").replace(/^\$/, "");
  if (!KINDS.includes(kind as Kind)) {
    throw new HTTPException(400, {
      message: `bad q "${q}": first token must be a kind (${KINDS.map((k) => "$" + k).join(", ")}).`,
    });
  }
  const l = parseLabels(parts.slice(1).join(" "));
  if (l.text || l.www.length) {
    throw new HTTPException(400, {
      message:
        `bad q "${q}": expected only #tag, *org or @usr after the kind, received free text or a ~domain. fix: remove it from q=.`,
    });
  }
  return { kind, tags: l.tag, orgs: l.org, usrs: l.usr };
};

const dhtWhere = (qs: ReturnType<typeof parseQ>[]) =>
  qs.length
    ? qs
      .map((q) =>
        sql`(kind = ${q.kind}${q.tags.length ? sql` and tags @> ${q.tags}::text[]` : sql``}${
          q.orgs.length ? sql` and orgs @> ${q.orgs}::text[]` : sql``
        }${q.usrs.length ? sql` and usrs @> ${q.usrs}::text[]` : sql``})`
      )
      .reduce((a, b) => sql`${a} or ${b}`)
    : sql`true`;

// Shared per-isolate live-tail: ONE sql.listen('dht') for the whole isolate, fanned out in
// memory to every WS subscriber — instead of one DB connection per subscriber. On NOTIFY the
// row is fetched ONCE, then matched against each subscriber's q-filters in memory (matchesQ
// mirrors dhtWhere's `kind = … and tags/orgs/usrs @> …` containment). Public rows only.
type DhtFull = {
  k: string;
  seq: string;
  kind: Kind;
  pubkey: string;
  ts: number;
  sig: string;
  val: Record<string, unknown>;
  tags: string[];
  orgs: string[];
  usrs: string[];
};
type WsSub = { qs: ReturnType<typeof parseQ>[]; onRow: (r: DhtFull) => void; fail: () => void };
const wsSubs = new Set<WsSub>();
// The on-the-wire NDJSON row shape. The WS live-tail and the HTTP drain MUST emit
// byte-identical rows (subscribers dedup by k across both paths).
const wireRow = (r: Pick<DhtFull, "k" | "kind" | "pubkey" | "ts" | "sig" | "val">) =>
  JSON.stringify({ k: r.k, kind: r.kind, pubkey: r.pubkey, ts: Number(r.ts), sig: r.sig, ...r.val });

// postgres.js infers bigint as int8 at runtime, but its Serializable type omits it.
const int8 = (n: bigint) => n as unknown as number;

// One page of the log as wire lines, for the WS sweeps and the HTTP drain. ROW_MAX bounds a row, so `limit` bounds a page.
// A page shorter than `limit` means that the reader caught up.
// val comes as text and each row is parsed on its own, because a hostile 64 KB value can parse to 1 MB of heap.
const drainPage = async (where: Frag, limit: number) =>
  (await sql<(Omit<DhtFull, "val"> & { val: string })[]>`
    select k, seq, kind, pubkey, ts, sig, val::text as val from dht where ${where} order by seq limit ${limit}`)
    .map((r) => ({ seq: BigInt(r.seq), line: wireRow({ ...r, val: JSON.parse(r.val) }) }));
const supersetOf = (have: string[], need: string[]) => need.every((n) => have.includes(n));
export const matchesQ = (r: Pick<DhtFull, "kind" | "tags" | "orgs" | "usrs">, qs: WsSub["qs"]) =>
  qs.length === 0 ||
  qs.some((q) =>
    r.kind === q.kind && supersetOf(r.tags, q.tags) && supersetOf(r.orgs, q.orgs) && supersetOf(r.usrs, q.usrs)
  );

// One NOTIFY at a time, so rows go out in commit order. A row that overtook a slow read would move a client's cursor
// past the slow row. statement_timeout bounds each read, and a failed read drops every subscriber, so the queue empties.
let dhtTurn: Promise<void> = Promise.resolve();
// NOTE: One LISTEN for the life of the process. postgres.js gives it its own connection, outside the pool's 3.
// Alternative: unlisten when the last subscriber leaves. It frees that connection, but postgres.js replaces its listener
// after a dropped connection, so the old unlisten removes nothing and each later start delivers every row once more.
let dhtListening: Promise<unknown> | null = null;
const startDhtListener = () => {
  if (dhtListening) return dhtListening;
  let listens = 0;
  const mine: Promise<unknown> = dhtListening = sql.listen(
    "dht",
    (k: string) =>
      dhtTurn = dhtTurn.then(async () => {
        // postgres.js keeps retrying a LISTEN that failed, so a superseded one can come alive beside its successor.
        if (dhtListening !== mine || wsSubs.size === 0) return;
        try {
          const [r] = await sql`
            select k, seq, kind, pubkey, ts, sig, val, tags, orgs, usrs from dht
            where k = ${k} and orgs = '{}' and usrs = '{}'` as unknown as DhtFull[];
          if (!r) return; // private/missing → never fans out over WS
          for (const sub of wsSubs) if (matchesQ(r, sub.qs)) sub.onRow(r);
        } catch (e) {
          console.error(`ws live-tail: row ${k} not delivered:`, e); // postgres.js does not catch this callback
          // The next row would move each client's cursor past this one, so every client must reconnect from its last cursor.
          for (const sub of wsSubs) sub.fail();
        }
      }),
    () => {
      // postgres.js listens again by itself after the connection drops, and every NOTIFY sent in between is lost.
      if (!listens++ || dhtListening !== mine) return;
      console.error(`ws live-tail: the LISTEN connection dropped and came back. closing ${wsSubs.size} subscribers.`);
      for (const sub of wsSubs) sub.fail();
    },
  ).catch((e) => {
    // A cached rejection would refuse every later subscriber, so the next one starts a new LISTEN.
    if (dhtListening === mine) dhtListening = null;
    throw e;
  });
  return mine;
};

// Stateless node-auth challenge: nonce = "<exp>:<salt>:<hmac>". The salt makes every
// nonce unique (even within a second), so single-use doesn't collide. A subscriber
// proves an identity by signing the nonce; the drain then ALSO serves that id's private rows.
const nonceHmac = async (body: string) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`nonce:${body}`))));
};
const nodeChallenge = async () => {
  const now = nowSec();
  await sql`delete from used_nonce where exp < ${now}`; // GC spent nonces
  const body = `${now + 60}:${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
  return `${body}:${await nonceHmac(body)}`;
};
const nonceValid = async (nonce: string) => {
  const [expStr, salt, h] = nonce.split(":");
  const exp = parseInt(expStr);
  return !!exp && !!salt && !!h && exp > nowSec() && h === await nonceHmac(`${expStr}:${salt}`);
};
// Authorization: `Ding <pubkey> <nonce> <sig>`  (sig = Ed25519(pubkey, nonce)). Returns the authenticated id, or "" for
// a request with no `Ding` header, which sees only public rows. Nonces are single-use.
// NOTE: A `Ding` proof that fails is a 401. Alternative: serve it the public rows. Then the cursor moves past the
// private rows, and a subscriber that resumes from it never gets them.
const drainAuthId = async (c: Context): Promise<string> => {
  const a = c.req.header("authorization");
  if (!a || !/^ding( |$)/i.test(a)) return "";
  const refuse = (received: string): never => {
    throw new HTTPException(401, {
      message:
        `expected "Ding <pubkey: 64 hex> <nonce> <sig: hex>" with an unused nonce, received ${received}. source: the Authorization header on the db.ding.bar drain. fix: GET /challenge, sign the new nonce with your key, and send the request again.`,
    });
  };
  const [pubkey, nonce, sig, ...rest] = a.slice(5).split(" ");
  if (!/^[0-9a-f]{64}$/.test(pubkey) || !nonce || !sig || rest.length) return refuse("another shape");
  if (!(await nonceValid(nonce))) return refuse("a nonce that is expired or that this node did not issue");
  if (!(await verifyBytes(pubkey, sig, nonce))) return refuse("a signature that does not match the pubkey and nonce");
  const [claimed] = await sql`insert into used_nonce (nonce, exp) values (${nonce}, ${
    parseInt(nonce.split(":")[0])
  }) on conflict do nothing returning nonce`;
  return claimed ? await idOf(pubkey) : refuse("a nonce that was already used");
};

// Pull-based replication: drain a bootstrap node's log from `cursor` onward, verify +
// store each row locally, and return the advanced cursor. The polling mirror of the WS
// live-tail. The timeout bounds the whole drain, body included.
// REVIEW: Throw when a drain response passes REPLICATE_MAX_BYTES. A drain response holds at most
// DRAIN_MAX_BYTES of lines plus one row. Alternative: put seq on the wire and ingest the complete lines of a
// truncated page. It never stalls the cursor but changes the wire format that every node shares.
const REPLICATE_MAX_BYTES = 64 * 1024 * 1024;
// Reads a foreign node's NDJSON body with a size bound, so a hostile peer cannot fill memory.
const readPeerBody = async (res: Response, max: number, src: string) => {
  if (!res.body) throw new Error(`${src}: expected a response body, received none`);
  const { bytes, whole } = await readCapped(res.body, max);
  if (!whole) throw new Error(`${src}: expected a body under ${max} bytes, received more. fix: check the peer.`);
  return new TextDecoder().decode(bytes);
};
// The first 512 bytes of a peer's error body, for the message. An error page must not dodge the body cap either.
const peerErrBody = async (res: Response) =>
  res.body ? new TextDecoder().decode((await readCapped(res.body, 512)).bytes) : "";
export const replicate = async (
  bootstrap: string,
  queries: string[],
  cursor: string,
  get: typeof fetchPublic,
): Promise<string> => {
  const qp = queries.map((q) => `q=${encodeURIComponent(q)}`).join("&");
  const res = await get(`${bootstrap}/?after=${cursor}&${qp}`, { headers: {}, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`replicate: GET ${bootstrap} → ${res.status} ${await peerErrBody(res)}`);
  const text = await readPeerBody(res, REPLICATE_MAX_BYTES, `replicate: GET ${bootstrap}`);
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    let row: Row;
    try {
      row = JSON.parse(line) as Row;
    } catch {
      console.error(`replicate drop: not valid JSON from ${bootstrap}`);
      continue;
    }
    try {
      await ingestMsg(row, { verify: true });
    } catch (e) {
      if (!(e instanceof DhtReject)) throw e; // infra error → keep the old cursor, retry next tick
      console.error(`replicate drop: ${e.message}`);
    }
  }
  return res.headers.get("x-ding-cursor") ?? cursor;
};

// Gossip discovery: read peer rows from a node to learn other nodes' dialable origins, newest first.
// NOTE: The drain is oldest first, and a live peer announces hourly, so its row is among the newest. node.tsx mirrors
// the first few. Alternative: keep the drain order. It resists new keys that grab a slot, but dead peers hold every slot.
// One drain response holds 10,000 rows, and this reads its first PEER_READ_MAX bytes. Past either bound the oldest rows
// win: a live peer moves to the end each hour, so a flood of free keys hides it. The bootstrap is still mirrored.
export const discoverPeers = async (bootstrap: string): Promise<{ ips: string[]; serves: string[] }[]> => {
  const res = await fetch(`${bootstrap}/?q=$peer`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(
      `discoverPeers: GET ${bootstrap}/?q=$peer expected 200, received ${res.status} ${await peerErrBody(res)}`,
    );
  }
  const src = `discoverPeers: GET ${bootstrap}/?q=$peer`;
  if (!res.body) throw new Error(`${src}: expected a response body, received none`);
  const { bytes, whole } = await readCapped(res.body, PEER_READ_MAX);
  const text = new TextDecoder().decode(bytes);
  // A cut body can end inside a row, so only the lines that a newline ends count.
  const lines = (whole ? text : text.slice(0, text.lastIndexOf("\n") + 1)).split("\n").map((l) => l.trim()).filter(
    Boolean,
  );
  if (!whole) {
    console.warn(
      `${src}: expected at most ${PEER_READ_MAX} bytes of peer rows, received more. using the first ${lines.length} rows.`,
    );
  }
  return lines.map((l) => {
    let r: { ips?: unknown; serves?: unknown };
    try {
      r = JSON.parse(l);
    } catch {
      throw new Error(`${src}: expected one JSON peer row per line, received ${JSON.stringify(l.slice(0, 80))}`);
    }
    if (!isStrings(r.ips) || !isStrings(r.serves))
      throw new Error(`${src}: expected a peer row with string arrays ips and serves, received ${l.slice(0, 80)}`);
    return { ips: r.ips, serves: r.serves };
  }).reverse();
};

// Announce this node's dialable origins + the queries it serves, so others can find us.
export const publishPeer = async (bootstrap: string, ips: string[], serves: string[], priv: CryptoKey, pub: string) => {
  const row = await signRow("peer", nowSec(), { ips, serves }, priv, pub);
  const res = await fetch(bootstrap, {
    method: "POST",
    headers: { "content-type": "application/x-ndjson" },
    body: JSON.stringify(row),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok)
    throw new Error(`publishPeer: POST ${bootstrap} expected 2xx, received ${res.status} ${await peerErrBody(res)}`);
  // The node answers 200 with {ok,bad,errors} even when it rejects the row.
  const src = `publishPeer: POST ${bootstrap}`;
  const text = await readPeerBody(res, 64 * 1024, src);
  let ok: unknown;
  try {
    ok = JSON.parse(text)?.ok;
  } catch {
    // The check below rejects a body that is not JSON.
  }
  if (ok !== 1) {
    throw new Error(
      `${src}: expected ok 1, received ${text.slice(0, 500)}. likely fix: check the node clock and the rate limit.`,
    );
  }
};

//// RESEND ///////////////////////////////////////////////////////////////////

const logEmailFailure = (where: string, email: string, err: unknown) =>
  console.error(`${where} email_failed for ${email}:`, err);

const VERIFY_COOLDOWN = `5 minutes`;

const sendVerify = async (email: string) => {
  if (!Deno.env.get(`RESEND_API_KEY`)) {
    throw new Error(
      `RESEND_API_KEY missing — cannot send verification email to ${email}`,
    );
  }
  const [claim] = await sql`
    update usr set verify_sent_at = now()
    where email = ${email}
      and (verify_sent_at is null or verify_sent_at < now() - ${VERIFY_COOLDOWN}::interval)
    returning verify_sent_at::text as at
  `;
  if (!claim) {
    console.log(`sendVerify skipped (cooldown) for ${email}`);
    return;
  }
  try {
    const token = await emailToken(new Date(), email);
    const { error } = await resend.emails.send({
      to: email,
      from: Deno.env.get("RESEND_FROM_EMAIL") ?? "noreply@ding.bar",
      // Signup, invite and reset all send this one mail: the link sets a password and verifies the email in each case.
      subject: "Set your ding password",
      text: `Set your password on ding (this also verifies your email):\n\nhttps://ding.bar/password?email=${
        encodeURIComponent(email)
      }&token=${encodeURIComponent(token)}\n\nThe link expires in ${EMAIL_TOKEN_MAX_AGE_MS / 3600_000} hours.`,
    }, { signal: AbortSignal.timeout(10_000) });
    if (error) {
      console.error(`Could not send verification email to ${email}:`, error);
      throw new Error(`resend send failed (it aborts after 10 s): ${error.message}`);
    }
  } catch (err) {
    // NOTE: A send that timed out frees its claim too, although the mail may have gone out. Alternative: keep that claim.
    // The next try would then say that it sent a mail when it sent none. signupThrottle still bounds each IP.
    // Release only this request's claim, so a retry sends and a newer claim keeps its cooldown. The comparison is on
    // text, because postgres.js cuts a timestamptz parameter to milliseconds.
    await sql`update usr set verify_sent_at = null where email = ${email} and verify_sent_at::text = ${claim.at}`;
    throw err;
  }
};

// Known throwaway/temp-mail domains, vendored (deploys with the code).
const disposableDomains = new Set(
  Deno.readTextFileSync(new URL("./disposable-domains.txt", import.meta.url))
    .split("\n").map((l) => l.trim().toLowerCase())
    .filter((l) => l && !l.startsWith("#")),
);

// A domain can receive mail if it has an MX record, or (SMTP fallback) an A record. Deno throws
// NotFound for both NXDOMAIN and "exists but no such record"; any OTHER error is transient → fail
// open so a flaky resolver never blocks real signups. A timeout counts as transient.
const hasMailExchange = async (domain: string): Promise<boolean> => {
  for (const kind of ["MX", "A"] as const) {
    try {
      if ((await Deno.resolveDns(domain, kind, { signal: AbortSignal.timeout(3_000) })).length > 0) return true;
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) return true;
    }
  }
  return false;
};

// Signup email gate: reject a length db.sql refuses, known disposable domains, and domains that can't receive mail.
// Returns a user-facing reason when the email should be rejected, else null.
export const badSignupEmail = async (email: string): Promise<string | null> => {
  const domain = email.match(/^[^\s@]+@([^\s@]*[^\s@.])$/)?.[1].toLowerCase();
  if (!domain) return "that email address looks malformed.";
  const len = [...email].length; // code points, as usr_email_check counts them
  if (len < 4 || len > 64) return `expected an email of 4 to 64 characters, received ${len}.`;
  if (disposableDomains.has(domain)) return "please sign up with a different email provider.";
  if (!(await hasMailExchange(domain))) return "that email domain can't receive mail.";
  return null;
};

//// STRIPE ////////////////////////////////////////////////////////////////////

// What breaks without each key of an integration. The server boots without them, so the boot log and /status name them.
const INTEGRATIONS: Record<string, string> = {
  RESEND_API_KEY: "Verification and password reset emails fail.",
  // TODO: You: set the Stripe keys on pc so that a visitor can buy an org, then uncomment these two lines.
  // STRIPE_SECRET_KEY: "Buying an org and changing its seats fail.",
  // STRIPE_WEBHOOK_SECRET: "Stripe's webhook gets a 500, so a paid or cancelled org is not recorded.",
  ANTHROPIC_API_KEY: "The ?submit= tagger and the LLM bots fail.",
  R2_ENDPOINT: "Image and video uploads fail.",
  R2_ACCESS_KEY_ID: "Image and video uploads fail.",
  R2_SECRET_ACCESS_KEY: "Image and video uploads fail.",
  R2_BUCKET: "Image and video uploads fail.",
  R2_PUBLIC_URL: "Uploads fail, and i.ding.bar serves no image.",
  DING_ORG_PK: "No checkmark shows, and the checkmark cron fails.",
  DING_ORG_SK: "The checkmark cron fails.",
};
const missingKeys = () =>
  Object.entries(INTEGRATIONS)
    .filter(([k]) => !Deno.env.get(k))
    .map(([k, breaks]) => `${k} is missing. ${breaks}`);
if (missingKeys().length) console.warn(missingKeys().join("\n"));

// The Stripe constructor throws on an empty key.
export const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") || "unset", {
  httpClient: Stripe.createFetchHttpClient(),
  timeout: 10_000,
});

//// COMPONENTS ////////////////////////////////////////////////////////////////

// A gray ✓ rendered BEFORE a handle when that name is verified (live trust-root mark).
const isVerified = (name?: string | null | false) => !!name && verified.names.has(name.toLowerCase());
const checkSpan = () => <span class="check" title="verified">✓</span>;
const Check = (name?: string | null) => isVerified(name) ? checkSpan() : null;

const User = (u: Usr, viewerName: string | undefined, tags: TagStat[], follow: Follow) => {
  const isOwner = viewerName && viewerName == u.name;
  const mutual = follow.vote === 1 && follow.follows_me;
  return (
    <section class="user">
      <h2>{Check(u.name)}@{u.name}</h2>
      {
        /* LabelVote is a <form>, so it can live in neither the <h2> nor a <p>. It is gated on
          a viewer the way /c's InfoBlocks are — an anonymous click would bounce through
          login and silently discard the vote. */
      }
      <div class="follow-line">
        {viewerName && !isOwner && <LabelVote label={`@${u.name}`} vote={follow.vote} ups={follow.followers} />}
        <span class="note-sm">
          {follow.followers} follower{follow.followers === 1 ? "" : "s"} · {follow.following} following
          {mutual ? " · mutual" : follow.follows_me ? " · follows you" : ""}
        </span>
      </div>
      <div class="user-links">
        {u.name !== u.invited_by && <a href={`/u/${u.invited_by}`}>invited by {Check(u.invited_by)}@{u.invited_by}</a>}
        <a href={`/c?usr=${u.name}`}>posts</a>
        <a href={`/c?usr=${u.name}&comments=1`}>comments</a>
        {isOwner && (
          <>
            <a href={`/c?mention=${u.name}`}>mentions</a>
            <a href={`/c?replies_to=${u.name}`}>replies</a>
            <a href={`/c?usr=${u.name}&reactions=1`}>reactions</a>
          </>
        )}
      </div>
      {tags.length > 0 && (
        <div class="tag-presets">
          {tags.map((t) => (
            <a key={t.tag} href={`/c?tag=${encodeURIComponent(t.tag)}`} class="tag-preset">
              #{t.tag}
              {t.ups > 0 && <span class="tag-preset__count">▲{t.ups}</span>}
            </a>
          ))}
        </div>
      )}
      <div class="body">{formatBody(u.bio)}</div>
    </section>
  );
};

// One code point, as char_length(body) = 1 counts it in SQL. A multi-code-point emoji is a comment.
const isReaction = (body: string): boolean => !!body && [...body].length === 1;

// The #tag / *org / @user / ~domain header above a filtered feed: same skeleton, different
// subject. `vote` is its own slot rather than part of `head`/`note` because LabelVote is a
// <form>, which is valid in neither an <h2> nor a <p>.
const InfoBlock = (
  { head, note, postTo, vote }: { head: BodyNode; note: BodyNode; postTo: BodyNode; vote?: BodyNode },
) => (
  <div class="info-block">
    <div class="follow-line">
      <h2>{head}</h2>
      {vote}
    </div>
    <p class="note">{note}</p>
    <p class="note-sm">{postTo}</p>
  </div>
);

// The draw + attach pair, identical in the frontpage compose form and the reply form.
const ComposeTools = () => (
  <>
    <button type="button" class="upload-btn" data-draw>draw</button>
    <label class="upload-btn">
      attach
      <input type="file" multiple accept="image/*,video/mp4,video/webm,.pdf" data-upload hidden />
    </label>
  </>
);

const Pagination = ({ base, cur, p, more }: { base: string; cur: URLSearchParams; p: number; more: boolean }) => {
  // set, not append: the current URL already carries p past page 0, and c.req.query reads the
  // FIRST value — appending makes every prev/next a self-link.
  const href = (to: number) => {
    const n = new URLSearchParams(cur);
    n.set("p", String(to));
    return `${base}?${n}`;
  };
  return (
    <section>
      <div class="pagination">
        {p > 0 ? <a href={href(p - 1)}>prev</a> : <span />}
        {more && <a href={href(p + 1)}>next</a>}
      </div>
    </section>
  );
};

const ActiveFilters = ({
  params,
  basePath = "/c",
}: {
  params: URLSearchParams;
  basePath?: string;
}) => {
  const f: { label: string; param: string; value: string }[] = [];
  ["tag", "org", "usr", "www", "mention"].forEach((k) =>
    params
      .getAll(k)
      .forEach((v) => f.push({ label: (SYM[k] ?? `${k}:`) + v, param: k, value: v }))
  );
  ["replies_to", "reactions", "comments"].forEach(
    (k) =>
      params.get(k) &&
      f.push({
        label: k === "reactions" || k === "comments" ? k : `${k}:${params.get(k)}`,
        param: k,
        value: params.get(k)!,
      }),
  );

  return (
    <div class="active-filters">
      {f.map((x) => {
        const n = new URLSearchParams(params);
        n.delete(x.param, x.value);
        n.delete("p");
        return (
          <a
            key={`${x.param}:${x.value}`}
            href={`${basePath}?${n}`}
            class="filter-pill"
          >
            {x.param === "usr" ? Check(x.value) : null}
            {x.label} x
          </a>
        );
      })}
    </div>
  );
};

const Reactions = (c: Com | ChildCom, votesOnly?: boolean) =>
  Object.entries({ "▲": 0, "▼": 0, ...c.reaction_counts }).filter(([k]) => !votesOnly || k === "▲" || k === "▼").map((
    [k, v],
  ) => (
    <form
      key={k}
      method="post"
      action={`/c/${c.cid}`}
      class={`reaction${(c.user_reactions || []).includes(k) ? " reacted" : ""}`}
    >
      <input type="hidden" name="body" value={k} />
      <button type="submit" aria-label={k === "▲" ? "upvote" : k === "▼" ? "downvote" : `react ${k}`}>
        {k} {v}
      </button>
    </form>
  ));

// The ▲/▼ pair for a label (#tag / @usr / ~www), deliberately the same markup and classes
// as Reactions so a vote looks like a vote everywhere. `ups` is the public follower count;
// the ▼ count is never rendered — a downvote is private to the voter.
const LabelVote = (
  { label, vote, ups }: { label: string; vote: number | null; ups: number },
) => (
  <span class="reactions-group">
    {[1, -1].map((v) => (
      <form key={v} method="post" action="/p" class={`reaction${vote === v ? " reacted" : ""}`}>
        <input type="hidden" name="label" value={label} />
        <input type="hidden" name="vote" value={String(v)} />
        <button
          type="submit"
          aria-label={`${v === 1 ? "upvote" : "downvote"} ${label}${vote === v ? " (undo)" : ""}`}
        >
          {v === 1 ? `▲ ${ups}` : "▼"}
        </button>
      </form>
    ))}
  </span>
);

// deno-lint-ignore no-explicit-any
type BodyNode = any;

// A markdown link's URL runs to the ")" that balances its parentheses, or else to the first ")".
// The lookahead fails a URL without a ")" in one scan, so a body of "[" costs no more than its labels do.
const INLINE_RE = new RegExp(
  /(`[^`\n]+`)|(\*\*[^\n*]+\*\*)|(_[^_\n]+_)|(\[[^\[\]\n]+\]\((https?:\/\/(?=[^\s)]+\))(?:(?:[^\s()]|\((?:[^\s()]|\([^\s()]*\))*\))+(?=\))|[^\s)]+))\))/
    .source +
    `|(${BARE_URL.source})`,
  "gu",
);

const isImageUrl = (u: string) => /\.(?:jpe?g|png|gif|webp|svg)(?:\?[^\s]*)?$/i.test(u);

const isVideoUrl = (u: string) => /\.(?:mp4|webm)(?:\?[^\s]*)?$/i.test(u);
const videoEl = (u: string) => (
  <video class="pre-img" src={u} muted loop autoplay playsinline preload="metadata"></video>
);

// Adds the href of each link it renders to `hrefs`, for extractDomains.
const inlineFmt = (s: string, hrefs: string[]): BodyNode[] => {
  const out: BodyNode[] = [];
  let i = 0;
  for (const m of s.matchAll(INLINE_RE)) {
    const idx = m.index!;
    if (idx > i) out.push(s.slice(i, idx));
    const [full, code, bold, italic, link, url, bareUrl] = m;
    if (code) out.push(<code>{code}</code>);
    else if (bold)
      out.push(<strong>**{inlineFmt(bold.slice(2, -2), hrefs)}**</strong>);
    else if (italic) out.push(<em>_{inlineFmt(italic.slice(1, -1), hrefs)}_</em>);
    else if (link) {
      const innerText = link.slice(1, link.indexOf("]("));
      if (isImageUrl(url))
        out.push(<img class="pre-img" src={url} loading="lazy" />);
      if (isVideoUrl(url)) out.push(videoEl(url));
      hrefs.push(url);
      out.push(
        <a href={url}>
          <span class="md-syntax">[</span>
          {innerText}
          <span class="md-syntax">]({url})</span>
        </a>,
      );
    } else if (bareUrl) {
      const clean = trimUrl(bareUrl);
      if (isImageUrl(clean))
        out.push(<img class="pre-img" src={clean} loading="lazy" />);
      if (isVideoUrl(clean)) out.push(videoEl(clean));
      hrefs.push(clean);
      out.push(<a href={clean}>{clean}</a>, bareUrl.slice(clean.length));
    }
    i = idx + full.length;
  }
  if (i < s.length) out.push(s.slice(i));
  return out;
};

// NOTE: Quotes nest at most 9 deep, and deeper marks fold into the last. Alternative: no bound. Each level is a recursive
// call here and in the renderer, so a body of 4,096 ">" overflowed the stack and broke each page that showed it.
export const formatBody = (body: string, hrefs: string[] = [], depth = 0): BodyNode[] => {
  const out: BodyNode[] = [];
  const parts = body.split(/(```[\s\S]*?```)/g);
  for (const part of parts) {
    if (part.startsWith("```") && part.endsWith("```") && part.length >= 6) {
      out.push(<pre>{part}</pre>);
      continue;
    }
    const lines = part.split("\n");
    let i = 0;
    while (i < lines.length) {
      const ln = lines[i];
      if (/^(?: {4}|\t)/.test(ln)) {
        const block: string[] = [];
        while (
          i < lines.length &&
          (/^(?: {4}|\t)/.test(lines[i]) || lines[i] === "")
        ) {
          block.push(lines[i]);
          i++;
        }
        while (block.length && block[block.length - 1] === "") block.pop();
        out.push(<pre>{block.join("\n")}</pre>);
        continue;
      }
      if (/^\s*(?:[-*]|\d+\.)\s+/.test(ln)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*(?:[-*]|\d+\.)\s+/.test(lines[i])) {
          items.push(lines[i]);
          i++;
        }
        // deno-lint-ignore jsx-key
        const lis = items.map((it) => <li>{inlineFmt(it, hrefs)}</li>);
        out.push(<ul class="body-list">{lis}</ul>);
        continue;
      }
      if (/^>\s?/.test(ln)) {
        const qs: string[] = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          qs.push(lines[i].replace(depth < 8 ? /^>\s?/ : /^(?:>\s?)+/, ""));
          i++;
        }
        out.push(<blockquote>{formatBody(qs.join("\n"), hrefs, depth + 1)}</blockquote>);
        continue;
      }
      const hm = ln.match(/^(#{1,6})\s+/);
      if (hm) {
        out.push(
          hm[1].length === 1
            ? <h3>{inlineFmt(ln, hrefs)}</h3>
            : hm[1].length === 2
            ? <h4>{inlineFmt(ln, hrefs)}</h4>
            : <h5>{inlineFmt(ln, hrefs)}</h5>,
        );
        i++;
        continue;
      }
      const para: string[] = [];
      while (
        i < lines.length &&
        lines[i] !== "" &&
        !/^(?: {4}|\t)/.test(lines[i]) &&
        !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[i]) &&
        !/^>\s?/.test(lines[i]) &&
        !/^#{1,6}\s+/.test(lines[i])
      ) {
        para.push(lines[i]);
        i++;
      }
      if (para.length) out.push(<p>{inlineFmt(para.join("\n"), hrefs)}</p>);
      if (i < lines.length && lines[i] === "") i++;
    }
  }
  return out;
};

const Meta = (
  c: Com | ChildCom,
  user?: string,
  labelHref?: (l: string) => string,
  votesOnly?: boolean,
) => {
  const lh = labelHref ?? ((l: string) => `/c?${PFX[l[0]] ?? "tag"}=${encodeURIComponent(l.slice(1))}`);
  return (
    <div class="meta">
      {c.created_at && (
        <a class="meta-date" href={`/c/${c.cid}`}>
          {new Date(c.created_at).toLocaleDateString()}
        </a>
      )}
      <span class="reactions-group">
        <span class="reaction">
          <a href={`/c/${c.cid}`}>» {c.comments || 0}</a>
        </span>
        {Reactions(c, votesOnly)}
      </span>
      {c.parent_cid && <a href={`/c/${c.parent_cid}`}>parent</a>}
      {c.created_by ? Check(c.created_by) : c.checked && checkSpan()}
      {c.created_by
        ? <a href={`/u/${c.created_by}`}>@{c.created_by}</a>
        : <span class="author-foreign">@{(c.author_id ?? "").slice(0, 8) || "anon"}</span>}
      {c.body && user && user === c.created_by && <a href={`/c/${c.cid}/delete`}>delete</a>}
      {formatLabels(c).map((l) => (
        <a key={l} href={lh(l)}>
          {l[0] === "@" ? Check(l.slice(1)) : null}
          {l}
        </a>
      ))}
    </div>
  );
};

export const Comment = (c: Com | ChildCom, user?: string, asPost?: boolean) => {
  const flagged = c.c_flags >= FLAG_THRESHOLD && user !== c.created_by;
  let title: BodyNode[] | null = null;
  let rest = c.body;
  // extractDomains reads the body through formatBody, so a first line that starts a code block there is no title here.
  if (asPost && !flagged && !/^(?:>\s?)*(?: {4}|\t)|^[^\n]*```/.test(rest)) {
    const nl = rest.indexOf("\n");
    const firstLine = (nl >= 0 ? rest.slice(0, nl) : rest).trim();
    if (firstLine) {
      title = inlineFmt(firstLine, []);
      rest = nl >= 0 ? rest.slice(nl + 1).replace(/^\n+/, "") : "";
    }
  }
  return (
    <div key={c.cid} class="comment" id={String(c.cid)}>
      {Meta(c, user)}
      {title && <h1 class="post-title">{title}</h1>}
      <div class={asPost ? "body body-full" : "body"}>
        {flagged ? "[flagged]" : c.body ? rest ? formatBody(rest) : null : "[deleted by author]"}
      </div>
      <div class="children">
        {(c as Com).child_comments?.map((ch) => Comment(ch, user))}
      </div>
    </div>
  );
};

// Read-only rendering for the /embed iframe: no vote forms, no delete links, absolute hrefs.
const EmbedComment = (p: Com) => (
  <div key={p.cid} class="comment">
    <div class="body">
      {p.c_flags >= FLAG_THRESHOLD ? "[flagged]" : formatBody(p.body)}
    </div>
    <p class="note-sm">
      @{p.created_by ?? p.author_id?.slice(0, 8) ?? "anon"} · ▲{p.reaction_counts?.["▲"] ?? 0} · {p.comments} comments ·
      {" "}
      <a href={`https://ding.bar/c/${p.cid}`}>discuss on ding</a>
    </p>
    <div class="children">
      {(p.child_comments || []).map((ch) => (
        <div key={ch.cid} class="comment">
          <div class="body">{ch.c_flags >= FLAG_THRESHOLD ? "[flagged]" : formatBody(ch.body)}</div>
          <p class="note-sm">@{ch.created_by ?? ch.author_id?.slice(0, 8) ?? "anon"}</p>
        </div>
      ))}
    </div>
  </div>
);

const defaultThumb =
  "data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 1 1%27%3E%3Crect fill=%27%23333%27 width=%271%27 height=%271%27/%3E%3C/svg%3E";

const Post = (c: Com, user?: string, p?: URLSearchParams) => {
  const flagged = c.c_flags >= FLAG_THRESHOLD && user !== c.created_by;
  const linkUrl = (!flagged && c.body && firstLink(c.body)) || null;
  // NOTE: Only a logged-in reader's label links add to the filters. Alternative: add for everyone. Each pair and triple of
  // tags is then a new URL that no cache holds, and crawlers that ignore robots.txt walk millions of them. The sort goes too.
  const labelHref = (l: string) => buildAdditiveLink(user ? p : undefined, PFX[l[0]] ?? "tag", l.slice(1));
  return (
    <>
      <a
        href={linkUrl ?? `/c/${c.cid}`}
        class="thumb"
        {...(linkUrl ? { target: "_blank", rel: "noopener" } : {})}
      >
        <img
          src={c.thumb && !flagged
            ? c.thumb.startsWith("https://i.ding.bar/") ? c.thumb : `/img?url=${encodeURIComponent(c.thumb)}`
            : defaultThumb}
          loading="lazy"
          onerror={`this.onerror=null;this.src='${defaultThumb}'`}
        />
      </a>
      <div class="post-content" id={String(c.cid)}>
        <a href={`/c/${c.cid}`}>
          {flagged ? "[flagged]" : c.body ? c.body.trim().split("\n")[0] : "[deleted by author]"}
        </a>
        {Meta(c, user, labelHref, true)}
      </div>
    </>
  );
};

//// HONO //////////////////////////////////////////////////////////////////////

const cookieSecret = Deno.env.get("COOKIE_SECRET") || (() => {
  throw new Error("COOKIE_SECRET required (a stable value, or sessions die on every restart)");
})();
// Browsers accept a Secure cookie on http://localhost too.
const cookieOpts = { maxAge: 60 * 60 * 24 * 365, path: "/", httpOnly: true, secure: true, sameSite: "Lax" as const };
const notFound = () => {
  throw new HTTPException(404, { message: "Not found." });
};
const formData = (c: Context): Promise<FormData> =>
  c.req.formData().catch((e) => {
    throw new HTTPException(400, {
      message: `expected a form body, received one that does not parse (${e.message}). fix: send it with curl -F.`,
    });
  });

// Each name in `required` must be present, so its field types as string; every other field may be undefined.
const form = async <K extends string = never>(
  c: Context,
  ...required: K[]
): Promise<Record<K, string> & Partial<Record<string, string>>> => {
  const ct = c.req.header("content-type") || "";
  if (!ct.includes("form") && !ct.includes("multipart")) {
    throw new HTTPException(400, {
      message:
        `expected a form body (application/x-www-form-urlencoded or multipart/form-data), received content-type "${
          ct || "none"
        }". fix: send form fields, e.g. httpie -f or curl -F.`,
    });
  }
  const f: Record<string, string> = Object.fromEntries(
    // Browsers send each textarea newline as CRLF, but maxlength counts it as one character.
    [...(await formData(c)).entries()].map(([k, v]) => [k, v.toString().replace(/\r\n/g, "\n")]),
  );
  // Postgres text cannot hold a NUL; the driver would raise and the caller would get an opaque 500.
  const nul = Object.keys(f).find((k) => f[k].includes("\0"));
  if (nul) {
    throw new HTTPException(400, {
      message:
        `expected form fields without a NUL byte, received a NUL byte in "${nul}". fix: remove the \\0 character.`,
    });
  }
  const missing = required.find((k) => f[k] === undefined);
  if (missing) {
    throw new HTTPException(400, {
      message: `expected form field "${missing}", received fields [${
        Object.keys(f).join(", ")
      }]. source: ${c.req.method} ${new URL(c.req.url).pathname}. fix: send ${missing}=… in the form body.`,
    });
  }
  return f as Record<K, string> & Partial<Record<string, string>>;
};
// True for a path that a redirect keeps on this site. Browsers read `//host` and `/\host` as protocol-relative, and they
// strip tabs and newlines first, so `/\t/host` is one too. Deno 2.9 panics when a header holds a DEL, so \x7f is out as well.
// deno-lint-ignore no-control-regex
const isLocalPath = (p: string) => /^\/(?![\/\\])[^\x00-\x1f\x7f]*$/.test(p);
// org.name is citext, but com.orgs and usr.orgs_r hold its stored spelling. Labels and the search box are lowercase.
const storedOrg = (stored: string[], label: string) => stored.find((o) => o.toLowerCase() === label.toLowerCase());
const host = (c: Context) => {
  const src = c.req.header("host") ?? new URL(c.req.url).host;
  const h = src.match(/^(?:www\.)?([^\/]+)\.([^\/]+)\./)?.[1];
  if (h) return h;
  const a = c.req.header("accept") || "",
    t = c.req.header("content-type") || "";
  if (a.includes("json") || t.includes("json")) return "api";
  if (a.includes("html")) return undefined;
  if (a.includes("xml")) return "rss";
  return undefined;
};
const ok = (c: Context) => host(c) === "api" ? c.body(null, 204) : c.redirect("/u");

const basicAuthName = async (c: Context): Promise<string | null> => {
  const a = c.req.header("Authorization");
  if (!a || !/^basic /i.test(a)) return null;
  let raw: string;
  try {
    // UTF-8, as hono's basicAuth decodes it: raw atob would read a non-ASCII password as latin-1.
    raw = new TextDecoder().decode(Uint8Array.from(atob(a.slice(6).trim()), (ch) => ch.charCodeAt(0)));
  } catch {
    return null; // not base64: bad credentials, not a server fault
  }
  // Postgres text cannot hold a NUL; the query would raise a 500 instead of refusing the credentials.
  if (raw.includes("\0")) return null;
  const [u, ...rest] = raw.split(":");
  const usr = await checkPassword(c, sql`email=${u} or name=${u}`, rest.join(":"));
  return usr?.ok ? usr.name : null;
};

// Optionally-authed viewer: session cookie if present, else Basic auth, else anonymous. A read with bad Basic
// credentials is a 401. A write gets undefined, because each write route has its own answer to a stranger.
const viewer = async (c: Context): Promise<string | undefined> => {
  const name = c.get("name") ?? (await basicAuthName(c)) ?? undefined;
  if (!name && /^(GET|HEAD)$/.test(c.req.method) && /^basic /i.test(c.req.header("Authorization") ?? "")) {
    throw new HTTPException(401, {
      message: noAuthMsg,
      res: new Response(noAuthMsg, { headers: { "WWW-Authenticate": 'Basic realm="ding"' } }),
    });
  }
  return name;
};

const getOrg = async (c: Context) => {
  const [org] = await sql`select * from org where name = ${c.req.param("name") ?? ""}`;
  if (!org) notFound();
  return org;
};

// Bump the org subscription's seat count by ±1 (never below 1); returns the new count.
const subQty = async (subId: string, delta: 1 | -1) => {
  const sub = await stripe.subscriptions.retrieve(subId);
  const qty = sub.items.data[0].quantity! + delta;
  if (qty >= 1) await stripe.subscriptions.update(subId, { items: [{ id: sub.items.data[0].id, quantity: qty }] });
  return qty;
};

// NOTE: Serialize one org's seat changes in process, because one ding process serves production. Alternative:
// pg_advisory_xact_lock. It survives a second process, but it holds one of 3 pool connections across the Stripe calls.
const seatTurns = new Map<string, Promise<unknown>>();
const inSeatTurn = async <T,>(org: string, f: () => Promise<T>): Promise<T> => {
  const turn = (seatTurns.get(org) ?? Promise.resolve()).then(f, f);
  seatTurns.set(org, turn);
  try {
    return await turn;
  } finally {
    if (seatTurns.get(org) === turn) seatTurns.delete(org);
  }
};

const authed = some(
  createMiddleware<{ Variables: { name: string } }>(async (c, next) => {
    if (!c.get("name")) throw new HTTPException(401); // the "*" middleware sets it from the signed cookie
    await next();
  }),
  basicAuth({
    verifyUser: async (_u, _p, c) => {
      const name = await basicAuthName(c);
      if (!name) return false;
      await setSignedCookie(c, "name", name, cookieSecret, cookieOpts);
      c.set("name", name);
      return true;
    },
  }),
);

const app = new Hono<{ Variables: { name: string } }>();
// REVIEW: Log only failures: one line for each response of status 500 or more. Alternative: keep the access log with
// the query cut. It halves the lines, but 1.4M a day still crowd pc's journal down to 2 days.
app.use(async (c, next) => {
  // Postgres text cannot hold a NUL, and hono decodes %00 into one. A literal "%00" arrives as %2500, which passes.
  if (c.req.url.includes("%00")) {
    throw new HTTPException(400, {
      message: `${c.req.method} ${
        new URL(c.req.url).pathname
      }: expected a URL without a NUL byte, received %00. fix: remove %00 from the URL.`,
    });
  }
  // cloudflared forwards the visitor's scheme from Cloudflare's edge. A local request carries no such header.
  // The origin is fixed and the path starts with a slash, so no path or Host header can point the redirect elsewhere.
  if (!host(c) && /^(GET|HEAD)$/.test(c.req.method) && c.req.header("x-forwarded-proto") === "http") {
    const { pathname, search } = new URL(c.req.url);
    c.header("cache-control", "no-store"); // a shared cache must not store this as the answer for the https URL
    return c.redirect(`https://ding.bar${pathname}${search}`, 301);
  }
  const t = performance.now();
  await next();
  // NOTE: The server sends HSTS for ding.bar alone. Alternative: Cloudflare's "Always Use HTTPS" and HSTS with subdomains.
  // They cover the zone, and a plain-http client of db.ding.bar would get a redirect that most do not follow on a POST.
  if (!host(c) && c.req.header("x-forwarded-proto") === "https")
    c.header("strict-transport-security", "max-age=31536000");
  if (c.res.status >= 500)
    console.error(`${c.req.method} ${c.req.path} ${c.res.status} ${Math.round(performance.now() - t)}ms`);
});
app.notFound(notFound);

const IMG_EXT_RE = /^([A-Za-z0-9]{8})\.(jpe?g|png|gif|webp|pdf|mp4|webm)$/;
const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
};
const MB = 1024 * 1024;
// Mirrored in public/client.js (pre-flight check + user-facing copy) — change both.
const MAX_UPLOAD_BYTES = 25 * MB;

app.use("*", async (c, next) => {
  if (host(c) !== "i") return next();
  const seg = c.req.path.replace(/^\//, "");
  if (!IMG_EXT_RE.test(seg)) throw new HTTPException(404);
  const r2Url = Deno.env.get("R2_PUBLIC_URL");
  if (!r2Url) {
    throw new HTTPException(500, {
      message:
        "expected env R2_PUBLIC_URL (the public base URL of the R2 bucket), received none. fix: set it in /var/lib/ding/env on pc.",
    });
  }
  // The timeout covers the headers only. The body streams to the client, and a 25 MB video to a slow client
  // must not abort mid-stream.
  const ctl = new AbortController();
  const timer = setTimeout(
    () => ctl.abort(new Error(`i. proxy: expected headers from ${new URL(r2Url).host} within 10000 ms, received none`)),
    10_000,
  );
  const res = await fetch(`${r2Url}/i/${seg}`, { signal: ctl.signal }).finally(() => clearTimeout(timer));
  if (!res.ok) {
    await res.body?.cancel();
    throw new HTTPException((res.status === 404 ? 404 : 502) as 404 | 502, {
      message: res.status === 404 ? "Image not found." : `Image upstream failed (status ${res.status}).`,
    });
  }
  return new Response(res.body, {
    headers: {
      "Content-Type": res.headers.get("content-type") ?? "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
});

// Trusted-ish client IP: Cloudflare's CF-Connecting-IP first (unspoofable behind CF), else the
// first x-forwarded-for hop, else a shared "unknown" bucket. Used by every per-IP rate limiter.
// One subscriber holds a whole IPv6 /64 and can send each request from a new address in it, so the /64 is the key.
const clientIp = (c: Context): string => {
  const ip = c.req.header("cf-connecting-ip")?.trim() || (c.req.header("x-forwarded-for") ?? "").split(",")[0].trim();
  if (!ipaddr.isValid(ip)) return ip || "unknown";
  const addr = ipaddr.process(ip); // an IPv4-mapped address becomes its IPv4
  return addr instanceof ipaddr.IPv6
    ? new ipaddr.IPv6([...addr.parts.slice(0, 4), 0, 0, 0, 0]) + "/64"
    : addr.toString();
};

// Sliding-window limiter over a Map of timestamps. Returns false when `k` is already at `max`
// within `windowMs` (caller rejects); otherwise records the hit and returns true.
// Keys are caller-supplied (IPs, pubkeys, names), so the map must not grow forever. One sweep
// per window drops fully-expired keys; that bounds memory at "keys seen in the last window".
const lastSweep = new WeakMap<Map<string, number[]>, number>();
const rateHit = (m: Map<string, number[]>, k: string, max: number, windowMs: number): boolean => {
  const now = Date.now();
  if (now - (lastSweep.get(m) ?? 0) > windowMs) {
    lastSweep.set(m, now);
    for (const [key, ts] of m) if (ts.every((t) => now - t >= windowMs)) m.delete(key);
  }
  const fresh = (m.get(k) ?? []).filter((t) => now - t < windowMs);
  m.set(k, fresh);
  if (fresh.length >= max) return false;
  fresh.push(now);
  return true;
};

// Per-IP signup/verify-email throttle (in-memory, per-isolate like postRate). Caps how many
// accounts a single source can mint and how hard it can drive our outbound mail (mailbomb vector).
export const signupRate = { ip: new Map<string, number[]>(), perHour: 5, windowMs: 3_600_000 };
const signupThrottle = (c: Context) => {
  if (!rateHit(signupRate.ip, clientIp(c), signupRate.perHour, signupRate.windowMs))
    throw new HTTPException(429, { message: "too many attempts — try again later." });
};

// NOTE: 30 wrong passwords per IP in 10 minutes. Each check takes its slot before it runs, and gives the slot back unless
// the password was wrong. Alternative: count after a wrong password. It never refuses a client with over 30 good checks
// in flight, but guesses sent together all pass before the first one counts.
export const loginRate = { ip: new Map<string, number[]>(), max: 30, windowMs: 600_000 };

// The one password check for people and API clients. `who` is the usr row condition. No row is a wrong password too.
const checkPassword = async (c: Context, who: Frag, password: string) => {
  const { ip: hits, max, windowMs } = loginRate, ip = clientIp(c);
  if (!rateHit(hits, ip, max, windowMs)) {
    const minutes = Math.ceil((hits.get(ip)![0] + windowMs - Date.now()) / 60_000);
    throw new HTTPException(429, {
      message: `too many wrong passwords from your address. expected: at most ${max} in ${
        windowMs / 60_000
      } minutes. received: more. fix: try again in ${minutes} min.`,
    });
  }
  let wrong = false;
  try {
    const [usr] = await sql<{ name: string; ok: boolean | null }[]>`
      select name, (password = crypt(${password}, password)) as ok from usr where ${who}`;
    wrong = !usr?.ok;
    return usr;
  } finally {
    if (!wrong) hits.get(ip)?.pop();
  }
};

// db.ding.bar ingest rate limits (in-memory, per-isolate like postRate — tune for prod).
// `ip` bounds a single source (incl. sybil key-minting + verify-CPU); `key` bounds per-identity
// DHT bloat. Per-pubkey alone is sybil-bypassable (keys are free) — a future "require a checkmark
// to gossip" closes that. Limits live on the object so they're tunable / overridable in tests.
export const dbIngestRate = {
  ip: new Map<string, number[]>(),
  key: new Map<string, number[]>(),
  reqPerMin: 300,
  rowsPerKeyPerMin: 120,
  windowMs: 60_000,
};
const rateBump = (m: Map<string, number[]>, k: string, max: number): boolean =>
  rateHit(m, k, max, dbIngestRate.windowMs);

// Bytes that ws.send holds in memory for one reader: a sweep waits above the first, and the live tail drops the reader above
// the second. The gap leaves room for a burst of live rows on top of a full sweep.
const WS_WAIT_BYTES = 4 * MB, WS_MAX_BYTES = 4 * WS_WAIT_BYTES, WS_WAIT_MS = 30_000;
// NOTE: At most 8 live-tail sockets per clientIp and 100 in all. A stalled reader keeps its slot until its TCP connection
// ends: Deno cannot drop a socket whose close frame waits behind unread data, and its buffer stays in memory. Alternative:
// free the slot when the server closes the socket. Stalled readers then cannot fill the 100, but they fill the memory.
const WS_PER_IP = 8, WS_TOTAL = 100, WS_OPEN_MS = 30_000;
const wsSlots = new Set<{ ip: string; at: number; sock: WebSocket }>();
// One drain response. Its lines wait in memory for the reader.
const DRAIN_MAX_ROWS = 10_000, DRAIN_MAX_BYTES = 4 * MB;

// db.ding.bar node endpoint: POST ingests signed rows (per-row verify + rate-limit, drop bad);
// GET drains the dht log oldest->newest by local seq, filtered by q=.
app.use("*", async (c, next) => {
  if (host(c) !== "db") return next();
  // A drain answer is up to DRAIN_MAX_BYTES, and scanners ask every host for /.env and the like.
  // A replica whose BOOTSTRAP ends in a slash asks for //?after=.
  if (c.req.method === "GET" && !/^\/+$/.test(c.req.path) && c.req.path !== "/challenge") {
    throw new HTTPException(404, {
      message:
        `expected GET / (drain) or GET /challenge on db.ding.bar, received GET ${c.req.path}. fix: GET /?after=<seq>.`,
    });
  }
  if (c.req.method === "POST") {
    const ip = clientIp(c);
    if (!rateBump(dbIngestRate.ip, ip, dbIngestRate.reqPerMin))
      throw new HTTPException(429, { message: "ingest rate limit — slow down." });
    // The cap counts bytes as they stream, so a chunked body with no content-length cannot skip it.
    const { bytes, whole } = c.req.raw.body
      ? await readCapped(c.req.raw.body, 8_000_000)
      : { bytes: new Uint8Array(), whole: true };
    if (!whole) {
      throw new HTTPException(413, {
        message: "expected an ingest body of at most 8 MB, received more. fix: split the rows across requests.",
      });
    }
    const lines = new TextDecoder().decode(bytes).split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length > 10_000) {
      throw new HTTPException(413, {
        message:
          `expected at most 10000 rows per request, received ${lines.length}. fix: split the rows across requests.`,
      });
    }
    const gate = (pubkey: string) => {
      if (!rateBump(dbIngestRate.key, pubkey, dbIngestRate.rowsPerKeyPerMin)) {
        throw new DhtReject(
          `row from ${pubkey.slice(0, 8)}…: rate limit ${dbIngestRate.rowsPerKeyPerMin} rows/min/pubkey.`,
        );
      }
    };
    let okN = 0;
    const errors: string[] = [];
    for (const line of lines) {
      // Per-row drops (bad json / bad sig / policy) are collected; infrastructure
      // errors (DB down, etc.) propagate to a real 5xx so peers retry.
      let row: Row;
      try {
        row = JSON.parse(line) as Row;
      } catch {
        errors.push("row: not valid JSON.");
        continue;
      }
      try {
        await ingestMsg(row, { verify: true, gate });
        okN++;
      } catch (e) {
        if (!(e instanceof DhtReject)) throw e;
        errors.push(e.message);
        console.error(`dht ingest drop: ${e.message}`);
      }
    }
    return c.json({ ok: okN, bad: errors.length, errors });
  }
  // WebSocket live-tail (optional, low-latency). Each subscriber registers in `wsSubs` and is
  // fed by ONE per-isolate listener (see startDhtListener) — no DB connection per subscriber.
  // PUBLIC rows only; auth-gated private delivery stays on the HTTP drain.
  // Drain history → live-tail via NOTIFY. {hb:<seq>} means that every matching row up to seq went out: a reader that
  // reconnects resumes there. One follows each history page, so it does not mean that the history is over.
  if (c.req.method === "GET" && (c.req.header("upgrade") ?? "").toLowerCase() === "websocket") {
    const url = new URL(c.req.url);
    const qs = url.searchParams.getAll("q").map(parseQ);
    let after = parseAfter(url.searchParams.get("after"));
    const ip = clientIp(c), now = performance.now();
    // A client that leaves before the 101 goes out leaves a socket that never opens and fires no event.
    for (const s of wsSlots)
      if (s.sock.readyState === WebSocket.CONNECTING && now - s.at > WS_OPEN_MS) wsSlots.delete(s);
    const mine = [...wsSlots].filter((s) => s.ip === ip).length;
    if (mine >= WS_PER_IP) {
      throw new HTTPException(429, {
        message:
          `expected at most ${WS_PER_IP} open live-tail sockets from your address, received one more. fix: close one, or put several q= in one socket.`,
      });
    }
    if (wsSlots.size >= WS_TOTAL) {
      throw new HTTPException(503, {
        message:
          `expected at most ${WS_TOTAL} open live-tail sockets on this node, received one more. fix: poll GET /?after=<seq> instead, or try again later.`,
      });
    }
    // The ping waits behind the rows that a slow reader has not taken, so Deno's default of 30 s drops a healthy one.
    const upgrade = () => {
      try {
        return Deno.upgradeWebSocket(c.req.raw, { idleTimeout: 120 });
      } catch (e) {
        throw new HTTPException(400, {
          message: `expected a WebSocket handshake, received one that Deno refuses (${
            e instanceof Error ? e.message : e
          }). fix: connect with a WebSocket client.`,
        });
      }
    };
    const { response, socket: sock } = upgrade();
    const slot = { ip, at: now, sock };
    wsSlots.add(slot);
    let swept = after; // live rows move `after` too, so the sweeps keep their own cursor
    let mySub: WsSub | undefined;
    let hb: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const stop = () => {
      closed = true;
      clearInterval(hb);
      if (mySub) wsSubs.delete(mySub);
    };
    // onclose can fire long after sock.close, so stop the pushes and the heartbeat first.
    const fail = () => {
      stop();
      sock.close(1011, "live-tail failed. fix: reconnect with ?after=<last hb>.");
    };
    const push = (seq: bigint, line: string) => {
      sock.send(line);
      after = seq;
    };
    const beatHb = (seq: bigint) => sock.send(JSON.stringify({ hb: String(seq) }));
    // sock.send only buffers, so a sweep waits for the reader before each row. A very slow reader (tens of KB a second) is
    // still dropped, by the wait below or by an unanswered ping, and resumes from its last hb.
    const sweep = async () => {
      for (let more = true; more;) {
        const rows = await drainPage(
          sql`seq > ${int8(swept)} and orgs = '{}' and usrs = '{}' and (${dhtWhere(qs)})`,
          64,
        );
        for (const r of rows) {
          const t = performance.now();
          while (!closed && sock.bufferedAmount > WS_WAIT_BYTES) {
            const ms = Math.round(performance.now() - t);
            if (ms > WS_WAIT_MS) {
              throw new Error(
                `expected the reader to take rows until at most ${WS_WAIT_BYTES} bytes wait, received ${sock.bufferedAmount} bytes still buffered after ${ms} ms. source: GET ${url.pathname}${url.search}. likely fix: none here, the client stopped reading.`,
              );
            }
            await new Promise((done) => setTimeout(done, 20));
          }
          if (closed) return; // the client can leave during the page read or the wait
          push(r.seq, r.line);
          swept = r.seq;
        }
        if (closed) return;
        beatHb(swept);
        more = rows.length === 64;
      }
    };
    // The shared listener and the heartbeat cannot wait for one reader, so a reader too far behind them is dropped.
    const live = (send: () => void) => {
      if (closed) return;
      if (sock.bufferedAmount <= WS_MAX_BYTES) return send();
      console.error(
        `ws live-tail: expected at most ${WS_MAX_BYTES} bytes buffered for one reader, received ${sock.bufferedAmount}. closing it.`,
      );
      fail();
    };
    sock.onopen = async () => {
      wsSlots.add(slot); // it may open after WS_OPEN_MS
      // An unhandled rejection ends the process.
      try {
        await sweep(); // public history, oldest→newest
        if (closed) return;
        // register with the shared per-isolate listener (no per-subscriber DB connection)
        mySub = { qs, onRow: (r) => live(() => push(BigInt(r.seq), wireRow(r))), fail };
        wsSubs.add(mySub);
        await startDhtListener();
        // catch-up: any rows ingested between the history drain and registration (client
        // dedups by k, so a row caught by both the sweep and the live listener is harmless).
        await sweep();
        // onclose clears only an interval that already exists, so a close during the drain must not start one.
        if (closed) return;
        hb = setInterval(() => live(() => beatHb(after)), 60_000);
      } catch (e) {
        console.error("ws live-tail failed:", e);
        fail();
      }
    };
    sock.onclose = () => {
      stop();
      wsSlots.delete(slot);
    };
    return response;
  }
  if (c.req.method === "GET") {
    const url = new URL(c.req.url);
    if (url.pathname === "/challenge") return c.json({ nonce: await nodeChallenge() });
    const qs = url.searchParams.getAll("q").map(parseQ);
    let after = parseAfter(url.searchParams.get("after"));
    // DEFAULT-DENY: serve only public rows, plus — for an authenticated identity — that
    // id's private DMs and the *org rows of orgs whose current register lists it as a member.
    const me = await drainAuthId(c);
    const myOrgs = me
      ? (await sql<
        { id: string }[]
      >`select id from (select distinct on (pubkey) id, members from dht where kind = 'org' order by pubkey, ts desc) o where ${me}::text = any(o.members)`)
        .map((r) => r.id)
      : [];
    const since = parseT(url.searchParams.get("t"));
    const lines: string[] = [];
    // Small pages, so a request holds a pool connection and parsed rows only briefly. The first row always goes out, so no
    // stored row can stall a cursor.
    for (let bytes = 0, more = true; more;) {
      const rows = await drainPage(
        sql`seq > ${int8(after)} and seen_at > (${since})::timestamp at time zone 'UTC'
        and (orgs = '{}' or orgs && ${myOrgs}::text[]) and (usrs = '{}' or ${me}::text = any(usrs))
        and (${dhtWhere(qs)})`,
        250,
      );
      more = rows.length === 250;
      for (const { seq, line } of rows) {
        lines.push(line);
        after = seq;
        bytes += new TextEncoder().encode(line).length;
        if (lines.length < DRAIN_MAX_ROWS && bytes < DRAIN_MAX_BYTES) continue;
        more = false;
        break;
      }
    }
    const headers: Record<string, string> = { "content-type": "application/x-ndjson" };
    if (lines.length) headers["x-ding-cursor"] = String(after);
    return c.body(lines.join("\n"), 200, headers);
  }
  throw new HTTPException(405, { message: `db.ding.bar accepts GET (drain) and POST (ingest), not ${c.req.method}.` });
});

// Search-engine-ish crawlers. These are welcome on content URLs but not on the infinite
// filter space, so they get a 403 only when the request carries a query string.
const botRe = /bot|crawl|spider|slurp|bing|facebook|google|yandex|baidu|duck|sogou|semrush|ahref/i;

// Training scrapers. robots.txt is advisory and the heaviest of these ignore it, so the same
// policy is enforced in the middleware. Kept as UA substrings that actually appear in the
// wild — `Google-Extended` and `Applebot-Extended` are robots.txt tokens, not real UAs, so
// they belong in ROBOTS only. Nothing here may overlap a search engine: a 403 to Googlebot
// delists the site. Order matters — this is a hard block, botRe's is query-string-only.
export const AI_CRAWLERS = [
  "GPTBot",
  "ClaudeBot",
  "anthropic-ai",
  "CCBot",
  "PerplexityBot",
  "Bytespider",
  "Amazonbot",
  "ImagesiftBot",
  "Diffbot",
  "Omgilibot",
  "cohere-ai",
  "YouBot",
  "Timpibot",
  "meta-externalagent",
];
const aiBotRe = new RegExp(AI_CRAWLERS.join("|"), "i");

// Static assets need no cookie, no verified-set refresh, no unread count and no renderer.
// `txt` is in here for /robots.txt and /sitemap.txt: both are constants, and routing them
// through the middleware made a plain string response depend on the database — during a
// database wobble even robots.txt hung, which is how a partial outage became a total one.
const assetRe = /\.(css|js|ico|png|svg|webmanifest|txt)$/;

// style.css and client.js carry no content hash in their path, so a long max-age would serve
// stale JS after a deploy. Version the URL instead: DENO_DEPLOYMENT_ID changes every deploy,
// so `?v=` is a new URL and the old one is never asked for again — which makes `immutable`
// safe. Unset locally, where we then version nothing and cache nothing, so edits show up.
let assetV = Deno.env.get("DENO_DEPLOYMENT_ID") ?? "";
export const setAssetV = (v: string) => (assetV = v); // tests only, like setSql
const assetUrl = (p: string) => (assetV ? `${p}?v=${assetV}` : p);

// The pages a shared cache may hold. Every other page is private by default: /password carries a token.
const publicPageRe = /^\/(c(\/\d+)?|u\/[^/]+|embed)?$/;

app.use("*", async (c, next) => {
  const url = new URL(c.req.url),
    ua = c.req.header("User-Agent") || "";
  if (assetRe.test(c.req.path)) {
    await next();
    // Only the versioned URL is immutable — a bare /client.js must stay revalidated, or a
    // client that guessed the path would pin this deploy's copy for a year.
    if (assetV && c.req.query("v") === assetV && c.res.ok)
      c.res.headers.set("cache-control", "public, max-age=31536000, immutable");
    return;
  }
  // NOTE: A post can hold ![a page of ding.bar] as an image, such as https://ding.bar/n?.png, and the reader's cookie goes
  // with it: it marked their inbox read. So no page answers a media element. Alternative: drop such URLs when a body
  // renders. It misses an image on another host that redirects here.
  if (/^(image|video|audio)$/.test(c.req.header("sec-fetch-dest") ?? "") && c.req.path !== "/img")
    return c.text("Forbidden", 403);
  // Training scrapers are refused everywhere, matching what robots.txt asks of them.
  if (aiBotRe.test(ua)) return c.text("Forbidden", 403);
  if (url.searchParams.getAll("tag").length > 3)
    throw new HTTPException(400, { message: "Too many tags. Use 3 or fewer." });
  // NOTE: ActiveFilters links each filter to the rest of the query, so its cost is the square of their count. Alternative:
  // show the first few pills. The page then hides a filter that still applies.
  const filters = ["org", "usr", "www", "mention"].reduce((n, k) => n + url.searchParams.getAll(k).length, 0);
  if (filters > 10) {
    throw new HTTPException(400, {
      message:
        `Too many filters in the URL. expected: at most 10 *orgs, @users, ~domains and mentions. received: ${filters}. fix: remove some.`,
    });
  }
  if (url.search && botRe.test(ua)) return c.text("Forbidden", 403);
  const n = await getSignedCookie(c, cookieSecret, "name");
  if (n) c.set("name", n);
  else if (n === false) deleteCookie(c, "name", { path: "/" }); // stale cookie (e.g. COOKIE_SECRET rotated) → clear it
  if (!host(c)) await refreshVerified(); // keep the verified-handle set warm for HTML renders
  let unread = 0;
  // /n/unread runs the same count itself, and /img returns image bytes with no nav.
  if (n && !host(c) && c.req.path !== "/n/unread" && c.req.path !== "/img") {
    const [u] = await notifUsr(n);
    if (u) {
      const [row] = await sql`
        select count(*)::int as c from com
        where ${notifWhere(n, u.orgs_r)} and created_at > ${u.seen}::text::timestamptz`;
      unread = row.c;
    }
  }
  const path = c.req.path;
  const cur = (p: string) => (path === p ? raw(' aria-current="page"') : "");
  c.setRenderer((content, props) =>
    c.html(html`
      <!DOCTYPE html>
      <html>
        <head>
          <title>${props?.title ? "ding | " + props.title : "ding"}</title>
          <meta charset="UTF-8" />
          <meta
            name="viewport"
            content="width=device-width, initial-scale=1.0"
          />

          <link rel="stylesheet" href="${assetUrl("/style.css")}" />
        </head>
        <body ${n ? raw(`data-unread="${unread}"`) : ""}>
          <header>
            <section>
              <a href="/" class="brand"><span>✦</span>ding</a>
              <nav aria-label="site">
                <a href="/u" ${cur("/u")}>${Check(n || null)}${n ? `@${n}` : "account"}</a>
                ${n
                  ? html`
                    <a href="/n" ${cur("/n")}>inbox${unread ? ` (${unread})` : ""}</a>
                  `
                  : ""}
                <a href="/c" ${cur("/c")}>search</a>
                <a href="/c/496">help</a>
              </nav>
            </section>
          </header>
          <main>${content}</main>
          ${n
            ? html`
              <dialog id="draw-dialog" class="draw-dialog">
                <div class="draw-toolbar">
                  <button type="button" data-tool="pen" aria-pressed="true">
                    pen
                  </button>
                  <button type="button" data-tool="eraser">eraser</button>
                  <button type="button" data-size="2">·</button>
                  <button type="button" data-size="4" aria-pressed="true">
                    •
                  </button>
                  <button type="button" data-size="8">●</button>
                  <button type="button" data-clear>clear</button>
                  <span class="grow"></span>
                  <button type="button" data-cancel>cancel</button>
                  <button type="button" data-insert>insert</button>
                </div>
                <canvas id="draw-canvas" width="480" height="320"></canvas>
              </dialog>
            `
            : ""}
          <script src="${assetUrl("/client.js")}" defer></script>
        </body>
      </html>
    `)
  );
  await next();
  if (!c.res.headers.get("content-type")?.startsWith("text/html")) return;
  // NOTE: Anonymous public pages stay 60 s at Cloudflare and 0 s in the browser. Alternative: a browser max-age. It
  // saves a request, but a reader who logs in or out still sees the old page.
  // Any `name` cookie counts as a login here, a forged one too: the Cache Rule on Cloudflare cannot check a signature.
  const anon = !/(^|;\s*)name=/.test(c.req.header("cookie") ?? "") && !c.req.header("authorization");
  const shared = anon && c.req.method === "GET" && c.res.status === 200 && publicPageRe.test(path);
  c.res.headers.set("cache-control", shared ? "public, max-age=0, s-maxage=60" : "private, no-cache");
  c.res.headers.append("vary", "Cookie, Authorization, Accept");
});

// Every route below reads its whole body into memory. The cap counts bytes as they stream, because a chunked body
// declares no content-length.
const capBody = (max: number): MiddlewareHandler => async (c, next) => {
  const { url, method, headers, body } = c.req.raw;
  // The fetch spec forbids these methods, so the new Request below would throw.
  if (/^(TRACE|TRACK|CONNECT)$/i.test(method)) {
    throw new HTTPException(405, {
      message: `expected a method such as GET or POST, received ${method}. fix: send GET.`,
    });
  }
  if (!body) return next();
  const tooBig = (received: string) =>
    new HTTPException(413, {
      message: `expected at most ${
        Math.floor(max / MB)
      } MB of body, received ${received}. fix: send a smaller file or body.`,
    });
  const declared = +(c.req.header("content-length") ?? 0);
  if (declared > max) throw tooBig(`${(declared / MB).toFixed(1)} MB`);
  // A client that goes away mid-upload (closed tab, dropped mobile connection, a proxy timing out) is a client-side
  // truncation, so name it and return 400, not a bare 500.
  const { bytes, whole } = await readCapped(body, max).catch((e) => {
    throw new HTTPException(400, {
      message:
        `upload did not finish — the connection dropped before the whole body arrived (${e.message}). nothing was saved; try again.`,
    });
  });
  if (!whole) throw tooBig("more");
  // Not new Request(c.req.raw, …): that reads its signal, and Deno then logs a deprecation notice.
  c.req.raw = new Request(url, { method, headers, body: bytes });
  await next();
};
// POST /i sets its own cap after it knows the user, so a stranger cannot make the server hold a whole upload.
app.use("*", (c, next) => c.req.path === "/i" ? next() : capBody(MB)(c, next));

// Built from an array and joined, because this file was a single string with "\\n" in it —
// which emits a LITERAL backslash-n, so every crawler saw one unparseable line and ding had
// no robots rules at all. Any edit here must keep real newlines; check with `curl | od -c`.
const ROBOTS = [
  // Filtered/search feeds are an infinite crawl space: every tag/sort/page combination is a
  // distinct URL over the same posts. The middleware already 403s these for known crawlers.
  "User-agent: *",
  "Disallow: /*?",
  "Crawl-delay: 10",
  "",
  // Training scrapers, refused outright. Search engines are deliberately NOT in this list —
  // blocking them would delist ding. Drop this block to opt back in.
  ...AI_CRAWLERS.flatMap((ua) => [`User-agent: ${ua}`, "Disallow: /", ""]),
  "Sitemap: https://ding.bar/sitemap.txt",
  "",
].join("\n");

app.get("/robots.txt", (c) => c.text(ROBOTS));
app.get("/sitemap.txt", (c) => c.text("https://ding.bar/"));

const errCopy: Record<number, string> = {
  400: "That request didn't look right. Check the form and try again.",
  401: "You need to log in to do that.",
  403: "You don't have access to that.",
  404: "That page doesn't exist.",
  429: "Too many requests. Try again in a minute.",
  500: "Something broke on our end. Try again in a moment, or email support@ding.bar.",
};

const noAuthMsg =
  "expected Basic Auth with a ding email or name and password, received none or credentials that match no user. Fix: send -a you@x.org:pw (httpie) or -u you@x.org:pw (curl).";

app.onError((err, c) => {
  const h = host(c), http = err instanceof HTTPException, status = http ? err.status : 500;
  if (status >= 500 && status !== 503) console.error(err); // a 503 is a full server refusing one more client
  if (http && h === "api") {
    c.status(status);
    const challenge = err.getResponse().headers.get("www-authenticate") ??
      (status === 401 ? 'Basic realm="ding"' : null);
    if (challenge) c.header("WWW-Authenticate", challenge);
    return c.json({ error: err.message || (status === 401 ? noAuthMsg : errCopy[status] || errCopy[500]) });
  }
  if (http && h) return err.getResponse();
  if (h === "api") return c.json({ error: errCopy[500] }, 500);
  if (h) return c.text(errCopy[500], 500);
  c.status(status);
  return c.render(
    <section>
      <p>{(http && err.message) || errCopy[status] || errCopy[500]}</p>
      <p>
        <a href={status === 401 ? "/u" : "/"}>{status === 401 ? "log in" : "home"}</a>
      </p>
    </section>,
    { title: `error ${status}` },
  );
});

// Feed-query fragments, shared by GET / and GET /c so the two feeds can't drift.
// Builders are FUNCTIONS (fragments must read the live `sql` — tests swap it via setSql).
// The feed ACL: post is visible if its orgs are within the viewer's readable orgs AND
// it's not a DM — unless the viewer is a recipient or the author.
// Both branches exist to keep the anonymous case indexable. gin's `<@` can't seek, so it
// scans the whole orgs index — plain `orgs = '{}'` is exact. And a disjunct can't satisfy
// com_feed_idx's predicate, so an anonymous viewer (me = "", which no usrs entry or
// created_by can ever equal) gets `usrs = '{}'` as a top-level conjunct instead of an OR.
const visibleTo = (rT: string[], me: string) =>
  sql`${rT.length ? sql`orgs <@ ${rT}::text[]` : sql`orgs = '{}'`} and ${
    me ? sql`(usrs = '{}' or ${me}::text = any(usrs) or created_by = ${me})` : sql`usrs = '{}'`
  }`;

type Frag = ReturnType<typeof visibleTo>;

// A notification is someone else's post, inside my readable orgs, that names me in its @user label, replies to
// something I wrote, or @-mentions me in its body. A DM counts only when its @user label names me, as in visibleTo: a DM
// to others that replies to my post or mentions me is not mine to read. A blank body is a deleted post, which does not
// notify. Shared by the nav badge, GET /n and GET /n/unread, so they cannot drift.
// Columns are unqualified, so the /n cross-join's subquery must expose ONLY last_seen_at —
// adding created_by/orgs/usrs/parent_cid to it would make this ambiguous at runtime.
// NOTE: Each of the three ways to notify is a condition that an index can seek, and the callers bind orgs_r and
// last_seen_at as values. Alternative: `= any(usrs)`, `in (select …)`, and subqueries for the two values. It is one
// query less for the badge, but the planner cannot see through them and reads most of com on every logged-in page.
const notifWhere = (me: string, rT: string[]) =>
  sql`body <> '' and created_by is distinct from ${me} and ${visibleTo(rT, me)}
      and (usrs @> array[${me}::text] or parent_cid = any(array(select cid from com where created_by = ${me}))
        or mentions @> array[lower(${me}::text)])`;

// What notifWhere's callers bind. last_seen_at is text, because a JS Date drops the microseconds, and a post read in the
// same millisecond would count as unread. Bind it as ::text::timestamptz: postgres.js sends a timestamptz through Date.
const notifUsr = (name: string) =>
  sql<{ orgs_r: string[]; seen: string }[]>`
    select orgs_r, last_seen_at::text as seen from usr where name = ${name}`;

// "top" sorts on the denormalized c_reactions hstore, which is already on the row, so ORDER BY
// never runs a subquery against `com` for each candidate. Same counter refresh_score ranks on.
// The expression must match com_top_idx in db.sql, or each request sorts every public post.
export const orderBy = (s: string) =>
  s === "new"
    ? sql`created_at desc`
    : s === "top"
    ? sql`reaction_total(c_reactions) desc, created_at desc`
    : sql`score desc`;

// Per-row aggregates (comment count / reaction tallies / the viewer's own reactions),
// repeated at every nesting level; `a` is the row alias at that level.
const aggComments = (a: string) =>
  sql`(select count(*)::int from com x where x.parent_cid = ${sql(a)}.cid and char_length(x.body) > 1)`;
const aggReactionCounts = (a: string) =>
  sql`(select coalesce(jsonb_object_agg(body, cnt), '{}') from (select body, count(*) as cnt from com where parent_cid = ${
    sql(a)
  }.cid and char_length(body) = 1 group by body) r)`;
const aggUserReactions = (a: string, me: string) =>
  sql`array(select body from com where parent_cid = ${sql(a)}.cid and char_length(body) = 1 and created_by = ${me})`;
const aggCols = (a: string, me: string) =>
  sql`${aggComments(a)} as comments,
      ${aggReactionCounts(a)} as reaction_counts,
      ${aggUserReactions(a, me)} as user_reactions`;
const aggPairs = (a: string, me: string) =>
  sql`'comments', ${aggComments(a)},
      'reaction_counts', ${aggReactionCounts(a)},
      'user_reactions', ${aggUserReactions(a, me)}`;

// True when the trust root signed an unexpired mark for the row's author.
// A scalar subquery, because Postgres can hash an exists() into a subplan that reads every org mark on each GET /.
const checkedCol = (a: string) =>
  DING_ORG_PK
    ? sql`coalesce((select true from dht m where m.kind='mark' and m.target = ${
      sql(a)
    }.author_id and m.pubkey = ${DING_ORG_PK} and m.val->'mark'->>'v' in ('email','payment','human') and (m.val->'mark'->>'exp')::bigint > extract(epoch from now()) limit 1), false)`
    : sql`false`;

// What a user is known for, ranked by upvotes received. Profiles are world-readable, so
// `visibleTo` can't gate this — hard-filter to public root posts instead.
const topTags = (who: string) =>
  sql<TagStat[]>`
    select t.tag, count(distinct t.cid)::int as posts,
           count(*) filter (where r.body = '▲')::int as ups
      from (select unnest(tags) as tag, cid from com
             where created_by = ${who} and parent_cid is null and body <> ''
               and orgs = '{}' and usrs = '{}' and tags <> '{}') t
      left join com r on r.parent_cid = t.cid and char_length(r.body) = 1
     group by t.tag order by ups desc, posts desc, t.tag limit 12`;

// Both feeds paginate by OFFSET, which postgres cannot skip — it walks and discards every
// row before the window, so ?p=99999999 is a request to scan the whole table. Bound the
// offset rather than the page number so the cap means the same thing at any ?limit=, and
// say so plainly instead of silently serving a different page than the one asked for.
// Pagination hides "next" at the cap, so a browser can never walk into this.
// On an object so tests can shrink it, like signupRate/dbIngestRate — proving the cap
// suppresses a "next" link otherwise needs 5000 seeded rows.
export const paging = { maxOffset: 5000 };
const pageParam = (raw: string | undefined, lim: number) => {
  // Garbage and negatives still coerce to page 0, matching ?limit= and the behaviour the
  // routes test pins. Only the cap throws: a page past it cannot be answered honestly, and
  // clamping would serve one page under a URL claiming another.
  const p = Math.max(0, Math.trunc(+(raw || 0)) || 0);
  if (p * lim > paging.maxOffset) {
    throw new HTTPException(400, {
      message: `page ${p} is past the last reachable page (${
        Math.floor(paging.maxOffset / lim)
      }). Narrow the feed with a #tag, @user or search rather than paging deeper.`,
    });
  }
  return p;
};

// The ONE definition of the /c feed read. GET /c parses a query string into this; the bot
// fleet calls it directly, skipping HTTP, routing, middleware and a bcrypt auth per request.
// Everything that gates visibility lives here (visibleTo at every nesting level), so a caller
// cannot opt out of the ACL by not going through the route.
type FeedQuery = {
  cid?: string | number | null;
  viewer?: string; // "" = anonymous; drives visibleTo and user_reactions
  orgsR?: string[];
  tags?: string[];
  orgs?: string[];
  usrs?: string[]; // AUTHORS, not dm recipients — matches ?usr= on /c, unlike ?usr= on /
  mentions?: string[];
  www?: string[];
  q?: string;
  repliesTo?: string;
  reactionsOnly?: boolean;
  commentsOnly?: boolean;
  sort?: string;
  limit?: number;
  offset?: number;
  shallow?: boolean; // no child_comments
};

// visibleTo hides every post of an org that the viewer cannot read, so an unreadable *org filter matches nothing. It is a
// plain `false` here and in home, because the planner expects matches and walks the whole feed index to find none.
const feedPosts = (o: FeedQuery) => {
  const me = o.viewer ?? "",
    rT = o.orgsR ?? [],
    tags = o.tags ?? [],
    orgs = o.orgs ?? [],
    usrs = o.usrs ?? [],
    mens = o.mentions ?? [],
    www = (o.www ?? []).map(normHost);
  // A reply, not a reaction. A blank row (a deleted comment, or an un-reacted reaction) stays as a marker while this
  // viewer can read a reply at most `depth` levels below it, through markers only. Inside the exists, the unqualified columns
  // of visibleTo are those of the innermost com.
  const shown = (a: string, depth: number): Frag =>
    depth === 0
      ? sql`char_length(${sql(a)}.body) > 1`
      : sql`(char_length(${sql(a)}.body) > 1 or (${sql(a)}.body = '' and exists (
      select 1 from com ${sql("r" + depth)} where ${sql("r" + depth)}.parent_cid = ${sql(a)}.cid
        and ${shown("r" + depth, depth - 1)} and ${visibleTo(rT, me)})))`;
  // The later null overwrites the flaggers of c.*: who flagged a post stays out of the JSON.
  return sql<Com[]>`
    select c.*, null as flaggers, ${checkedCol("c")} as checked,
      ${aggCols("c", me)}${
    o.shallow ? sql`` : sql`,
      array(select jsonb_build_object('body', ch.body, 'created_by', ch.created_by, 'cid', ch.cid, 'parent_cid', ch.parent_cid, 'created_at', ch.created_at, 'tags', ch.tags, 'orgs', ch.orgs, 'usrs', ch.usrs, 'c_flags', ch.c_flags, 'author_id', ch.author_id, 'checked', ${
      checkedCol("ch")
    },
        ${aggPairs("ch", me)},
        'child_comments', array(select jsonb_build_object('body', gc.body, 'created_by', gc.created_by, 'cid', gc.cid, 'parent_cid', gc.parent_cid, 'created_at', gc.created_at, 'tags', gc.tags, 'orgs', gc.orgs, 'usrs', gc.usrs, 'c_flags', gc.c_flags, 'author_id', gc.author_id, 'checked', ${
      checkedCol("gc")
    },
          ${aggPairs("gc", me)}
        ) from com gc where gc.parent_cid = ch.cid and ${shown("gc", 1)} and ${
      visibleTo(rT, me)
    } order by gc.created_at desc)
      ) from com ch where ch.parent_cid = c.cid and ${shown("ch", 2)} and ${
      visibleTo(rT, me)
    } order by ch.created_at desc) as child_comments`
  }
    from com c where ${
    o.cid
      ? sql`cid = ${o.cid}`
      : o.reactionsOnly || o.repliesTo || o.commentsOnly
      ? sql`parent_cid is not null`
      : sql`parent_cid is null and body <> ''`
  }
    ${usrs.length ? sql`and created_by = any(${usrs}::citext[])` : sql``}
    and tags @> ${tags}::text[] and ${visibleTo(rT, me)}
    ${!orgs.length ? sql`` : orgs.some((o) => rT.includes(o)) ? sql`and orgs && ${orgs}::text[]` : sql`and false`}
    ${
    mens.length ? sql`and (usrs && ${mens}::text[] or mentions && ${mens.map((m) => m.toLowerCase())}::text[])` : sql``
  }
    ${www.length ? sql`and domains && ${www}::text[]` : sql``}
    ${
    o.repliesTo ? sql`and body <> '' and parent_cid in (select cid from com where created_by = ${o.repliesTo})` : sql``
  }
    ${o.reactionsOnly ? sql`and char_length(body) = 1` : sql``}
    ${o.commentsOnly ? sql`and char_length(body) > 1` : sql``}
    ${o.q ? sql`and to_tsvector('english', body) @@ plainto_tsquery('english', ${o.q})` : sql``}
    order by ${orderBy(o.sort ?? "hot")}
    offset ${o.offset ?? 0} limit ${o.limit ?? 25}
  `;
};

// The viewer's own vote on a label plus its public ▲ count. The ▼ count is deliberately
// absent: a downvote is private, so it must have no read path off the voter's own pages.
const prefStat = (me: string, kind: string, val: string) =>
  sql<{ vote: number | null; ups: number }[]>`
    select (select vote from pref where uid = ${me} and kind = ${kind} and val = ${val}) as vote,
           (select count(*)::int from pref where kind = ${kind} and val = ${val} and vote = 1) as ups`;

// Haiku calls the ?submit= tagger may make per UTC day, for the site and for one user. The spend table counts them. An
// object so tests can shrink it.
// NOTE: One user gets a quarter of the site's calls. Alternative: rate-limit GET /?submit=. At 10 a minute, one account
// still uses up the site's calls in 20 minutes.
export const taggerCap = { perDay: 200, perUser: 50 };

// A share sheet hands over a bare host, so a value without a scheme gets https://.
// In "localhost:3000" a digit follows the colon: that is a port, not a scheme.
const shareUrl = (input: string) => {
  const raw = input.trim();
  const url = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(raw) ? raw : `https://${raw}`;
  if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) {
    throw new HTTPException(400, {
      message:
        `?submit= takes a web page address. expected: an http or https URL, such as https://example.org/post. received: ${
          JSON.stringify(raw)
        }. source: the ?submit= link. fix: share a web page, or put its address after ?submit=.`,
    });
  }
  return new URL(url).href;
};

// The personalized window. A page must never straddle it, so it is a multiple of the 25-row
// page size: pages inside it are a slice of the re-ranked window, pages past it are a slice
// of the global order, and the two meet exactly on a page boundary.
const PREF_WINDOW = 300;

// The stored spelling of each name that an account holds, by its lowercase form. com.usrs keeps that spelling, and the
// feed ACL and the inbox compare it by exact case.
const heldNames = async (names: string[]) =>
  new Map(
    names.length
      ? (await sql<{ name: string }[]>`select name::text as name from usr where name = any(${names}::citext[])`)
        .map((u) => [u.name.toLowerCase(), u.name])
      : [],
  );

// The frontpage. POST /c renders it too, with `draft`, when a browser posts with no #tag or @user, or with an @user that
// nobody holds (`unknown`): the text comes back in
// compose without passing through a URL, so it never lands in browser history or the request log.
const home = async (
  c: Context<{ Variables: { name: string } }>,
  draft?: { body: string; labels: string; unknown: string[] },
) => {
  const q = c.req.query(),
    p = pageParam(q.p, 25),
    // Normalized once, because orderBy treats any unknown sort as "hot" — reading q.sort
    // raw here would let `?sort=HOT` silently take a different branch than it orders by.
    s = q.sort === "new" || q.sort === "top" ? q.sort : "hot",
    name = c.get("name");
  // Both prefill compose, which only a logged-in page has, so an anonymous request logs in first and then comes back.
  // ?submit= also fetches a foreign page, which an anonymous request must never reach.
  if ((q.submit !== undefined || q.body !== undefined) && !name) {
    const { pathname, search } = new URL(c.req.url);
    return c.redirect(`/u?next=${encodeURIComponent(pathname + search)}`);
  }
  // Starts before the feed queries so the fetch overlaps them. It never rejects: a page that cannot be
  // read still prefills the bare link. The reason goes to the log only, because the page text would let a
  // user probe which hosts and ports answer.
  // A draft's first URL, if any, runs the same pipeline as ?submit=.
  const draftUrl = draft ? firstLink(draft.body) : null;
  let target: string | null = null;
  if (q.submit !== undefined) target = shareUrl(q.submit);
  else if (draftUrl && URL.canParse(draftUrl)) target = new URL(draftUrl).href;
  const sharing = target === null ? null : (async (url) => {
    const why = (e: unknown) => e instanceof Error ? e.message : String(e);
    let page;
    try {
      page = await fetchPage(url);
    } catch (e) {
      console.error(`share ${url}: ${why(e)}`);
      return { url, title: "", images: [] as string[], tags: [] as string[], failed: true };
    }
    const { title, images, document, base } = page;
    // Readability rewrites the document it reads, and only ?submit= pays its cost: a thumbnail needs no article.
    let inArticle: string[] = [], text = "";
    try {
      const article = new Readability(document as unknown as Document, { maxElemsToParse: 20_000 }).parse();
      text = article?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      if (article?.content) {
        inArticle = [...parseHTML(`<html><body>${article.content}</body></html>`).document.querySelectorAll("img")]
          .map((img) => img.getAttribute("src") ?? "");
      }
    } catch (e) {
      console.error(`share ${url}: article not read: ${why(e)}`);
    }
    // Haiku picks up to 3 tags, but only from the candidates: public tags humans use, the viewer's own recent public tags,
    // the tags humans put on public posts from the same ~domain, and the viewer's ▲'d tags, minus the ▼'d ones. A guess never picks a *org or an @user, because those change who can read the post.
    // Prompt injection in the page can at worst pick a wrong candidate, and the viewer sees it before publishing.
    let tags: string[] = [];
    try {
      const known = new Set(
        (await sql<{ tag: string }[]>`
          (select tag from stat_tag where human_posts >= 2 order by human_posts desc limit 150)
          union (select tg from com, unnest(tags) tg
                 where created_by = ${name} and parent_cid is null and orgs = '{}' and usrs = '{}'
                 group by tg order by max(created_at) desc limit 50)
          union (select tg from com, unnest(tags) tg
                 where domains @> ${[normHost(new URL(url).hostname)]}::text[] and parent_cid is null
                   and orgs = '{}' and usrs = '{}' and (created_by is null or created_by !~ '^bot_')
                 group by tg order by count(*) desc limit 30)
          union select val::text from pref where uid = ${name} and kind = 'tag' and vote = 1
          except select val::text from pref where uid = ${name} and kind = 'tag' and vote = -1
        `).map((r) => r.tag),
      );
      if (known.size) {
        const [{ n: mine }] = await sql<{ n: number }[]>`
          with old as (delete from spend where name like 'tagger:%' and day < (now() at time zone 'utc')::date)
          insert into spend (day, name, n) values ((now() at time zone 'utc')::date, ${`tagger:${name}`}, 1)
          on conflict (day, name) do update set n = spend.n + 1 returning n`;
        if (mine > taggerCap.perUser) {
          throw new Error(
            `daily share of ${taggerCap.perUser} Haiku calls per user reached. expected: at most ${taggerCap.perUser} calls by one user this UTC day. received: call ${mine} by @${name}. source: the spend row for today and 'tagger:${name}'. fix: find out what repeats GET /?submit= for @${name}, or raise taggerCap.perUser in server.tsx.`,
          );
        }
        const [{ n }] = await sql<{ n: number }[]>`
          insert into spend (day, name, n) values ((now() at time zone 'utc')::date, 'tagger', 1)
          on conflict (day, name) do update set n = spend.n + 1 returning n`;
        if (n > taggerCap.perDay) {
          throw new Error(
            `daily cap of ${taggerCap.perDay} Haiku calls reached. expected: at most ${taggerCap.perDay} calls this UTC day. received: call ${n}. source: the spend row for today and 'tagger'. fix: find the client that repeats GET /?submit=, or raise taggerCap.perDay in server.tsx.`,
          );
        }
        const answer = await claude(
          `title: ${title}\nsite: ${new URL(base).hostname}\ntext: ${text.slice(0, 1500)}\n\ntags: ${
            [...known].join(" ")
          }`,
          {
            system:
              "You tag links on a small social site. Pick 1 to 3 tags from the list that fit the page. Answer with the tags separated by spaces, nothing else.",
            maxTokens: 30,
            temperature: 0,
            timeoutMs: 3000,
          },
        );
        const words = answer.split(/[\s,]+/).map((w) => w.replace(/^#/, "").toLowerCase()).filter(Boolean);
        const unknown = words.filter((w) => !known.has(w));
        if (unknown.length) {
          console.error(
            `share ${url}: tagger answered ${
              JSON.stringify(unknown.join(" "))
            }, which is not a candidate tag. dropped.`,
          );
        }
        tags = [...new Set(words.filter((w) => known.has(w)))].slice(0, 3);
      }
    } catch (e) {
      console.error(`share ${url}: tags not suggested: ${why(e)}`);
    }
    // formatBody shows only URLs with an image extension as images, so any other URL would post as a bare link.
    return {
      url,
      title,
      images: pageImages([...images, ...inArticle], base).filter(isImageUrl).slice(0, 8),
      tags,
      failed: false,
    };
  })(target);
  const [viewer] = name ? await sql`select orgs_r, orgs_w from usr where name = ${name}` : [{ orgs_r: [], orgs_w: [] }];
  const rT = viewer?.orgs_r || [],
    wT = viewer?.orgs_w || [];
  const tags = c.req.queries("tag") || [],
    orgs = (c.req.queries("org") || []).map((o) => storedOrg(rT, o) ?? o),
    asked = c.req.queries("usr") || [],
    held = await heldNames(asked),
    usrs = asked.map((u) => held.get(u.toLowerCase()) ?? u),
    www = (c.req.queries("www") || []).map(normHost);

  const me = name || "";
  // One definition of "what this feed selects", shared by the global and personalized
  // branches below so the two can't drift.
  const feedWhere = sql`parent_cid is null and char_length(c.body) > 0 and ${visibleTo(rT, me)}
    ${tags.length ? sql`and tags @> ${tags}::text[]` : sql``}
    ${!orgs.length ? sql`` : orgs.every((o) => rT.includes(o)) ? sql`and orgs @> ${orgs}::text[]` : sql`and false`}
    ${usrs.length ? sql`and usrs @> ${usrs}::text[]` : sql``}
    ${www.length ? sql`and domains && ${www}::text[]` : sql``}`;
  // Only rendered inside the logged-in compose form, so anonymous hits must not pay for it.
  const [presets, items] = await Promise.all([
    !name ? [] : sql<{ tag: string }[]>`
    with
    own as (
      select unnest(tags) as t, '#' as p, max(created_at) as recency
        from com where created_by = ${me} and parent_cid is null group by 1
      union all
      select unnest(usrs), '@', max(created_at)
        from com where created_by = ${me} and parent_cid is null group by 1
    ),
    affinity as (
      select unnest(p.tags) as t, '#' as p, max(r.created_at) as recency
        from com r join com p on p.cid = r.parent_cid
        where r.created_by = ${me} and r.body = '▲' and p.parent_cid is null
        group by 1
    ),
    -- An explicit ▲ on the tag itself, which outranks both implicit signals: own infers
    -- interest from having posted, affinity from having upvoted a post that carried the
    -- tag, but this is the user naming the tag. It gets its own priority tier so it wins
    -- the scarce top_mine slots rather than tying with everything you ever posted.
    picked as (
      select val::text as t, '#' as p, created_at as recency
        from pref where uid = ${me} and kind = 'tag' and vote = 1
    ),
    -- A ▼ is "less of this", so a muted tag must not come back as a chip through any of the
    -- other three paths, nor through discovery.
    muted as (select val::text as t from pref where uid = ${me} and kind = 'tag' and vote = -1),
    mine as (
      select distinct on (tag) tag, pri, recency from (
        select '*' || unnest(${wT}::text[]) as tag, 1 as pri, now() as recency
        union all select p || t, 2, recency from picked
        union all select p || t, 3, recency from own
        union all select p || t, 3, recency from affinity
      ) m
      where not exists (select 1 from muted x where m.tag = '#' || x.t)
      order by tag, pri, recency desc
    ),
    top_mine as (select tag, pri, recency from mine order by pri, recency desc limit 12),
    disco as (
      select '#' || tag as tag,
        row_number() over (
          order by -ln(greatest(random(), 1e-9)) / greatest(ups_received::float / ln(posts_count + 2), 0.05)
        ) as rnd
      from stat_tag
      where posts_count >= 3
        and not exists (select 1 from top_mine m where m.tag = '#' || stat_tag.tag)
        and not exists (select 1 from muted x where x.t = stat_tag.tag)
      order by rnd limit 8
    )
    select tag from (
      select tag, 0 as ord, pri, recency, 0::bigint as rnd from top_mine
      union all select tag, 1, 0, now(), rnd from disco
    ) t order by ord, pri, recency desc, rnd
  `,
    !me || s !== "hot" || (p + 1) * 25 > PREF_WINDOW
      // Anonymous, an explicit chronological/most-voted sort, or a page past the window:
      // one global ranking. Keeps com_feed_idx driving the anonymous case exactly as before.
      ? sql<Com[]>`
        select c.*, ${checkedCol("c")} as checked, ${aggCols("c", me)}
        from com c where ${feedWhere}
        order by ${orderBy(s)}
        offset ${p * 25} limit 25
      `
      // Personalized "hot": take a FIXED window of the global ranking, then re-sort it by
      // the viewer's label prefs. `cand` still orders on bare score, so the same index
      // drives it and only the window is re-sorted.
      //
      // The window must not depend on `p`. A growing window is not a stable ordered list:
      // a row that first enters at page p sorts to the top of that page's window, into a
      // slot page p-1 already emitted — so it appears on no page at all, and the row it
      // displaced appears on two. `cid desc` breaks score ties for the same reason: without
      // it, window membership at the boundary varies between requests.
      //
      // Weights mirror refresh_score's asymmetry — a ▼ weighs ~3x a ▲ — and `&&`/`= any`
      // against a null array is null, so a viewer with no prefs (or none of one kind)
      // scores exactly as the global ranking does. The viewer's usr.pref_weight (0-2, the /u
      // slider) multiplies the whole boost: 0 is the global order, 2 doubles every term.
      : sql<Com[]>`
        with mine as (
          select array_agg(val::text)   filter (where kind = 'tag' and vote =  1) as up_tag,
                 array_agg(val::text)   filter (where kind = 'tag' and vote = -1) as dn_tag,
                 array_agg(val::citext) filter (where kind = 'usr' and vote =  1) as up_usr,
                 array_agg(val::citext) filter (where kind = 'usr' and vote = -1) as dn_usr,
                 array_agg(val::text)   filter (where kind = 'www' and vote =  1) as up_www,
                 array_agg(val::text)   filter (where kind = 'www' and vote = -1) as dn_www,
                 coalesce((select pref_weight from usr where name = ${me}), 1) as w
            from pref where uid = ${me}
        ),
        cand as (
          select cid, score, tags, domains, created_by from com c where ${feedWhere}
          order by score desc, cid desc limit ${PREF_WINDOW}
        ),
        pick as (
          select cand.cid, cand.score + m.w * (
              interval '8 hours'  * (case when cand.tags       && m.up_tag        then 1 else 0 end)
            - interval '24 hours' * (case when cand.tags       && m.dn_tag        then 1 else 0 end)
            + interval '12 hours' * (case when cand.created_by = any(m.up_usr)    then 1 else 0 end)
            - interval '36 hours' * (case when cand.created_by = any(m.dn_usr)    then 1 else 0 end)
            + interval '4 hours'  * (case when cand.domains    && m.up_www        then 1 else 0 end)
            - interval '12 hours' * (case when cand.domains    && m.dn_www        then 1 else 0 end)) as pscore
          from cand cross join mine m
          order by pscore desc, cand.cid desc offset ${p * 25} limit 25
        )
        -- aggCols is three correlated subqueries per row, so it must sit above the window:
        -- selecting it inside pick would run them for every candidate, not the 25 returned.
        select c.*, ${checkedCol("c")} as checked, ${aggCols("c", me)} from com c join pick on pick.cid = c.cid
        order by pick.pscore desc, c.cid desc
      `,
  ]);

  const share = await sharing;
  const cur = new URL(c.req.url).searchParams,
    meta = buildFilterTitle(cur);
  return c.render(
    <>
      <section>
        {name && (
          <form method="post" action="/c" class="upload-form">
            <textarea
              aria-label="post"
              required
              name="body"
              rows={10}
              minlength={1}
              maxlength={4096}
            >
              {draft?.body ??
                (share ? (share.title ? `${share.title}\n${share.url}` : share.url) : cur.get("body") ?? "")}
            </textarea>
            {draft && (
              <p class="note-sm">
                {draft.unknown.length
                  ? `no account is named ${
                    draft.unknown.map((u) => `@${u}`).join(" or ")
                  }. correct the labels, then publish.`
                  : "a post needs at least one #tag or @user (an *org post needs a #tag too). check the labels, then publish."}
              </p>
            )}
            {share?.failed && !draft && (
              <p class="note-sm">
                could not read the page. expected: a public web page that answers with HTML within 3 seconds. fix: type
                the title by hand. The link is filled in.
              </p>
            )}
            {share && share.images.length > 0 && (
              <div class="share-images">
                {share.images.map((u) => (
                  <button key={u} type="button" class="share-image" data-url={u} title="add this image to the post">
                    <img src={`/img?url=${encodeURIComponent(u)}`} alt="" loading="lazy" />
                  </button>
                ))}
              </div>
            )}
            <div class="post-form__row">
              <input
                type="text"
                name="tags"
                aria-label="labels"
                value={[
                  ...new Set([
                    ...decodeLabels(cur).split(" "),
                    ...(draft?.labels.split(/\s+/) ?? []),
                    ...(share?.tags ?? []).map((t) => `#${t}`),
                  ]),
                ].filter(Boolean).join(" ")}
              />
              <ComposeTools />
              <button type="submit">publish</button>
            </div>
            {presets.length > 0 && (
              <div class="tag-presets">
                {presets.map((t: { tag: string }) => (
                  <a
                    key={t.tag}
                    href={buildAdditiveLink(cur, PFX[t.tag[0]], t.tag.slice(1))}
                    class="tag-preset"
                  >
                    {t.tag}
                  </a>
                ))}
              </div>
            )}
            <ActiveFilters params={cur} basePath="/" />
          </form>
        )}
      </section>
      <section>
        {!items.length
          ? <p class="empty">no posts yet.</p>
          : <div class="posts">{items.map((i) => Post(i, name, cur))}</div>}
      </section>
      <Pagination base="/" cur={cur} p={p} more={items.length === 25 && (p + 1) * 25 <= paging.maxOffset} />
    </>,
    { title: meta || undefined },
  );
};
app.get("/", (c) => home(c));

app.post("/login", async (c) => {
  const { email, password } = await form(c, "email", "password");
  const u = await checkPassword(c, sql`email=${email}`, password);
  if (!u) {
    return c.redirect(
      `/signup?error=email_not_found&email=${encodeURIComponent(email)}`,
    );
  }
  const next = c.req.query("next");
  const nextQs = next ? `&next=${encodeURIComponent(next)}` : "";
  if (!u.ok) {
    return c.redirect(
      `/u?error=bad_login&email=${encodeURIComponent(email)}${nextQs}`,
    );
  }
  await setSignedCookie(c, "name", u.name, cookieSecret, cookieOpts);
  return c.redirect(next && isLocalPath(next) ? next : "/u");
});

app.post("/logout", (c) => (deleteCookie(c, "name"), ok(c)));

app.get("/forgot", (c) =>
  c.render(
    <section>
      {c.req.query("error") === "send_failed" && (
        <p class="error">
          we couldn't send the reset email right now. try again, or email support@ding.bar.
        </p>
      )}
      {c.req.query("sent") !== undefined
        ? (
          <>
            <p>
              Check your email for a link to set your password. (Wait 5m if it hasn't arrived.)
            </p>
            <a href="/u">back</a>
          </>
        )
        : (
          <form method="post" action="/forgot">
            <label>
              email <input required name="email" type="email" />
            </label>
            <button type="submit">send</button>
          </form>
        )}
    </section>,
    { title: "forgot" },
  ));
app.post("/forgot", async (c) => {
  signupThrottle(c);
  const { email } = await form(c, "email"),
    [u] = await sql`select email from usr where email = ${email}`;
  if (u) {
    try {
      await sendVerify(u.email);
    } catch (err) {
      logEmailFailure("/forgot", u.email, err);
      return c.redirect("/forgot?error=send_failed");
    }
  }
  return c.redirect("/forgot?sent=1");
});

app.get("/password", async (c) => {
  const email = c.req.query("email"),
    token = c.req.query("token");
  if (!email || !token || !(await validateEmailToken(token, email))) {
    return c.render(
      <section>
        <p>This verification link is invalid or expired.</p>
        <p>
          <a href="/forgot">Request a new one</a>
        </p>
      </section>,
      { title: "expired link" },
    );
  }
  const [placeholder] = await sql`
    select 1 from usr where email = ${email} and password is null and invited_by <> name`;
  return c.render(
    <section>
      <form method="post" action="/password">
        <input name="token" value={token} type="hidden" />
        <label>
          email <input name="email" value={email} readonly />
        </label>
        {placeholder && (
          <label>
            username{" "}
            <input name="name" pattern={NAME_PATTERN} title="4 to 32 letters, digits or underscores" required />
          </label>
        )}
        <label>
          new password <input name="password" type="password" required />
        </label>
        <button type="submit">set</button>
      </form>
    </section>,
    { title: "password" },
  );
});
app.post("/password", async (c) => {
  const { email, token, password, name } = await form(c, "email", "token", "password");
  if (!password) {
    throw new HTTPException(400, {
      message: "expected a password of at least 1 character, received none. fix: type a new password.",
    });
  }
  if (!(await validateEmailToken(token, email))) {
    throw new HTTPException(400, {
      message: "Verification link is invalid or expired. Request a new one.",
    });
  }
  // REVIEW: A reset token works once: POST /password claims it in used_nonce, which the drain GC already expires.
  // Alternative: fold the password hash into the HMAC. That also kills older unused links, but costs a usr read
  // inside every token check and still lets one link work twice before the password changes.
  const exp = parseInt(token.split(":")[0]) + EMAIL_TOKEN_MAX_AGE_MS / 1000;
  const u = await sql.begin(async (sql) => {
    const [claimed] = await sql`insert into used_nonce (nonce, exp) values (${`pw:${token}`}, ${exp})
      on conflict do nothing returning nonce`;
    if (!claimed) {
      throw new HTTPException(400, {
        message: "expected an unused reset link, received one already used. fix: request a new one from /forgot.",
      });
    }
    const [held] = await sql<{ name: string; placeholder: boolean }[]>`
      select name, password is null and invited_by <> name as placeholder from usr where email = ${email} for update`;
    if (!held) {
      throw new HTTPException(404, {
        message:
          "expected an account for this reset link, received none: an unverified signup is removed after 7 days. fix: sign up again at /signup.",
      });
    }
    if (held.placeholder && !NAME_RE.test(name ?? "")) {
      throw new HTTPException(400, {
        message: `expected a username of 4 to 32 letters, digits or underscores, received ${
          JSON.stringify(name ?? null)
        }. source: the /password form. fix: open the link again and choose a username.`,
      });
    }
    // NOTE: An invite makes the account under a random name, and its owner picks the real one here, once. Alternative: ask
    // the inviter for it. That names a person who did not choose it. Without a password nobody has logged in, so only
    // other people's rows can hold the random name: com.usrs, com.mentions, and pref.val. A foreign key refuses the rename
    // of an account that wrote, invited, voted, or owns an org.
    const [u] = await sql<{ name: string }[]>`
      update usr set name = ${held.placeholder ? name! : held.name}, password = crypt(${password}, gen_salt('bf', 8)),
        email_verified_at = coalesce(email_verified_at, now())
      where name = ${held.name} returning name`.catch((e) => {
      if (!(e instanceof pg.PostgresError && e.code === "23505")) throw e;
      throw new HTTPException(400, {
        message:
          `expected a free username, received @${name}, which is already taken. fix: open the link again and choose another.`,
      });
    });
    if (held.placeholder) {
      await sql`update com set usrs = array_replace(usrs, ${held.name}, ${u.name}) where usrs @> ${[
        held.name,
      ]}::text[]`;
      await sql`update com set mentions = array_replace(mentions, lower(${held.name}), lower(${u.name}))
        where mentions @> array[lower(${held.name})]`;
      // A voter can hold a pref on the new name from before it had an account. The vote on the invited person wins.
      await sql`delete from pref p where kind = 'usr' and val = ${u.name}
        and exists (select 1 from pref where uid = p.uid and kind = 'usr' and val = ${held.name})`;
      await sql`update pref set val = ${u.name} where kind = 'usr' and val = ${held.name}`;
    }
    return u;
  });
  await setSignedCookie(c, "name", u.name, cookieSecret, cookieOpts);
  return ok(c);
});

app.post("/invite", authed, async (c) => {
  const e = (await form(c, "email")).email,
    n = Math.random().toString(36).slice(2),
    me = c.get("name")!;
  const why = await badSignupEmail(e);
  if (why) throw new HTTPException(400, { message: `cannot invite ${JSON.stringify(e)}: ${why}` });
  // The lock serializes one inviter's requests, so concurrent POSTs cannot all pass the count and exceed the cap.
  const [u] = await sql.begin(async (sql) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`invite:${me}`}))`;
    // exclude the self-row (root users have invited_by = name) — it isn't an invite
    const [{ count }] = await sql`select count(*)::int as count from usr where invited_by = ${me} and name != ${me}`;
    if (count >= 4)
      throw new HTTPException(429, { message: "You've used all 4 invites. Email support@ding.bar for more." });
    return await sql`insert into usr (name, email, bio, invited_by) values (${n}, ${e}, '...', ${me})
      on conflict do nothing returning email`;
  });
  if (!u) {
    if (host(c) !== "api") return c.redirect("/u?error=already_invited");
    throw new HTTPException(409, {
      message: `cannot invite ${
        JSON.stringify(e)
      }: expected an email with no account, received one that already has an account or a pending invite. fix: invite another address.`,
    });
  }
  try {
    await sendVerify(u.email);
  } catch (err) {
    logEmailFailure("/invite", u.email, err);
    throw new HTTPException(502, {
      message: "Invite created, but the email failed to send. fix: enter that email at /forgot.",
    });
  }
  return ok(c);
});

app.get("/signup", (c) => {
  const err = c.req.query("error"),
    prefillEmail = c.req.query("email") ?? "";
  const messages: Record<
    string,
    HtmlEscapedString | Promise<HtmlEscapedString>
  > = {
    name_taken: <p>That username is already taken. Pick another.</p>,
    already_verified: (
      <p>
        That email is already registered. <a href="/forgot">Forgot your password?</a>
      </p>
    ),
    email_failed: (
      <p>
        Account created, but the verification email failed to send. <a href="/forgot">Send it again</a>{" "}
        in a moment, or contact support.
      </p>
    ),
    conflict: (
      <p>
        Username or email already taken. If the email is yours, <a href="/forgot">get a link to set your password</a>.
      </p>
    ),
    email_not_found: <p>No account with that email — sign up below.</p>,
    bad_email: <p>please sign up with a different email address.</p>,
    bad_name: <p>Username must be 4 to 32 letters, digits or underscores.</p>,
  };
  return c.render(
    <section>
      <h2>sign up</h2>
      {c.req.query("ok") !== undefined && <p>Check your email for a verification link.</p>}
      {err && messages[err]}
      <form method="post">
        <label>
          username
          <input
            type="text"
            name="name"
            pattern={NAME_PATTERN}
            required
          />
        </label>
        <label>
          email
          <input type="email" name="email" value={prefillEmail} required />
        </label>
        <input type="text" name="url" tabindex={-1} autocomplete="off" class="hp" aria-hidden="true" />
        <button type="submit">create account</button>
      </form>
    </section>,
    { title: "signup" },
  );
});

app.post("/signup", async (c) => {
  const formData = await form(c, "email", "name");
  const email = formData.email,
    name = formData.name;
  const qs = `&email=${encodeURIComponent(email)}`;

  // Honeypot: real users never see/fill the hidden `url` field. Bots do — pretend success so
  // they can't learn the trap, but create nothing and send nothing.
  if (formData.url) return c.redirect("/signup?ok");
  signupThrottle(c);
  if (!NAME_RE.test(name)) return c.redirect(`/signup?error=bad_name${qs}`);
  if (await badSignupEmail(email)) return c.redirect(`/signup?error=bad_email${qs}`);

  // An unverified account keeps its name and gets the mail again, so its owner is not stuck.
  const [held] = await sql`select email_verified_at from usr where email = ${email}`;
  if (held?.email_verified_at) return c.redirect(`/signup?error=already_verified${qs}`);
  if (!held) {
    if ((await sql`select 1 from usr where name = ${name}`).length)
      return c.redirect(`/signup?error=name_taken${qs}`);
    const usr = { name, email, bio: `hello, my name is @${name}`, password: null, invited_by: name };
    const made = await sql`insert into usr ${sql(usr)} on conflict do nothing returning 1`;
    if (!made.length) return c.redirect(`/signup?error=conflict${qs}`); // race: someone grabbed it between checks
  }
  try {
    await sendVerify(email);
  } catch (err) {
    logEmailFailure("/signup", email, err);
    return c.redirect(`/signup?error=email_failed${qs}`);
  }
  return c.redirect("/signup?ok");
});

// Error copy for GET /u, shared by the logged-out login form and the account hub.
const uErrMsg: Record<string, BodyNode> = {
  bad_login: (
    <>
      wrong email or password — try again or <a href="/forgot">reset your password</a>.
    </>
  ),
  already_invited: "that email already has an account or a pending invite.",
};

app.get("/u", async (c) => {
  const name = await viewer(c);
  const next = c.req.query("next") ?? "";

  if (!name) {
    const action = next ? `/login?next=${encodeURIComponent(next)}` : "/login";
    const err = c.req.query("error");
    const prefillEmail = c.req.query("email") ?? "";
    return c.render(
      <section>
        <h2>login</h2>
        {err && uErrMsg[err] && <p class="error">{uErrMsg[err]}</p>}
        <form method="post" action={action}>
          <label>
            email <input type="email" name="email" value={prefillEmail} required />
          </label>
          <label>
            password <input type="password" name="password" required />
          </label>
          <button type="submit">login</button>
        </form>
        <p class="login-links">
          <a href="/forgot">forgot password?</a>
          {" • "}
          <a href="/signup">sign up</a>
        </p>
      </section>,
      { title: "login" },
    );
  }

  // THREE queries, not six: the pool is `max: 3` per isolate, so a wider Promise.all doesn't
  // fan out — it queues into a second round trip. The invite list rides along with the usr
  // row (same table), and the three pref reads collapse into one pass over the same rows.
  const [[usr], tags, prefRows] = await Promise.all([
    sql`
      select u.name, u.bio, u.pref_weight, u.invited_by, u.orgs_r, u.orgs_w, u.pubkey,
             (u.seckey_enc is not null) as custodial,
             coalesce((
               select json_agg(json_build_object('name', i.name, 'verified', i.email_verified_at is not null)
                               order by i.created_at desc)
                 from usr i where i.invited_by = u.name and i.name <> u.name
             ), '[]'::json) as invited
      from usr u where u.name = ${name}
    `,
    topTags(name),
    // Your prefs (the only page where a ▼ of yours is visible), each flagged mutual, plus the
    // two counts. `counts left join mine on true` always yields a row, so the counts survive
    // a user with no prefs of their own but followers of their own.
    sql<
      { followers: number; following: number; kind: string | null; val: string | null; vote: number; mutual: boolean }[]
    >`
      with mine as (select kind, val, vote, created_at from pref where uid = ${name}),
      counts as (
        select (select count(*)::int from pref where kind = 'usr' and val = ${name} and vote = 1) as followers,
               (select count(*)::int from pref where uid = ${name} and kind = 'usr' and vote = 1) as following
      )
      select c.followers, c.following, m.kind, m.val::text, m.vote,
             coalesce(m.kind = 'usr' and m.vote = 1 and exists(
               select 1 from pref q
                where q.uid = m.val and q.val = ${name} and q.kind = 'usr' and q.vote = 1), false) as mutual
        from counts c left join mine m on true
       order by m.vote desc nulls last, m.kind, m.val`,
  ]);
  if (!usr) return notFound();
  const invited = usr.invited as { name: string; verified: boolean }[];
  // The left join emits one all-null pref row when you have none; drop it and the rest are whole.
  const prefs = prefRows.filter((r) => r.kind) as { kind: string; val: string; vote: number; mutual: boolean }[];
  const mutuals = prefs.filter((r) => r.mutual).map((r) => ({ name: r.val }));
  const follow: Follow = {
    vote: null,
    follows_me: false,
    followers: prefRows[0].followers,
    following: prefRows[0].following,
  };
  const accountErr = uErrMsg[c.req.query("error") ?? ""];
  return c.render(
    <>
      {accountErr && (
        <section>
          <p class="error">{accountErr}</p>
        </section>
      )}
      <section>{User(usr as Usr, name, tags, follow)}</section>
      <section>
        <h2>bio</h2>
        <form method="post" action="/u">
          <textarea name="bio" rows={6} aria-label="bio">
            {usr.bio}
          </textarea>
          <label>
            personalization
            <input type="range" name="pref_weight" min="0" max="2" step="0.25" value={usr.pref_weight} />
          </label>
          <p class="note-sm">0 = everyone's feed, 2 = strongly yours.</p>
          <button type="submit">save</button>
        </form>
      </section>
      <section>
        <h2>people</h2>
        {mutuals.length === 0
          ? <p class="note-sm">no mutuals yet — upvote someone from their profile to follow them.</p>
          : (
            <div class="user-links">
              {mutuals.map((m) => <a key={m.name} href={`/u/${m.name}`}>{Check(m.name)}@{m.name}</a>)}
            </div>
          )}
      </section>
      <section>
        <h2>interests</h2>
        {prefs.length === 0
          ? <p class="note-sm">no prefs yet — upvote a #tag, @user or ~domain to weight your frontpage.</p>
          : (
            <div class="tag-presets">
              {prefs.map((x) => {
                const label = SYM[x.kind] + x.val;
                return (
                  <form key={label} method="post" action="/p">
                    <input type="hidden" name="label" value={label} />
                    <input type="hidden" name="vote" value={String(x.vote)} />
                    <button
                      type="submit"
                      class="tag-preset"
                      aria-label={`remove ${x.vote === 1 ? "▲" : "▼"} ${label}`}
                    >
                      {x.vote === 1 ? "▲" : "▼"} {label} x
                    </button>
                  </form>
                );
              })}
            </div>
          )}
      </section>
      <section>
        <h2>orgs</h2>
        {usr.orgs_r.length === 0 ? <p class="note-sm">no orgs yet.</p> : (
          <div class="user-links">
            {usr.orgs_r.map((o: string) => (
              <a key={o} href={`/o/${o}`}>*{o}{usr.orgs_w.includes(o) ? "" : " (read-only)"}</a>
            ))}
          </div>
        )}
        <p class="note-sm">
          <a href="/o/new">+ new org ($1/member/mo)</a>
        </p>
      </section>
      <section>
        <h2>invites</h2>
        {invited.length >= 4
          ? <p class="note-sm">all 4 invites used — email support@ding.bar for more.</p>
          : (
            <form method="post" action="/invite" class="form-inline">
              <input
                type="email"
                name="email"
                placeholder="friend@example.com"
                aria-label="invite email"
                required
                class="grow"
              />
              <button type="submit">invite</button>
            </form>
          )}
        <p class="note-sm">{invited.length} of 4 used</p>
        {invited.length > 0 && (
          <div class="user-links">
            {invited.map((i) => <a key={i.name} href={`/u/${i.name}`}>@{i.name}{i.verified ? "" : " (pending)"}</a>)}
          </div>
        )}
      </section>
      <section>
        <h2>account</h2>
        <div class="account-actions">
          <form method="post" action="/logout">
            <button type="submit" class="btn-sm">logout</button>
          </form>
          {usr.custodial ? <a href="/key">download key (ding-key.json)</a> : (
            <span class="note-sm">
              {usr.pubkey
                ? (
                  <>
                    self-custody key · <code title={usr.pubkey}>{usr.pubkey.slice(0, 8)}…</code>
                  </>
                )
                : "no key yet: your first public post makes one"}
            </span>
          )}
        </div>
        {usr.custodial && (
          <details class="danger">
            <summary>switch to self-custody…</summary>
            <p class="note-sm">
              deletes the server's copy of your key. irreversible — download your key first or it's gone. save it as
              ~/.ding/key.json for the ding CLI. after this the web cannot publish your public posts, or your public
              replies and flags on signed posts. the CLI makes new public posts and flags, and cannot reply.
            </p>
            <form method="post" action="/key/delete">
              <button type="submit">delete server copy</button>
            </form>
          </details>
        )}
      </section>
    </>,
    { title: "your account" },
  );
});

app.post("/u", authed, async (c) => {
  // A field that is absent keeps its stored value: forms loaded before the slider existed and API callers send only a bio.
  const data: Record<string, string | undefined> = await form(c);
  // Digits only: Number() alone would also accept "0x1", "1e0" and " 1 ".
  const w = data.pref_weight === undefined
    ? null
    : /^\d(\.\d+)?$/.test(data.pref_weight)
    ? Number(data.pref_weight)
    : NaN;
  if (w !== null && !(w >= 0 && w <= 2)) {
    throw new HTTPException(400, {
      message: `Expected a number from 0 to 2 in pref_weight, received ${
        JSON.stringify(data.pref_weight)
      }. Source: the /u form. Fix: move the slider on /u and save again.`,
    });
  }
  // Code points, as db.sql's length(bio) counts them.
  const bioLen = data.bio === undefined ? null : [...data.bio].length;
  if (bioLen !== null && !(bioLen >= 1 && bioLen <= 4096)) {
    throw new HTTPException(400, {
      message:
        `Expected a bio of 1 to 4096 characters, received ${bioLen}. Source: the /u form. Fix: write 1 to 4096 characters and save again.`,
    });
  }
  await sql`update usr set bio = coalesce(${
    data.bio ?? null
  }::text, bio), pref_weight = coalesce(${w}::real, pref_weight)
    where name = ${c.get("name")!}`;
  return ok(c);
});

app.get("/n", authed, async (c) => {
  const name = c.get("name");
  const [usr] = await notifUsr(name);
  // Sequential on purpose: this query reads last_seen_at to mark rows unread, so the
  // "mark read" update must land after it.
  const items = await sql<Com[]>`
  select c.*, null as flaggers, ${checkedCol("c")} as checked, ${aggCols("c", name)},
    (c.created_at > u.last_seen_at) as unread,
    -- A reply to my post is a reply even inside a DM, where usrs now names me too.
    case when c.parent_cid in (select cid from com where created_by = ${name}) then 'reply'
      when ${name}::text = any(c.usrs) or c.mentions @> array[lower(${name}::text)] then 'mention'
      else 'reply' end as kind
  from com c
  cross join (select last_seen_at from usr where name = ${name}) u
  where ${notifWhere(name, usr?.orgs_r ?? [])}
  -- NOTE: The added interval keeps the planner off com_created_at_idx, so the cost is one sort of this user's
  -- notifications. Alternative: plain created_at. With under 100 notifications it walks all of com.
  order by c.created_at + interval '0' desc
  limit 100
`;
  await sql`update usr set last_seen_at = now() where name = ${name}`;
  if (host(c) === "api") return c.json(items);
  return c.render(
    <>
      <section>
        <h2>notifications</h2>
        <p class="note-sm">
          mentions and replies. unread items are highlighted.
        </p>
      </section>
      <section>
        {items.length === 0
          ? (
            <p class="empty">
              no notifications yet. mentions (@you) and replies to your posts show up here.
            </p>
          )
          : (
            items.map((i) => (
              <div key={i.cid} class={`notif${i.unread ? " notif--unread" : ""}`}>
                <div class="notif__kind">{i.kind}</div>
                {Comment(i, name)}
              </div>
            ))
          )}
      </section>
    </>,
    { title: "notifications" },
  );
});

app.get("/n/unread", authed, async (c) => {
  const name = c.get("name");
  const [usr] = await notifUsr(name);
  const rows = await sql<(Pick<Com, "cid" | "body" | "c_flags" | "created_by" | "parent_cid"> & { total: number })[]>`
    select cid, body, c_flags, created_by, parent_cid, count(*) over()::int as total
    from com c
    where ${notifWhere(name, usr.orgs_r)} and c.created_at > ${usr.seen}::text::timestamptz
    order by created_at desc limit 10
  `;
  return c.json({
    count: rows[0]?.total ?? 0,
    latest: rows.map((r) => ({
      title: `@${r.created_by ?? "anon"}: ${shownBody(r).trim().slice(0, 80)}`,
      url: `/c/${r.parent_cid || r.cid}#${r.cid}`,
    })),
  });
});

app.get("/u/:name", async (c) => {
  const profileName = c.req.param("name");
  const viewerName = await viewer(c);
  const isOwner = viewerName?.toLowerCase() === profileName.toLowerCase(); // usr.name is citext
  const me = viewerName || "";
  const [[usr], tags, [follow]] = await Promise.all([
    sql`
      select name, bio, invited_by
        ${isOwner ? sql`, orgs_r, orgs_w` : sql``}
      from usr where name = ${profileName}
    `,
    topTags(profileName),
    sql<Follow[]>`
      select (select vote from pref where uid = ${me} and kind = 'usr' and val = ${profileName}) as vote,
             (select count(*)::int from pref where kind = 'usr' and val = ${profileName} and vote = 1) as followers,
             (select count(*)::int from pref where uid = ${profileName} and kind = 'usr' and vote = 1) as following,
             exists(select 1 from pref where uid = ${profileName} and kind = 'usr' and val = ${me} and vote = 1) as follows_me`,
  ]);
  if (!usr) return notFound();
  if (host(c) === "api") return c.json(usr, 200);
  return c.render(
    <>
      <section>{User(usr as Usr, viewerName, tags, follow)}</section>
      {isOwner && (
        <section>
          <p class="note-sm">
            <a href="/u">← your account</a> — this is your public profile
          </p>
        </section>
      )}
    </>,
    { title: usr.name },
  );
});

const verifiedUsers = (limit: number) =>
  sql<{ name: string; created_at: Date }[]>`
    select name, created_at from usr
    where email_verified_at is not null
    order by created_at desc limit ${limit}
  `;

app.get("/us", async (c) => {
  const raw = c.req.query("limit") ?? "100";
  const limit = /^\d+$/.test(raw) ? +raw : NaN;
  if (!(limit >= 1 && limit <= 500)) {
    throw new HTTPException(400, {
      message: `expected ?limit= an integer from 1 to 500, received "${raw}". fix: omit it for 100.`,
    });
  }
  return c.json(await verifiedUsers(limit), 200);
});

app.get("/o/new", authed, (c) =>
  c.render(
    <section>
      <h2>create an organization</h2>
      <p class="note">
        create a private organization for your team. access control is managed via the <code>*org</code> tag.
      </p>
      <p class="note">cost: $1/member/month.</p>
      <form method="post" action="/o/new" class="form-inline">
        <input
          required
          pattern={NAME_PATTERN}
          name="name"
          aria-label="org name"
          placeholder="org_name"
          class="grow"
        />
        <button type="submit">create & subscribe</button>
      </form>
      <p class="note-sm">
        <a href="/u">← back to account</a>
      </p>
    </section>,
    { title: "new org" },
  ));

// NOTE: A cancelled org's name is retired while its posts exist, even for its former owner, because visibleTo would show
// them to the next buyer. Alternative: record the past owner and let them buy it back. It needs new state.
// The match is case-sensitive, as in visibleTo.
const orgHasPosts = (name: string) => sql`exists(select 1 from com where orgs && array[${name}]::text[])`;

app.post("/o/new", authed, async (c) => {
  const { name } = await form(c, "name");
  if (!NAME_RE.test(name)) {
    throw new HTTPException(400, {
      message:
        `expected an org name of 4 to 32 letters, digits or underscores, received "${name}". fix: pick another name.`,
    });
  }

  const [{ taken }] = await sql`
    select exists(select 1 from org where name = ${name}) or ${orgHasPosts(name)} as taken`;
  if (taken) {
    throw new HTTPException(409, {
      message: `Org name "${name}" is already taken.`,
    });
  }

  const session = await stripe.checkout.sessions.create({
    line_items: [
      {
        price_data: {
          currency: "usd",
          product_data: {
            name: `Ding Organization: ${name}`,
          },
          unit_amount: 100,
          recurring: {
            interval: "month",
          },
        },
        quantity: 1,
      },
    ],
    mode: "subscription",
    // NOTE: Stripe returns to https://ding.bar, because c.req.url is http behind cloudflared and the session cookie would
    // travel in cleartext. Alternative: derive the origin from the request. It returns a local dev checkout to localhost but
    // needs x-forwarded-proto handling.
    success_url: "https://ding.bar/o/new/success?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: "https://ding.bar/o/new",
    metadata: {
      orgName: name,
      creatorName: c.get("name")!,
    },
  });

  return c.redirect(session.url!);
});

// Both checkout paths (the redirect and the webhook) land here, so the session check lives here once.
const createOrg = async (session: Stripe.Checkout.Session, source: string) => {
  const { orgName, creatorName } = session.metadata ?? {};
  const subId = session.subscription;
  if (!orgName || !creatorName || typeof subId !== "string") {
    throw new HTTPException(400, {
      message:
        `${source}: expected a checkout session with orgName, creatorName and a subscription id, received one without (session ${session.id}). fix: start a new org from /o/new.`,
    });
  }
  // Stripe redelivers the webhook, and a live org answers without a call to Stripe.
  const [live] = await sql`select name from org where stripe_sub_id = ${subId}`;
  if (live) return live.name as string;
  // A checkout session stays "complete" after its subscription ends, so an old success URL would revive the org free.
  const sub = await stripe.subscriptions.retrieve(subId);
  if (sub.status === "canceled" || sub.status === "incomplete_expired") {
    console.error(
      `createOrg refused: "${orgName}" for ${creatorName} (sub=${subId}) has a subscription with status "${sub.status}". If the buyer paid and has no org, reconcile it by hand.`,
    );
    throw new HTTPException(409, {
      message:
        `${source}: expected an active subscription, received ${subId} with status "${sub.status}". fix: start a new org from /o/new.`,
    });
  }
  // One transaction: a crash between the org insert and the member grant would leave a paid org with no member, and
  // the retry's live-org answer above would never grant it.
  return await sql.begin(async (sql) => {
    const inserted = await sql`
    insert into org (name, created_by, stripe_sub_id)
    select ${orgName}, ${creatorName}, ${subId} where not ${orgHasPosts(orgName)}
    on conflict do nothing
    returning name
  `;
    if (!inserted.length) {
      const [existing] = await sql`select created_by, stripe_sub_id from org where name = ${orgName}`;
      if (existing?.stripe_sub_id === subId) return orgName; // the redirect and the webhook raced
      const why = existing ? "already exists" : "still has posts from a cancelled org";
      console.error(
        `createOrg collision: wanted "${orgName}" for ${creatorName} (sub=${subId}) but it ${why}: ${
          JSON.stringify(existing ?? null)
        }. Manual reconciliation required.`,
      );
      throw new HTTPException(409, {
        message: `Org "${orgName}" ${why}. Your subscription ${subId} needs manual reconciliation.`,
      });
    }
    await sql`
    update usr
    set orgs_r = array_append(orgs_r, ${orgName}),
        orgs_w = array_append(orgs_w, ${orgName})
    where name = ${creatorName}
  `;
    return orgName;
  });
};

// TODO: Delete this redirect one day after its deploy, when every Checkout session with the old success_url has expired.
app.get(
  "/o/success",
  (c, next) =>
    c.req.query("session_id") ? Promise.resolve(c.redirect(`/o/new/success${new URL(c.req.url).search}`)) : next(),
);

// Under /o/new, because /o/success is the page of an org named "success". An org name has at least 4 characters.
app.get("/o/new/success", authed, async (c) => {
  const sessionId = c.req.query("session_id");
  if (!sessionId) {
    throw new HTTPException(400, {
      message: "Missing checkout session. Start a new org from /o/new.",
    });
  }

  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.status !== "complete")
    throw new HTTPException(400, { message: "Payment not complete" });

  return c.redirect(`/o/${await createOrg(session, "GET /o/new/success")}`);
});

app.get("/o/:name", authed, async (c) => {
  const org = await getOrg(c);
  // The stored spelling: org.name is citext, and orgs_r is text.
  const members = await sql<{ name: string }[]>`select name from usr where ${org.name} = any(orgs_r)`;
  const viewer = c.get("name")!;
  if (!members.some((m) => m.name === viewer)) throw new HTTPException(403, { message: "Access denied" });

  return c.render(
    <section>
      <h2>*{org.name}</h2>
      <a href={`/c?org=${org.name}`}>posts</a>
      <p class="note-sm">
        created by {Check(org.created_by)}@{org.created_by} on {new Date(org.created_at).toLocaleDateString()}.
      </p>
      <div class="stack stack--loose">
        <div>
          <h3>members ({members.length})</h3>
          <div class="stack">
            {members.map((m) => (
              <div class="member-row">
                <a href={`/u/${m.name}`}>{Check(m.name)}@{m.name}</a>
                {(org.created_by === viewer ? m.name !== viewer : m.name === viewer) && (
                  <form method="post" action={`/o/${org.name}/remove`} class="form-inline">
                    <input type="hidden" name="name" value={m.name} />
                    <button type="submit" class="btn-sm">{org.created_by === viewer ? "remove" : "leave"}</button>
                  </form>
                )}
              </div>
            ))}
          </div>
        </div>
        {org.created_by === viewer && (
          <div class="section-divider">
            <h3>invite member</h3>
            <form
              method="post"
              action={`/o/${org.name}/invite`}
              class="form-inline"
            >
              <input
                required
                type="email"
                name="email"
                aria-label="email"
                placeholder="email"
                class="grow"
              />
              <button type="submit">invite ($1/mo)</button>
            </form>
          </div>
        )}
      </div>
    </section>,
    { title: org.name },
  );
});

app.post("/o/:name/invite", authed, async (c) => {
  const [org, { email }] = await Promise.all([getOrg(c), form(c, "email")]);
  if (org.created_by !== c.get("name"))
    throw new HTTPException(403, { message: "Only owner can invite" });
  // Only a new address passes the gate: an account stays invitable when its domain stops taking mail. The gate runs
  // before the turn, because its DNS lookup can take 6 seconds and would hold up the org's other seat changes.
  if (!(await sql`select 1 from usr where email = ${email}`).length) {
    const why = await badSignupEmail(email);
    if (why) throw new HTTPException(400, { message: `cannot invite ${JSON.stringify(email)}: ${why}` });
  }

  const pending = await inSeatTurn(org.name, async () => {
    if ((await sql`select 1 from usr where email = ${email} and ${org.name} = any(orgs_r)`).length) return false;

    const newQty = await subQty(org.stripe_sub_id, 1);
    const newName = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    try {
      // An upsert, because another org's invite or a signup can create the account during the Stripe calls.
      const [row] = await sql<{ email_verified_at: Date | null }[]>`
        insert into usr (name, email, bio, invited_by, orgs_r, orgs_w)
        values (${newName}, ${email}, '...', ${c.get("name")!}, ${[org.name]}, ${[org.name]})
        on conflict (email) do update set
          orgs_r = array_append(usr.orgs_r, ${org.name}),
          orgs_w = array_append(usr.orgs_w, ${org.name})
        returning email_verified_at`;
      return !row.email_verified_at;
    } catch (err) {
      console.error(
        `DRIFT invite: bumped ${org.stripe_sub_id} to qty=${newQty} but SQL write for ${email} in ${org.name} failed.`,
        err,
      );
      throw err;
    }
  });
  if (pending) {
    try {
      await sendVerify(email);
    } catch (err) {
      logEmailFailure("/o/:name/invite", email, err);
      throw new HTTPException(502, {
        message:
          `${email} is now a member of ${org.name}, but the email failed to send. fix: enter that email at /forgot.`,
      });
    }
  }
  return c.redirect(`/o/${org.name}`);
});

app.post("/o/:name/remove", authed, async (c) => {
  const [org, { name: paramName }] = await Promise.all([getOrg(c), form(c, "name")]);
  const me = c.get("name");
  const isOwner = org.created_by === me;
  // usr.name is citext, so the database compares the names. JS case folding differs for some letters.
  const [{ self: isSelfLeave }] = await sql<{ self: boolean }[]>`select ${paramName}::citext = ${me}::citext as self`;
  if (isOwner && isSelfLeave) {
    throw new HTTPException(400, {
      message: "Owner cannot leave their own org — transfer or delete it first",
    });
  }
  if (!isOwner && !isSelfLeave)
    throw new HTTPException(403, { message: "Only owner or self can remove" });

  await inSeatTurn(org.name, async () => {
    const [member] = await sql`select name from usr where name = ${paramName} and ${org.name} = any(orgs_r)`;
    if (!member) {
      throw new HTTPException(404, {
        message: `${paramName} is not a member of ${org.name}`,
      });
    }

    const newQty = await subQty(org.stripe_sub_id, -1);
    try {
      await sql`update usr set orgs_r = array_remove(orgs_r, ${org.name}), orgs_w = array_remove(orgs_w, ${org.name}) where name = ${paramName}`;
    } catch (err) {
      console.error(
        `DRIFT remove: decremented ${org.stripe_sub_id} to qty=${newQty} but SQL update for ${paramName} in ${org.name} failed.`,
        err,
      );
      throw err;
    }
  });
  return c.redirect(isSelfLeave ? "/u" : `/o/${org.name}`);
});

app.post("/api/stripe-webhook", async (c) => {
  const sig = c.req.header("stripe-signature");
  if (!sig) {
    throw new HTTPException(400, {
      message: "POST /api/stripe-webhook: expected a stripe-signature header, received none. fix: send it from Stripe.",
    });
  }
  const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  if (!secret) {
    throw new HTTPException(500, {
      message: "POST /api/stripe-webhook: STRIPE_WEBHOOK_SECRET is unset. fix: add it to /var/lib/ding/env on pc.",
    });
  }
  const body = await c.req.text();
  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig, secret);
  } catch (err) {
    // A wrong secret and a forged request both land here. The log tells them apart; the body stays generic.
    console.error(`POST /api/stripe-webhook: signature check failed: ${err instanceof Error ? err.message : err}`);
    throw new HTTPException(400, {
      message: "POST /api/stripe-webhook: expected a stripe-signature that verifies, received one that does not.",
    });
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    await createOrg(session, "POST /api/stripe-webhook checkout.session.completed");
  } else if (event.type === "customer.subscription.deleted") {
    const sub = event.data.object;
    const [org] = await sql`select name from org where stripe_sub_id = ${sub.id}`;
    if (org) {
      await sql.begin(async (sql) => {
        await sql`update usr set orgs_r = array_remove(orgs_r, ${org.name}), orgs_w = array_remove(orgs_w, ${org.name})
          where ${org.name} = any(orgs_r) or ${org.name} = any(orgs_w)`;
        await sql`delete from org where name = ${org.name}`;
      });
    }
  }
  return c.text("Received", 200);
});

app.get("/c/:cid{[0-9]{1,9}}/delete", authed, async (c) => {
  // A signed DM has a hash too, but the drain serves it only to its recipients.
  const [cm] = await sql`select body, hash is not null and orgs = '{}' and usrs = '{}' as public_log
    from com where cid = ${c.req.param("cid")} and created_by = ${c.get("name")!}`;
  if (!cm) return notFound();
  return c.render(
    <section>
      <h2>Delete?</h2>
      <pre>{cm.body.slice(0, 200)}</pre>
      {cm.public_log && <p>this post is signed and public: delete hides it here, but copies in the public log stay.</p>}
      <form method="post">
        <button type="submit">confirm</button> <a href={`/c/${c.req.param("cid")}`}>cancel</a>
      </form>
    </section>,
    { title: "delete" },
  );
});

app.post("/c/:cid{[0-9]{1,9}}/delete", authed, async (c) => {
  const cid = c.req.param("cid"), me = c.get("name")!;
  // The locks come first, the parent's before the row's, as refreshScores takes them. A second delete of the same row
  // then reads the blank body, so it subtracts nothing. The writes are a second statement: in one statement they start
  // from the row versions of its snapshot, and a waiting un-react deadlocked with them. The row stays, because it can
  // have replies.
  const cm = await sql.begin(async (tx) => {
    await tx`
      select 1 from com where cid = any(array(
        select unnest(array[cid, parent_cid]) from com where cid = ${cid} and created_by = ${me}
      )) order by cid for no key update`;
    const [cm] = await tx<{ parent_cid: number | null }[]>`
    with old as (
      select cid, parent_cid, body from com where cid = ${cid} and created_by = ${me}
    ), blank as (
      update com set body = '', thumb = null, links = '{}', mentions = '{}', domains = '{}'
      from old where com.cid = old.cid
    ), uncount as (
      update com p set
        c_comments = greatest(p.c_comments - (char_length(old.body) > 1)::int, 0),
        c_reactions = case when char_length(old.body) = 1
          then p.c_reactions || hstore(old.body, greatest(coalesce((p.c_reactions->old.body)::int, 0) - 1, 0)::text)
          else p.c_reactions end
      from old where p.cid = old.parent_cid and old.body <> ''
    )
    select parent_cid from old`;
    return cm as { parent_cid: number | null } | undefined;
  });
  if (!cm) return notFound();
  if (cm.parent_cid) await refreshScores(cm.parent_cid);
  return c.redirect(cm.parent_cid ? `/c/${cm.parent_cid}` : "/");
});

app.get("/key", authed, async (c) => {
  const [u] = await sql`select seckey_enc, pubkey from usr where name = ${c.get("name")!}`;
  if (!u?.seckey_enc) {
    throw new HTTPException(404, {
      message: u?.pubkey
        ? "No custodial key to download — you're already self-custody."
        : "No key yet. Your first public post makes one: publish it, then download the key.",
    });
  }
  // The shape of the CLI's ~/.ding/key.json, so the file works there as it is.
  const jwk = JSON.parse(await unwrapSecret(u.seckey_enc, KEY_WRAP_SECRET));
  return c.body(JSON.stringify({ pubkey: u.pubkey, jwk }, null, 2), 200, {
    "content-type": "application/json",
    "content-disposition": `attachment; filename="ding-key.json"`,
  });
});

app.post("/key/delete", authed, async (c) => {
  await sql`update usr set seckey_enc = null where name = ${c.get("name")!}`;
  return ok(c);
});

export const postRate = new Map<string, number[]>();
const POST_RATE_MAX = 10,
  POST_RATE_MS = 60_000;

// Where a form POST sends the browser back to. Same-host only — an attacker-supplied
// Referer must not turn our 302 into an open redirect. `https://ding.bar//evil.com` passes
// the host check, but its pathname is a protocol-relative URL, so isLocalPath refuses it.
const refBack = (c: Context): string | null => {
  const ref = c.req.header("referer");
  if (!ref) return null;
  try {
    const u = new URL(ref);
    // The error of an earlier post must not show again after this one. has() keeps any other query string as it came.
    if (u.searchParams.has("err")) u.searchParams.delete("err");
    const path = u.pathname + u.search;
    return u.host === c.req.header("host") && isLocalPath(path) ? path : null;
  } catch {
    return null;
  }
};

// The ONE definition of "someone posts something". POST /c parses a form into this; the bot
// fleet calls it directly, skipping HTTP, routing, middleware and a bcrypt auth per request.
// Every check the route used to do lives here — rate limit, parent ACL, org write permission,
// self-react/self-flag, reaction toggle, dht signing — so calling it directly cannot bypass
// one. Outcomes are returned rather than redirected: the route turns them into redirects, the
// bots turn them into a boolean.
type PostOutcome =
  | { kind: "created"; cid: number; parentCid: number | null; grandparent: number | null }
  | { kind: "unreacted"; parentCid: number; grandparent: number | null }
  | { kind: "flagged"; parentCid: number; grandparent: number | null }
  | { kind: "self"; what: "react" | "flag"; parentCid: number; grandparent: number | null };

// The one rule for "this root post names who reads it": a #tag or an @user. An *org alone is not enough, because
// com_tags_pub_check (db.sql) wants one of those on every root. The POST /c draft and createPost both ask it.
const labelled = (l: Labels) => l.tag.length > 0 || l.usr.length > 0;

const createPost = async (
  author: string,
  body: string,
  opts: { parentCid?: number | string | null; labels?: string } = {},
): Promise<PostOutcome> => {
  const pid = opts.parentCid ?? null;
  // Code points, like postgres length(): com.body holds at most 4096 of them.
  const chars = [...body].length;
  if (chars > 4096) {
    throw new HTTPException(400, {
      message:
        `This post is too long. expected: at most 4096 characters. received: ${chars}. source: the post body. fix: cut ${
          chars - 4096
        } characters, or split it into a reply.`,
    });
  }
  // trim() keeps zero-width characters, so a post of only U+200B would pass as text.
  if (!body.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").trim()) {
    throw new HTTPException(400, {
      message:
        "This post is empty. expected: at least one character that is not a space. received: none. fix: write something.",
    });
  }
  // Postgres text cannot hold a NUL; without this the driver raises and the caller gets an opaque 500.
  if (body.includes("\0") || opts.labels?.includes("\0"))
    throw new HTTPException(400, { message: "This post contains a NUL byte. fix: remove it." });
  // cid is an int, so anything else (abc, 1.5, " 301", 99999999999) is a parent that cannot exist.
  if (pid !== null && !(/^\d{1,10}$/.test(String(pid)) && +pid <= 2147483647))
    throw new HTTPException(404, { message: "Parent post not found." });
  if (!rateHit(postRate, author, POST_RATE_MAX, POST_RATE_MS))
    throw new HTTPException(429, { message: "slow down. try again in a minute." });

  const [usr] = await sql`select orgs_w, orgs_r from usr where name = ${author}`;
  if (!usr) throw new HTTPException(401, { message: `no such user @${author}.` });
  let tags: string[], orgs: string[], usrs: string[];
  type Prm = {
    tags: string[];
    orgs: string[];
    usrs: string[];
    created_by: string;
    prm_parent: number | null;
    prm_hash: string | null;
  };
  let prm: Prm | undefined;

  if (pid) {
    [prm] = await sql<
      Prm[]
    >`select tags, orgs, usrs, created_by, parent_cid as prm_parent, hash as prm_hash from com where cid = ${pid}`;
    if (!prm) throw new HTTPException(404, { message: "Parent post not found." });
    if (
      !prm.orgs.every((t) => usr.orgs_r.includes(t)) ||
      (prm.usrs.length && !prm.usrs.includes(author) && prm.created_by !== author)
    ) {
      throw new HTTPException(403, { message: "You don't have access to that thread." });
    }
    tags = prm.tags;
    orgs = prm.orgs;
    // A reply in a DM thread names the parent's author too, or visibleTo hides it from the person it answers.
    usrs = prm.usrs.length && prm.created_by ? [...new Set([...prm.usrs, prm.created_by])] : prm.usrs;

    if (isReaction(body)) {
      if (prm.created_by === author)
        return { kind: "self", what: "react", parentCid: +pid, grandparent: prm.prm_parent };
      const [existing] =
        await sql`select cid from com where parent_cid = ${pid} and created_by = ${author} and body = ${body} and char_length(body) = 1 limit 1`;
      if (existing) {
        // The locks come first, the parent's before the reaction's, as refreshScores takes them. A double-click un-react
        // then finds no row, so it cannot subtract twice. The body test skips a row that /c/:cid/delete blanked and
        // subtracted meanwhile. The reaction's lock also holds off new replies to it, and the last statement sees each
        // reply that committed before it.
        // NOTE: A reaction with replies turns blank, and any other is deleted. Alternative: blank every one. Each
        // un-react would then leave a dead row, which every list has to skip.
        await sql.begin(async (tx) => {
          await tx`select 1 from com where cid = ${pid} for no key update`;
          const [held] = await tx`select 1 from com where cid = ${existing.cid} and body = ${body} for update`;
          if (!held) return;
          await tx`
            with replied as (select exists (select 1 from com where parent_cid = ${existing.cid}) as yes),
            blank as (update com set body = '' where cid = ${existing.cid} and (select yes from replied)),
            gone as (delete from com where cid = ${existing.cid} and not (select yes from replied))
            update com set c_reactions = c_reactions || hstore(${body}, greatest(coalesce((c_reactions->${body})::int,0)-1, 0)::text)
            where cid = ${pid}`;
        });
        await refreshScores(pid);
        return { kind: "unreacted", parentCid: +pid, grandparent: prm.prm_parent };
      }
    }
  } else {
    const l = parseLabels(opts.labels ?? "");
    if (!labelled(l)) {
      throw new HTTPException(400, {
        message:
          `This post has no #tag or @user. expected: at least one #tag or @user (an *org post needs a #tag too). received: labels ${
            JSON.stringify(opts.labels ?? "")
          }. fix: add a #tag.`,
      });
    }
    const count = l.tag.length + l.org.length + l.usr.length;
    if (count > MAX_LABELS) {
      throw new HTTPException(400, {
        message:
          `This post has too many labels. expected: at most ${MAX_LABELS} #tags, *orgs and @users. received: ${count}. source: the labels. fix: remove some.`,
      });
    }
    // com_tags_idx refuses only a #tag of about 2,700 bytes, and its error names the index, not the #tag.
    const long = l.tag.find((t) => [...t].length > 100);
    if (long) {
      throw new HTTPException(400, {
        message: `A #tag is too long. expected: at most 100 characters. received: ${[...long].length}, in "#${
          [...long].slice(0, 20).join("")
        }…". source: the labels. fix: shorten the #tag.`,
      });
    }
    tags = [...new Set(l.tag)];
    orgs = [
      ...new Set(l.org.map((t) => {
        const org = storedOrg(usr.orgs_w, t);
        if (!org) throw new HTTPException(403, { message: `you cannot write to org *${t}` });
        return org;
      })),
    ];
    const held = await heldNames(l.usr);
    usrs = [...held.values()];
    const unknown = l.usr.filter((u) => !held.has(u.toLowerCase()));
    if (unknown.length) {
      throw new HTTPException(400, {
        message: `This post names a user who does not exist. expected: the @name of an account. received: ${
          unknown.map((u) => `"@${[...u].length > 40 ? [...u].slice(0, 40).join("") + "…" : u}"`).join(", ")
        }. source: the labels. fix: correct the name, or remove it.`,
      });
    }
  }

  // A row that ingestMsg or the direct insert refuses is this author's input, e.g. a URL host too long to index.
  const refuse = (err: unknown): never => {
    if (parentGone(err)) throw new HTTPException(404, { message: "Parent post not found." });
    const e = asReject(err, "this post");
    if (!(e instanceof DhtReject)) throw e;
    throw new HTTPException(400, { message: e.message });
  };

  if (pid && prm && body === "flag") {
    if (prm.created_by === author)
      return { kind: "self", what: "flag", parentCid: +pid, grandparent: prm.prm_parent };
    if (prm.prm_hash && !orgs.length && !usrs.length) {
      // public signed post -> sign a flag row; ingestMsg recomputes c_flags from distinct flaggers
      const key = await ensureKey(author);
      await ingestMsg(await signRow("flag", nowSec(), { target: prm.prm_hash }, key.priv, key.pub)).catch(refuse);
    } else {
      // A flag row is public, so one on a private post would publish that post's hash and who read it.
      // One statement, so two concurrent flags by one user cannot both pass the "not yet a flagger" test.
      await sql`update com set c_flags = c_flags + 1, flaggers = array_append(flaggers, ${author}::citext)
        where cid = ${pid} and not (${author}::citext = any(flaggers))`;
    }
    return { kind: "flagged", parentCid: +pid, grandparent: prm.prm_parent };
  }

  // Sign PUBLIC root posts and public replies-to-signed-parents into the dht log.
  // Reactions, *org / @usr (private) posts, and replies-to-legacy-posts stay on the
  // unsigned com path so private bodies never enter the public log (Phase 1 scope).
  const parentHash = pid ? prm?.prm_hash ?? null : null;
  let cm: { cid: number };
  if (!isReaction(body) && !orgs.length && !usrs.length && (!pid || parentHash)) {
    const key = await ensureKey(author);
    const payload = buildMsg({ parent: parentHash ?? undefined, tags, orgs, usrs, body });
    const row = await signRow("msg", nowSec(), payload, key.priv, key.pub);
    const { cid } = await ingestMsg(row, { parentCid: pid ? +pid : null, comTags: tags }).catch(refuse);
    if (cid == null) throw new HTTPException(500, { message: "post was logged but its com projection is missing." });
    cm = { cid };
  } else {
    const { mentions, links, domains, thumb } = await deriveBody(body, !pid);
    const row = await sql.begin(async (tx) => {
      const [row] = await tx<{ cid: number }[]>`
        insert into com (parent_cid, created_by, body, tags, orgs, usrs, mentions, links, thumb, domains)
        values (${pid}, ${author}, ${body}, ${tags}, ${orgs}, ${usrs}, ${mentions}, ${links}, ${thumb}, ${domains})
        on conflict (parent_cid, created_by, body) where char_length(body) = 1 do nothing
        returning cid`;
      if (row && pid) await bumpCounts(tx, pid, body);
      return row as { cid: number } | undefined;
    }).catch(refuse);
    if (row) {
      cm = row;
      await refreshScores(pid ?? cm.cid);
    } else {
      // A concurrent click by the same user already stored this reaction (com_reaction_once). No row now means that a
      // later click took it back, so the post holds no reaction and its count is right.
      const [twin] = await sql<{ cid: number }[]>`
        select cid from com where parent_cid = ${pid} and created_by = ${author} and body = ${body}`;
      if (!twin) return { kind: "unreacted", parentCid: Number(pid), grandparent: prm?.prm_parent ?? null };
      cm = twin;
    }
  }
  return { kind: "created", cid: cm.cid, parentCid: pid ? +pid : null, grandparent: prm?.prm_parent ?? null };
};

app.post("/c/:p?", async (c) => {
  const pid = c.req.param("p") || null;
  const n = await viewer(c);
  if (!n) {
    if (host(c) === "api") throw new HTTPException(401, { message: noAuthMsg });
    return c.redirect(`/u?next=${encodeURIComponent(pid ? `/c/${pid}` : "/")}`);
  }

  const f = await form(c);
  const text = f.body ?? "", labels = f.tags ?? "";
  // A browser root post with no #tag or @user, or an unknown @user, comes back as compose with its text. createPost keeps
  // its 400 for bots, api callers, and any script that sends Basic Auth, so a script never gets an HTML page instead.
  if (
    !pid && host(c) !== "api" && !c.req.header("authorization") && text.trim() && [...text].length <= 4096
  ) {
    const l = parseLabels(labels), held = await heldNames(l.usr);
    const unknown = l.usr.filter((u) => !held.has(u.toLowerCase()));
    if (unknown.length || !labelled(l)) {
      // A draft can fetch a page and spend a tagger call, so it counts as a post attempt.
      if (!rateHit(postRate, n, POST_RATE_MAX, POST_RATE_MS))
        throw new HTTPException(429, { message: "slow down. try again in a minute." });
      return home(c, { body: text, labels, unknown });
    }
  }
  const r = await createPost(n, text, { parentCid: pid, labels });

  if (host(c) === "api") {
    if (r.kind === "created") {
      const [u] = await sql`select orgs_r from usr where name = ${n}`;
      return c.json(await feedPosts({ cid: String(r.cid), viewer: n, orgsR: u?.orgs_r || [] }), 201);
    }
    if (r.kind === "self") {
      throw new HTTPException(400, {
        message: `you cannot ${r.what === "react" ? "react to" : "flag"} your own post.`,
      });
    }
    return c.json({ kind: r.kind, parent_cid: r.parentCid });
  }

  const thread = () => (r.grandparent ? `/c/${r.grandparent}#${r.parentCid}` : `/c/${r.parentCid}`);
  if (r.kind === "self") return c.redirect(`/c/${r.parentCid}?err=self-${r.what}`);
  if (r.kind === "flagged") return c.redirect(`/c/${r.grandparent ?? r.parentCid}?err=flagged#${r.parentCid}`);
  if (r.kind === "unreacted") {
    const ref = refBack(c);
    return c.redirect(ref ? `${ref}#${r.parentCid}` : thread());
  }
  if (r.parentCid === null) return c.redirect(`/c/${r.cid}`);
  if (isReaction(text)) {
    const ref = refBack(c);
    if (ref) return c.redirect(`${ref}#${r.parentCid}`);
  }
  return c.redirect(r.grandparent ? thread() : `/c/${r.parentCid}#${r.cid}`);
});

// Tuning a row of chips is a handful of clicks, so postRate's 10/min would break it.
export const prefRate = new Map<string, number[]>();
const PREF_RATE_MAX = 60,
  PREF_RATE_MS = 60_000;

// The one write path for prefs. A pref is a label plus a vote, so the form carries the
// label as a sigil string (`#humor`, `@jane_doe`, `~arxiv.org`) and parseLabels does the
// parsing — same vocabulary the feed and search box already speak. `*org` is rejected:
// org access is orgs_r/orgs_w membership, not a preference.
app.post("/p", async (c) => {
  const n = await viewer(c);
  const back = refBack(c) ?? "/";
  if (!n) {
    if (host(c) === "api") throw new HTTPException(401, { message: noAuthMsg });
    return c.redirect(`/u?next=${encodeURIComponent(back)}`);
  }
  if (!rateHit(prefRate, n, PREF_RATE_MAX, PREF_RATE_MS))
    throw new HTTPException(429, { message: "slow down. try again in a minute." });

  const f = await form(c),
    raw = (f.label ?? "").trim(),
    vote = f.vote === "1" ? 1 : f.vote === "-1" ? -1 : null;
  if (vote === null) {
    throw new HTTPException(400, {
      message: `vote must be "1" (▲) or "-1" (▼), got "${f.vote ?? ""}".`,
    });
  }
  const l = parseLabels(raw),
    picked = (["tag", "usr", "www"] as const).filter((k) => l[k].length);
  if (l.text || l.org.length || picked.length !== 1 || l[picked[0]].length !== 1) {
    throw new HTTPException(400, {
      message:
        `cannot vote on "${raw}" — send exactly one label: #tag, @user, or ~domain. (*org is not votable: org access is membership.)`,
    });
  }
  const kind = picked[0];
  let val = l[kind][0];
  if (!val) throw new HTTPException(400, { message: `"${raw}" has a sigil but no label after it.` });

  // ~domain has a closed vocabulary — extractDomains only ever produces bare hostnames — so
  // anything else is a pref that could never match a post. #tag is free-form by design.
  if (kind === "www") val = normHost(val);
  if (kind === "www" && !HOST_RE.test(val)) {
    throw new HTTPException(400, {
      message: `${raw} is not a hostname. Use the bare host, e.g. ~arxiv.org — not a URL, path, or scheme.`,
    });
  }

  // LabelVote is never rendered on your own profile, so reaching here means a hand-made
  // request. Say so plainly rather than redirecting to a page that renders no error.
  if (kind === "usr" && val.toLowerCase() === n.toLowerCase())
    throw new HTTPException(400, { message: `you cannot follow or mute yourself (@${n}).` });
  // Only validate when this will INSERT. pref.val has no FK (a partial one isn't
  // expressible), so a followed account that is later deleted leaves the row behind —
  // and rejecting the removal too would strand it on /u forever. An older row can hold a longer label, too.
  const [have] = await sql`select 1 from pref where uid = ${n} and kind = ${kind} and val = ${val}`;
  if (!have) {
    // The indexes of pref refuse a row over about 2,700 bytes. 253 is the longest DNS name, and 100 is createPost's #tag.
    const max = kind === "www" ? 253 : 100, chars = [...val].length;
    if (chars > max) {
      throw new HTTPException(400, {
        message: `POST /p label: expected at most ${max} characters, received ${chars}. fix: shorten it.`,
      });
    }
    if (kind === "usr") {
      const [u] = await sql<{ name: string }[]>`select name from usr where name = ${val}`;
      if (!u) throw new HTTPException(404, { message: `no user named @${val}.` });
      val = u.name; // store the canonical casing, not whatever the form carried
    }
  }

  // Toggle in one statement: re-sending the same vote clears it, the opposite vote
  // replaces it. `del` is a data-modifying CTE, so postgres runs it to completion even
  // when the insert is skipped, and the primary key makes a concurrent double-click safe.
  await sql`
    with del as (delete from pref where uid = ${n} and kind = ${kind} and val = ${val} and vote = ${vote} returning 1)
    insert into pref (uid, kind, val, vote)
    select ${n}, ${kind}, ${val}, ${vote} where not exists (select 1 from del)
    on conflict (uid, kind, val) do update set vote = excluded.vote, created_at = current_timestamp`;
  if (host(c) === "api") {
    const [st] = await prefStat(n, kind, val);
    return c.json({ label: SYM[kind] + val, vote: st.vote, ups: st.ups });
  }
  return c.redirect(back);
});

app.get("/c/:cid{[0-9]{1,9}}?", async (c) => {
  const q = c.req.query(),
    cid = c.req.param("cid");
  // decodeLabels writes the filters into the search box: a sigil for each label, and key:value for these four.
  if (!cid && q.search !== undefined && host(c) !== "api" && host(c) !== "rss") {
    const to = new URLSearchParams(), rest: string[] = [];
    q.search.split(/\s+/).forEach((t) => {
      const [, key, val] = /^(mention|replies_to|reactions|comments):(.+)$/.exec(t) ?? [];
      if (key === "mention") to.append(key, val);
      else if (key) to.set(key, val);
      else rest.push(t);
    });
    const l = parseLabels(rest.join(" "));
    (["tag", "org", "usr", "www"] as const).forEach((k) => l[k].forEach((v) => to.append(k, v)));
    if (l.text) to.set("q", l.text);
    return c.redirect(to.size ? `/c?${to}` : "/c");
  }
  const n = await viewer(c),
    s = q.sort === "new" || q.sort === "top" ? q.sort : "hot",
    lim = Math.min(100, Math.max(1, Math.trunc(+(q.limit || 25)) || 25)),
    p = pageParam(q.p, lim);
  const [u] = n ? await sql`select orgs_r from usr where name = ${n}` : [{ orgs_r: [] }];
  const rT = u?.orgs_r || [],
    tags = c.req.queries("tag") || [],
    orgs = (c.req.queries("org") || []).map((o) => storedOrg(rT, o) ?? o),
    usrs = c.req.queries("usr") || [],
    named = c.req.queries("mention") || [],
    held = await heldNames(named),
    mens = named.map((u) => held.get(u.toLowerCase()) ?? u),
    // com.domains holds bare hosts, so ?www=www.arxiv.org matched nothing. Normalizing here
    // fixes the filter and keeps the ~domain vote button reading the same key POST /p writes.
    www = (c.req.queries("www") || []).map(normHost);

  const items = await feedPosts({
    cid,
    viewer: n || "",
    orgsR: rT,
    tags,
    orgs,
    usrs,
    mentions: mens,
    www,
    q: q.q,
    repliesTo: q.replies_to,
    reactionsOnly: !!q.reactions,
    commentsOnly: !!q.comments,
    sort: s,
    limit: lim,
    offset: p * lim,
    // The HTML and RSS lists render roots only, so they skip two levels of replies that they would throw away.
    shallow: !cid && host(c) !== "api",
  });

  if (cid && !items[0]) return notFound();
  if (host(c) === "api") return c.json(items);
  if (host(c) === "rss") {
    // NOTE: A thread's feed is flat, newest first, at most `lim` items, with the text that its page shows this reader.
    // Alternative: every reply. A thread of thousands then sends them all on each poll.
    const replies = items[0]?.child_comments ?? [];
    const rows = cid
      ? [items[0], ...replies, ...replies.flatMap((r) => r.child_comments ?? [])]
        .sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at)).slice(0, lim)
      : items;
    return c.text(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>ding</title><link>https://ding.bar/</link><description>ding posts</description>${
        rows
          .map(
            (i) =>
              `<item><title>${
                escapeXml(((i.created_by === n ? i.body : shownBody(i)) || "[deleted by author]").slice(0, 60))
              }</title><link>https://ding.bar/c/${i.cid}</link><pubDate>${
                new Date(
                  i.created_at,
                ).toUTCString()
              }</pubDate></item>`,
          )
          .join("")
      }</channel></rss>`,
      200,
      { "Content-Type": "application/rss+xml" },
    );
  }

  if (!cid) {
    const cur = new URL(c.req.url).searchParams,
      meta = buildFilterTitle(cur);
    const sortHref = (o: string) => {
      const to = new URLSearchParams(cur);
      o === "hot" ? to.delete("sort") : to.set("sort", o);
      to.delete("p");
      return `/c?${to}`;
    };
    // An InfoBlock describes ONE subject, so it only renders when exactly one label filter
    // is active and nothing else narrows the feed. www counts as a label filter, like tag/org/usr.
    const onlyFilter = !mens.length && !q.q && !q.reactions && !q.replies_to && !q.comments &&
      tags.length + orgs.length + usrs.length + www.length === 1;
    const singleTag = onlyFilter && tags.length === 1 ? tags[0] : null;
    // Members only: a stranger gets the page of an org that does not exist.
    const singleOrg = onlyFilter && orgs.length === 1 && rT.includes(orgs[0]) ? orgs[0] : null;
    const singleUsr = onlyFilter && usrs.length === 1 ? usrs[0] : null;
    // A hostname the feed could actually hold — otherwise the block would present an
    // attacker-chosen `?www=` value as "the domain this page is about", link to it, and
    // offer follow buttons for something that can never match a post.
    const singleWww = onlyFilter && www.length === 1 && HOST_RE.test(www[0]) ? www[0] : null;
    // The viewer's ▲/▼ on whichever single label this page is about (tags/users/domains
    // only — *org access is membership, not a preference). Every consumer is gated on a
    // logged-in viewer, so anonymous hits — i.e. crawlers — must not pay for this.
    const [labelPref] = n && (singleTag || singleUsr || singleWww)
      ? await prefStat(n, singleTag ? "tag" : singleUsr ? "usr" : "www", (singleTag || singleUsr || singleWww)!)
      : [null];
    const tagCount = singleTag
      ? (
        await sql`select count(*)::int as count from com where parent_cid is null and body <> '' and tags @> ${[
          singleTag,
        ]}::text[] and ${visibleTo(rT, n || "")}`
      )[0].count
      : null;
    const orgInfo = singleOrg
      ? (
        await sql`select (select count(*)::int from usr where ${singleOrg} = any(orgs_r)) as member_count, (select created_by from org where name = ${singleOrg}) as created_by`
      )[0]
      : null;
    const usrRow = singleUsr
      ? (
        await sql`select (select count(*)::int from com where created_by = ${singleUsr} and parent_cid is null and body <> '' and ${
          visibleTo(rT, n || "")
        }) as post_count from usr u where u.name = ${singleUsr}`
      )[0]
      : null;
    const userMatches = q.q
      ? await sql<{ name: string }[]>`select name from usr
                   where email_verified_at is not null and (name ilike ${"%" + q.q + "%"} or bio ilike ${
        "%" + q.q + "%"
      })
                   order by (name ilike ${q.q + "%"}) desc, length(name) asc
                   limit 5`
      : [];
    return c.render(
      <>
        <section>
          <form method="get" action="/c" class="search-form">
            <input
              name="search"
              aria-label="search"
              value={decodeLabels(cur)}
            />
            <button type="submit">search</button>
          </form>
          <ActiveFilters params={cur} />
          {singleTag && (
            <InfoBlock
              head={<>#{singleTag}</>}
              vote={n && labelPref && <LabelVote label={`#${singleTag}`} vote={labelPref.vote} ups={labelPref.ups} />}
              note={<>{tagCount} post{tagCount === 1 ? "" : "s"}</>}
              postTo={<a href={`/?tag=${encodeURIComponent(singleTag)}`}>post to #{singleTag}</a>}
            />
          )}
          {singleOrg && (
            <InfoBlock
              head={<>*{singleOrg}</>}
              note={
                <>
                  {orgInfo?.member_count} member{orgInfo?.member_count === 1 ? "" : "s"}
                  {orgInfo?.created_by && (
                    <>
                      {" · "}created by{" "}
                      <a href={`/u/${orgInfo.created_by}`}>{Check(orgInfo.created_by)}@{orgInfo.created_by}</a>
                      {" · "}
                      <a href={`/o/${singleOrg}`}>settings</a>
                    </>
                  )}
                </>
              }
              postTo={<a href={`/?org=${singleOrg}`}>post to *{singleOrg}</a>}
            />
          )}
          {singleUsr && usrRow && (
            <InfoBlock
              head={<>{Check(singleUsr)}@{singleUsr}</>}
              vote={n && labelPref && n.toLowerCase() !== singleUsr.toLowerCase() && (
                <LabelVote label={`@${singleUsr}`} vote={labelPref.vote} ups={labelPref.ups} />
              )}
              note={
                <>
                  {usrRow.post_count} post{usrRow.post_count === 1 ? "" : "s"}
                  {" · "}
                  <a href={`/u/${singleUsr}`}>profile</a>
                </>
              }
              postTo={<a href={`/?usr=${singleUsr}`}>post to {Check(singleUsr)}@{singleUsr}</a>}
            />
          )}
          {singleWww && (
            <InfoBlock
              head={<>~{singleWww}</>}
              vote={n && labelPref && <LabelVote label={`~${singleWww}`} vote={labelPref.vote} ups={labelPref.ups} />}
              note={<a href={`https://${singleWww}`} rel="noopener nofollow">{singleWww}</a>}
              postTo={<a href={`/?body=https://${singleWww}/`}>post a {singleWww} link</a>}
            />
          )}
          {!singleTag && !singleOrg && !singleUsr && !singleWww && meta && <h2>{meta}</h2>}
          {q.q && userMatches.length > 0 && (
            <div class="user-matches">
              {userMatches.map((u) => (
                <a key={u.name} href={`/c?usr=${u.name}`}>
                  {Check(u.name)}@{u.name}
                </a>
              ))}
            </div>
          )}
          <nav class="sort-toggle" aria-label="sort">
            <span>results</span>
            <span class="sort-toggle__options">
              {["hot", "new", "top"].map((o, i) => (
                <Fragment key={o}>
                  {i > 0 && " • "}
                  {s === o ? o : <a href={sortHref(o)}>{o}</a>}
                </Fragment>
              ))}
            </span>
          </nav>
        </section>
        <section>
          {items.length === 0
            ? (
              <p class="empty">
                no results. <a href="/c">clear filters</a> or <a href="/">back to home</a>.
              </p>
            )
            : <div class="posts">{items.map((i) => Post(i, n, cur))}</div>}
        </section>
        <Pagination base="/c" cur={cur} p={p} more={items.length === lim && (p + 1) * lim <= paging.maxOffset} />
      </>,
      { title: meta || "search" },
    );
  }

  const post = items[0];
  const backlinks = await sql<
    { cid: number; body: string; c_flags: number }[]
  >`select cid, body, c_flags from com where parent_cid is null and links @> array[${post.cid}::int] and ${
    visibleTo(rT, n || "")
  } order by created_at desc limit 5`;
  const replies = post.child_comments || [];
  const errMsg: Record<string, string> = {
    "self-react": "you cannot react to your own post",
    "self-flag": "you cannot flag your own post",
    flagged: `flagged. a post is hidden after ${FLAG_THRESHOLD} people flag it`,
  };
  return c.render(
    <>
      {q.err && errMsg[q.err] && (
        <section>
          <p class="error">{errMsg[q.err]}</p>
        </section>
      )}
      <section>
        {Comment({ ...post, child_comments: [] } as Com, n, true)}
      </section>
      <section>
        {n
          ? (
            <form method="post" action={`/c/${post.cid}`} class="upload-form">
              <textarea
                aria-label="reply"
                required
                maxlength={4096}
                name="body"
                rows={6}
              >
              </textarea>
              <div class="post-form__row">
                <ComposeTools />
                <button type="submit">reply</button>
              </div>
            </form>
          )
          : (
            <form method="post" action="/signup">
              <p>create an account to reply</p>
              <label>
                username
                <input
                  type="text"
                  name="name"
                  pattern={NAME_PATTERN}
                  required
                />
              </label>
              <label>
                email
                <input type="email" name="email" required />
              </label>
              <input type="text" name="url" tabindex={-1} autocomplete="off" class="hp" aria-hidden="true" />
              <button type="submit">create account</button>
              <p class="note-sm">
                already have one?{" "}
                <a href={`/u?next=${encodeURIComponent(`/c/${post.cid}`)}`}>
                  log in
                </a>
              </p>
            </form>
          )}
      </section>
      <section>
        {replies.length === 0 ? <p class="empty">no replies yet{n ? ". be the first." : "."}</p> : (
          replies.map((r: ChildCom) => Comment(r, n))
        )}
      </section>
      {backlinks.length > 0 && (
        <section>
          <h3>backlinks</h3>
          <div class="backlinks">
            {backlinks.map((bl) => (
              <div key={bl.cid}>
                <a href={`/c/${bl.cid}`}>
                  {shownBody(bl).trim().split("\n")[0].slice(0, 60)}
                </a>
              </div>
            ))}
          </div>
        </section>
      )}
    </>,
    { title: shownBody(post).slice(0, 16) },
  );
});

app.get("/img", async (c) => {
  const url = c.req.query("url");
  if (!url || !/^https?:\/\//.test(url)) {
    throw new HTTPException(400, {
      message: `GET /img ?url=: expected an http or https image URL, received ${
        url ? JSON.stringify(url.slice(0, 80)) : "none"
      }. fix: pass ?url=https://...`,
    });
  }
  // The detail goes to the log only: the response must not tell a caller which hosts and ports answer.
  const refuse = (why: string): never => {
    console.error(`/img ${url}: ${why}`);
    throw new HTTPException(502, {
      message: "could not fetch that image. expected: a public http or https image. fix: check the link.",
    });
  };
  // The body streams to the client, so only DNS, redirects, and headers get the short bound.
  const head = new AbortController();
  const timer = setTimeout(
    () => head.abort(new Error("GET /img: expected headers within 5000 ms, received none")),
    5000,
  );
  const res = await fetchPublic(url, {
    headers: { "User-Agent": "ding/1.0" },
    signal: AbortSignal.any([head.signal, AbortSignal.timeout(60_000)]),
  })
    .catch((e) => refuse(e instanceof Error ? e.message : e))
    .finally(() => clearTimeout(timer));
  if (!res.ok) {
    await res.body?.cancel();
    refuse(`HTTP ${res.status}`);
  }
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.startsWith("image/")) {
    await res.body?.cancel();
    throw new HTTPException(400, {
      message: `expected an image/* content-type, received "${ct || "none"}". fix: link a real image.`,
    });
  }
  return new Response(res.body, {
    headers: {
      "Content-Type": ct,
      "Cache-Control": "public, max-age=604800, immutable",
      // An SVG opened as a page must not run script on this origin.
      "Content-Security-Policy": "sandbox",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

// Read-only comment widget for static sites: <iframe src="https://ding.bar/embed?url=PAGE_URL">.
// Never consults the viewer's cookie — only public root posts may render inside a foreign page.
app.get("/embed", async (c) => {
  c.header("Content-Security-Policy", "frame-ancestors *");
  c.header("X-Robots-Tag", "noindex");
  const page = (inner: HtmlEscapedString | Promise<HtmlEscapedString>) =>
    html`
      <!DOCTYPE html>
      <html>
        <head>
          <title>ding embed</title>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <base target="_blank" />
          <link rel="stylesheet" href="https://ding.bar${assetUrl("/style.css")}" />
        </head>
        <body class="embed">
                ${inner}
                <p class="embed-footer"><a href="https://ding.bar/">✦ ding</a></p>
              </body>
      </html>
    `;
  // The lookbehind keeps this linear: /\/+$/ alone is quadratic in a run of slashes that does not end the string.
  const url = (c.req.query("url") || "").trim().replace(/(?<!\/)\/+$/, "");
  let domain: string;
  try {
    if (!/^https?:\/\//.test(url)) throw new Error("not http(s)");
    domain = normHost(new URL(url).hostname);
  } catch {
    return c.html(
      page(html`
        <p class="error">/embed needs a full page URL, e.g. /embed?url=https://example.com/post</p>
        <pre>&lt;iframe src="https://ding.bar/embed?url=PAGE_URL" style="width:100%;height:400px;border:0"&gt;&lt;/iframe&gt;</pre>
      `),
      400,
    );
  }
  // The URL is matched literally, not with like: it may contain % and _. The text after it must not continue it into a
  // longer URL: /post-1 is not /post-12. Prose punctuation and markup may follow.
  const posts = await sql<Com[]>`
    select c.cid, c.body, c.created_by, c.author_id, c.c_flags, ${aggCols("c", "")},
      array(select jsonb_build_object('body', ch.body, 'created_by', ch.created_by, 'cid', ch.cid, 'c_flags', ch.c_flags, 'author_id', ch.author_id)
        from com ch where ch.parent_cid = c.cid and char_length(ch.body) > 1
          and ch.orgs = '{}' and ch.usrs = '{}'
        order by ch.created_at asc limit 20) as child_comments
    from com c
    where c.parent_cid is null and c.orgs = '{}' and c.usrs = '{}' and char_length(c.body) > 1
      and c.domains @> ${[domain]}::text[]
      and exists(select 1 from unnest((string_to_array(c.body, ${url}))[2:]) rest
        where rest !~ '^/*([[:alnum:]%=&~+@$-]|[_.,;:!?]+[[:alnum:]%=&~+/(-])|^/+[(*'']+[[:alnum:]]')
    order by c.created_at asc limit 5
  `;
  return c.html(page(
    posts.length ? html`${posts.map((p) => EmbedComment(p))}` : html`
      <p class="empty">
        no discussion yet — <a href="https://ding.bar/?www=${domain}&body=${encodeURIComponent(
          url,
        )}">start one on ding</a>
      </p>
    `,
  ));
});

// The slack over MAX_UPLOAD_BYTES covers the multipart framing around the file itself.
app.post("/i", authed, capBody(MAX_UPLOAD_BYTES + MB / 16), async (c) => {
  const f = await formData(c);

  // A ?submit= image click sends the image's URL, not its bytes, and the server copies it to R2. A post must not
  // hotlink: a foreign link can rot, change its bytes, or log every reader. The server picks the id. The extension
  // comes from the response content-type, not from the link, because a .png link can serve webp and i.ding.bar
  // serves the type R2 holds. Every refusal answers one generic line and logs the detail, as GET /img does, so a
  // caller cannot probe hosts. A copy costs the server a fetch of up to 25 MB, so it counts against postRate.
  const src = f.get("url");
  if (typeof src === "string") {
    const refuse: (status: 400 | 413 | 415 | 502, detail: string) => never = (status, detail) => {
      console.error(`/i url ${src}: ${detail}`);
      throw new HTTPException(status, {
        message: "could not copy that image. expected: a public jpg, png, gif, or webp under 25 MB. fix: link it.",
      });
    };
    if (!URL.canParse(src) || !["http:", "https:"].includes(new URL(src).protocol))
      refuse(400, "expected an http or https URL.");
    if (!rateHit(postRate, c.get("name"), POST_RATE_MAX, POST_RATE_MS)) {
      throw new HTTPException(429, {
        message: `too many posts and image copies. expected: at most ${POST_RATE_MAX} a minute. fix: wait a minute.`,
      });
    }
    const res = await fetchPublic(src, { headers: { "User-Agent": "ding/1.0" }, signal: AbortSignal.timeout(30_000) })
      .catch((e) => refuse(502, e instanceof Error ? e.message : String(e)));
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = Object.keys(MIME_BY_EXT).find((e) => MIME_BY_EXT[e] === type && type.startsWith("image/"));
    const len = +(res.headers.get("content-length") ?? 0);
    const got = `received: HTTP ${res.status}, ${type || "no content-type"}, ${
      len ? `${(len / MB).toFixed(1)} MB` : "no content-length"
    }.`;
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      refuse(502, `expected HTTP 200 with a body. ${got}`);
    }
    if (!ext) {
      await res.body.cancel();
      refuse(415, `expected a jpg, png, gif, or webp content-type. ${got}`);
    }
    if (len > MAX_UPLOAD_BYTES) {
      await res.body.cancel();
      refuse(413, `expected at most ${MAX_UPLOAD_BYTES / MB} MB. ${got}`);
    }
    const { bytes, whole } = await readCapped(res.body, MAX_UPLOAD_BYTES).catch((e) => refuse(502, e.message));
    if (!whole) refuse(413, `expected at most ${MAX_UPLOAD_BYTES / MB} MB. received: more.`);
    const alpha = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const key = `${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => alpha[b % alpha.length]).join("")}.${ext}`;
    await r2.uploadToR2(bytes, key, type, "i/", true);
    return c.text(`https://i.ding.bar/${key}`);
  }

  const id = f.get("id")?.toString() ?? "";
  const file = f.get("file");
  if (!(file instanceof File)) {
    throw new HTTPException(400, {
      message: `expected a "file" part in the form, got ${id ? `only "id"` : "nothing"}.`,
    });
  }
  const m = id.match(IMG_EXT_RE);
  if (!m) {
    throw new HTTPException(400, {
      message: `bad id "${id}" — expected 8 letters/digits then one of ${
        Object.keys(MIME_BY_EXT).join(", ")
      } (e.g. a1b2c3d4.png).`,
    });
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new HTTPException(413, {
      message: `${file.name || id} is ${(file.size / MB).toFixed(1)} MB — the limit is ${MAX_UPLOAD_BYTES / MB} MB.`,
    });
  }
  // A username cannot hold a colon, so this key never meets the user's bucket for posts.
  // NOTE: 30 uploads a minute per user bounds the rate, not the stored bytes. Alternative: a byte budget per account. It
  // bounds the R2 bill, but it needs a stored counter.
  if (!rateHit(postRate, `i:${c.get("name")}`, 30, POST_RATE_MS)) {
    throw new HTTPException(429, {
      message: "too many uploads. expected: at most 30 a minute. received: more. fix: wait a minute.",
    });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  // The id is chosen by the client, so it is an authenticated write to a key anyone who has
  // seen the image can name: without this any logged-in user could PUT over someone else's
  // upload and every post embedding it would show the new bytes. Conflicts are the caller's
  // to resolve (client.js just draws another random id), never ours to resolve by overwriting.
  try {
    await r2.uploadToR2(bytes, id, MIME_BY_EXT[m[2]], "i/", true);
  } catch (e) {
    if (!(e instanceof R2Conflict)) throw e;
    throw new HTTPException(409, {
      message: `id "${id}" is already taken — pick a different one and upload again.`,
    });
  }
  return c.body(null, 204);
});

app.use("/*", serveStatic({ root: "./public" }));

//// BOT FLEET ////

// Bots call feedPosts/createPost directly, not through `app.request`: an HTTP hop re-runs Basic
// Auth, a bcrypt compare inside Postgres, on every bot action.
//
// The ACL does NOT come from the HTTP layer, which is why this is safe: visibleTo lives inside
// feedPosts and every parent/org/self check lives inside createPost, so the direct callers are
// gated by the same code the route is. The password is still verified — once per bot per run,
// in botApi — because that is what stops a mistyped BOT_<N>_EMAIL from posting as someone else.
const BOT_CONCURRENCY = 4;
const BOT_TIMEOUT_MS = 90_000;

export const botApi = async (envPrefix: string): Promise<Api | null> => {
  const email = Deno.env.get(`BOT_${envPrefix}_EMAIL`), password = Deno.env.get(`BOT_${envPrefix}_PASSWORD`);
  if (!email || !password) return null;
  const [usr] = await sql<{ name: string; orgs_r: string[] }[]>`
    select name, orgs_r from usr where email = ${email} and password = crypt(${password}, password)`;
  if (!usr) throw new Error(`bot ${envPrefix}: BOT_${envPrefix}_EMAIL/_PASSWORD do not match any user`);
  return {
    botUsername: usr.name,
    orgsR: usr.orgs_r,
    users: async (limit) => JSON.parse(JSON.stringify(await verifiedUsers(limit))),
    // JS /https?:\/\/[^\s]+/ spelled out: Postgres \S follows the database locale and keeps NBSP and U+FEFF inside a
    // URL (and splits on U+0085), so a dedup by \S misses URLs the bots wrote.
    posted: async (urls, since) =>
      new Set(
        (await sql<{ url: string }[]>`
          select distinct m[1] as url
          from com, regexp_matches(body, ${"(https?://[^\t\n\v\f\r    -     　﻿]+)"}, 'g') m
          where created_by = ${usr.name} and created_at >= ${new Date(since)} and m[1] = any(${urls}::text[])`)
          .map((r) => r.url),
      ),
    feed: async (q) => {
      const rows = await feedPosts(q as FeedQuery);
      // Bots were written against JSON responses, so hand them JSON-shaped rows: postgres.js
      // returns Date objects where the wire returned ISO strings, and a bot comparing those
      // as text would silently stop matching.
      // A bot reposts what it reads, so it reads a flagged post as a visitor does. Its own rows stay whole: welcome reads
      // the names of those it has greeted from them.
      const shown = <T extends Com | ChildCom>(r: T): T => ({
        ...r,
        body: r.created_by === usr.name ? r.body : shownBody(r),
        child_comments: r.child_comments?.map((ch) => shown(ch)),
      });
      return JSON.parse(JSON.stringify(rows.map(shown)));
    },
    post: async (body, o) => {
      try {
        await createPost(usr.name, body, o);
        return true;
      } catch (e) {
        // Log and report failure, never throw, so one
        // rejected post cannot abort the rest of a bot's run.
        console.error(`bot ${usr.name}: post failed — ${e instanceof Error ? e.message : e}`);
        return false;
      }
    },
  };
};

export async function runBotFleet(names: string[] = Object.keys(BOTS)) {
  const queue = [...names];
  let ok = 0, failed = 0, skipped = 0;
  const worker = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      let api: Api | null;
      try {
        api = await botApi(name.toUpperCase());
      } catch (e) {
        failed++;
        console.error(`bot ${name}: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      if (!api) {
        skipped++;
        console.warn(`bot ${name}: no BOT_${name.toUpperCase()}_EMAIL/_PASSWORD, skipping`);
        continue;
      }
      // One wedged bot must not hold the slot forever: Deno.cron skips a tick while the previous
      // run is still going, so an un-timed-out hang would silently stop the whole fleet.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          BOTS[name](api),
          new Promise((_, rej) => {
            timer = setTimeout(() => rej(new Error(`timed out after ${BOT_TIMEOUT_MS}ms`)), BOT_TIMEOUT_MS);
          }),
        ]);
        await beat(`bot:${name}`);
        ok++;
      } catch (e) {
        failed++;
        console.error(`bot ${name} failed: ${e instanceof Error ? e.message : e}`);
      } finally {
        clearTimeout(timer);
      }
    }
  };
  await Promise.all(Array.from({ length: BOT_CONCURRENCY }, worker));
  console.log(`bot fleet: ${ok} ok, ${failed} failed, ${skipped} skipped`);
  if (failed > 0 && ok === 0) {
    throw new Error(
      `every bot that ran failed.\n\n    expected: at least one bot to finish\n    received: ${failed} failed, ${ok} ok\n    source: runBotFleet in server.tsx\n\nLikely fix: see the 'bot <name> failed' lines above in 'journalctl -u ding' on pc.`,
    );
  }
}

//// STATUS ////////////////////////////////////////////////////////////////////

export const beat = async (name: string) => {
  await sql`insert into beat (name, at) values (${name}, now()) on conflict (name) do update set at = now()`;
};

// When the deploy check first saw GitHub's main ahead of the running commit. A deploy restarts ding and clears it.
let deployBehindSince: number | null = null;

// Each grade is actual / threshold, never clamped: 45 means 45 times the bar. A ceiling is threshold / actual.
const checks: { cond: string; fix: string; grade: () => Promise<number> }[] = [
  {
    cond: "Every bot in bots/mod.ts except reddit and hmmm finished a run in the past hour.",
    fix:
      "a bot threw or lost its BOT_<NAME>_EMAIL/_PASSWORD: see `journalctl -u ding` on pc for 'bot <name> failed' or 'skipping'",
    grade: async () => {
      // REVIEW: Skip reddit and hmmm: Reddit answers 429 to pc's IP, and the fix waits on a Reddit OAuth app (todo.md).
      // Alternative: keep them in and leave the condition red until OAuth ships. It hides every other stale bot.
      const names = Object.keys(BOTS).filter((n) => n !== "reddit" && n !== "hmmm");
      const fresh = (await sql<{ name: string }[]>`
        select name from beat
        where name = any(${names.map((k) => `bot:${k}`)}::text[]) and at > now() - interval '1 hour'`)
        .map((r) => r.name.slice(4));
      const stale = names.filter((n) => !fresh.includes(n)).sort();
      if (stale.length) {
        console.error(
          `status: expected every bot in bots/mod.ts except reddit and hmmm to finish a run in the past hour, but ${stale.length} did not: ` +
            `${stale.join(", ")}. Source: the beat table, rows named bot:<name>. ` +
            `Fix: search 'journalctl -u ding' on pc for "bot <name> failed" or "skipping".`,
        );
      }
      return fresh.length / names.length;
    },
  },
  {
    cond: "bots/data/lectures.tsv holds 14 talks that @lectures has not posted.",
    fix: "add rows to bots/data/lectures.tsv: @lectures posts one a day and runs dry in under two weeks",
    grade: async () => {
      const rows = parseLectures(await Deno.readTextFile(LECTURES_PATH));
      const posted = new Set((await sql<{ url: string }[]>`
        select u.url from unnest(${rows.map((r) => r.url)}::text[]) u(url)
        where exists (
          select 1 from com where created_by = 'bot_lectures' and position(u.url in body) > 0)`)
        .map((r) => r.url));
      return rows.filter((r) => !posted.has(r.url)).length / 14;
    },
  },
  {
    cond: "Every cron ran inside twice its period.",
    fix:
      "a Deno.cron stopped or threw: run `select * from beat order by at` and see `journalctl -u ding` on pc for 'cron failed'",
    grade: async () => {
      const [{ n }] = await sql<{ n: number }[]>`
        select count(*)::int as n from beat b
        join unnest(${CRONS.map((c) => c.name)}::text[], ${CRONS.map((c) => c.periodS)}::int[]) c(name, period)
          using (name)
        where b.at > now() - 2 * c.period * interval '1 second'`;
      return n / CRONS.length;
    },
  },
  {
    cond: "The anonymous frontpage renders in 300ms.",
    fix: "GET / is slow or failing: run explain analyze on the feed query in feedPosts and check the load on pc",
    grade: async () => {
      const t0 = performance.now();
      const res = await app.request("/");
      await res.text();
      const ms = performance.now() - t0;
      if (res.status !== 200) throw new Error(`GET / answered HTTP ${res.status}`);
      return 300 / Math.max(ms, 1);
    },
  },
  {
    cond: "The dht ingested a row in the past 24h.",
    fix: "no signed row arrived: check `journalctl -u ding` on pc for 'dht ingest drop' and 'checkmark:' lines",
    // Newest row by the seq index. count(*) would scan the whole log.
    grade: async () => {
      const [row] = await sql<{ age: number }[]>`
        select extract(epoch from now() - seen_at)::float8 as age from dht order by seq desc limit 1`;
      return row ? 86400 / Math.max(row.age, 1) : 0;
    },
  },
  // NOTE: The status check grades no free disk space. Alternative: grade it here. It turns red in every project on the host when one disk fills.
  {
    cond: "The host has 10% of its RAM available.",
    fix: "pc is short of memory: run `systemctl status` and `ps aux --sort=-rss | head` on pc",
    grade: () => {
      const m = Deno.systemMemoryInfo();
      return Promise.resolve(m.available / m.total / 0.1);
    },
  },
  {
    cond: "ding used under one CPU core on average since it started.",
    fix:
      "ding burns CPU: run `top -p $(systemctl show -p MainPID --value ding)` on pc, then look for a hot loop in `journalctl -u ding`",
    // ding's own CPU, not the host's load: pc also runs vixing and three llama servers, and their load says nothing
    // about ding. cpuUsage counts every thread in microseconds.
    grade: () => {
      const { user, system } = process.cpuUsage();
      return Promise.resolve(performance.now() * 1000 / Math.max(user + system, 1));
    },
  },
  {
    cond: "The nightly pg_dump is under 26 hours old.",
    fix:
      "ding-backup stopped: run `systemctl status ding-backup` and `journalctl -u ding-backup` on pc, then `sudo systemctl start ding-backup`",
    // ding-backup on pc (/etc/nixos/flake.nix) writes here, and r2-backup copies ~/Developer to R2.
    grade: async () => {
      const { mtime } = await Deno.stat("/home/taylor/Developer/ding/nightly.dump");
      return (26 * 3600_000) / Math.max(Date.now() - mtime!.getTime(), 1);
    },
  },
  {
    cond: `The ?submit= tagger used under 80% of its daily cap of ${taggerCap.perDay} Haiku calls.`,
    fix:
      "the tagger is near its daily cap: look for a script hitting GET /?submit=, or raise taggerCap.perDay in server.tsx",
    grade: async () => {
      const [row] = await sql<{ n: number }[]>`
        select n from spend where name = 'tagger' and day = (now() at time zone 'utc')::date`;
      return (0.8 * taggerCap.perDay) / Math.max(row?.n ?? 0, 1);
    },
  },
  {
    cond: "DNS lookups answer, so ding can fetch link previews and /img.",
    fix:
      "Deno.resolveDns fails on this host, so fetchPublic refuses every page and image: see `journalctl -u ding` on pc for resolver errors",
    // fetchPublic resolves every host before it fetches, and refuses when the lookup throws.
    grade: async () => (await Deno.resolveDns("ding.bar", "A")).length,
  },
  {
    cond: "Cloudflare caches the anonymous frontpage.",
    fix: "the Cache Rule on the ding.bar zone is missing or off: create it from the hosting section of readme.md",
    // DYNAMIC and BYPASS mean that no rule made the page cacheable. MISS and EXPIRED mean that this request filled it.
    grade: async () => {
      const res = await fetch("https://ding.bar/", {
        headers: { accept: "text/html" },
        signal: AbortSignal.timeout(4_000),
      });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`expected HTTP 200 from https://ding.bar/, received ${res.status}`);
      const s = res.headers.get("cf-cache-status");
      return ["HIT", "MISS", "EXPIRED", "STALE", "UPDATING", "REVALIDATED"].includes(s ?? "") ? 1 : 0;
    },
  },
  {
    cond: "Every integration key is set.",
    fix: "set each key that `journalctl -u ding` on pc names as missing in /var/lib/ding/env, then restart ding",
    grade: () => {
      const missing = missingKeys(), all = Object.keys(INTEGRATIONS).length;
      if (missing.length) {
        console.error(
          `status: expected all ${all} integration keys in the environment, received ${
            all - missing.length
          }. Source: INTEGRATIONS in server.tsx. Fix: set these in /var/lib/ding/env on pc and restart ding.\n${
            missing.join("\n")
          }`,
        );
      }
      return Promise.resolve((all - missing.length) / all);
    },
  },
  {
    cond: "ding.bar runs GitHub's main within 10 minutes of a push.",
    fix:
      "ding-pull on pc is not deploying: read `journalctl -u ding-pull`. A stray file in ~/ding blocks it: `cd ~/ding && jj diff`",
    // ding-pull (/etc/nixos/flake.nix) moves ~/ding to main each minute and refuses while ~/ding holds an edit, which
    // only its own log shows. git's smart-HTTP ref listing needs no token and has no API rate limit.
    grade: async () => {
      const deployed = Deno.env.get("DENO_DEPLOYMENT_ID");
      if (!deployed) throw new Error("expected DENO_DEPLOYMENT_ID (the ding unit on pc sets it), received none");
      const res = await fetch("https://github.com/surprisetalk/ding.git/info/refs?service=git-upload-pack", {
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) throw new Error(`expected HTTP 200 from GitHub's ref listing, received ${res.status}`);
      const main = (await res.text()).match(/([0-9a-f]{40}) refs\/heads\/main\n/)?.[1];
      if (!main) throw new Error("expected a refs/heads/main line in GitHub's ref listing, received none");
      if (main === deployed) deployBehindSince = null;
      else deployBehindSince ??= Date.now();
      return 600_000 / Math.max(deployBehindSince === null ? 0 : Date.now() - deployBehindSince, 60_000);
    },
  },
];

const CHECK_TIMEOUT_MS = 5_000;

export const gradeAll = async (): Promise<{ cond: string; fix: string; grade: number }[]> => {
  const out = [];
  // One at a time: the frontpage timing must not queue behind the other checks on the 3-connection pool.
  for (const { cond, fix, grade } of checks) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const g = await Promise.race([
        grade(),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`no answer after ${CHECK_TIMEOUT_MS}ms`)), CHECK_TIMEOUT_MS);
        }),
      ]);
      if (!Number.isFinite(g)) throw new Error(`grade is ${g}, not a finite number`);
      // Floor, not round: 0.999 must not print as 1.
      out.push({ cond, fix, grade: Math.floor(g * 100) / 100 });
    } catch (e) {
      console.error(
        `status check "${cond}" failed to grade.\n\n    expected: a finite grade within ${CHECK_TIMEOUT_MS}ms\n    received: ${
          e instanceof Error ? e.message : e
        }\n    source: checks in server.tsx\n\nLikely fix: ${fix}.`,
      );
      out.push({ cond, fix, grade: 0 });
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
};

// /status is public. Every request inside 30 s shares one grading, so a request loop cannot hold the pool.
export const gradeMemo: { at: number; run: ReturnType<typeof gradeAll> | null } = { at: 0, run: null };

app.get("/status", async (c) => {
  if (!gradeMemo.run || Date.now() - gradeMemo.at > 30_000) {
    gradeMemo.at = Date.now();
    gradeMemo.run = gradeAll();
  }
  const body = Object.fromEntries((await gradeMemo.run).map(({ cond, grade }) => [cond, { "0": grade }]));
  c.header("cache-control", "no-store");
  return c.json(body, Object.values(body).every((v) => v["0"] >= 1) ? 200 : 503);
});

// Each cron registers ONLY in production (the ding unit on pc sets DENO_DEPLOYMENT_ID; it is unset locally and in tests,
// so none fires there or trips the test sanitizer). periodS must match the schedule.
// A cron that returns writes its beat; a cron that throws logs and writes none.
export const CRONS: { name: string; schedule: string; periodS: number; run: () => Promise<unknown> }[] = [
  {
    name: "ding-checkmark",
    schedule: "0 * * * *",
    periodS: 3600,
    // DING_ORG_SK lives on the main server. Moving this cron to a separate host keeps the trust root off the public
    // server. Marks go straight into the dht via ingestMsg, which skips an HTTP hop to db.ding.bar.
    run: () =>
      runCheckmark({
        sql,
        sink: async (rows) => {
          for (const row of rows) {
            try {
              await ingestMsg(row, { verify: true });
            } catch (e) {
              if (!(e instanceof DhtReject)) throw e;
              console.error(`checkmark: mark dropped — ${e.message}`);
            }
          }
        },
      }),
  },
  {
    name: "ding-prune-unverified",
    schedule: "17 3 * * *",
    periodS: 86400,
    // Unverified self-signups have no password, so they wrote no com row. A DM may still name one (com.usrs has no foreign
    // key), and visibleTo grants it by name: a named account stays, or the next holder of its name reads the DM.
    // `invited_by = name` limits it to self-signups (pending real invites stay). An org member stays too: Stripe bills
    // the seat until the owner removes it. A peer's signed DM can keep an old spelling of the name, so the names compare as
    // citext. No index serves that, but Postgres scans com once per run, not once per account, and the run is daily.
    run: async () => {
      const gone = await sql`
        delete from usr
        where email_verified_at is null and invited_by = name and orgs_r = '{}'
          and created_at < now() - interval '7 days'
          and not exists (select 1 from com, unnest(usrs) u where u::citext = name)
        returning name
      `;
      if (gone.length) console.log(`pruned ${gone.length} stale unverified signups`);
    },
  },
  { name: "ding-bots", schedule: "*/5 * * * *", periodS: 300, run: () => runBotFleet() },
  // stat_tag and stat_domain are snapshots, so something has to refresh them. Their chips are discovery
  // and their refresh_score term is slow reputation: 10 minutes of staleness is invisible.
  { name: "ding-refresh-stats", schedule: "*/10 * * * *", periodS: 600, run: refreshStats },
];

export const runCron = async ({ name, run }: (typeof CRONS)[number]): Promise<void> => {
  try {
    await run();
    await beat(name);
  } catch (e) {
    console.error(`${name} cron failed: ${e instanceof Error ? e.message : e}`);
  }
};

if (Deno.env.get("DENO_DEPLOYMENT_ID")) {
  for (const cron of CRONS) Deno.cron(cron.name, cron.schedule, () => runCron(cron));
}

export default app;
