import { assert, assertEquals, assertMatch, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import {
  type Api,
  atomTitleLink,
  claude,
  dailyPostBot,
  decodeEntities,
  elements,
  extractPubDate,
  firstLink,
  imageMentionBot,
  isFresh,
  isLinkPost,
  MAX_AGE_MS,
  mentionResponderBot,
  myRecent,
  parseTitleLinkComments,
  pickCandidates,
  type Post,
  R2Conflict,
  redditBot,
  reply,
  scanBot,
  uploadToR2,
  verdictBot,
} from "./bots.ts";
import album from "./bots/album.ts";
import arxiv from "./bots/arxiv.ts";
import blogs from "./bots/blogs.ts";
import bubbles from "./bots/bubbles.ts";
import codegolf from "./bots/codegolf.ts";
import cowsay from "./bots/cowsay.ts";
import dice from "./bots/dice.ts";
import estimation from "./bots/estimation.ts";
import emojiglitch from "./bots/emojiglitch.ts";
import geometry from "./bots/geometry.ts";
import grouch from "./bots/grouch.ts";
import hn from "./bots/hn.ts";
import mathgif from "./bots/mathgif.ts";
import museum from "./bots/museum.ts";
import ooh from "./bots/ooh.ts";
import reader from "./bots/reader.ts";
import remind from "./bots/remind.ts";
import smallweb from "./bots/smallweb.ts";
import stars from "./bots/stars.ts";
import summoner from "./bots/summoner.ts";
import tldr from "./bots/tldr.ts";
import youtube from "./bots/youtube.ts";
import { toBraille } from "./bots/dither.ts";
import { fitSharp } from "./bots/images.ts";
import sharp from "sharp";

Deno.test("isLinkPost: a url with little prose", () => {
  assertEquals(isLinkPost("https://example.com/foo"), true);
  assertEquals(isLinkPost("fascinating read: https://example.com/foo"), true);
  assertEquals(isLinkPost("https://a.com https://b.com see"), true);
  assertEquals(isLinkPost("just some prose with no links at all here"), false);
  assertEquals(isLinkPost(""), false);
  const body = "Here is a deep analysis of the piece. The author argues " +
    "three distinct points, each worth examining. First, the epistemic frame. " +
    "Second, the causal claim. Third, the implications. See https://example.com/a";
  assertEquals(isLinkPost(body), false);
});

Deno.test("firstLink: keeps balanced parentheses, and stops at markdown or prose", () => {
  const wikis = ["https://en.wikipedia.org/wiki/Mercury_(planet)", "https://en.wikipedia.org/wiki/Foo_(bar_(baz))"];
  for (
    const [body, want] of [
      ...wikis.flatMap((wiki) => [[`see ${wiki} now`, wiki], [`[w](${wiki})`, wiki], [`(see ${wiki})`, wiki]] as const),
      ["https://x.org?a=(b and", "https://x.org?a=(b"],
      ["https://x.org/a(b,https://y.org", "https://x.org/a(b"],
      ["[t](https://a.example/x)", "https://a.example/x"],
      ["see https://a.example/x.", "https://a.example/x"],
      ["https://a.example/x, and", "https://a.example/x"],
      ['"https://a.example/x"', "https://a.example/x"],
      ["no link", null],
    ] as const
  ) { assertEquals(firstLink(body), want, body); }
});

Deno.test("isFresh: inside MAX_AGE_MS, tolerates clock skew, throws on a bad timestamp", () => {
  assertEquals(isFresh(Date.now() - 60 * 60_000), true);
  assertEquals(isFresh(Date.now() - MAX_AGE_MS - 1000), false);
  assertEquals(isFresh(Date.now() + 60_000), true);
  assertThrows(() => isFresh("not-a-date"), Error, "invalid timestamp");
});

Deno.test("extractPubDate: pubDate, published, or dc:date, else updated, else null", () => {
  assertEquals(
    extractPubDate("<item><pubDate>Wed, 01 Jan 2026 00:00:00 GMT</pubDate></item>"),
    "Wed, 01 Jan 2026 00:00:00 GMT",
  );
  assertEquals(
    extractPubDate("<entry><published>2026-01-01T00:00:00Z</published></entry>"),
    "2026-01-01T00:00:00Z",
  );
  assertEquals(extractPubDate("<item><dc:date>2026-01-01</dc:date></item>"), "2026-01-01");
  assertEquals(extractPubDate("<item><title>x</title></item>"), null);
  assertEquals(
    extractPubDate("<entry><updated>2026-02-02</updated><published>2019-01-01</published></entry>"),
    "2019-01-01",
  );
  assertEquals(extractPubDate("<entry><updated>2026-02-02</updated></entry>"), "2026-02-02");
});

Deno.test("atomTitleLink reads a rel without quotes", () => {
  assertEquals(
    atomTitleLink('<link rel=self href="https://a.example/feed"/><link rel=alternate href="https://a.example/1"/>')
      .link,
    "https://a.example/1",
  );
});

Deno.test("elements unwraps CDATA; a stylesheet link is not the entry's link", () => {
  assertEquals(elements("category", "<category><![CDATA[cs.AI]]></category><category>cs.PL</category>"), [
    "cs.AI",
    "cs.PL",
  ]);
  assertEquals(
    atomTitleLink(
      '<link rel="alternate stylesheet" href="https://a.example/x"/><link rel="alternate" href="https://a.example/1"/>',
    )
      .link,
    "https://a.example/1",
  );
});

Deno.test("rssBot: a feed that changed from RSS to Atom, or back, throws", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (url) =>
    Promise.resolve(
      new Response(/bubbles|kagi/.test(String(url)) ? "<rss><item></item></rss>" : "<feed><entry></entry></feed>"),
    );
  try {
    for (const bot of [hn, ooh, bubbles, smallweb])
      await assertRejects(() => bot(fakeApi([])), Error, "expected at least 1 item");
  } finally {
    globalThis.fetch = saved;
  }
});

Deno.test("a feed of tags that never close is parsed in linear time", () => {
  const t0 = performance.now();
  for (const tag of ["<item>", "<title>", "<link ", "<link>", "<link/>", "<pubDate>", "<updated>", "<name>", "<"]) {
    const xml = tag.repeat(400_000 / tag.length);
    assertEquals(elements("item|entry", xml), []);
    assertEquals(parseTitleLinkComments(xml + "</item>").title, "");
    assertEquals(atomTitleLink(xml).title, "");
    assertEquals(extractPubDate(xml), null);
  }
  const ms = performance.now() - t0;
  assert(ms < 3_000, `expected under 3 s for 3.6 MB of open tags, took ${Math.round(ms)} ms`);
});

Deno.test("decodeEntities: named, decimal, hex, double-encoded; unknown, out of range and plain text unchanged", () => {
  assertEquals(decodeEntities("Style &amp; Emacs"), "Style & Emacs");
  assertEquals(decodeEntities("Diel&#39;s daydreams"), "Diel's daydreams");
  assertEquals(decodeEntities("Diel&#x27;s daydreams"), "Diel's daydreams");
  assertEquals(decodeEntities("don&amp;#39;t"), "don't");
  assertEquals(decodeEntities("a &bogus; b"), "a &bogus; b");
  assertEquals(decodeEntities("a &constructor; b"), "a &constructor; b"); // a name that every object inherits
  assertEquals(decodeEntities("&#x10FFFF;&#x110000;&#1114112;"), "\u{10FFFF}&#x110000;&#1114112;");
  assertEquals(decodeEntities("Bird Stories"), "Bird Stories");
});

// ---- myRecent ----

// Api.feed is injected, so the walk needs no global fetch patch.
const fakeApi = (pages: readonly (readonly unknown[])[]): Api => {
  let i = 0;
  return {
    botUsername: "bot_test",
    orgsR: [],
    users: () => Promise.resolve([]),
    posted: () => Promise.resolve(new Set()),
    feed: () => Promise.resolve([...pages[i++] ?? []]),
    post: () => Promise.resolve(true),
  };
};

Deno.test("myRecent: walks each page, and stops at a short page, an empty page, or the first stale row", async () => {
  const row = (x: number, age = 0) => ({ x, created_at: new Date(Date.now() - age).toISOString() });
  const full = Array(100).fill(row(1)), old = row(3, MAX_AGE_MS + 1000);
  for (
    const [pages, length, walked] of [
      [[full, Array(50).fill(row(2)), full], 150, [0, 100]],
      [[full, [], full], 100, [0, 100]],
      [[full, [row(2), old, ...full.slice(2)], full], 101, [0, 100]],
    ] as const
  ) {
    const api = fakeApi(pages), offsets: (number | undefined)[] = [];
    const out = await myRecent<{ x: number }>({ ...api, feed: (q) => (offsets.push(q.offset), api.feed(q)) }, "");
    assertEquals([out.length, offsets], [length, walked]);
    assertEquals(out.some((r) => r.x === 3), false);
  }
});

Deno.test("myRecent: throws past 50 pages, and says how many it read", async () => {
  const full = Array(100).fill({ created_at: new Date().toISOString() });
  await assertRejects(
    () => myRecent(fakeApi(Array(60).fill(full)), "&comments=1"),
    Error,
    "received 50 full pages",
  );
  assertEquals((await myRecent(fakeApi([...Array(49).fill(full), []]), "")).length, 4900);
});

// ---- mentionResponderBot ----

// Routes the two calls the harness makes: `/c?usr=…` (getAnsweredCids' dedup walk) and
// `/c?mention=…` (the trigger query). POST /c/<cid> records a reply.
const mentionApi = (opts: {
  mentions: Partial<Post>[];
  answered?: { parent_cid: number; created_at: string }[];
  replyFails?: number[];
  parent?: () => Promise<Partial<Post>[]>; // answers `/c/<cid>`
}) => {
  const replies: number[] = [], bodies: string[] = [];
  const api: Api = {
    ...fakeApi([]),
    // The real `/c` treats `comments=1` as comments INSTEAD OF roots, so the harness must
    // issue both queries; serving mentions from only the root call proves it does.
    feed: (q) =>
      q.cid && opts.parent ? opts.parent() : Promise.resolve(
        q.mentions?.length ? (q.commentsOnly ? [] : opts.mentions) : (opts.answered ?? []),
      ),
    post: (body, o) => {
      const cid = Number(o.parentCid);
      if (opts.replyFails?.includes(cid)) return Promise.resolve(false);
      replies.push(cid);
      bodies.push(body);
      return Promise.resolve(true);
    },
  };
  return { api, replies, bodies };
};

const mention = (cid: number, over: Partial<Post> = {}): Post => ({
  cid,
  parent_cid: null,
  body: "@bot_test do the thing",
  created_by: "alice",
  created_at: new Date().toISOString(),
  ...over,
});

Deno.test("mentionResponderBot: skips own posts, answered cids, stale mentions, and bots that do not summon it", async () => {
  const { api, replies } = mentionApi({
    mentions: [
      mention(1, { created_by: "bot_test" }),
      mention(2),
      mention(3, { created_at: new Date(Date.now() - MAX_AGE_MS - 1000).toISOString() }),
      mention(4),
      mention(5, { created_by: "bot_other", body: "hi" }),
      mention(6, { created_by: "bot_other", body: "@bot_test" }),
    ],
    answered: [{ parent_cid: 4, created_at: new Date().toISOString() }],
  });
  await mentionResponderBot(api, { respond: () => "hi" });
  assertEquals(replies, [2, 6]);
});

Deno.test("mentionResponderBot: max counts successful replies, not null responds or failed replies", async () => {
  const { api, replies } = mentionApi({ mentions: [1, 2, 3, 4].map((cid) => mention(cid)), replyFails: [2] });
  await mentionResponderBot(api, { max: 1, respond: (p) => p.cid === 1 ? null : "hi" });
  assertEquals(replies, [3]);
});

// Let it crash: a broken respond must surface to the fleet runner, not be swallowed.
Deno.test("mentionResponderBot: a throwing respond propagates", async () => {
  const { api } = mentionApi({ mentions: [mention(1)] });
  await assertRejects(
    () =>
      mentionResponderBot(api, {
        respond: () => {
          throw new Error("respond exploded");
        },
      }),
    Error,
    "respond exploded",
  );
});

Deno.test("mentionResponderBot: throws when every reply attempt bounces", async () => {
  const { api, replies } = mentionApi({ mentions: [mention(1), mention(2)], replyFails: [1, 2] });
  await assertRejects(
    () => mentionResponderBot(api, { respond: () => "hi" }),
    Error,
    "@bot_test: 2 replies attempted, none landed",
  );
  assertEquals(replies, []);
});

Deno.test("mentionResponderBot: all-null responds is quiet, not an error", async () => {
  const { api } = mentionApi({ mentions: [mention(1)] });
  await mentionResponderBot(api, { respond: () => null });
});

// createPost rejects a body over 4096 code points. Every animal, against prose, one long URL, wide emoji, and the words
// that waste the most width.
Deno.test("cowsay: a long parent still fits in one post", async () => {
  const url = `https://example.com/${"x".repeat(300)}`;
  for (
    const parent of [
      `${"word ".repeat(300)}${url} ${"word ".repeat(400)}`,
      "😀".repeat(3500),
      `${"y".repeat(19)} `.repeat(170),
    ]
  ) {
    const { api, bodies } = mentionApi({
      mentions: [1, 2, 3, 4].map((cid) => mention(cid, { parent_cid: 9, body: "@bot_test" })),
      parent: () => Promise.resolve([{ body: parent }]),
    });
    await cowsay(api);
    assertEquals(bodies.length, 4);
    for (const body of bodies) {
      assertEquals([...body].length <= 4096, true, `reply length ${[...body].length}`);
      const bubble = body.split("\n").filter((l) => /^[/|\\] .* [/|\\]$/u.test(l) && /word|x{9}|y{9}|😀/u.test(l));
      assertEquals(bubble.length > 1 && bubble.every((l) => [...l].length <= 40), true, body);
    }
  }
  const { api, bodies } = mentionApi({ mentions: [mention(4, { body: "@bot_test moo to you" })] });
  await cowsay(api);
  assertEquals(bodies[0].split("\n").slice(0, 3), [" ____________", "< moo to you >", " ------------"]);
  // A deleted parent has an empty body.
  const deleted = mentionApi({
    mentions: [mention(4, { parent_cid: 9, body: "@bot_test" })],
    parent: () => Promise.resolve([{ body: "" }]),
  });
  await cowsay(deleted.api);
  assertStringIncludes(deleted.bodies[0], "< @bot_test >");
});

Deno.test("dice: a second dice term is its own roll, not a bonus", async () => {
  const { api, bodies } = mentionApi({ mentions: [mention(1, { body: "@bot_test 1d20 + 1d4 and 2d6+3, 1d20+12d4" })] });
  await dice(api);
  assertEquals(bodies[0].split("\n").map((l) => l.replace(/: .*/, "")), [
    "🎲 1d20",
    "🎲 1d4",
    "🎲 2d6+3",
    "🎲 1d20",
    "🎲 12d4",
  ]);
});

Deno.test("dice: many large rolls are cut to fit in one post", async () => {
  const { api, bodies } = mentionApi({ mentions: [mention(1, { body: `@bot_test ${"100d1000 ".repeat(20)}` })] });
  await dice(api);
  assertEquals([[...bodies[0]].length, bodies[0].at(-1)], [4096, "…"]);
});

// A database error used to read as "no parent", so the bot answered its own bare mention text.
Deno.test("cowsay: a failed parent lookup throws instead of answering the mention text", async () => {
  const { api, replies } = mentionApi({
    mentions: [mention(1, { parent_cid: 9, body: "@bot_test" })],
    parent: () => Promise.reject(new Error("database gone")),
  });
  await assertRejects(() => Promise.resolve(cowsay(api)), Error, "database gone");
  assertEquals(replies, []);
});

// ---- verdictBot ----

// Routes the harness's four GETs: answered walk (`usr&comments=1`), reacted walk
// (`usr&reactions=1`), and pickCandidates' two feeds. POST /c/<cid> records {cid, body}.
const verdictApi = (opts: {
  fresh: Post[];
  reacted?: { parent_cid: number; created_at: string }[];
}) => {
  const posts: { cid: number; body: string }[] = [];
  const api: Api = {
    ...fakeApi([]),
    feed: (q) =>
      Promise.resolve(
        q.reactionsOnly ? (opts.reacted ?? []) : q.usrs?.length || q.commentsOnly ? [] : opts.fresh,
      ),
    post: (body, o) => {
      posts.push({ cid: Number(o.parentCid), body });
      return Promise.resolve(true);
    },
  };
  return { api, posts };
};

const freshPost = (cid: number): Post & { usrs: string[]; orgs: string[] } => ({
  usrs: [],
  orgs: [],
  cid,
  parent_cid: null,
  body: `post ${cid}: some perfectly ordinary prose content here`,
  created_by: "alice",
  created_at: new Date().toISOString(),
});

// claude() reads globalThis.fetch and ANTHROPIC_API_KEY at call time — that's the seam.
const withClaude = async (
  reply: string,
  f: () => Promise<unknown>,
  onClaude: (init?: RequestInit) => Promise<Response> = () =>
    Promise.resolve(new Response(JSON.stringify({ content: [{ text: reply }] }), { status: 200 })),
) => {
  const origFetch = globalThis.fetch;
  const origKey = Deno.env.get("ANTHROPIC_API_KEY");
  Deno.env.set("ANTHROPIC_API_KEY", "test");
  globalThis.fetch =
    ((input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes("api.anthropic.com") ? onClaude(init) : origFetch(input, init)) as typeof fetch;
  try {
    await f();
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) Deno.env.delete("ANTHROPIC_API_KEY");
    else Deno.env.set("ANTHROPIC_API_KEY", origKey);
  }
};

Deno.test("claude: a call past its timeout names the bound", () =>
  withClaude(
    "",
    () => assertRejects(() => claude("hi", { maxTokens: 1, timeoutMs: 20 }), Error, "Claude API: no answer in 20ms"),
    // Never answers: rejects only when the caller's signal fires, as a stalled API does.
    (init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
  ));

Deno.test("verdictBot: dispatches verdicts to actions", async () => {
  const { api, posts } = verdictApi({ fresh: [freshPost(1), freshPost(2)] });
  await withClaude('[{"cid":1,"verdict":"hype","note":"WOW"},{"cid":2,"verdict":"skip"}]', () =>
    verdictBot(api, {
      system: "judge",
      verdicts: {
        hype: async (api2, p, note) => {
          await (reply(api2, p.cid, "▲"));
          if (note) await reply(api2, p.cid, note);
        },
      },
    }));
  assertEquals(posts, [{ cid: 1, body: "▲" }, { cid: 1, body: "WOW" }]);
});

// Pins the critic toggle-bug fix: a cid the bot already REACTED to (single-grapheme
// reply, invisible to the comments=1 dedup) must never be judged again.
Deno.test("verdictBot: reacted cids are excluded from candidates", async () => {
  const { api, posts } = verdictApi({
    fresh: [freshPost(1), freshPost(2)],
    reacted: [{ parent_cid: 1, created_at: new Date().toISOString() }],
  });
  let prompt = "";
  const reply2 = '[{"cid":1,"verdict":"up"},{"cid":2,"verdict":"up"}]';
  await withClaude(reply2, () =>
    verdictBot(api, {
      system: "judge",
      verdicts: {
        up: (api2, p) => reply(api2, p.cid, "▲"),
      },
    }), (init) => {
    prompt = JSON.parse(String(init?.body)).messages[0].content;
    return Promise.resolve(new Response(JSON.stringify({ content: [{ text: reply2 }] })));
  });
  assertEquals(prompt.includes("cid=1"), false, `reacted cid leaked into prompt: ${prompt}`);
  assertEquals(posts, [{ cid: 2, body: "▲" }]); // verdict for cid=1 exists but has no candidate
});

Deno.test("verdictBot: non-JSON verdicts reject", async () => {
  const { api } = verdictApi({ fresh: [freshPost(1)] });
  await withClaude("I refuse to answer in JSON today", () =>
    assertRejects(
      () => verdictBot(api, { system: "judge", verdicts: {} }),
      Error,
      "non-JSON",
    ));
});

// grouch hard-caps ▼ at 2 per run no matter how grumpy the model feels.
Deno.test("grouch: at most 2 downvotes per run", async () => {
  const { api, posts } = verdictApi({ fresh: [1, 2, 3, 4, 5].map(freshPost) });
  await withClaude(JSON.stringify([1, 2, 3, 4, 5].map((cid) => ({ cid, verdict: "down" }))), () => grouch(api));
  assertEquals(posts.map((p) => p.body), ["▼", "▼"]);
});

// Duplicate verdicts for one cid would toggle the vote back off (the same failure class
// as the critic dedup bug, one layer up) — the harness must act once per cid.
Deno.test("verdictBot: duplicate cids in one batch act only once", async () => {
  const { api, posts } = verdictApi({ fresh: [freshPost(1)] });
  await withClaude('[{"cid":1,"verdict":"up"},{"cid":1,"verdict":"up"}]', () =>
    verdictBot(api, {
      system: "judge",
      verdicts: { up: (api2, p) => reply(api2, p.cid, "▲") },
    }));
  assertEquals(posts, [{ cid: 1, body: "▲" }]);
});

Deno.test("verdictBot: bracketed but invalid JSON rejects with the raw slice", async () => {
  const { api } = verdictApi({ fresh: [freshPost(1)] });
  await withClaude('[{"cid":1 "verdict":"up"]', () =>
    assertRejects(
      () => verdictBot(api, { system: "judge", verdicts: {} }),
      Error,
      "unparseable",
    ));
});

Deno.test("verdictBot: non-object element rejects with expected and received", async () => {
  const { api } = verdictApi({ fresh: [freshPost(1)] });
  for (const raw of ["[null]", "[1]", '["up"]', "[[1]]"]) {
    await withClaude(raw, () =>
      assertRejects(
        () => verdictBot(api, { system: "judge", verdicts: {} }),
        Error,
        "expected a JSON array of {cid,verdict,note} objects",
      ));
  }
});

// A run where every action reports failure must throw, not report green.
// The verdict string comes from the model, which post text can steer. "constructor" must not reach Object.prototype.
// An inherited Object.constructor would "land" (it returns a truthy value) and hide the failed real action.
Deno.test("verdictBot: an inherited property name is not a verdict", async () => {
  const { api } = verdictApi({ fresh: [freshPost(1), freshPost(2)] });
  await withClaude('[{"cid":1,"verdict":"up"},{"cid":2,"verdict":"constructor"}]', () =>
    assertRejects(
      () => verdictBot(api, { system: "judge", verdicts: { up: () => false } }),
      Error,
      "none landed",
    ));
});

Deno.test("verdictBot: string cid is coerced", async () => {
  const { api, posts } = verdictApi({ fresh: [freshPost(7)] });
  await withClaude('[{"cid":"7","verdict":"up"}]', () =>
    verdictBot(api, {
      system: "judge",
      verdicts: { up: (api2, p) => reply(api2, p.cid, "▲") },
    }));
  assertEquals(posts, [{ cid: 7, body: "▲" }]);
});

// Verdict bots never judge other bots' content — mutual-reply chains would never terminate.
Deno.test("verdictBot: bot-authored candidates are excluded", async () => {
  const { api, posts } = verdictApi({
    fresh: [{ ...freshPost(1), created_by: "bot_other" }, freshPost(2)],
  });
  await withClaude('[{"cid":1,"verdict":"up"},{"cid":2,"verdict":"up"}]', () =>
    verdictBot(api, {
      system: "judge",
      verdicts: { up: (api2, p) => reply(api2, p.cid, "▲") },
    }));
  assertEquals(posts, [{ cid: 2, body: "▲" }]);
});

Deno.test("verdictBot: a DM, an *org post, or a post older than two ticks stays out of the prompt", async () => {
  const { api } = verdictApi({
    fresh: [
      freshPost(1),
      { ...freshPost(2), usrs: ["bot_test"] },
      { ...freshPost(3), orgs: ["secret"] },
      { ...freshPost(4), created_at: new Date(Date.now() - 3_600_000).toISOString() },
    ],
  });
  let prompt = "";
  await withClaude("", () => verdictBot(api, { system: "judge", verdicts: {} }), (init) => {
    prompt = JSON.parse(String(init?.body)).messages[0].content;
    return Promise.resolve(Response.json({ content: [{ text: "[]" }] }));
  });
  assertEquals(prompt.match(/cid=\d+/g), ["cid=1"]);
});

// ---- scanBot ----

// Routes the answered walk (usr&comments=1 -> []) and the /c?sort=new feed; POST records replies.
const scanApi = (fresh: Partial<Post>[]) => {
  const replies: { cid: number; body: string }[] = [];
  const api: Api = {
    ...fakeApi([]),
    // The answered walk (usr + comments=1) returns nothing; everything else is the fresh feed.
    feed: (q) => Promise.resolve(q.usrs?.length ? [] : fresh),
    post: (body, o) => {
      replies.push({ cid: Number(o.parentCid), body });
      return Promise.resolve(true);
    },
  };
  return { api, replies };
};

const scanPost = (cid: number, body: string, over: Partial<Post> = {}): Partial<Post> => ({
  cid,
  parent_cid: null,
  body,
  created_by: "alice",
  created_at: new Date().toISOString(),
  ...over,
});

Deno.test("scanBot: replies where match returns copy, skips where it returns null", async () => {
  const { api, replies } = scanApi([scanPost(1, "yes"), scanPost(2, "no")]);
  await scanBot(api, { match: (t) => t === "yes" ? "matched" : null });
  assertEquals(replies, [{ cid: 1, body: "matched" }]);
});

Deno.test("scanBot: match sees the body with urls and mentions stripped", async () => {
  const seen: string[] = [];
  const { api } = scanApi([scanPost(1, "hello https://a.example @bob world")]);
  await scanBot(api, {
    match: (t) => {
      seen.push(t);
      return null;
    },
  });
  assertEquals(seen, ["hello   world"]);
});

Deno.test("scanBot: bot authors and stale posts are skipped", async () => {
  const { api, replies } = scanApi([
    scanPost(1, "x", { created_by: "bot_other" }),
    scanPost(2, "x", { created_at: new Date(Date.now() - MAX_AGE_MS - 1000).toISOString() }),
    scanPost(3, "x"),
  ]);
  await scanBot(api, { match: () => "hi" });
  assertEquals(replies.map((r) => r.cid), [3]);
});

// A foreign author has no usr row, so created_by is null.
Deno.test("scanBot, summoner, remind, estimation: a foreign author does not crash the run or read as @null", async () => {
  const s = scanApi([scanPost(1, "x", { created_by: null })]);
  await scanBot(s.api, { match: () => "hi" });
  assertEquals(s.replies, [{ cid: 1, body: "hi" }]);

  const m = scanApi([{
    ...scanPost(1, "some words"),
    child_comments: [{ body: "hi", created_by: null }],
  } as Partial<Post>]);
  await summoner(m.api);
  assertEquals(m.replies.map((r) => r.cid), [1]);

  const r = scanApi([{
    ...scanPost(1, "1h tea", { created_by: null, created_at: new Date(Date.now() - 2 * 3_600_000).toISOString() }),
    child_comments: [{ body: "Got it, …", created_by: "bot_test" }],
  } as Partial<Post>]);
  await remind(r.api);
  assertEquals(r.replies, [{ cid: 1, body: "Reminder: tea" }]);

  const { api, posts } = postingApi();
  const created_at = new Date(Date.now() - 86_400_000).toISOString();
  const child_comments = [{ cid: 2, body: "300", created_by: null }];
  await estimation({ ...api, feed: () => Promise.resolve([{ cid: 1, created_at, child_comments }]) });
  assertStringIncludes(posts[0], "Closest guess: anonymous with 300 (");
});

Deno.test("scanBot: at most 3 replies per run", async () => {
  const { api, replies } = scanApi([scanPost(1, "x"), scanPost(2, "x"), scanPost(3, "x"), scanPost(4, "x")]);
  await scanBot(api, { match: () => "hi" });
  assertEquals(replies.length, 3);
});

// ---- pickCandidates ----

Deno.test("pickCandidates: drops own posts, answered cids, and short bodies", async () => {
  const long = "a".repeat(40);
  const { api } = scanApi([
    scanPost(1, long, { created_by: "bot_test" }),
    scanPost(2, long),
    scanPost(3, "tiny"),
    scanPost(4, long),
  ]);
  const got = await pickCandidates(api, new Set([4]));
  assertEquals(got.map((p) => p.cid), [2]);
});

// minBodyLen measures prose, not raw length — a bare link must not qualify as commentary.
Deno.test("pickCandidates: url text does not count toward minBodyLen", async () => {
  const { api } = scanApi([scanPost(1, `https://example.com/${"x".repeat(60)}`)]);
  assertEquals(await pickCandidates(api, new Set(), { excludeLinkPosts: false }), []);
});

// ---- a run that lands nothing ----

const withFetch = async (handler: (url: string) => Response, f: () => Promise<unknown>) => {
  const orig = globalThis.fetch, { resolveDns } = Deno;
  globalThis.fetch = (input) => Promise.resolve(handler(String(input)));
  // fetchPublic looks each host up first, and the pre-commit check makes no network call.
  Deno.resolveDns = (() => Promise.resolve(["93.184.216.34"])) as unknown as typeof Deno.resolveDns;
  try {
    await f();
  } finally {
    globalThis.fetch = orig;
    Deno.resolveDns = resolveDns;
  }
};

// Every POST is refused, as createPost does past 10 a minute. `/c?usr=` (the bot's own history) is empty.
const refusingApi = (fresh: unknown[]) => {
  const posts: string[] = [];
  const api: Api = {
    ...fakeApi([]),
    feed: (q) => Promise.resolve(q.usrs?.length ? [] : fresh),
    post: (body) => (posts.push(body), Promise.resolve(false)),
  };
  return { api, posts };
};

const cids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

Deno.test("reader: stops at 9 refused replies, then throws", async () => {
  const { api, posts } = refusingApi(cids(12).map((cid) => scanPost(cid, `http://93.184.216.34/${cid}`)));
  const html = `<html><head><title>T</title></head><body><article>${
    `<p>${"This sentence is long enough to read as an article. ".repeat(6)}</p>`.repeat(4)
  }</article></body></html>`;
  await withFetch(
    () => new Response(html, { headers: { "content-type": "text/html" } }),
    () => assertRejects(() => reader(api), Error, "@bot_test: 9 replies attempted, none landed"),
  );
  assertEquals(posts.length, 9);
});

// Each line gains a "> " after the cut to MAX_CHARS, so many short lines grow past what createPost takes.
Deno.test("reader: an article of many short lines is cut to fit in one post", async () => {
  const { api, posts } = refusingApi([scanPost(1, "http://93.184.216.34/1")]);
  const html = `<html><head><title>T</title></head><body><article><p>${
    "This sentence is long enough to read as an article. ".repeat(6)
  }</p><ul>${"<li>socks</li>".repeat(900)}</ul></article></body></html>`;
  await withFetch(
    () => new Response(html, { headers: { "content-type": "text/html" } }),
    () => assertRejects(() => reader(api), Error, "none landed"),
  );
  assertEquals([[...posts[0]].length, posts[0].at(-1)], [4096, "…"]);
});

Deno.test("tldr: stops calling Claude after 9 refused replies, then throws", async () => {
  const { api, posts } = refusingApi(cids(12).map((cid) => scanPost(cid, "some long prose ".repeat(50))));
  const text = "A single sentence that sums up the whole post.";
  let calls = 0;
  await withClaude(
    text,
    () => assertRejects(() => tldr(api), Error, "@bot_test: 9 replies attempted, none landed"),
    () => (calls++, Promise.resolve(new Response(JSON.stringify({ content: [{ text }] })))),
  );
  assertEquals([posts.length, calls], [9, 9]);
});

// An imageless mention is never marked answered, so it comes back on every run.
Deno.test("imageMentionBot: imageless mentions don't use up the 5 attempts, and failed images do", async () => {
  const { api } = mentionApi({
    mentions: [
      ...cids(5).map((cid) => mention(cid)),
      ...cids(7).map((n) => mention(5 + n, { body: `@bot_test http://93.184.216.34/${n}.png` })),
    ],
  });
  const fetched: string[] = [];
  await withFetch(
    (url) => (fetched.push(url), new Response("", { status: 404 })),
    () =>
      assertRejects(
        () => imageMentionBot(api, { transform: () => Promise.resolve("art") }),
        Error,
        "@bot_test: 5 image mentions attempted, none landed",
      ),
  );
  assertEquals(fetched, cids(5).map((n) => `http://93.184.216.34/${n}.png`));
});

Deno.test("remind, summoner, arxiv: throw when nothing lands", async () => {
  // cid 1 is new, so it gets an ack: a deleted reply and another user's "Got it" are not one. cid 2 was acked and is
  // due, so it gets its reminder. cid 3 already got both.
  const due = scanPost(2, "1h tea", { created_at: new Date(Date.now() - 2 * 3_600_000).toISOString() });
  const ack = { body: "Got it, …", created_by: "bot_test" };
  const r = refusingApi([
    {
      ...scanPost(1, "2h check the deploy"),
      child_comments: [{ body: "", created_by: "bot_test" }, { ...ack, created_by: "bob" }],
    },
    { ...due, child_comments: [ack] },
    { ...due, cid: 3, child_comments: [{ body: "@alice Reminder: tea", created_by: "bot_test" }, ack] },
  ]);
  await assertRejects(() => remind(r.api), Error, "@bot_test: 2 replies attempted, none landed");
  assertEquals(r.posts, ["Got it, I'll remind you in 2 hours.", "@alice Reminder: tea"]);

  const s = refusingApi([{ ...scanPost(1, "some words"), child_comments: [] }]);
  await assertRejects(() => summoner(s.api), Error, "@bot_test: 1 summons attempted, none landed");

  const xml = `<rss version="2.0"><channel><item><title>T</title><link>https://arxiv.org/abs/1</link><pubDate>${
    new Date().toUTCString()
  }</pubDate></item></channel></rss>`;
  await withFetch(
    () => new Response(xml),
    () => assertRejects(() => arxiv(refusingApi([]).api), Error, "@bot_test: 1 post to /c attempted, none landed"),
  );
});

Deno.test("arxiv: a 200 that is not a feed throws, and an empty channel is quiet", async () => {
  const run = (body: string) => withFetch(() => new Response(body), () => arxiv(refusingApi([]).api));
  await assertRejects(() => run("<html>blocked</html>"), Error, "expected an <rss> feed from https://rss.arxiv.org");
  await run('<rss xmlns:arxiv="http://arxiv.org/schemas/atom" version="2.0"><channel></channel></rss>');
});

Deno.test("remind: reads decimal durations and cuts a long message to fit in one post", async () => {
  const due = {
    ...scanPost(4, "1h " + "😀".repeat(4090), { created_at: new Date(Date.now() - 2 * 3_600_000).toISOString() }),
    child_comments: [{ body: "Got it, …", created_by: "bot_test" }],
  };
  const { api, posts } = refusingApi(
    // The digits go last: a pattern that backtracks over them in cubic time never finishes.
    [
      scanPost(1, "1.5h check the oven"),
      scanPost(2, ".5 hours tea"),
      scanPost(3, "1 day"),
      scanPost(6, "30 minutes tea"),
      due,
      scanPost(5, "1".repeat(4096)),
    ].map((p) => ({ child_comments: [], ...p })),
  );
  await assertRejects(() => remind(api), Error, "5 replies attempted, none landed");
  assertEquals(posts, [
    "Got it, I'll remind you in 1.5 hours.",
    "Got it, I'll remind you in 0.5 hours.",
    "Got it, I'll remind you in 1 day.",
    "Got it, I'll remind you in 30 minutes.",
    `@alice Reminder: ${"😀".repeat(1000)}…`,
  ]);
});

// ---- estimation ----

// A one-character reply is a reaction, which child_comments leaves out, so no answer may be a single digit.
Deno.test("estimation: every revealed answer takes more than one character to guess", async () => {
  const now = Date.now, answers = new Set<string>();
  try {
    for (let day = 20_000; day < 20_050; day++) {
      const asked = day * 86_400_000;
      Date.now = () => asked + 86_400_000;
      await estimation({
        ...fakeApi([]),
        feed: () => Promise.resolve([{ cid: 1, created_at: new Date(asked).toISOString(), child_comments: [] }]),
        post: (body) => (answers.add(body), Promise.resolve(true)),
      });
    }
  } finally {
    Date.now = now;
  }
  assertEquals(answers.has("Answer: 11.8 inches"), true);
  assertEquals([...answers].filter((a) => !/^Answer: \S{2,} /.test(a)), []);
});

Deno.test("estimation: a guess reads a written magnitude, and a unit is not one", async () => {
  const created_at = new Date(Date.now() - 86_400_000).toISOString();
  for (
    const [body, guess] of [
      ["2 million", 2e6],
      ["2 million golf balls", 2e6],
      ["1.5 Billion", 1.5e9],
      ["3 thousand", 3e3],
      ["4 trillion trees", 4e12],
      ["10k", 1e4],
      ["2m", 2e6],
      ["3 miles", 3],
      ["5 trees", 5],
      ["7 beats", 7],
      ["250 kg", 250],
      ["1.3e24", 1.3e24],
      ["1.3 x 10^24", 1.3e24],
      ["2 millions", 2e6],
      ["2M golf balls", 2e6],
      ["3 x 10^8 golf balls", 3e8],
      ["10^6", 1e6],
      ["500 m&ms", 500],
    ] as const
  ) {
    const { api, posts } = postingApi();
    const child_comments = [{ cid: 2, body, created_by: "alice" }];
    await estimation({ ...api, feed: () => Promise.resolve([{ cid: 1, created_at, child_comments }]) });
    assertStringIncludes(posts[0], `@alice with ${guess.toLocaleString()} (`, body);
  }
});

// The UTC day picks the question, so a second post on the same day repeats the one just answered.
Deno.test("estimation: after a reveal, the next question waits for the next UTC day", async () => {
  const now = Date.now, asked = 20_000 * 86_400_000;
  const { api, posts } = postingApi();
  const root = {
    cid: 1,
    created_at: new Date(asked).toISOString(),
    child_comments: [{ cid: 2, body: "Answer: …", created_by: "bot_test" }],
  };
  const at = async (hours: number) => {
    Date.now = () => asked + hours * 3_600_000;
    await estimation({ ...api, feed: () => Promise.resolve([root]) });
    return posts.length;
  };
  try {
    assertEquals([await at(20.1), await at(24.1)], [0, 1]);
  } finally {
    Date.now = now;
  }
});

// ---- dailyPostBot ----

Deno.test("dailyPostBot: one post per UTC-aligned window, and a refused post goes out on a later tick", async () => {
  const { now } = Date,
    day = 20_000 * 86_400_000,
    at = (hhmm: number) => day + (hhmm / 100 | 0) * 3_600_000 + hhmm % 100 * 60_000;
  const lands = async (last: number, hhmm: number, everyMs?: number) => {
    const { api, posts } = postingApi();
    Date.now = () => at(hhmm);
    const feed = () => Promise.resolve([{ created_at: new Date(at(last)).toISOString() }]);
    await dailyPostBot({ ...api, feed }, { tags: "#x", everyMs, make: () => "today" });
    return posts.length;
  };
  try {
    assertEquals([await lands(0, 2005), await lands(0, 2359), await lands(0, 2400), await lands(2300, 2405)], [
      0,
      0,
      1,
      1,
    ]);
    const h4 = 14_400_000; // museum
    assertEquals([await lands(400, 759, h4), await lands(400, 800, h4), await lands(405, 800, h4)], [0, 1, 1]);

    const refused: Api = {
      ...fakeApi([]),
      feed: () => Promise.resolve([{ created_at: new Date(at(0) - 1000).toISOString() }]),
      post: () => Promise.resolve(false),
    };
    Date.now = () => at(0);
    await assertRejects(() => dailyPostBot(refused, { tags: "#x", make: () => "today" }), Error, "none landed");
    assertEquals(await lands(-2400, 5), 1);
  } finally {
    Date.now = now;
  }
});

Deno.test("stars, codegolf: a blank sky row stays, and no brace shows a backslash", async () => {
  const { now } = Date, { api, posts } = postingApi();
  try {
    for (let d = 20_000; d < 20_050; d++) {
      Date.now = () => d * 86_400_000;
      await codegolf(api);
      if (d < 20_010) await stars(api);
    }
  } finally {
    Date.now = now;
  }
  assertEquals(posts.filter((p) => /\\[{}]/.test(p)), []);
  const skies = posts.filter((p) => !p.startsWith("Day "));
  assertEquals(skies.some((p) => p.split("\n\n").length > 2), true);
  assertEquals(skies.some((p) => / $/m.test(p)), false);
});

// ---- dither ----

// toBraille indexes the raw buffer as one byte per pixel, so anything sharp does to the channel
// count garbles the art rather than failing. grayscale() drops alpha today — this pins that, so a
// sharp upgrade that changed it trips the byte-count guard here instead of in prod.
const halfSplitPng = async (channels: 3 | 4) => {
  const w = 80, h = 80;
  const raw = new Uint8Array(w * h * channels);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * channels;
      raw[i] = raw[i + 1] = raw[i + 2] = y < h / 2 ? 0 : 255;
      if (channels === 4) raw[i + 3] = 255;
    }
  }
  return new Uint8Array(await sharp(raw, { raw: { width: w, height: h, channels } }).png().toBuffer());
};

Deno.test("toBraille: an RGBA source renders the same art as RGB", async () => {
  const rgba = await toBraille(await halfSplitPng(4));
  assertEquals(rgba, await toBraille(await halfSplitPng(3)), "alpha leaked into the gray plane");

  const lines = rgba.split("\n");
  assertEquals(lines.length, 20);
  assertEquals(lines[0].length, 40);
  assertEquals(lines[0], "⣿".repeat(40), "dark top half should be solid dots");
  assertEquals(lines[19], "⠀".repeat(40), "light bottom half should be blank");
});

// A phone stores a portrait photo as landscape pixels plus an EXIF orientation. 6 means: turn 90° clockwise to show.
Deno.test("image bots: a photo with an EXIF orientation is drawn upright", async () => {
  const jpeg = new Uint8Array(
    await sharp(await halfSplitPng(3)).resize(100, 60, { fit: "fill" }).withMetadata({ orientation: 6 }).jpeg()
      .toBuffer(),
  );
  // The dark top half turns to the right. JPEG blurs the edge in the middle columns.
  const sides = (await toBraille(jpeg)).split("\n").map((l) => l.slice(0, 18) + l.slice(22));
  assertEquals(sides, Array(20).fill("⠀".repeat(18) + "⣿".repeat(18)));
  const { img, w, h } = await fitSharp(jpeg, 50);
  assertEquals([w, h], [30, 50]);
  const { data, info } = await img.resize(w, h).grayscale().raw().toBuffer({ resolveWithObject: true });
  assertEquals([info.width, info.height, data[25 * w] > 200, data[25 * w + w - 1] < 50], [30, 50, true, true]);
});

// ---- R2 ----

const withFakeR2 = async (status: number, f: (reqs: Request[]) => Promise<void>) => {
  const env: Record<string, string> = {
    R2_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    R2_ACCESS_KEY_ID: "ak",
    R2_SECRET_ACCESS_KEY: "sk",
    R2_BUCKET: "ding",
    R2_PUBLIC_URL: "https://r2.ding.bar",
  };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, Deno.env.get(k)]));
  for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
  const reqs: Request[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    reqs.push(new Request(input as string, init));
    return Promise.resolve(new Response("", { status }));
  };
  try {
    await f(reqs);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(prev)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
};

Deno.test("uploadToR2: noOverwrite signs and sends If-None-Match: *", async () => {
  await withFakeR2(200, async (reqs) => {
    await uploadToR2(new Uint8Array([1]), "a1b2c3d4.png", "image/png", "i/", true);
    assertEquals(reqs[0].headers.get("if-none-match"), "*");
    // Unsigned, R2 would ignore the condition and overwrite anyway.
    assertEquals(reqs[0].headers.get("authorization")?.includes("if-none-match"), true);
  });
});

Deno.test("uploadToR2: default overwrites (bots reuse keys)", async () => {
  await withFakeR2(200, async (reqs) => {
    await uploadToR2(new Uint8Array([1]), "clipart-2026-08-16.svg", "image/svg+xml");
    assertEquals(reqs[0].headers.get("if-none-match"), null);
  });
});

Deno.test("uploadToR2: 412 becomes R2Conflict, not a generic upload failure", async () => {
  await withFakeR2(412, async () => {
    const e = await assertRejects(() => uploadToR2(new Uint8Array([1]), "a1b2c3d4.png", "image/png", "i/", true));
    assertEquals(e instanceof R2Conflict, true);
    assertEquals((e as Error).message.includes("i/a1b2c3d4.png"), true);
  });
});

Deno.test("imageMentionBot: the picture's name cannot be guessed", async () => {
  const { api, bodies } = mentionApi({ mentions: [mention(7, { body: "@bot_test http://93.184.216.34/a.png" })] });
  const art = { bytes: new Uint8Array([1]), ext: "png", contentType: "image/png" };
  await withFakeR2(200, () => imageMentionBot(api, { transform: () => Promise.resolve(art) }));
  assertMatch(bodies[0], /^https:\/\/r2\.ding\.bar\/bots\/bot_test-7-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.png$/);
});

Deno.test("geometry: uploads a looping 256px GIF at 100 ms a frame", async () => {
  await withFakeR2(200, async (reqs) => {
    await geometry(fakeApi([]));
    const m = await sharp(new Uint8Array(await reqs[0].arrayBuffer()), { animated: true }).metadata();
    assertEquals([m.format, m.width, m.pageHeight, m.loop], ["gif", 256, 256, 0]);
    assertEquals(m.pages! >= 8 && m.pages! <= 16, true, `${m.pages} frames`);
    assertEquals(m.delay, Array(m.pages!).fill(100));
  });
});

// ---- feeds ----

// Records each post; `/c` answers empty.
const postingApi = () => {
  const posts: string[] = [];
  return { posts, api: { ...fakeApi([]), post: (body: string) => (posts.push(body), Promise.resolve(true)) } };
};

// blogs also covers one dead feed beside a live one: the dead feed skips itself and the run still posts.
Deno.test("feed bots: titles and links are posted with entities decoded", async () => {
  const now = new Date().toISOString();
  const item = `<item><title>Don&#39;t</title><link>https://x.example/?p=1&amp;r=2</link>` +
    `<comments>https://c.example/?a=1&amp;b=2</comments><q>Britain&#x27;s</q><pubDate>${now}</pubDate></item>`;
  const entry = `<entry><title>Don&#39;t</title><link href="https://x.example/?p=1&amp;r=2"/>` +
    `<published>${now}</published></entry>`;
  const feedOf = (url: string) =>
    url.endsWith("blogs.json")
      ? Response.json([{ title: "A", feed: "https://a.example" }, { title: "B", feed: "https://dead.example" }])
      : url.includes("dead.example")
      ? new Response("", { status: 500 })
      : url.endsWith(".json")
      ? Response.json([])
      : new Response(/reddit|bubbles|kagi/.test(url) ? `<feed>${entry}</feed>` : item);
  for (const bot of [hn, ooh, blogs, bubbles, smallweb, (api: Api) => redditBot(api, { subs: ["a"] })]) {
    const { api, posts } = postingApi();
    await withFetch(feedOf, () => Promise.resolve(bot(api)));
    assertEquals(posts.length, 1);
    assertStringIncludes(posts[0], "Don't\n\nhttps://x.example/?p=1&r=2");
    assertEquals(posts[0].includes("&amp;"), false, posts[0]);
    if (bot === ooh) assertStringIncludes(posts[0], "“Britain's”");
  }
});

Deno.test("feed bots: a CDATA link, a title on its own line, an Atom link that is not the article, a space in a link", async () => {
  const now = new Date().toISOString(), date = `<pubDate>${now}</pubDate>`;
  // Blogger's order. Only rel="alternate", or no rel, is the article.
  const atom = `<entry><title type="text">T</title><published>${now}</published>` +
    ["replies", "edit", "self", "alternate"]
      .map((rel) => `<link rel="${rel}" type="text/html" href="https://x.example/${rel}?rel=a"/>`).join("") +
    "</entry>";
  const cdata = `<item><title>\n<![CDATA[T]]>\n</title><link> <![CDATA[https://x.example/a]]> </link>${date}</item>`;
  const lines =
    `<item><title>\n  T\n</title><atom:link href="/f"/><link/><link>\nhttps://x.example/a\n</link>${date}</item>`;
  const space = `<item><title>T</title><link>https://x.example/my post</link>${date}</item>`;
  for (
    const [bot, xml, url] of [
      [blogs, atom, "https://x.example/alternate?rel=a"],
      [bubbles, atom, "https://x.example/alternate?rel=a"],
      ...[blogs, hn, ooh].flatMap((bot) =>
        [
          [bot, cdata, "https://x.example/a"],
          [bot, lines, "https://x.example/a"],
          [bot, space, "https://x.example/my%20post"],
        ] as const
      ),
      [smallweb, atom.replaceAll("/alternate?", "/my post?"), "https://x.example/my%20post?rel=a"],
    ] as const
  ) {
    const { api, posts } = postingApi();
    // As botApi does: the URLs in past posts, up to the first space.
    api.posted = (urls) =>
      Promise.resolve(new Set(posts.flatMap((p) => p.match(/https?:\/\/\S+/g) ?? []).filter((u) => urls.includes(u))));
    const feedOf = (u: string) =>
      u.endsWith("blogs.json") ? Response.json([{ title: "A", feed: "https://a.example" }]) : new Response(xml);
    for (let run = 0; run < 2; run++) await withFetch(feedOf, () => Promise.resolve(bot(api)));
    assertEquals(posts.map((p) => p.split("\n\n").slice(0, 2)), [["T", url]], xml);
  }
});

Deno.test("blogs: an old post that was edited is not new, <updated> alone dates an entry, a relative link is resolved", async () => {
  const at = new Date().toISOString();
  const entry = (link: string, dates: string) =>
    `<feed><entry><title>T</title><link href="${link}"/>${dates}</entry></feed>`;
  const feedOf = (url: string) =>
    url.endsWith("blogs.json")
      ? Response.json([{ title: "A", feed: "https://a.example" }, { title: "B", feed: "https://b.example" }])
      : new Response(
        url.includes("//a.example")
          ? entry("https://a.example/old", `<updated>${at}</updated><published>2019-01-01T00:00:00Z</published>`)
          : entry("/new", `<updated>${at}</updated>`),
      );
  const { api, posts } = postingApi();
  await withFetch(feedOf, () => blogs(api));
  assertEquals(posts, ["T\n\nhttps://b.example/new\n\nvia B"]);
});

Deno.test("blogs: a newer micropost does not hide the blog's older essay", async () => {
  const item = (title: string, hours: number) =>
    `<item><title>${title}</title><link>https://a.example/${hours}</link><pubDate>${
      new Date(Date.now() - hours * 3_600_000).toISOString()
    }</pubDate></item>`;
  const { api, posts } = postingApi();
  await withFetch(
    (url) =>
      url.endsWith("blogs.json")
        ? Response.json([{ title: "A", feed: "https://a.example" }])
        : new Response(item("Micropost", 1) + item("Real essay", 3)),
    () => blogs(api),
  );
  assertEquals(posts, ["Real essay\n\nhttps://a.example/3\n\nvia A"]);
});

Deno.test("rssBot: a page without items throws, and a timeout names the feed and the bound", async () => {
  for (
    const [answer, message] of [
      [
        () => new Response("<html>blocked</html>"),
        'expected at least 1 item from https://hnrss.org/frontpage, received none in "<html>blocked</html>"',
      ],
      [() => {
        throw new DOMException("Signal timed out.", "TimeoutError");
      }, "expected HTTP 200 from https://hnrss.org/frontpage within 15000 ms, received Signal timed out."],
      [() => new Response(new Uint8Array(11_000_000)), "received more than 10 MB of body"],
    ] as const
  ) { await withFetch(answer, () => assertRejects(() => hn(postingApi().api), Error, message)); }
});

Deno.test("blogs, mathgif, museum, emojiglitch, album: a timeout names the URL and the bound", async () => {
  for (
    const [bot, host, ms] of [
      [blogs, "raw.githubusercontent.com", 15_000],
      [mathgif, "commons.wikimedia.org", 10_000],
      [museum, "openaccess-api.clevelandart.org", 10_000],
      [emojiglitch, "raw.githubusercontent.com", 15_000],
      [album, "coverartarchive.org", 10_000],
    ] as const
  ) {
    const timeout = () => {
      throw new DOMException("Signal timed out.", "TimeoutError");
    };
    await withFetch(timeout, async () => {
      const e = await assertRejects(() => Promise.resolve(bot(postingApi().api)), Error);
      assertStringIncludes(e.message, `from https://${host}/`);
      assertStringIncludes(e.message, `within ${ms} ms, received Signal timed out.`);
    });
  }
});

Deno.test("rssBot: a feed redirect to a public host works, and one to a private address is never fetched", async () => {
  const run = async (location: string) => {
    const { api, posts } = postingApi(), urls: string[] = [];
    const item = `<item><title>T</title><link>https://x.example/1</link><pubDate>${
      new Date().toUTCString()
    }</pubDate></item>`;
    let failure = "";
    await withFetch(
      (url) => {
        urls.push(url);
        return urls.length === 1
          ? new Response(null, { status: 302, headers: { location } })
          : new Response(`\uFEFF<rss>${item}</rss>`);
      },
      () => Promise.resolve(hn(api)).catch((e) => void (failure = e.message)),
    );
    return { urls, failure, posts: posts.length };
  };
  const moved = await run("https://feeds.example/hn");
  assertEquals(moved, { urls: ["https://hnrss.org/frontpage", "https://feeds.example/hn"], failure: "", posts: 1 });
  const inside = await run("http://127.0.0.1/feed");
  assertEquals([inside.urls.length, inside.posts], [1, 0]);
  assertStringIncludes(inside.failure, "not a public address");
});

Deno.test("youtube: every feed failing throws instead of finishing quietly", async () => {
  await withFetch(
    () => new Response("", { status: 404 }),
    () => assertRejects(() => youtube(postingApi().api), Error, "expected at least 1 of 50 feeds to load, received 0"),
  );
});

Deno.test("youtube: a channel line without a tab throws and names the line", async () => {
  const { readTextFile } = Deno;
  Deno.readTextFile = () => Promise.resolve("UCaaa\tGood\nUCbbb Spaces");
  try {
    await assertRejects(() => youtube(postingApi().api), Error, 'received "UCbbb Spaces"');
  } finally {
    Deno.readTextFile = readTextFile;
  }
});

Deno.test("youtube: a failed or throttled shorts probe throws, and says what the run posted and dropped", async () => {
  for (
    const [answer, received] of [
      [() => {
        throw new DOMException("Signal timed out.", "TimeoutError");
      }, "TimeoutError: Signal timed out."],
      [() => new Response(null, { status: 429 }), "Error: HTTP 429, expected 200 or 303"],
    ] as const
  ) {
    const { api, posts } = postingApi();
    let probes = 0;
    await withFetch(
      (url) => {
        if (url.includes("/shorts/")) // the second video was removed, which must not end the run
          return ++probes > 2 ? answer() : new Response(null, { status: probes === 1 ? 303 : 404 });
        const id = url.split("channel_id=")[1];
        return new Response(
          `<feed><entry><title>T</title><link href="https://www.youtube.com/watch?v=${id}"/><yt:videoId>${id}</yt:videoId>` +
            `<published>${new Date().toISOString()}</published></entry></feed>`,
        );
      },
      () =>
        assertRejects(
          () => youtube(api),
          Error,
          `received ${received} (this run posted 1 and dropped the other 48 videos`,
        ),
    );
    assertEquals([posts.length, probes], [1, 3]);
  }
});

Deno.test("youtube: a newer short does not hide the channel's older video", async () => {
  const { api, posts } = postingApi();
  const entry = (link: string, id: string, hoursAgo: number) =>
    `<entry><title>T</title><link href="https://www.youtube.com${link}${id}"/><yt:videoId>${id}</yt:videoId>` +
    `<published>${new Date(Date.now() - hoursAgo * 3_600_000).toISOString()}</published></entry>`;
  await withFetch(
    (url) =>
      url.includes("/shorts/")
        ? new Response(null, { status: 303 })
        : new Response(`<feed>${entry("/shorts/", "short1", 1)}${entry("/watch?v=", "video1", 3)}</feed>`),
    () => youtube(api),
  );
  assertEquals(posts.length, 3);
  for (const p of posts) assertStringIncludes(p, "https://www.youtube.com/watch?v=video1");
});

// createPost rejects a body over 4096 code points, and a rejected post is retried on every run.
Deno.test("redditBot: a long selftext is cut to fit in one post", async () => {
  const { api, posts } = postingApi();
  const entry = `<feed><entry><title>T</title><link href="https://r.example/1"/><published>${
    new Date().toISOString()
  }</published></entry></feed>`;
  await withFetch(
    (url) =>
      url.endsWith(".json")
        ? Response.json([{ data: { children: [{ data: { selftext: "😀".repeat(5000) } }] } }])
        : new Response(entry),
    () => redditBot(api, { subs: ["a"] }),
  );
  assertEquals(posts[0].split("\n")[2], "😀".repeat(3000) + "…");
  assertEquals([...posts[0]].length <= 4096, true);
});

Deno.test("redditBot: every subreddit feed failing throws instead of finishing quietly", async () => {
  const urls: string[] = [];
  // r/a answers 403; r/b answers 200 with an HTML block page, which must count as a failure too.
  await withFetch(
    (url) => {
      urls.push(url);
      return url.includes("/r/a/") ? new Response("", { status: 403 }) : new Response("<html>blocked</html>");
    },
    () =>
      assertRejects(
        () => redditBot(fakeApi([]), { subs: ["a", "b"] }),
        Error,
        "expected at least 1 of 2 subreddit feeds to load, received 0 (last: HTTP",
      ),
  );
  assertEquals(urls.length, 2);
});
