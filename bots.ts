// Shared bot infrastructure for ding bots

import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import ipaddr from "ipaddr.js";
import { AwsClient } from "aws4fetch";
import { hex } from "./dht.ts";

// ---- Public fetch ----

// Tests serve their fixture pages on 127.0.0.1, so they add it here. Production code never does.
export const fetchGuard = { allow: new Set<string>() };

const MAX_HOPS = 5;

// fetch() for a URL a user chose. Every hop, the first and each redirect, must resolve only to public unicast
// addresses: no loopback, private, link-local (cloud metadata), or other special ranges. Known gap: fetch resolves
// the name again, so a DNS answer that changes between this check and the connect (DNS rebinding) gets through.
export const fetchPublic = async (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => {
  let next = new URL(url);
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (next.protocol !== "http:" && next.protocol !== "https:")
      throw new Error(`refused ${next.href}: only http and https`);
    const host = next.hostname.replace(/^\[|\]$/g, "");
    const ips = ipaddr.isValid(host) ? [host] : (await Promise.all(
      (["A", "AAAA"] as const).map((type) =>
        Deno.resolveDns(host, type, { signal: init.signal }).catch((e) => {
          if (e instanceof Deno.errors.NotFound) return [];
          throw e;
        })
      ),
    )).flat();
    if (!ips.length) throw new Error(`refused ${next.href}: ${host} has no A or AAAA record`);
    // ipaddr.js calls ::a.b.c.d (IPv4-compatible, inside ::/8) "unicast", so the IANA-reserved ::/8 is matched apart.
    const bad = ips.find((ip) => {
      if (fetchGuard.allow.has(ip)) return false;
      const addr = ipaddr.process(ip);
      return addr.range() !== "unicast" || (addr.kind() === "ipv6" && addr.match(ipaddr.IPv6.parseCIDR("::/8")));
    });
    if (bad) throw new Error(`refused ${next.href}: ${host} is ${bad}, not a public address`);
    const res = await fetch(next, { ...init, redirect: "manual" });
    const location = res.headers.get("location");
    // A 304 or 300 can carry a Location too, but only these five are redirects (fetch spec).
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    await res.body?.cancel();
    if (!URL.canParse(location, next))
      throw new Error(`refused ${next.href}: its redirect Location ${JSON.stringify(location)} is not a URL`);
    next = new URL(location, next);
  }
  throw new Error(`refused ${url}: more than ${MAX_HOPS} redirects`);
};

// Pages in ISO-8859-1 and other legacy charsets name them in content-type. An unknown label falls back to UTF-8.
export const decoderFor = (contentType: string): TextDecoder => {
  try {
    return new TextDecoder(/charset=["']?([\w-]+)/i.exec(contentType)?.[1]);
  } catch {
    return new TextDecoder();
  }
};

// The first `max` bytes of a body. A host that a user chose can stream forever, so every such read is bounded.
// `whole` is false when the body ran past `max`; the rest is cancelled, never read.
export const readCapped = async (body: ReadableStream<Uint8Array>, max: number) => {
  const chunks: Uint8Array[] = [];
  let size = 0, whole = true;
  try {
    for await (const chunk of body) {
      if (size + chunk.length > max) {
        chunks.push(chunk.subarray(0, max - size));
        size = max;
        whole = false;
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
  } catch (e) {
    throw new Error(`the body stopped after ${size} bytes: ${e instanceof Error ? e.message : e}`);
  }
  const bytes = new Uint8Array(size);
  chunks.reduce((at, chunk) => (bytes.set(chunk, at), at + chunk.length), 0);
  return { bytes, whole };
};

// ---- Bot API seam ----

export type Api = {
  // The bot's real `usr.name`, resolved from BOT_<N>_EMAIL against the database.
  botUsername: string;
  orgsR: string[];
  // The seam. feed, users and post are injected: runBotFleet hands over implementations backed
  // by server.tsx's feedPosts/createPost, so a bot action is a database call rather than an
  // in-process HTTP request that re-runs routing, middleware and a bcrypt auth every time.
  // Typed as a structural contract so bots.ts never imports server.tsx (that would be a
  // cycle: server.tsx -> bots/mod.ts -> bots/*.ts -> bots.ts).
  feed: (q: BotFeedQuery) => Promise<unknown[]>;
  users: (limit: number) => Promise<{ name: string; created_at: string }[]>;
  post: (body: string, opts: { parentCid?: number | null; labels?: string }) => Promise<boolean>;
  // The subset of `urls` that appear in this bot's own posts since `since` (epoch ms).
  posted: (urls: string[], since: number) => Promise<Set<string>>;
};

// Mirrors server.tsx's FeedQuery for the subset bots use. Kept structural on purpose.
type BotFeedQuery = {
  cid?: string | number | null;
  viewer?: string;
  orgsR?: string[];
  tags?: string[];
  usrs?: string[];
  mentions?: string[];
  reactionsOnly?: boolean;
  commentsOnly?: boolean;
  sort?: string;
  limit?: number;
  offset?: number;
};

// The paths bots build (`/c?usr=x&sort=new&limit=100&p=2`, `/c/123`) are the vocabulary every
// bot already speaks, so they stay — this turns one into a query instead of an HTTP request.
// Anything unrecognised throws rather than silently returning an empty feed.
const pathToQuery = (api: Api, path: string): BotFeedQuery => {
  const u = new URL(path, "http://x");
  const single = u.pathname.match(/^\/c\/(\d+)$/);
  if (!single && u.pathname !== "/c") throw new Error(`bot api: unsupported path ${path}`);
  const g = (k: string) => u.searchParams.getAll(k);
  const lim = +(u.searchParams.get("limit") ?? 25);
  return {
    cid: single ? single[1] : null,
    viewer: api.botUsername,
    orgsR: api.orgsR,
    tags: g("tag"),
    usrs: g("usr"),
    mentions: g("mention"),
    reactionsOnly: u.searchParams.get("reactions") === "1",
    commentsOnly: u.searchParams.get("comments") === "1",
    sort: u.searchParams.get("sort") ?? "hot",
    limit: lim,
    offset: +(u.searchParams.get("p") ?? 0) * lim,
  };
};

// ---- Freshness cutoff ----
// Hard 4h limit on candidate content age. Defence-in-depth so a broken dedup
// helper can only re-process up to 4h of content before the cutoff stops it.

export const MAX_AGE_MS = 4 * 60 * 60 * 1000;
export const isFresh = (ts: string | number | Date) => {
  const t = new Date(ts).getTime();
  if (!Number.isFinite(t)) throw new Error(`isFresh: invalid timestamp ${ts}`);
  return Date.now() - t < MAX_AGE_MS;
};

// ---- HTTP helpers ----

export async function getJson<T = unknown>(api: Api, path: string): Promise<T> {
  return await api.feed(pathToQuery(api, path)) as T;
}

export const firstMatch = (re: RegExp, s: string) => s.match(re)?.[1] || "";

export const slugTag = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);

export const pick = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

export const shuffle = <T>(arr: T[]): T[] => { // in-place Fisher-Yates; returns arr
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

export const dayNumber = () => todaySeed() - 20818; // daily-challenge day counter

export const BOT_UA = "ding-bot/1.0 (+https://ding.bar)";

// Fetch a feed or an API's answer as text. Throws on a network error, a timeout, a body that stalls, or a non-2xx.
export const fetchFeedText = async (url: string, ua: string, accept: string, timeoutMs: number) => {
  try {
    const init = { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": ua, accept } };
    const res = await fetchPublic(url, init);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const { bytes, whole } = await readCapped(res.body!, 10_000_000);
    if (!whole) throw new Error("more than 10 MB of body");
    return new TextDecoder().decode(bytes);
  } catch (e) {
    throw new Error(`expected HTTP 200 from ${url} within ${timeoutMs} ms, received ${(e as Error).message}`);
  }
};

// Worker-pool sweep over many feeds: fetch each concurrently (bounded), keep each
// feed's newest item inside the freshness window. One bad feed skips itself, never the sweep: these bots read dozens of
// uncurated public feeds, and a single oversized body (parser RangeError) must not take the whole run with it. Every feed
// failing means this host cannot reach them, so it throws.
export async function sweepFeeds<F, T>(
  sample: F[],
  concurrency: number,
  fetchOne: (f: F) => Promise<T[]>,
  ts: (item: T) => number,
  cutoff: number,
): Promise<T[]> {
  let idx = 0;
  const newest: T[] = [];
  const failures: string[] = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (idx < sample.length) {
        const f = sample[idx++];
        try {
          const fresh = (await fetchOne(f)).filter((i) => ts(i) > cutoff);
          fresh.sort((a, b) => ts(b) - ts(a));
          if (fresh[0]) newest.push(fresh[0]);
        } catch (err) {
          failures.push((err as Error).message);
          console.warn(`feed ${JSON.stringify(f)} failed: ${failures.at(-1)}`);
        }
      }
    }),
  );
  if (sample.length && failures.length === sample.length) {
    throw new Error(
      `sweepFeeds: expected at least 1 of ${sample.length} feeds to load, received 0 (last: ${
        failures.at(-1)
      }; likely fix: check this host's network and its DNS filter)`,
    );
  }
  return newest;
}

// Feeds double-encode (&amp;#39;), so decode to a fixpoint rather than once.
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const decodeEntities = (s: string) => {
  // fromCodePoint throws past U+10FFFF, so such an entity stays as it was.
  const char = (entity: string, code: number) => code <= 0x10FFFF ? String.fromCodePoint(code) : entity;
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => char(m, parseInt(h, 16)))
      .replace(/&#(\d+);/g, (m, d) => char(m, parseInt(d, 10)))
      .replace(/&([a-zA-Z]+);/g, (m, n) => Object.hasOwn(ENTITIES, n) ? ENTITIES[n] : m);
    if (next === s) return s;
    s = next;
  }
  return s;
};

// The content of each element with this name. `tag` is a regex source, such as "pubDate|published". It splits at the closing
// tags, because <tag>[\s\S]*?</tag> is quadratic on tags that never close, and a feed may be 10 MB. A bot runs inside the
// server, so that one feed stops every page. A self-closing tag, as in <link href="…"/>, has no content.
// NOTE: A raw < in an attribute hides its element. XML forbids it there. Alternative: read quoted values. A quote that
// never closes makes that quadratic again.
export const elements = (tag: string, xml: string): string[] => {
  const openRe = new RegExp(`<(?:${tag})(?:\\s[^<>]*)?(?<!/)>`, "i");
  return xml.split(new RegExp(`</(?:${tag})>`, "i")).slice(0, -1).flatMap((part) => {
    const open = openRe.exec(part);
    return open ? [part.slice(open.index + open[0].length).replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1")] : [];
  });
};

export const tagText = (tag: string, xml: string) => decodeEntities(elements(tag, xml)[0] ?? "").trim();

// Dedup reads the URLs in past posts up to the first space, so a link that holds one is posted with it encoded.
const encodeSpaces = (url: string) => url.trim().replace(/\s/g, encodeURIComponent);

// Atom <entry>: the title, and the link with no rel or rel=alternate. The others are the comments, edit and feed URLs.
export const atomTitleLink = (entry: string) => ({
  title: tagText("title", entry),
  link: encodeSpaces(decodeEntities(firstMatch(
    /href=["']([^"']+)["']/,
    [...entry.matchAll(/<link\s([^<>]*)>/g)].map((x) => x[1])
      .find((a) => /href=/.test(a) && (!/(^|\s)rel=/.test(a) || /(^|\s)rel=(["']?)alternate\2(?=[\s/]|$)/i.test(a))) ??
      "",
  ))),
});

// RSS <item>.
export const parseTitleLinkComments = (itemXml: string) => ({
  title: tagText("title", itemXml),
  link: encodeSpaces(tagText("link", itemXml)),
  comments: encodeSpaces(tagText("comments", itemXml)),
});

// ---- SVG glitch (clipart / emojiglitch) ----

type GlitchSvgOpts = {
  pathProb: number;
  pathAmp: number;
  hexProb: number;
  hexShift: number;
  decorate: (out: string, rng: () => number) => string; // extra elements injected before </svg>
};

// Jitter path coordinates + scramble hex colors, then append the caller's decorations.
// RNG call order is stable, so seeded (per-day deterministic) output stays reproducible.
function glitchSvg(svg: string, rng: () => number, o: GlitchSvgOpts): string {
  let out = svg.replace(
    /\bd="([^"]+)"/g,
    (_m, d: string) =>
      `d="${
        d.replace(/-?\d+\.?\d*/g, (n) => rng() < o.pathProb ? String(parseFloat(n) + (rng() - 0.5) * o.pathAmp) : n)
      }"`,
  );
  out = out.replace(
    /#([0-9a-fA-F]{6})/g,
    (_m, hex: string) =>
      rng() < o.hexProb
        ? "#" +
          hex.split("").map((c) => ((parseInt(c, 16) + Math.floor(rng() * o.hexShift)) % 16).toString(16)).join("")
        : `#${hex}`,
  );
  const i = out.lastIndexOf("</svg>");
  return i === -1 ? out : out.slice(0, i) + o.decorate(out, rng) + out.slice(i);
}

// The two glitch bots decorate with the same two primitives: ghosted copies of the glyph
// path, and random colour-noise rects.
export const dupeLayers = (
  out: string,
  rng: () => number,
  o: { count: number; jitter: number; rotate: number; scale?: boolean },
) => {
  const path = out.match(/<path[^>]*\/>/)?.[0] ?? "";
  let extras = "";
  for (let i = 0; i < o.count; i++) {
    const tx = ((rng() - 0.5) * o.jitter).toFixed(1), ty = ((rng() - 0.5) * o.jitter).toFixed(1);
    const rot = Math.floor(rng() * o.rotate * 2 - o.rotate);
    const scale = o.scale ? ` scale(${(0.8 + rng() * 0.3).toFixed(2)})` : "";
    extras += `<g transform="translate(${tx},${ty}) rotate(${rot})${scale}" opacity="${
      (0.1 + rng() * 0.2).toFixed(2)
    }">${path}</g>`;
  }
  return extras;
};

export const noiseRects = (
  rng: () => number,
  o: { count: number; w: () => number; h: () => number; x?: () => number; opacity: () => number },
) => {
  let extras = "";
  for (let i = 0; i < o.count; i++) {
    // Draw order is load-bearing: clipart seeds its rng, so reordering changes the artwork.
    const x = o.x?.() ?? 0, y = Math.floor(rng() * 36), w = o.w(), h = o.h();
    const rgb = [0, 0, 0].map(() => Math.floor(rng() * 256)).join(",");
    extras += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgb(${rgb})" opacity="${
      o.opacity().toFixed(2)
    }"/>`;
  }
  return extras;
};

// Fetch a twemoji SVG, glitch it, upload to R2; returns the public URL + source link.
export async function glitchTwemojiToR2(cp: string, rng: () => number, prefix: string, o: GlitchSvgOpts) {
  const url = `https://raw.githubusercontent.com/twitter/twemoji/master/assets/svg/${cp}.svg`;
  const glitched = glitchSvg(await fetchFeedText(url, BOT_UA, "image/svg+xml", 15_000), rng, o);
  const date = new Date().toISOString().slice(0, 10);
  const r2Url = await uploadToR2(new TextEncoder().encode(glitched), `${prefix}-${date}.svg`, "image/svg+xml");
  return { r2Url, src: `https://github.com/twitter/twemoji/blob/master/assets/svg/${cp}.svg` };
}

// ---- Reddit ----

const REDDIT_UA = "ding-bot/1.0 (+https://ding.bar; contact: taylor@ding.bar)";

// Reddit throttles aggressively; descriptive UA + single retry on 429 is polite enough.
async function redditFetch(url: string): Promise<Response> {
  const get = () =>
    fetch(url, {
      signal: AbortSignal.timeout(15_000),
      headers: { "User-Agent": REDDIT_UA, "Accept": "application/rss+xml, application/xml, text/xml, */*" },
    });
  let res = await get();
  if (res.status === 429) {
    await res.body?.cancel();
    // An HTTP-date or missing Retry-After falls back to a fixed 5s wait.
    const n = parseInt(res.headers.get("retry-after") ?? "", 10);
    const retryAfter = Number.isFinite(n) && n > 0 ? n : 5;
    console.warn(`Reddit 429, sleeping ${retryAfter}s then retrying`);
    await new Promise((r) => setTimeout(r, Math.min(retryAfter, 30) * 1000));
    res = await get();
  }
  return res;
}

const extractRedditImage = (html: string): string | null => {
  const u = decodeEntities(html);
  return u.match(/https:\/\/i\.redd\.it\/[^\s"'<>]+/)?.[0] ??
    u.match(/https:\/\/i\.imgur\.com\/[^\s"'<>]+/)?.[0] ??
    u.match(/<img[^<>]+src="([^"]+)"/)?.[1] ??
    null;
};

type RedditItem = { title: string; link: string; imageUrl: string | null; author: string; published: number };

const parseRedditEntries = (xml: string): RedditItem[] => {
  const items: RedditItem[] = [];
  for (const entry of elements("entry", xml)) {
    const { title, link } = atomTitleLink(entry);
    const content = elements("content", entry)[0] ?? "";
    const author = tagText("name", elements("author", entry)[0] ?? "");
    const published = +new Date(extractPubDate(entry) ?? 0);
    if (title && link) items.push({ title, link, imageUrl: extractRedditImage(content), author, published });
  }
  return items;
};

// ---- API helpers ----

// How far back URL dedup looks. Every feed these bots read is a "recent items" feed and the item
// freshness cutoff is 4–24h, so 30 days is a wide margin against a URL resurfacing.
const DEDUP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// My own rows of the last MAX_AGE_MS, newest-first. filter selects the kind:
// "&comments=1" -> char_length(body) > 1, "&reactions=1" -> single-grapheme votes, "" -> root posts.
// The window is enough because each caller acts only on posts or users that pass isFresh, and a reply is newer than its
// parent. At 10 posts a minute (POST_RATE_MAX) it holds at most 2,400 rows, under the 5,000 read here.
export const myRecent = async <T>(api: Api, filter: string) => {
  const since = Date.now() - MAX_AGE_MS;
  const out: (T & { created_at: string })[] = [];
  for (let p = 0; p < 50; p++) {
    const rows = await getJson<(T & { created_at: string })[]>(
      api,
      `/c?usr=${api.botUsername}${filter}&sort=new&limit=100&p=${p}`,
    );
    for (const r of rows) {
      if (new Date(r.created_at).getTime() < since) return out;
      out.push(r);
    }
    if (rows.length < 100) return out;
  }
  throw new Error(
    `myRecent: expected the rows of @${api.botUsername} (filter "${filter}") since ${
      new Date(since).toISOString()
    } to end within 50 pages of 100, received 50 full pages; likely fix: find out why this bot posts so much`,
  );
};

const cidsOf = async (api: Api, filter: string) =>
  new Set((await myRecent<{ parent_cid: number }>(api, filter)).map((r) => r.parent_cid));

export const getAnsweredCids = (api: Api) => cidsOf(api, "&comments=1");

// Dedup for voting bots. `comments=1` filters char_length(body) > 1, so single-grapheme
// votes are invisible to getAnsweredCids — a voter that only checks it re-judges the same
// posts every tick and toggles its own votes off (the bug that plagued bot_critic).
const getReactedCids = (api: Api) => cidsOf(api, "&reactions=1");

export async function getLastPostAge(api: Api, opts: { replies?: boolean } = {}): Promise<number> {
  const qs = opts.replies ? "&comments=1" : "";
  // sort=new is load-bearing: the default hot sort returns the hottest post, whose age
  // reads as stale and defeats every gap-based throttle built on this probe.
  const posts = await getJson<{ created_at: string }[]>(api, `/c?usr=${api.botUsername}&sort=new&limit=1${qs}`);
  if (!posts.length) return Infinity;
  return Date.now() - new Date(posts[0].created_at).getTime();
}

// Looks up only the candidates, so the cost does not grow with the bot's history: a walk of every
// recent post hit its 5,000-row cap once bot_blogs passed 5,000 posts in 30 days.
export const getPostedUrls = (api: Api, urls: string[], opts: { since?: number } = {}) =>
  api.posted(urls, opts.since ?? Date.now() - DEDUP_WINDOW_MS);

type FeedItem = { link: string; commentsUrl?: string; body: string; tags: string };

// <updated> counts only without a publication date, so an edited old entry is not new.
export const extractPubDate = (itemXml: string): string | null =>
  tagText("pubDate|published|dc:date", itemXml) || tagText("updated", itemXml) || null;

export async function rssBot(api: Api, opts: {
  feedUrl: string;
  itemTag?: string; // "entry" in Atom
  parseItem: (xml: string) => FeedItem | null;
  max?: number;
}) {
  // Dedup spans the last 30 days (DEDUP_WINDOW_MS). Feed-item 4h cutoff is the safety net
  // against runaway re-posts, but a stale URL can still resurface with a fresh pubDate
  // (HN front-page churn, etc.) so dedup must be wider than the cutoff.
  const xml = await fetchFeedText(opts.feedUrl, BOT_UA, "*/*", 15_000);
  const rawItems = elements(opts.itemTag ?? "item", xml);
  if (!rawItems.length) {
    throw new Error(
      `rssBot: expected at least 1 item from ${opts.feedUrl}, received none in ${
        JSON.stringify(xml.slice(0, 80))
      }; likely fix: open the URL and check for a block page or a new format`,
    );
  }
  let stale = 0, undated = 0;
  const items: FeedItem[] = [];
  for (const itemXml of rawItems) {
    const pubDate = extractPubDate(itemXml);
    if (!pubDate) {
      undated++;
      continue;
    }
    if (!isFresh(pubDate)) {
      stale++;
      continue;
    }
    const parsed = opts.parseItem(itemXml);
    if (parsed) items.push(parsed);
  }
  if (stale || undated) console.log(`Filtered ${stale} stale, ${undated} undated items`);
  const posted = await getPostedUrls(api, items.flatMap((i) => i.commentsUrl ? [i.link, i.commentsUrl] : [i.link]));
  const todo = items.filter((i) => !posted.has(i.link) && !(i.commentsUrl && posted.has(i.commentsUrl)));
  console.log(`Found ${todo.length} new items to post`);
  let attempted = 0, landed = 0;
  for (const it of todo.slice(0, opts.max ?? 10)) {
    console.log(`Posting: ${it.body.slice(0, 60)}`);
    attempted++;
    if (await post(api, it.body, it.tags)) landed++;
  }
  requireLanded(api, "posts", attempted, landed);
}

// createPost rejects a body over 4096 code points, so clip counts code points. The "…" comes on top of max.
export const clip = (s: string, max = 4095) => {
  const cs = [...s];
  return cs.length > max ? cs.slice(0, max).join("") + "…" : s;
};

export const post = (api: Api, body: string, tags: string) => api.post(body, { labels: tags });

export const reply = (api: Api, parentCid: number, body: string) => api.post(body, { parentCid });

// A run that attempted work and landed nothing must not beat as finished.
export const requireLanded = (api: Api, what: string, attempted: number, landed: number) => {
  if (attempted && !landed) {
    throw new Error(
      `@${api.botUsername}: ${attempted} ${what} attempted, none landed; likely fix: check rate limit, bot credentials, and that the parent still exists`,
    );
  }
};

// Reply attempts per run for a bot that answers every candidate. createPost refuses the 11th post in a minute.
export const MAX_REPLIES = 9;

export type Post = {
  cid: number;
  parent_cid: number | null;
  body: string;
  created_by: string | null;
  created_at: string;
};

async function fetchPost(api: Api, cid: number): Promise<Post | null> {
  const items = await getJson<Post[]>(api, `/c/${cid}`);
  return items[0] || null;
}

// The one bare-URL pattern: formatBody's links, firstLink, and (as a copy) the previews in public/client.js use it.
// 1. "https://x.org—dash" and "https://x.org's" end at x.org: after the mark come only letters, digits, and more marks.
// 2. Any other host is taken whole, as a browser reads it, so "https://x.org,.evil.example" is no link to x.org. The path
//    ends at a quote or angle bracket. Both end before a joiner and a second URL, as in "https://x.org,https://y.org".
//    Both keep parentheses that balance, up to two deep. The path also keeps a "(" that nothing closes, as in "?a=(b".
export const BARE_URL =
  /https?:\/\/(?:[^\s<>\/?#\\@*'"`|&;,!—–…、，\p{Ps}\p{Pe}\p{Pi}\p{Pf}]+(?=[>*'"`|&;,!—–…、，\p{Ps}\p{Pe}\p{Pi}\p{Pf}][>*'"`|&;,!—–…、，\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{L}\p{M}\p{Nd}\-]*(?![^\s<\/?#\\]))|(?:[^\s<)\/?#\\]*@)?(?:(?![\](),;|*'—]https?:\/\/)(?:[^\s<()\/?#\\]|\((?:[^\s<()\/?#\\]|\([^\s<()\/?#\\]*\))*\)))+(?:[\/?#\\](?:(?![\](),;|*'—]https?:\/\/)(?:[^\s<>"()]|\((?:[^\s<>"()]|\([^\s<>"()]*\))*\)|\())*)?)/u;

// Trailing punctuation belongs to the prose around a URL: "(see https://x.org/a)." or "**https://x.org/a**,".
// A closing bracket stays when the URL opened it, as in https://en.wikipedia.org/wiki/Foo_(bar).
export const trimUrl = (url: string): string => {
  const open = (o: string, c: string) => url.split(o).length - url.split(c).length;
  const spare: Record<string, number> = { ")": open("(", ")"), "]": open("[", "]") };
  // Not url.replace(/[…]+$/): that is quadratic in a run of punctuation.
  let end = url.length;
  for (; ".,;:!?*'\"`>)]—–…“”‘’«»、，。".includes(url[end - 1]) && !(spare[url[end - 1]] >= 0); end--)
    if (url[end - 1] in spare) spare[url[end - 1]]++;
  return url.slice(0, end);
};

export const firstLink = (body: string): string | null => {
  const url = body.match(BARE_URL)?.[0];
  return url ? trimUrl(url) : null;
};

export function isLinkPost(body: string): boolean {
  if (!/https?:\/\//.test(body)) return false;
  return body.replace(/https?:\S+/g, "").trim().length < 140;
}

export async function extractArticle(
  url: string,
): Promise<{ title: string; text: string } | null> {
  const res = await fetchPublic(url, {
    headers: { "user-agent": "Mozilla/5.0 ding-reader" },
    signal: AbortSignal.timeout(10_000),
  });
  const ct = res.headers.get("content-type") || "";
  if (!res.ok || !ct.includes("html") || !res.body) {
    await res.body?.cancel();
    throw new Error(`expected HTTP 200 with an HTML body, received HTTP ${res.status} ${ct || "with no content-type"}`);
  }
  // Like fetchPage: the first 1 MB holds the article, and the rest of a page could fill the process's memory.
  const html = decoderFor(ct).decode((await readCapped(res.body, 1_000_000)).bytes);
  const doc = parseHTML(html).document as unknown as Document;
  const article = new Readability(doc).parse();
  if (!article?.content) return null;
  const cdoc = parseHTML(`<div id=__r>${article.content}</div>`).document as unknown as Document;
  const paras: string[] = [];
  cdoc.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre").forEach((el: Element) => {
    const t = (el.textContent || "").replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, " ").trim();
    if (!t) return;
    const tag = el.tagName.toLowerCase();
    if (tag === "li") paras.push(`- ${t}`);
    else if (/^h[1-6]$/.test(tag)) paras.push(`${tag === "h1" ? "#" : "##"} ${t}`);
    else paras.push(t);
  });
  const text = paras.join("\n\n").trim();
  if (text.length < 100) return null;
  return { title: (article.title ?? "").trim(), text };
}

export function extractImageUrl(body: string): string | null {
  return body.match(/https?:\/\/[^\s]+\.(?:jpe?g|png|gif|webp|svg)(?:\?[^\s]*)?(?![a-z0-9\/-]|\.[a-z0-9])/i)?.[0] ??
    null;
}

// i.ding.bar is served by this same process, which only proxies `${R2_PUBLIC_URL}/i/<seg>`. Reading R2 directly skips the
// round trip out through cloudflared and back. No R2_PUBLIC_URL means a standalone run (`deno task bot dither`), where
// i.ding.bar resolves normally.
const SELF_IMG_PREFIX = "https://i.ding.bar/";
export function directImageUrl(url: string): string {
  const r2 = Deno.env.get("R2_PUBLIC_URL");
  if (!r2 || !url.startsWith(SELF_IMG_PREFIX)) return url;
  return `${r2}/i/${url.slice(SELF_IMG_PREFIX.length)}`;
}

export async function resolveTextContent(
  api: Api,
  comment: { cid: number; parent_cid: number | null; body: string },
): Promise<string> {
  const cleaned = comment.body.replace(/@\S+/g, "").trim();
  if (cleaned.length > 5) return cleaned;
  if (comment.parent_cid) {
    const parent = await fetchPost(api, comment.parent_cid);
    if (parent?.body) return parent.body; // a deleted post has an empty body
  }
  return comment.body;
}

// ---- R2 upload ----

export class R2Conflict extends Error {}

export async function uploadToR2(
  data: Uint8Array,
  filename: string,
  contentType: string,
  keyPrefix = "bots/",
  // Bots reuse keys on purpose (a date-stamped clipart run overwrites its own object), so
  // overwrite stays the default. Uploads whose key comes from the client pass true.
  noOverwrite = false,
): Promise<string> {
  const endpoint = Deno.env.get("R2_ENDPOINT");
  const accessKey = Deno.env.get("R2_ACCESS_KEY_ID");
  const secretKey = Deno.env.get("R2_SECRET_ACCESS_KEY");
  const bucket = Deno.env.get("R2_BUCKET");
  const publicUrl = Deno.env.get("R2_PUBLIC_URL");

  if (!endpoint || !accessKey || !secretKey || !bucket || !publicUrl) {
    const unset = Object.entries({
      R2_ENDPOINT: endpoint,
      R2_ACCESS_KEY_ID: accessKey,
      R2_SECRET_ACCESS_KEY: secretKey,
      R2_BUCKET: bucket,
      R2_PUBLIC_URL: publicUrl,
    }).filter(([, v]) => !v).map(([k]) => k);
    throw new Error(
      `uploadToR2: expected all five R2_* variables, received unset: ${
        unset.join(", ")
      }. fix: set them in /var/lib/ding/env on pc and rerun.`,
    );
  }

  const key = `${keyPrefix}${filename}`;
  const url = `${endpoint}/${bucket}/${key}`;

  const headers: Record<string, string> = {
    "content-type": contentType,
    // Without this header aws4fetch signs s3 requests as UNSIGNED-PAYLOAD.
    "x-amz-content-sha256": hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource))),
  };
  // R2 conditional write: the PUT fails with 412 if the key already exists. One round trip
  // and atomic, so two uploads racing for the same key can't both win.
  if (noOverwrite) headers["if-none-match"] = "*";

  // Sign only: aws.fetch would retry up to 10 times. allHeaders signs content-type, which aws4fetch leaves out by default.
  const req = await new AwsClient({ accessKeyId: accessKey, secretAccessKey: secretKey, service: "s3", region: "auto" })
    .sign(url, { method: "PUT", headers, body: data as BodyInit, aws: { allHeaders: true } });

  const res = await fetch(req, {
    signal: AbortSignal.timeout(30_000),
  }).catch((err) => {
    throw new Error(
      `R2 upload of key ${key} to ${endpoint} failed within the 30000 ms bound: ${(err as Error).message}. ` +
        `Expected a response from R2_ENDPOINT; check network and R2_ENDPOINT, then retry.`,
    );
  });
  if (noOverwrite && res.status === 412) {
    await res.body?.cancel();
    throw new R2Conflict(`R2 key ${key} already exists — nothing was overwritten.`);
  }
  if (!res.ok) {
    throw new Error(
      `uploadToR2: expected HTTP 2xx for PUT ${key} to ${endpoint}, received ${res.status} ${
        (await res.text()).slice(0, 300)
      }. fix: a 403 means R2_ACCESS_KEY_ID or R2_SECRET_ACCESS_KEY is wrong; a 404 means R2_BUCKET or R2_ENDPOINT is wrong.`,
    );
  }

  return `${publicUrl}/${key}`;
}

// ---- Syllables ----

export function countSyllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return 0;
  if (w.length <= 2) return 1;

  let count = 0;
  let prevVowel = false;
  const vowels = "aeiouy";

  for (let i = 0; i < w.length; i++) {
    const isVowel = vowels.includes(w[i]);
    if (isVowel && !prevVowel) count++;
    prevVowel = isVowel;
  }

  if (w.endsWith("e") && !w.endsWith("le") && w.length > 3) count--;
  if (w.endsWith("ed") && w.length > 3 && !w.endsWith("ted") && !w.endsWith("ded")) count--;
  if (w.endsWith("es") && w.length > 3 && !("shxz".includes(w[w.length - 3]))) count--;
  if (w.endsWith("tion") || w.endsWith("sion")) count++;
  for (const d of ["ia", "io", "eo", "ua", "uo"]) if (w.includes(d)) count++;

  return Math.max(1, count);
}

// ---- Seeded RNG ----

export function seededRng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

export function todaySeed(): number {
  return Math.floor(Date.now() / 86_400_000);
}

// ---- Candidate picking ----

type Candidate = {
  cid: number;
  parent_cid: number | null;
  body: string;
  created_by: string | null; // null for a foreign author
  created_at: string;
  c_comments: number;
  usrs: string[];
  orgs: string[];
};

// The shared "worth replying to" filter: not mine, not already handled, fresh, and with
// enough prose left once URLs are stripped. Ranks posts with fewer replies first (spreads
// bots across threads), random tiebreak.
export async function pickCandidates(
  api: Api,
  answered: Set<number>,
  opts: {
    pool?: number;
    minBodyLen?: number;
    excludeLinkPosts?: boolean;
    excludeBots?: boolean;
    reacted?: Set<number>;
    extra?: (p: Candidate) => boolean;
  } = {},
): Promise<Candidate[]> {
  const limit = opts.pool ?? 50;
  const [top, comments] = await Promise.all([
    getJson<Candidate[]>(api, `/c?sort=new&limit=${limit}`),
    getJson<Candidate[]>(api, `/c?sort=new&comments=1&limit=${limit}`),
  ]);
  const seen = new Set<number>();
  return [...top, ...comments]
    .filter((p) =>
      !seen.has(p.cid) && !!seen.add(p.cid) &&
      p.created_by !== api.botUsername &&
      !answered.has(p.cid) &&
      !opts.reacted?.has(p.cid) &&
      !(opts.excludeBots && p.created_by?.startsWith("bot_")) &&
      isFresh(p.created_at) &&
      p.body.replace(/https?:\S+/g, "").trim().length >= (opts.minBodyLen ?? 30) &&
      (opts.excludeLinkPosts === false || !isLinkPost(p.body)) &&
      (opts.extra?.(p) ?? true)
    )
    .map((p) => ({ p, c: Number(p.c_comments ?? 0), r: Math.random() }))
    .sort((a, b) => a.c - b.c || a.r - b.r)
    .map(({ p }) => p);
}

export async function personaBot(api: Api, opts: { system: string }) {
  const ageMin = (await getLastPostAge(api, { replies: true })) / 60_000;
  if (ageMin < 240) {
    console.log(`Last reply ${Math.round(ageMin)}min ago, skipping`);
    return;
  }
  const answered = await getAnsweredCids(api);
  const candidates = await pickCandidates(api, answered);
  console.log(`Found ${candidates.length} candidates`);
  const [p] = candidates;
  if (!p) return;
  const text = await claude(p.body, { system: opts.system, maxTokens: 50 });
  requireLanded(api, `reply to cid=${p.cid}`, 1, Number(await reply(api, p.cid, text)));
  console.log(`Replied to cid=${p.cid}: ${text.slice(0, 60)}...`);
}

// NOTE: Two ticks of the */5 ding-bots cron. A skipped post leaves no trace, so a 4-hour window judged it 48 times, and
// "one in ten" became certain. Alternative: store the judged cids. It needs new state. This way a post can be judged
// twice, and none is judged when the fleet misses two ticks.
const JUDGE_MS = 10 * 60_000;

// One claude() call judges a batch of fresh posts; each verdict name maps to an action.
// Used by critic and the janky crew. Dedup spans replies AND single-grapheme votes.
// Action contract: null/undefined = declined by design, no POST attempted;
// false = POST attempted and failed (api.post logged the status); else = landed.
export async function verdictBot(api: Api, opts: {
  system: string; // must demand ONLY a JSON array: [{"cid":123,"verdict":"...","note":"..."}]
  verdicts: Record<string, (api: Api, p: Post, note?: string) => unknown>;
  maxActions?: number; // keep POSTs-per-verdict × maxActions under POST_RATE_MAX (10/min)
  temperature?: number;
}) {
  const [answered, reacted] = await Promise.all([getAnsweredCids(api), getReactedCids(api)]);
  // bot_% authors excluded: verdict bots reacting to each other's replies would chain
  // one Haiku call per bot per 5-min tick with no terminating condition.
  const candidates = (await pickCandidates(api, answered, {
    pool: 40,
    minBodyLen: 20,
    excludeBots: true,
    reacted,
    // NOTE: A post that names @users or *orgs stays out of the shared prompt, or a public note could quote it.
    // Alternative: one call per private post. The bots could then answer DMs, but each one costs a call.
    extra: (p) => !p.usrs.length && !p.orgs.length && Date.now() - +new Date(p.created_at) < JUDGE_MS,
  })).slice(0, 10);
  console.log(`Judging ${candidates.length} candidates`);
  if (!candidates.length) return;
  const prompt = candidates.map((p) => `cid=${p.cid}\n${p.body.slice(0, 500)}\n---`).join("\n");
  const raw = await claude(prompt, { system: opts.system, temperature: opts.temperature, maxTokens: 800 });
  const m = raw.match(/\[[\s\S]*\]/);
  if (!m) throw new Error(`verdictBot: non-JSON verdicts: ${raw.slice(0, 200)}`);
  let verdicts: { cid: number | string; verdict: string; note?: string }[];
  try {
    verdicts = JSON.parse(m[0]);
  } catch (e) {
    throw new Error(`verdictBot: unparseable verdicts (${e}): ${m[0].slice(0, 200)}`);
  }
  if (verdicts.some((v) => typeof v !== "object" || v === null || Array.isArray(v))) {
    throw new Error(
      `verdictBot: expected a JSON array of {cid,verdict,note} objects from claude reply, received ${
        m[0].slice(0, 200)
      }`,
    );
  }
  const max = opts.maxActions ?? 8;
  const byCid = new Map(candidates.map((p) => [p.cid, p]));
  let acted = 0, attempted = 0, landed = 0, declined = 0, skipped = 0;
  for (const v of verdicts) {
    // hasOwn: the model's verdict string must not resolve to an Object.prototype method such as "constructor".
    const act = Object.hasOwn(opts.verdicts, v.verdict) ? opts.verdicts[v.verdict] : undefined,
      p = byCid.get(Number(v.cid));
    if (!act || !p) {
      skipped++;
      continue;
    }
    byCid.delete(p.cid); // a duplicate verdict for the same cid would toggle the vote back off
    if (++acted > max) {
      console.log(`Capped at ${max} actions, dropped the rest`);
      break;
    }
    const r = await act(api, p, v.note);
    if (r == null) {
      declined++;
      continue;
    }
    attempted++;
    if (r === false) continue;
    landed++;
    console.log(`${v.verdict} on cid=${p.cid}`);
  }
  console.log(`Landed ${landed}/${attempted} POSTs (${declined} declined, ${skipped} skipped/unknown)`);
  requireLanded(api, "verdict posts", attempted, landed);
}

// A category-carrying link-aggregator RSS feed (lobste.rs, tildes.net): item tags come from
// <category> elements, body is title / link / "<Label>: <comments url>".
export const categoryRssBot = (
  api: Api,
  o: { feedUrl: string; label: string; prefixTags?: string },
) =>
  rssBot(api, {
    feedUrl: o.feedUrl,
    parseItem: (x) => {
      const { title, link, comments } = parseTitleLinkComments(x);
      if (!title || !link) return null;
      const cats = elements("category", x).map((t) => t.toLowerCase().replace(/\s+/g, "-"));
      return {
        link,
        commentsUrl: comments,
        body: `${title}\n\n${link}${comments ? `\n\n${o.label}: ${comments}` : ""}`,
        tags: `${o.prefixTags ? o.prefixTags + " " : ""}${cats.map((t) => `#${t}`).join(" ")} #bot`.trim(),
      };
    },
  });

// Sample subreddits and post up to `maxPosts` fresh unseen entries.
// `perFeed: "newest"` (bot_reddit) keeps only each sub's newest item, so one loud sub can't
// take every slot. `perFeed: "all"` (bot_hmmm, one sub) keeps the whole fresh list, so a run
// whose newest item is already posted falls through to the next one instead of posting nothing.
export async function redditBot(api: Api, opts: {
  subs: string[];
  sample?: number;
  maxPosts?: number;
  freshnessMs?: number;
  perFeed?: "newest" | "all";
  selftext?: boolean;
}) {
  const TIMEOUT = 15_000;
  const sample = shuffle([...opts.subs]).slice(0, opts.sample ?? opts.subs.length);
  console.log(`Sampling ${sample.length} of ${opts.subs.length} subreddits: ${sample.join(", ")}`);

  const cutoff = Date.now() - (opts.freshnessMs ?? 24 * 60 * 60 * 1000);
  // One sub can fail and the run goes on. Every sub failing means Reddit blocks this host (429s since the move to
  // pc), and a run that fetched nothing must not beat as finished.
  const failures: string[] = [];
  const fetchSub = async (sub: string) => {
    try {
      const res = await redditFetch(`https://www.reddit.com/r/${sub}/.rss`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      // A block page can answer 200 with HTML. Only an Atom <feed> counts as a loaded feed.
      if (!/<feed[\s>]/.test(xml)) throw new Error(`HTTP 200 without an Atom <feed>: ${xml.slice(0, 80)}`);
      return parseRedditEntries(xml).map((i) => ({ sub, ...i }));
    } catch (err) {
      console.warn(`r/${sub} fetch error: ${(err as Error).message}`);
      failures.push((err as Error).message);
      return [];
    }
  };
  const fresh = opts.perFeed === "all"
    ? (await Promise.all(sample.map(fetchSub))).flat().filter((i) => i.published > cutoff)
    : await sweepFeeds(sample, 4, fetchSub, (i) => i.published, cutoff);
  console.log(`Fetched ${fresh.length} fresh entries`);
  if (failures.length === sample.length) {
    throw new Error(
      `redditBot: expected at least 1 of ${sample.length} subreddit feeds to load, received 0 (last: ${
        failures.at(-1)
      }; source: https://www.reddit.com/r/<sub>/.rss; likely fix: Reddit blocks this host's IP, see the OAuth entry in todo.md)`,
    );
  }

  const posted = await getPostedUrls(api, fresh.map((i) => i.link));
  const todo = fresh.filter((i) => !posted.has(i.link)).sort((a, b) => b.published - a.published);
  const max = opts.maxPosts ?? 3;
  console.log(`${todo.length} new items after dedup; posting up to ${max}`);

  let attempted = 0, landed = 0;
  for (const it of todo.slice(0, max)) {
    const lines = [it.title];
    if (opts.selftext !== false) {
      // A body that stalls mid-read costs this post its selftext, not the whole sweep.
      const selftext = await fetch(it.link.replace(/\/?$/, "/") + ".json", {
        signal: AbortSignal.timeout(TIMEOUT),
        headers: { "User-Agent": REDDIT_UA, "Accept": "application/json" },
      })
        .then(async (r) =>
          r.ok
            ? ((await r.json())?.[0]?.data?.children?.[0]?.data?.selftext ?? "").trim()
            : (console.warn(`selftext fetch failed for ${it.link}: ${r.status}`), "")
        )
        .catch((err) => (console.warn(`selftext fetch error for ${it.link}: ${err.message}`), ""));
      // The cut leaves room for the title, links and credit.
      if (selftext) lines.push("", clip(selftext, 3000));
    }
    lines.push("", it.link);
    if (it.imageUrl) lines.push("", it.imageUrl);
    lines.push("", `via ${it.author} on r/${it.sub}`);
    console.log(`Posting: ${it.title.slice(0, 60)}... (r/${it.sub})`);
    attempted++;
    if (await post(api, lines.join("\n"), `#reddit #${slugTag(it.sub)} #bot`)) landed++;
    else console.error(`Failed to post: ${it.title}`);
  }
  requireLanded(api, "posts", attempted, landed);
}

// Scan the fresh public feed and reply where `match` recognises something. The scan/filter/
// cap/log shell is identical across bots; only the recogniser and the reply copy differ.
export async function scanBot(
  api: Api,
  opts: { match: (text: string) => string | null },
) {
  const answered = await getAnsweredCids(api);
  console.log(`Already answered ${answered.size} posts in last 4h`);
  const posts = await getJson<Post[]>(api, `/c?sort=new&limit=50`);
  let replies = 0, attempts = 0;
  for (const post of posts) {
    if (replies >= 3) break;
    if (post.created_by?.startsWith("bot_") || answered.has(post.cid) || !isFresh(post.created_at)) continue;
    const body = opts.match(post.body.replace(/https?:\/\/\S+/g, "").replace(/@\S+/g, "").trim());
    if (!body) continue;
    console.log(`Replying to cid=${post.cid}`);
    attempts++;
    if (await reply(api, post.cid, body)) replies++;
  }
  requireLanded(api, "replies", attempts, replies);
  console.log(`Replied to ${replies} posts`);
}

// Fresh, unanswered posts and comments that @-mention this bot. The single source of
// the mention query — every mention-driven harness below builds on it.
// TWO fetches on purpose: `/c`'s `comments=1` selects `parent_cid is not null`, i.e.
// comments INSTEAD OF roots, not in addition to them. One query can't see both, and a bot
// summoned from a brand-new post is the common case.
export async function unansweredMentions<T extends Post>(api: Api): Promise<T[]> {
  const answered = await getAnsweredCids(api);
  console.log(`Already answered ${answered.size} posts in last 4h`);
  const q = `/c?mention=${api.botUsername}&sort=new&limit=20`;
  const posts = (await Promise.all([getJson<T[]>(api, q), getJson<T[]>(api, `${q}&comments=1`)])).flat();
  // NOTE: A bot summons another only with a bare @name, as bots/summoner.ts posts it. A reply inherits its parent's
  // mentions, so two bots named on one post would otherwise answer each other forever. Alternative: ignore every bot_
  // author. It breaks the summoner.
  const todo = posts.filter((p) =>
    p.created_by !== api.botUsername && !answered.has(p.cid) && isFresh(p.created_at) &&
    (!p.created_by?.startsWith("bot_") || p.body.trim() === `@${api.botUsername}`)
  );
  console.log(`Found ${todo.length} unanswered @${api.botUsername} posts`);
  return todo;
}

// Replies to fresh unanswered @mentions. respond returns the reply body, or null to skip a
// post — decide that CHEAPLY: a skipped mention is never marked answered, so it comes back
// on every tick for the full MAX_AGE_MS window. Counts successful replies up to max.
export async function mentionResponderBot(api: Api, opts: {
  max?: number;
  respond: (post: Post) => string | null | Promise<string | null>;
}) {
  let replies = 0, attempts = 0;
  for (const p of await unansweredMentions(api)) {
    if (replies >= (opts.max ?? 10)) break;
    const body = await opts.respond(p);
    if (!body) {
      console.log(`cid=${p.cid}: nothing to say, skipping`);
      continue;
    }
    console.log(`Replying to cid=${p.cid}`);
    attempts++;
    if (await reply(api, p.cid, body)) replies++;
  }
  console.log(`Replied to ${replies} posts`);
  // Every reply bounced (rate limit, deleted parent, 5xx). `max` bounds successes, not work,
  // so staying quiet here would burn a full run's worth of respond() calls per tick and still
  // report a green run to the fleet.
  requireLanded(api, "replies", attempts, replies);
}

// Answers @mentions that carry (or reply to) an image: fetch the image bytes, run
// transform, reply with its text — or upload {bytes,ext,contentType} to R2 and reply
// with the public URL.
export async function imageMentionBot(api: Api, opts: {
  transform: (
    imageBytes: Uint8Array,
  ) => Promise<string | { bytes: Uint8Array; ext: string; contentType: string }>;
}) {
  let replies = 0;
  const failures: string[] = [];
  for (const post of await unansweredMentions(api)) {
    const imageUrl = extractImageUrl(post.body) ??
      (post.parent_cid ? extractImageUrl((await fetchPost(api, post.parent_cid))?.body ?? "") : null);
    if (!imageUrl) {
      console.log(`cid=${post.cid}: no image found, skipping`);
      continue;
    }
    if (replies + failures.length >= 5) break;
    // One bad image must not abort the remaining mentions, so every attempt is caught and
    // collected — the throw below reports them all at once.
    const src = directImageUrl(imageUrl);
    console.log(`cid=${post.cid}: processing ${src}`);
    try {
      const imgRes = await fetchPublic(src, {
        headers: { "User-Agent": "ding/1.0" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!imgRes.ok || !imgRes.body) {
        await imgRes.body?.cancel();
        throw new Error(`HTTP ${imgRes.status}`);
      }
      // POST /i takes at most 25 MB, so every image hosted on ding fits.
      const img = await readCapped(imgRes.body, 25 * 1024 * 1024);
      if (!img.whole) throw new Error("expected an image of at most 25 MB, received more");
      const out = await opts.transform(img.bytes);
      let body: string;
      if (typeof out === "string") body = out;
      else {
        body = await uploadToR2(
          out.bytes,
          // The mention can be a DM, so the picture's public URL must not be guessable.
          `${api.botUsername}-${post.cid}-${crypto.randomUUID()}.${out.ext}`,
          out.contentType,
        );
        console.log(`cid=${post.cid}: uploaded ${body}`);
      }
      if (await reply(api, post.cid, body)) replies++;
      else failures.push(`cid=${post.cid}: reply POST bounced`);
    } catch (e) {
      failures.push(`cid=${post.cid}: ${src} — ${e instanceof Error ? e.message : e}`);
    }
  }
  console.log(`Replied to ${replies} posts`);
  // Every attempt bounced (unreachable host, transform crash, rate limit, deleted parent). A
  // skipped mention is never marked answered, so silence here burns a full run every 5-minute
  // tick for the whole MAX_AGE_MS window and still reports a green run to the fleet.
  if (failures.length && !replies) {
    throw new Error(
      `@${api.botUsername}: ${failures.length} image mentions attempted, none landed\n  ${failures.join("\n  ")}`,
    );
  }
  if (failures.length) console.error(`@${api.botUsername}: ${failures.length} failed\n  ${failures.join("\n  ")}`);
}

// One post per UTC-aligned window of everyMs, a day by default. make returns the body, or null to post nothing. todaySeed picks a day's content, so
// a second post on one UTC day would repeat the first.
// A failed post throws so the runner records the failure.
// REVIEW: make may return {body, tags} so lectures can add each row's tags. Alternative: a
// `tags` callback on the options. It splits one post's body and tags across two calls.
export async function dailyPostBot(api: Api, opts: {
  tags: string;
  everyMs?: number;
  make: () => string | { body: string; tags: string } | null | Promise<string | { body: string; tags: string } | null>;
}) {
  const ageMs = await getLastPostAge(api);
  console.log(`Last post was ${(ageMs / 3_600_000).toFixed(1)}h ago`);
  const everyMs = opts.everyMs ?? 86_400_000, now = Date.now();
  if (Math.floor((now - ageMs) / everyMs) === Math.floor(now / everyMs)) {
    console.log("Already posted in this window, skipping");
    return;
  }
  const made = await opts.make();
  if (made === null) {
    console.log("Nothing to post");
    return;
  }
  const { body, tags } = typeof made === "string" ? { body: made, tags: opts.tags } : made;
  console.log(`Posting: ${body.split("\n")[0].slice(0, 80)}`);
  requireLanded(api, "post to /c", 1, Number(await post(api, body, tags)));
  console.log("Posted!");
}

// ---- Claude ----

// claude-3-haiku-20240307 retired 2026-04-19 and now 404s. Haiku 4.5 is the replacement;
// sampling params (temperature) are still accepted on this tier, unlike Opus 4.7+.
const CLAUDE_MODEL = "claude-haiku-4-5";

export async function claude(
  prompt: string,
  opts: { system?: string; maxTokens: number; temperature?: number; timeoutMs?: number },
): Promise<string> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) {
    throw new Error(
      "claude: expected ANTHROPIC_API_KEY in the environment, received none. fix: set it in /var/lib/ding/env on pc and rerun.",
    );
  }
  const ms = opts.timeoutMs ?? 30_000;
  // The signal also bounds the body read, so the timeout can fire after the headers arrive.
  let res: Response, data;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
      signal: AbortSignal.timeout(ms),
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature ?? 1,
        system: opts.system,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    data = await res.text();
  } catch (e) {
    throw e instanceof DOMException && e.name === "TimeoutError" ? new Error(`Claude API: no answer in ${ms}ms`) : e;
  }
  if (!res.ok) {
    throw new Error(
      `Claude API ${res.status}: expected HTTP 200 from api.anthropic.com/v1/messages, received ${
        data.slice(0, 300)
      }. fix: check ANTHROPIC_API_KEY, CLAUDE_MODEL in bots.ts, and the account's spend limit.`,
    );
  }
  try {
    data = JSON.parse(data);
  } catch {
    throw new Error(`Claude API: expected JSON, received ${JSON.stringify(data.slice(0, 80))}`);
  }
  const text = data?.content?.[0]?.text;
  if (!text) {
    throw new Error(
      `Claude API: expected content[0].text, received stop_reason=${data?.stop_reason}: ${
        JSON.stringify(data).slice(0, 300)
      }`,
    );
  }
  return text.trim();
}
