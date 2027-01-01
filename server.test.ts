//// IMPORTS ///////////////////////////////////////////////////////////////////

import {
  assert,
  assertEquals,
  assertExists,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  buildMark,
  buildMsg,
  canon,
  genKey,
  hex,
  idOf,
  importPriv,
  nowSec,
  parseLabels,
  pubHexOf,
  type Row,
  signRow,
  verifyRow,
} from "./dht.ts";
import {
  BARE_URL,
  directImageUrl,
  extractArticle,
  extractImageUrl,
  fetchGuard,
  fetchPublic,
  getPostedUrls,
  imageMentionBot,
  post,
  R2Conflict,
  reply,
  seededRng,
  unansweredMentions,
} from "./bots.ts";
import cowsayBot from "./bots/cowsay.ts";
import { BOTS } from "./bots/mod.ts";
import { LECTURES_PATH, parseLectures } from "./bots/lectures.ts";
import { jsx } from "@hono/hono/jsx";
import { parseHTML } from "linkedom";
import { pgtemp } from "@surprisetalk/pgtemp";
import pg from "postgres";
import process from "node:process";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { hstore } from "@electric-sql/pglite/contrib/hstore";
import "./test_env.ts"; // sets env BEFORE server.tsx module evaluation (ES import order)
import dbSql from "./db.sql" with { type: "text" };

import app, {
  AI_CRAWLERS,
  badSignupEmail,
  beat,
  botApi,
  Comment,
  CRONS,
  dbIngestRate,
  decodeLabels,
  discoverPeers,
  emailToken,
  extractDomains,
  extractLinks,
  formatBody,
  formatLabels,
  gradeAll,
  gradeMemo,
  loginRate,
  matchesQ,
  orderBy,
  paging,
  postRate,
  prefRate,
  publishPeer,
  r2,
  refreshStats,
  replicate,
  resend,
  runBotFleet,
  runCron,
  setAssetV,
  setSql,
  signupRate,
  sql as prodSql,
  stripe,
  taggerCap,
  verified,
} from "./server.tsx";

//// MOCK SHAPES ///////////////////////////////////////////////////////////////
// Tests monkey-patch Resend and Stripe with narrow stubs; these SDKs don't
// expose testable-mock types, so we define the tiny surface we actually drive.

type SubItem = { id: string; quantity: number };
type Subscription = { items: { data: SubItem[] } };
type UpdateArgs = { items: SubItem[] };
type UpdateCall = { subId: string; args: UpdateArgs };
type EmailMsg = { to: string; subject: string; text: string };

type MockResend = {
  emails: {
    send: (
      msg: EmailMsg,
      opts?: { signal?: AbortSignal },
    ) => Promise<{ data: { id: string }; error: null } | { data: null; error: { message: string } }>;
  };
};

type MockStripe = {
  checkout: {
    sessions: {
      create: (args?: unknown) => Promise<{ url: string; id: string }>;
      retrieve: () => Promise<{
        status: string;
        subscription: string;
        metadata: { orgName: string; creatorName: string };
      }>;
    };
  };
  subscriptions: {
    retrieve: () => Promise<Subscription>;
    update: (subId: string, args: UpdateArgs) => Promise<unknown>;
  };
  webhooks: {
    constructEventAsync: (body: string, sig: string) => Promise<unknown>;
  };
  __updateCalls: UpdateCall[];
};

const mResend = resend as unknown as MockResend;
const mStripe = stripe as unknown as MockStripe;

// Stub Resend so tests don't make network calls.
const sentEmails: EmailMsg[] = [];
mResend.emails = {
  send: (msg) => {
    sentEmails.push({ to: msg.to, subject: msg.subject, text: msg.text });
    return Promise.resolve({ data: { id: "test_id" }, error: null });
  },
};

//// SEED FIXTURES ////////////////////////////////////////////////////////////
// Test fixtures live here (not db.sql) so prod schema applies stay data-free.
// Hardcoded cids (301-357) — many tests reference them by number.

const seedSql = `
insert into usr (name, email, password, bio, email_verified_at, invited_by, orgs_r, orgs_w) values
('BugHunter42', 'bughunter42@example.com', crypt('bugzapper123!', gen_salt('bf', 8)), 'I squash bugs for fun and profit.', null, 'BugHunter42', '{secret,internal}', '{secret}'),
('NullPointerQueen', 'nullpointerqueen@example.com', crypt('segfaults4ever!', gen_salt('bf', 8)), 'Segfaults are my specialty.', null, 'NullPointerQueen', '{secret}', '{secret}'),
('CodeWarrior007', 'codewarrior007@example.com', crypt('goldeneye$', gen_salt('bf', 8)), 'Writing code faster than a speeding bullet.', null, 'CodeWarrior007', '{internal}', '{internal}'),
('StackOverflowLord', 'solord@example.com', crypt('downvote_this!', gen_salt('bf', 8)), 'Living on the edge of recursion.', null, 'StackOverflowLord', '{}', '{}'),
('DebuggerDiva', 'debuggerdiva@example.com', crypt('breakpoint@!', gen_salt('bf', 8)), 'I can debug anything, even your life choices.', null, 'DebuggerDiva', '{secret,internal}', '{secret,internal}'),
('SyntaxSamurai', 'syntaxsamurai@example.com', crypt('semicolon&samurai', gen_salt('bf', 8)), 'Syntax errors fear me.', null, 'SyntaxSamurai', '{}', '{}');

insert into com (cid, parent_cid, created_by, body, tags, orgs, usrs) values
(301, null, 'BugHunter42', 'Why do bugs always show up on Fridays?', '{humor,bugs}', '{}', '{}'),
(302, null, 'NullPointerQueen', 'Just had a null pointer exception. Classic!', '{humor,exceptions}', '{}', '{}'),
(303, 0301, 'NullPointerQueen', 'Bugs love weekends too!', '{humor,bugs}', '{}', '{}'),
(304, null, 'CodeWarrior007', 'Anyone else feel like a coding ninja today?', '{motivation,coding}', '{}', '{}'),
(305, null, 'StackOverflowLord', 'Just downvoted my own answer for fun.', '{humor,meta}', '{}', '{}'),
(306, 0304, 'DebuggerDiva', 'Only when I finally solve that pesky bug.', '{motivation,coding}', '{}', '{}'),
(307, null, 'SyntaxSamurai', 'Semicolon misplaced. It''s a tragedy.', '{humor,syntax}', '{}', '{}'),
(308, 0307, 'CodeWarrior007', 'I feel your pain, syntax samurai.', '{humor,syntax}', '{}', '{}'),
(309, null, 'DebuggerDiva', 'Breakpoints are like checkpoints in life.', '{motivation,debugging}', '{}', '{}'),
(310, 0309, 'BugHunter42', 'And stepping through code is like meditation.', '{motivation,debugging}', '{}', '{}'),
(311, null, 'BugHunter42', 'Just found a bug that only occurs on leap years. FML.', '{humor,bugs}', '{}', '{}'),
(312, 0311, 'NullPointerQueen', 'Those are the best kind. Totally worth the wait.', '{humor,bugs}', '{}', '{}'),
(313, null, 'NullPointerQueen', 'Segfaults are like surprise parties, but with more panic.', '{humor,exceptions}', '{}', '{}'),
(314, null, 'CodeWarrior007', 'Just optimized a function from O(n^2) to O(n log n). I feel like a superhero.', '{motivation,coding}', '{}', '{}'),
(315, 0314, 'SyntaxSamurai', 'Teach me your ways, CodeWarrior007!', '{motivation,coding}', '{}', '{}'),
(316, null, 'StackOverflowLord', 'Just saw someone use a global variable... in 2024. Cringe.', '{humor,coding}', '{}', '{}'),
(317, 0316, 'DebuggerDiva', 'Yikes. That''s a crime against programming.', '{humor,coding}', '{}', '{}'),
(318, null, 'DebuggerDiva', 'Spent 3 hours debugging only to find out I misspelled a variable. Classic.', '{humor,debugging}', '{}', '{}'),
(319, 0318, 'CodeWarrior007', 'Been there, done that. Welcome to the club.', '{humor,debugging}', '{}', '{}'),
(320, null, 'SyntaxSamurai', 'Autocomplete is both a blessing and a curse.', '{humor,coding}', '{}', '{}'),
(321, 0320, 'BugHunter42', 'True, but more blessing when it actually works.', '{humor,coding}', '{}', '{}'),
(322, null, 'BugHunter42', 'Why does every tutorial say "it''s simple" and then proceed to confuse you for hours?', '{humor,learning}', '{}', '{}'),
(323, 0322, 'StackOverflowLord', 'Because they are written by people who forgot how hard it is to learn from scratch.', '{humor,learning}', '{}', '{}'),
(324, null, 'NullPointerQueen', 'My code works. I have no idea why. But it works.', '{humor,coding}', '{}', '{}'),
(325, 0324, 'CodeWarrior007', 'If it ain''t broke, don''t fix it.', '{humor,coding}', '{}', '{}'),
(326, null, 'StackOverflowLord', 'Just spent 2 hours fixing a bug that turned out to be a typo.', '{humor,debugging}', '{}', '{}'),
(327, 0326, 'NullPointerQueen', 'Typos: the silent killers.', '{humor,debugging}', '{}', '{}'),
(328, null, 'DebuggerDiva', 'Breakpoints are my best friends.', '{humor,debugging}', '{}', '{}'),
(329, 0328, 'BugHunter42', 'Especially when you''re deep into spaghetti code.', '{humor,debugging}', '{}', '{}'),
(330, null, 'SyntaxSamurai', 'Why do code reviews feel like therapy sessions?', '{humor,coding}', '{}', '{}'),
(331, 0330, 'DebuggerDiva', 'Because they are! Code is personal.', '{humor,coding}', '{}', '{}'),
(332, null, 'CodeWarrior007', 'Just finished a project without any merge conflicts. Feels like winning the lottery.', '{motivation,coding}', '{}', '{}'),
(333, 0332, 'StackOverflowLord', 'You should definitely buy a lottery ticket today.', '{motivation,coding}', '{}', '{}'),
(334, 0311, 'CodeWarrior007', 'Leap year bugs are like finding Easter eggs... painful ones.', '{humor,bugs}', '{}', '{}'),
(335, 0313, 'StackOverflowLord', 'More panic and less cake, unfortunately.', '{humor,exceptions}', '{}', '{}'),
(336, 0313, 'BugHunter42', 'Segfaults: the ultimate surprise gift from your code.', '{humor,exceptions}', '{}', '{}'),
(337, 0314, 'NullPointerQueen', 'That''s some next-level optimization. Hats off!', '{motivation,coding}', '{}', '{}'),
(338, 0314, 'StackOverflowLord', 'O(n log n)? You must have used some dark magic.', '{motivation,coding}', '{}', '{}'),
(339, 0316, 'BugHunter42', 'Global variables are so last century.', '{humor,coding}', '{}', '{}'),
(340, 0318, 'SyntaxSamurai', 'Nothing like a good variable name typo to humble you.', '{humor,debugging}', '{}', '{}'),
(341, 0318, 'StackOverflowLord', 'Variable typos: the bane of every coder''s existence.', '{humor,debugging}', '{}', '{}'),
(342, 0320, 'NullPointerQueen', 'Autocomplete is the friend who tries too hard.', '{humor,coding}', '{}', '{}'),
(343, 0320, 'DebuggerDiva', 'And sometimes, it''s that annoying friend who finishes your sentences wrong.', '{humor,coding}', '{}', '{}'),
(344, 0322, 'CodeWarrior007', 'It''s their way of saying "Welcome to the real world."', '{humor,learning}', '{}', '{}'),
(345, 0322, 'SyntaxSamurai', 'Because simplicity is a complex concept.', '{humor,learning}', '{}', '{}'),
(346, 0324, 'BugHunter42', 'The mystery of working code: embrace it.', '{humor,coding}', '{}', '{}'),
(347, 0324, 'StackOverflowLord', 'Sometimes code just wants to be mysterious.', '{humor,coding}', '{}', '{}'),
(348, 0326, 'DebuggerDiva', 'Typo bugs: 1, Human: 0.', '{humor,debugging}', '{}', '{}'),
(349, 0328, 'NullPointerQueen', 'Breakpoints are the unsung heroes of debugging.', '{humor,debugging}', '{}', '{}'),
(350, 0328, 'CodeWarrior007', 'Breakpoints and coffee: the ultimate combo.', '{humor,debugging}', '{}', '{}'),
(351, 0330, 'BugHunter42', 'Because they reveal your deepest coding secrets.', '{humor,coding}', '{}', '{}'),
(352, 0330, 'StackOverflowLord', 'It''s a safe space to discuss your code crimes.', '{humor,coding}', '{}', '{}'),
(353, 0332, 'NullPointerQueen', 'Merge conflicts are the worst. Congrats on avoiding them!', '{motivation,coding}', '{}', '{}'),
(354, 0332, 'DebuggerDiva', 'That''s a rare achievement! Celebrate it.', '{motivation,coding}', '{}', '{}'),
(355, null, 'BugHunter42', 'This is a secret post only visible to users with secret tag.', '{humor}', '{secret}', '{}'),
(356, null, 'DebuggerDiva', 'Internal team discussion about upcoming features.', '{coding}', '{internal}', '{}'),
(357, null, 'BugHunter42', 'Direct message to BugHunter42 and DebuggerDiva.', '{general}', '{}', '{BugHunter42,DebuggerDiva}');

insert into usr (name, email, password, bio, email_verified_at, invited_by, orgs_r, orgs_w)
values ('john_doe', 'john@example.com', 'hashed:password1!', 'sample bio', now(), 'john_doe', '{secret}', '{secret}');

insert into usr (name, email, password, bio, email_verified_at, invited_by, orgs_r, orgs_w)
values ('jane_doe', 'jane@example.com', 'hashed:password1!', 'sample bio', now(), 'john_doe', '{}', '{}');

select setval('com_cid_seq', (select max(cid) from com));

-- stat_tag and stat_domain are materialized, so they are empty snapshots until refreshed —
-- and refresh_score reads both, so this has to land first or every seeded score loses its
-- tag and domain terms.
refresh materialized view stat_tag;
refresh materialized view stat_domain;

select refresh_score(array(select cid from com));
`;

//// PGLITE WRAPPER ////////////////////////////////////////////////////////////

// Signup's MX check calls Deno.resolveDns; stub it so tests never touch the network. Real-looking
// domains "resolve"; `.invalid` (RFC 2606, never resolves) throws NotFound to exercise the reject
// path. The fail-open step swaps in its own thrower and restores this.
const fakeResolveDns =
  ((domain: string, recordType: "MX" | "A") =>
    domain.endsWith(".invalid")
      ? Promise.reject(new Deno.errors.NotFound(`no ${recordType} for ${domain}`))
      : Promise.resolve(
        recordType === "MX" ? [{ preference: 10, exchange: "mx.test" }] : ["1.2.3.4"],
      )) as typeof Deno.resolveDns;

// fakeResolveDns lets fetchPublic pass a public host, and fetch then resolves it again and connects. Link posts such as
// https://nba.com reached the real site. A test that stubs fetch saves this guard and restores it.
const loopbackFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  return /^https?:$/.test(url.protocol) && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    ? Promise.reject(
      new TypeError(
        `test fetch: expected a loopback URL, received ${url.href}. Source: server.test.ts. Fix: stub globalThis.fetch in the test.`,
      ),
    )
    : loopbackFetch(input, init);
}) as typeof fetch;

// PGlite has no pgcrypto, so gen_salt/crypt are mocked; the schema's own
// `create extension pgcrypto` is stripped for the same reason.
const setup = [
  `create or replace function gen_salt(text, int default 8) returns text language sql as $$ select 'salt' $$;
   create or replace function crypt(password text, salt text) returns text language sql as $$
     select case when salt like '$%' then password else 'hashed:' || password end
   $$;`,
  dbSql.replace(/create extension if not exists pgcrypto;/i, ""),
  seedSql,
];

// Schema + seed cost the same on every test, so pay once and boot the rest from the
// tarball — pgtemp restores a snapshot ~3x faster than replaying the DDL.
const snapshot = await (async () => {
  await using seed = await pgtemp({ extensions: { citext, hstore }, setup });
  return await seed.snapshot();
})();

const pgtest = (f: (sql: pg.Sql) => (t: Deno.TestContext) => Promise<void>) => async (t: Deno.TestContext) => {
  await using db = await pgtemp({ extensions: { citext, hstore }, snapshot });

  // Mock Stripe
  mStripe.checkout = {
    sessions: {
      create: () => Promise.resolve({ url: "https://stripe.com/checkout", id: "cs_test_123" }),
      retrieve: () =>
        Promise.resolve({
          status: "complete",
          subscription: "sub_123",
          metadata: { orgName: "TestOrg", creatorName: "john_doe" },
        }),
    },
  };
  mStripe.__updateCalls = [];
  mStripe.subscriptions = {
    retrieve: () => Promise.resolve({ items: { data: [{ id: "si_123", quantity: 1 }] } }),
    update: (subId, args) => {
      mStripe.__updateCalls.push({ subId, args });
      return Promise.resolve({});
    },
  };
  mStripe.webhooks = {
    constructEventAsync: (body, sig) =>
      sig === "valid" ? Promise.resolve(JSON.parse(body)) : Promise.reject(new Error("bad sig")),
  };

  setSql(db.sql);
  postRate.clear();
  prefRate.clear();
  dbIngestRate.ip.clear();
  dbIngestRate.key.clear();
  signupRate.ip.clear();
  loginRate.ip.clear();
  signupRate.perHour = 10_000; // don't throttle the general suite; a dedicated step tests it low
  Deno.resolveDns = fakeResolveDns; // hermetic MX check (no live DNS)
  await f(db.sql)(t);
};

//// TESTS /////////////////////////////////////////////////////////////////////

const basic = (email: string, pass: string) => ({ Authorization: "Basic " + btoa(`${email}:${pass}`) });

const fd = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.append(k, v);
  return f;
};

const cidFromLocation = (loc: string) => {
  const m = loc.match(/^\/c\/(\d+)/);
  if (!m) throw new Error(`bad location: ${loc}`);
  return +m[1];
};

const loginCookie = async (email: string, password = "password1!") => {
  const res = await app.request("/login", { method: "POST", body: fd({ email, password }) });
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie)
    throw new Error(`login as ${email}: expected a set-cookie header, received none (status ${res.status})`);
  return setCookie.split(";")[0];
};

const webhook = (type: string, object: unknown, sig = "valid") =>
  app.request("/api/stripe-webhook", {
    method: "POST",
    body: JSON.stringify({ type, data: { object } }),
    headers: { "stripe-signature": sig },
  });

// Runs f and returns what it wrote to console.error.
const logged = async (f: () => Promise<void>) => {
  const lines: string[] = [], orig = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await f();
  } finally {
    console.error = orig;
  }
  return lines.join("\n");
};

// With prepare on, a migration that changes a result type ("alter table ... drop column") makes every
// cached plan fail with "cached plan must not change result type" until its connection closes. That
// took ding.bar down on 2026-08-09; this pins the setting so it can't be dropped by accident.
Deno.test("postgres client disables prepared statements", () => {
  assertEquals(prodSql.options.prepare, false);
});

Deno.test("server.tsx boot: warns about each missing integration key, refuses an empty secret", async () => {
  const boot = async (patch: Record<string, string | null>) => {
    const env = Deno.env.toObject();
    for (const [k, v] of Object.entries(patch)) v === null ? delete env[k] : (env[k] = v);
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["eval", `await import(${JSON.stringify(new URL("./server.tsx", import.meta.url).href)})`],
      clearEnv: true,
      env,
      stdout: "null",
      stderr: "piped",
    }).output();
    return { code, stderr: new TextDecoder().decode(stderr) };
  };
  const keys = ["COOKIE_SECRET", "EMAIL_TOKEN_SECRET", "KEY_WRAP_SECRET"];
  const [noResend, ...empty] = await Promise.all([
    boot({ RESEND_API_KEY: null, R2_BUCKET: null }),
    ...keys.map((k) => boot({ [k]: "" })),
  ]);
  assertEquals(noResend.code, 0, noResend.stderr);
  for (const k of ["RESEND_API_KEY", "R2_BUCKET"]) assertStringIncludes(noResend.stderr, `${k} is missing`);
  assertEquals(noResend.stderr.includes("DING_ORG_PK is missing"), false);
  // An env file line `COOKIE_SECRET=` sets "", and an empty HMAC key lets anyone forge a session.
  for (const [i, k] of keys.entries()) {
    assertNotEquals(empty[i].code, 0, `${k}="" booted`);
    assertStringIncludes(empty[i].stderr, `${k} required`);
  }
});

Deno.test(
  "routes",
  pgtest((sql) => async (t) => {
    await t.step("POST /login wrong credentials redirects to /u with error and prefilled email", async () => {
      const body = fd({ email: "john@example.com", password: "wrong!" });
      const res = await app.request("/login", { method: "post", body });
      assertEquals(res.status, 302);
      const location = res.headers.get("location")!;
      assertEquals(location, `/u?error=bad_login&email=${encodeURIComponent("john@example.com")}`);
      const followed = await app.request(location);
      assertEquals(followed.status, 200);
      const html = await followed.text();
      assertStringIncludes(html, "wrong email or password");
      assertStringIncludes(html, `value="john@example.com"`);
    });

    await t.step("POST /login unknown email redirects to /signup with prefilled email", async () => {
      const body = fd({ email: "nobody@example.com", password: "anything" });
      const res = await app.request("/login", { method: "post", body });
      assertEquals(res.status, 302);
      const location = res.headers.get("location")!;
      assertEquals(location, `/signup?error=email_not_found&email=${encodeURIComponent("nobody@example.com")}`);
      const followed = await app.request(location);
      assertEquals(followed.status, 200);
      const html = await followed.text();
      assertStringIncludes(html, "No account with that email");
      assertStringIncludes(html, `value="nobody@example.com"`);
    });

    await t.step("POST /login follows a same-site ?next= and refuses an off-site one", async () => {
      const login = (next: string) => {
        const body = fd({ email: "john@example.com", password: "password1!" });
        return app.request(`/login?next=${encodeURIComponent(next)}`, { method: "post", body });
      };
      for (
        const [next, location] of [["/c/1", "/c/1"], ["//evil.example", "/u"], ["/\\evil.example", "/u"], [
          "/\t/evil.example",
          "/u",
        ], ["/\x7f", "/u"]] // Deno's HTTP writer panics on a DEL in a header, and the process exits
      ) {
        const res = await login(next);
        assertEquals([next, res.status, res.headers.get("location")], [next, 302, location]);
      }
    });

    await t.step("POST /login without a password names the missing field", async () => {
      const body = fd({ email: "john@example.com" });
      const res = await app.request("/login", { method: "post", body });
      assertEquals(res.status, 400);
      assertStringIncludes(await res.text(), "expected form field &quot;password&quot;");
      const nul = fd({ email: "a\0b", password: "x" });
      const refused = await app.request("/login", { method: "post", body: nul });
      assertEquals(refused.status, 400);
      assertStringIncludes(await refused.text(), "NUL byte");
    });

    await t.step("GET /forgot", async () => {
      const res = await app.request("/forgot");
      assertEquals(res.status, 200);
    });

    await t.step("POST /forgot valid email", async () => {
      const body = fd({ email: "john@example.com" });
      const res = await app.request("/forgot", { method: "post", body });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/forgot?sent=1");
      const mail = sentEmails.at(-1);
      assertEquals([mail?.to, mail?.subject], ["john@example.com", "Set your ding password"]);
      assertStringIncludes(mail!.text, "Set your password on ding");
      assertStringIncludes(mail!.text, "https://ding.bar/password?email=john%40example.com&token=");
      assertStringIncludes(mail!.text, "expires in 48 hours");
    });

    await t.step("POST /password expired token", async () => {
      // Correctly signed, so only the 48 h age check can refuse it.
      const token = await emailToken(new Date(Date.now() - 49 * 3600_000), "john@example.com");
      const body = fd({ email: "john@example.com", token, password: "password1!" });
      const res = await app.request("/password", { method: "post", body });
      assertEquals(res.status, 400); // Invalid or expired token
      assertStringIncludes(await res.text(), "expired");
    });

    await t.step("POST /password accepts a reset token once", async () => {
      const tok = await emailToken(new Date(), "john@example.com");
      const reset = (password = "password1!") => {
        const body = fd({ email: "john@example.com", token: tok, password });
        return app.request("/password", { method: "post", body });
      };
      // An empty password is refused, and the link still works after it.
      const empty = await reset("");
      assertEquals(empty.status, 400);
      assertStringIncludes(await empty.text(), "expected a password");
      assertEquals((await reset()).status, 302);
      const again = await reset();
      assertEquals(again.status, 400);
      assertStringIncludes(await again.text(), "already used");
    });

    await t.step(
      "POST /password refuses a valid link whose account is gone, and an unsigned one learns nothing",
      async () => {
        const email = "pruned@example.com";
        const reset = async (token: string, email: string) => {
          const res = await app.request("/password", {
            method: "post",
            body: fd({ email, token, password: "password1!" }),
          });
          return { status: res.status, cookie: res.headers.get("set-cookie"), text: await res.text() };
        };
        const gone = await reset(await emailToken(new Date(), email), email);
        assertEquals([gone.status, gone.cookie], [404, null]);
        assertStringIncludes(gone.text, "/signup");
        // A link signed for one address must not say whether another address has an account.
        const other = await emailToken(new Date(), "john@example.com");
        const [missing, held] = [await reset(other, email), await reset(other, "jane@example.com")];
        assertEquals([missing.status, missing.text], [400, held.text]);
      },
    );

    await t.step("GET /password with no token or a stale one shows expired-link page", async () => {
      for (const url of ["/password", "/password?email=john@example.com&token=123:bogus"]) {
        const res = await app.request(url);
        assertEquals(res.status, 200, url);
        const html = await res.text();
        assertStringIncludes(html, "invalid or expired", url);
        assertEquals(html.includes(`name="password"`), false, url);
      }
    });

    await t.step("GET /password with valid token shows password form", async () => {
      const tok = await emailToken(new Date(), "john@example.com");
      const res = await app.request(
        `/password?email=${encodeURIComponent("john@example.com")}&token=${encodeURIComponent(tok)}`,
      );
      assertEquals(res.status, 200);
      const html = await res.text();
      assertStringIncludes(html, `name="password"`);
      assertStringIncludes(html, "john@example.com");
    });

    await t.step("HTML 404 renders styled error page (not blank)", async () => {
      const res = await app.request("/u/nonexistent_user", { headers: { accept: "text/html" } });
      assertEquals(res.status, 404);
      const html = await res.text();
      assertStringIncludes(html, "Not found.");
      assertStringIncludes(html, "<html"); // full layout, not bare response
    });

    await t.step("GET /u without auth shows login form", async () => {
      const res = await app.request("/u");
      assertEquals(res.status, 200);
      const text = await res.text();
      assertEquals(text.includes("<h2>login</h2>"), true);
    });

    await t.step("a %00 in any URL is a 400 before a query runs, and %2500 is text", async () => {
      const cookie = await loginCookie("john@example.com");
      let queries = 0;
      setSql(
        new Proxy(sql, { apply: (target, self, args) => (queries++, Reflect.apply(target as never, self, args)) }),
      );
      try {
        for (
          const url of [
            "/c?q=%00",
            "/u/a%00b",
            "http://api.ding.bar/c?tag=%00",
            "http://rss.ding.bar/c?q=%00",
            "http://db.ding.bar/?q=$msg%20%23a%00",
          ]
        ) {
          const res = await app.request(url, { headers: { cookie } });
          assertEquals([url, res.status, queries], [url, 400, 0]);
          assertStringIncludes(await res.text(), "received %00");
        }
        for (const url of ["/c?q=%2500", "http://db.ding.bar/?q=$msg%20%23a%2500"])
          assertEquals([url, (await app.request(url)).status, queries > 0], [url, 200, true]);
      } finally {
        setSql(sql);
      }
    });

    await t.step("GET / and /c tolerate malformed p/limit (no 500)", async () => {
      for (const u of ["/?p=notanumber", "/?p=-5", "/c?p=notanumber", "/c?p=-9", "/c?limit=garbage", "/c?limit=-3"])
        assertEquals((await app.request(u)).status, 200, u);
    });

    // OFFSET is a scan postgres cannot skip, so an unbounded ?p= is a request to walk the
    // whole table. The cap is on p * limit, so it means the same depth at any page size.
    await t.step("a page past the offset cap is refused, not silently clamped", async () => {
      for (const u of ["/?p=99999999", "/c?p=99999999", "/?p=201", "/c?p=201"]) {
        const res = await app.request(u);
        assertEquals(res.status, 400, u);
        assertStringIncludes(await res.text(), "past the last reachable page");
      }
      // ?limit= moves the page count but not the depth: 5000/100 = 50 pages.
      assertEquals((await app.request("/c?limit=100&p=50")).status, 200);
      assertEquals((await app.request("/c?limit=100&p=51")).status, 400);
      // The last page inside the cap still works, so the bound is off-by-one clean.
      assertEquals((await app.request("/?p=200")).status, 200);
    });

    // A browser must never be able to click its way into that 400. Shrink the cap rather
    // than seeding 5000 rows: at the default a page that deep returns nothing, so `more`
    // would be false anyway and the assertion would prove nothing.
    await t.step("the next link disappears at the cap", async () => {
      // Two full pages of public roots, so `more` turns on the item count and the cap is
      // the only thing that can turn it back off.
      await sql`insert into com (created_by, body, tags, created_at, score)
                select 'BugHunter42', 'pagecap ' || g, '{pagecap}', now(), now()
                  from generate_series(1, 30) g`;
      try {
        paging.maxOffset = 25; // last reachable page is p=1
        assertStringIncludes(await (await app.request("/")).text(), "p=1", "page 0 should still offer next");
        const atCap = await (await app.request("/?p=1")).text();
        assertStringIncludes(atCap, 'class="posts"'); // still a full page of results...
        assertEquals(atCap.includes("p=2"), false, "rendered a next link past the cap");
        // ...and the page it would have linked to is exactly what the handler refuses.
        assertEquals((await app.request("/?p=2")).status, 400);
      } finally {
        paging.maxOffset = 5000;
        await sql`delete from com where tags @> '{pagecap}'`;
      }
    });

    // A database wobble once took the WHOLE site down, robots.txt included, because the middleware
    // awaited refreshVerified() on every request with no error handling. These two steps are the
    // regression guard: a failing database must cost checkmarks, not the site.
    await t.step("robots.txt touches the database zero times", async () => {
      let calls = 0;
      verified.at = 0; // force the state where the middleware WOULD query, if it ran at all
      try {
        setSql(new Proxy(sql, { apply: (t, self, a) => (calls++, Reflect.apply(t as never, self, a)) }));
        const res = await app.request("/robots.txt");
        assertEquals(res.status, 200);
        assertStringIncludes(await res.text(), "User-agent: *");
        assertEquals(calls, 0, "a constant response should never depend on the database");
      } finally {
        setSql(sql);
      }
    });

    await t.step("a failing refreshVerified degrades to no checkmarks, not a 500", async () => {
      let calls = 0;
      verified.at = 0; // else the 60s cache from earlier steps means it never re-runs
      try {
        // Only the verified-set query fails; every other query is served normally.
        setSql(
          new Proxy(sql, {
            apply: (t, self, a) => {
              const q = String((a[0] as string[])?.join?.("|") ?? "");
              if (q.includes("kind = 'mark'") && q.includes("from usr u")) {
                calls++;
                return Promise.reject(new Error("connection refused"));
              }
              return Reflect.apply(t as never, self, a);
            },
          }),
        );
        assertEquals((await app.request("/c/301")).status, 200, "a failed verified refresh 500'd the page");
        // ...and it must not retry on every request — that herd is what turns a slow
        // database into a dead site.
        for (let i = 0; i < 5; i++) await app.request("/c/301");
        assertEquals(calls, 1, `refreshVerified ran ${calls} times instead of backing off after the failure`);
      } finally {
        setSql(sql);
      }
    });

    // A one-string robots.txt with LITERAL backslash-n gives every crawler a single unparseable line, so no rules.
    await t.step("robots.txt is a real multi-line file", async () => {
      const res = await app.request("/robots.txt");
      assertEquals(res.status, 200);
      const txt = await res.text();
      assertEquals(txt.includes("\\n"), false, "robots.txt contains a literal backslash-n again");
      const lines = txt.split("\n").map((l) => l.trim());
      assertEquals(lines[0], "User-agent: *");
      assertEquals(lines.includes("Disallow: /*?"), true);
      assertEquals(lines.includes("Sitemap: https://ding.bar/sitemap.txt"), true);
      // Every blocked crawler needs its own User-agent line followed by a Disallow.
      for (const ua of AI_CRAWLERS) {
        const at = lines.indexOf(`User-agent: ${ua}`);
        assertEquals(at >= 0, true, `${ua} missing from robots.txt`);
        assertEquals(lines[at + 1], "Disallow: /", `${ua} has no Disallow`);
      }
    });

    // robots.txt is advisory and the heaviest scrapers ignore it, so the same policy is
    // enforced in the middleware — unlike botRe's, this block is not query-string-only.
    await t.step("training scrapers are refused on every path", async () => {
      for (const ua of AI_CRAWLERS) {
        for (const path of ["/", "/c", "/c/301", "/u/BugHunter42"]) {
          const res = await app.request(path, { headers: { "User-Agent": `Mozilla/5.0 (compatible; ${ua}/1.0)` } });
          assertEquals(res.status, 403, `${ua} got ${res.status} on ${path}`);
        }
      }
    });

    // A 403 to a search engine delists the site, so the hard block must never catch one.
    await t.step("search engines still reach content URLs", async () => {
      for (
        const ua of [
          "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
          "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
          "Mozilla/5.0 (compatible; DuckDuckBot/1.1)",
        ]
      ) {
        assertEquals((await app.request("/", { headers: { "User-Agent": ua } })).status, 200, ua);
        assertEquals((await app.request("/c/301", { headers: { "User-Agent": ua } })).status, 200, ua);
        // ...but the infinite filter space still costs them a 403, as before.
        assertEquals((await app.request("/c?tag=humor", { headers: { "User-Agent": ua } })).status, 403, ua);
      }
    });

    await t.step("GET /signup shows form", async () => {
      const res = await app.request("/signup");
      assertEquals(res.status, 200);
      const html = await res.text();
      assertEquals(html.includes(`name="name"`), true);
      assertEquals(html.includes(`name="email"`), true);
    });

    await t.step("POST /signup creates unverified user and redirects to ?ok", async () => {
      const body = fd({ name: "fresh_user", email: "fresh@example.com" });
      const res = await app.request("/signup", { method: "POST", body });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/signup?ok");
      const [u] = await sql`select name, email, password, email_verified_at from usr where name = 'fresh_user'`;
      assertEquals(u.email, "fresh@example.com");
      assertEquals(u.password, null);
      assertEquals(u.email_verified_at, null);
    });

    await t.step("POST /signup with an invalid username redirects to ?error=bad_name", async () => {
      const body = fd({ name: "a b", email: "badname@example.com" });
      const res = await app.request("/signup", { method: "POST", body });
      assertEquals(res.status, 302);
      assertEquals(
        res.headers.get("location"),
        `/signup?error=bad_name&email=${encodeURIComponent("badname@example.com")}`,
      );
      assertStringIncludes(await (await app.request(res.headers.get("location")!)).text(), "4 to 32 letters");
    });

    await t.step("POST /signup duplicate name (different email) redirects to ?error=name_taken", async () => {
      const body = fd({ name: "john_doe", email: "different@example.com" });
      const res = await app.request("/signup", { method: "POST", body });
      assertEquals(res.status, 302);
      assertEquals(
        res.headers.get("location"),
        `/signup?error=name_taken&email=${encodeURIComponent("different@example.com")}`,
      );
      const [{ count }] = await sql`select count(*)::int as count from usr where name = 'john_doe'`;
      assertEquals(count, 1);
    });

    await t.step("POST /signup duplicate verified email redirects to ?error=already_verified", async () => {
      const body = fd({ name: "different_name", email: "john@example.com" });
      const res = await app.request("/signup", { method: "POST", body });
      assertEquals(res.status, 302);
      assertEquals(
        res.headers.get("location"),
        `/signup?error=already_verified&email=${encodeURIComponent("john@example.com")}`,
      );
      const [{ count }] = await sql`select count(*)::int as count from usr where name = 'different_name'`;
      assertEquals(count, 0);
    });

    await t.step("POST /signup duplicate unverified email re-sends and redirects to ?ok", async () => {
      // fresh_user from earlier step is unverified. Its signup started the 5-minute cooldown, so move that back.
      await sql`update usr set verify_sent_at = now() - interval '10 minutes' where email = 'fresh@example.com'`;
      const before = sentEmails.length;
      const body = fd({ name: "yet_another", email: "fresh@example.com" });
      const res = await app.request("/signup", { method: "POST", body });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/signup?ok");
      assertEquals(sentEmails.slice(before).map((m) => m.to), ["fresh@example.com"]);
      // No new row inserted under the second name
      const [{ count }] = await sql`select count(*)::int as count from usr where name = 'yet_another'`;
      assertEquals(count, 0);
    });

    await t.step("POST /signup honeypot filled → silent ?ok, no account created", async () => {
      const body = fd({
        name: "hp_bot_user",
        email: "hpbot@example.com",
        url: "http://spam.example", // bots fill the hidden field
      });
      const res = await app.request("/signup", { method: "POST", body });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/signup?ok");
      const [{ count }] = await sql`select count(*)::int as count from usr where name = 'hp_bot_user'`;
      assertEquals(count, 0);
    });

    await t.step("POST /signup disposable domain → ?error=bad_email, no account created", async () => {
      const body = fd({ name: "disposable_user", email: "throwaway@mailinator.com" });
      const res = await app.request("/signup", { method: "POST", body });
      assertEquals(res.status, 302);
      assertEquals(
        res.headers.get("location"),
        `/signup?error=bad_email&email=${encodeURIComponent("throwaway@mailinator.com")}`,
      );
      const [{ count }] = await sql`select count(*)::int as count from usr where name = 'disposable_user'`;
      assertEquals(count, 0);
    });

    await t.step(
      "POST /signup no MX/A, over 64 characters, or malformed → ?error=bad_email, no account created",
      async () => {
        // fakeResolveDns throws NotFound for .invalid
        for (
          const email of [
            "someone@nxdomain.invalid",
            "x".repeat(53) + "@example.com",
            "new@mailinator.com ",
            " jane@example.com",
            "a b@gmail.com",
            "a@b@gmail.com",
            "a@mailinator.com.",
          ]
        ) {
          const res = await app.request("/signup", { method: "POST", body: fd({ name: "bad_email_user", email }) });
          assertEquals([email, res.status], [email, 302]);
          assertStringIncludes(res.headers.get("location") ?? "", "/signup?error=bad_email");
          const [{ count }] = await sql`select count(*)::int as count from usr where name = 'bad_email_user'`;
          assertEquals(count, 0);
        }
      },
    );

    await t.step("badSignupEmail fails OPEN on a transient resolver error", async () => {
      Deno.resolveDns = (() => Promise.reject(new Error("resolver timeout"))) as typeof Deno.resolveDns;
      try {
        // Non-disposable domain, resolver errors non-NotFound → must NOT be rejected.
        assertEquals(await badSignupEmail("real@some-legit-domain.com"), null);
      } finally {
        Deno.resolveDns = fakeResolveDns;
      }
    });

    await t.step("POST /signup per-IP throttle → Nth+1 attempt from same IP is 429", async () => {
      const saved = signupRate.perHour;
      signupRate.perHour = 3;
      signupRate.ip.clear();
      const ip = "203.0.113.7";
      try {
        for (let i = 0; i < 3; i++) {
          const body = fd({ name: `ratelimited_${i}`, email: `rl${i}@example.com` });
          const res = await app.request("/signup", {
            method: "POST",
            body,
            headers: { "cf-connecting-ip": ip },
          });
          assertEquals(res.status, 302, `attempt ${i} should pass`);
        }
        const body = fd({ name: "ratelimited_over", email: "rlover@example.com" });
        const res = await app.request("/signup", {
          method: "POST",
          body,
          headers: { "cf-connecting-ip": ip },
        });
        assertEquals(res.status, 429);
      } finally {
        signupRate.perHour = saved;
        signupRate.ip.clear();
      }
    });

    await t.step("wrong passwords from one IP are limited, and right ones and cookies are not counted", async () => {
      const good = basic("john@example.com", "password1!"), bad = basic("john@example.com", "nope");
      const at = (ip: string, path: string, init: RequestInit = {}) =>
        app.request(path, { ...init, headers: { "cf-connecting-ip": ip, ...init.headers as Record<string, string> } });
      const login = (ip: string, password: string) =>
        at(ip, "/login", { method: "POST", body: fd({ email: "john@example.com", password }) });
      const ip = "203.0.113.8";
      for (let i = 0; i < 40; i++) assertEquals((await at(ip, "/n", { headers: good })).status, 200);
      for (let i = 0; i < 5; i++) assertEquals((await login(ip, "password1!")).headers.get("location"), "/u");
      // Sent together, so a count taken after the check would let all of them through. The four doors share one count.
      const tries = await Promise.all(
        Array.from(
          { length: 36 },
          (_, i) => i % 4 === 0 ? login(ip, "nope") : at(ip, ["/n", "/u", "/c"][i % 4 - 1], { headers: bad }),
        ),
      );
      assertEquals(tries.filter((r) => r.status === 429).length, 6);
      const over = await login(ip, "nope");
      assertEquals(over.status, 429);
      assertStringIncludes(await over.text(), "expected: at most 30 in 10 minutes");
      // A cookie, a page without credentials, and another address still work.
      const cookie = await loginCookie("john@example.com");
      assertEquals((await at(ip, "/n", { headers: { cookie } })).status, 200);
      assertEquals((await at(ip, "/c")).status, 200);
      assertEquals((await at("203.0.113.9", "/n", { headers: good })).status, 200);
      // One client holds a whole IPv6 /64, and an IPv4-mapped address is its IPv4.
      const v6 = (i: number) => `2001:db8:1:2:${i.toString(16)}::1`;
      for (let i = 0; i < 30; i++) assertEquals((await at(v6(i), "/n", { headers: bad })).status, 401);
      assertEquals((await at(v6(30), "/n", { headers: bad })).status, 429);
      assertEquals((await at("2001:db8:1:3::1", "/n", { headers: bad })).status, 401);
      assertEquals((await at("::ffff:203.0.113.8", "/n", { headers: bad })).status, 429);
      for (let i = 0; i < 30; i++) assertEquals((await at("not an ip", "/n", { headers: bad })).status, 401);
      assertEquals((await at("not an ip", "/n", { headers: bad })).status, 429);
      assertEquals((await at("nor this", "/n", { headers: bad })).status, 401);
      // A check that throws is not a wrong password.
      const live = sql;
      // Like a postgres.js query, it runs only when awaited, so an unused fragment rejects nothing.
      const down = { then: (_: unknown, no: (e: Error) => void) => no(new Error("db down")) };
      setSql((() => down) as unknown as typeof sql);
      try {
        for (let i = 0; i < 31; i++) assertEquals((await login("203.0.113.10", "password1!")).status, 500);
      } finally {
        setSql(live);
      }
    });

    await t.step("GET /us lists verified accounts and excludes unverified", async () => {
      // john_doe is verified (john@example.com); fresh_user was created unverified earlier.
      const res = await app.request("/us");
      assertEquals(res.status, 200);
      const names = ((await res.json()) as { name: string }[]).map((u) => u.name);
      assertEquals(names.includes("john_doe"), true);
      assertEquals(names.includes("fresh_user"), false);
      const search = async (q: string) =>
        (await (await app.request(`/c?q=${q}`)).text()).includes(`href="/c?usr=${q}"`);
      assertEquals([await search("john_doe"), await search("fresh_user")], [true, false]);
      for (const bad of ["abc", "-1", "0", "501", "1.5"])
        assertEquals([bad, (await app.request(`/us?limit=${bad}`)).status], [bad, 400]);
    });

    await t.step(
      "sendVerify cooldown: two POSTs to /forgot within 5min trigger only one Resend send",
      async () => {
        const body = fd({ name: "cooldown_user", email: "cooldown@example.com" });
        await app.request("/signup", { method: "POST", body }); // creates + first send

        const before = sentEmails.filter((m) => m.to === "cooldown@example.com").length;
        const r1 = fd({ email: "cooldown@example.com" });
        const res1 = await app.request("/forgot", { method: "POST", body: r1 });
        assertEquals(res1.status, 302);
        assertEquals(res1.headers.get("location"), "/forgot?sent=1");
        const r2 = fd({ email: "cooldown@example.com" });
        const res2 = await app.request("/forgot", { method: "POST", body: r2 });
        assertEquals(res2.status, 302);
        assertEquals(res2.headers.get("location"), "/forgot?sent=1");

        const after = sentEmails.filter((m) => m.to === "cooldown@example.com").length;
        assertEquals(after - before, 0); // both extra calls suppressed by cooldown

        // Backdating verify_sent_at past the cooldown allows another send.
        await sql`update usr set verify_sent_at = now() - interval '10 minutes' where email = 'cooldown@example.com'`;
        const r3 = fd({ email: "cooldown@example.com" });
        const res3 = await app.request("/forgot", { method: "POST", body: r3 });
        assertEquals(res3.status, 302);
        const afterReset = sentEmails.filter((m) => m.to === "cooldown@example.com").length;
        assertEquals(afterReset - after, 1);
      },
    );

    await t.step("a failed verification send frees its cooldown, but not a newer claim", async () => {
      const email = "cooldown@example.com", { send } = mResend.emails;
      const age = (by: string) => sql`update usr set verify_sent_at = now() - ${by}::interval where email = ${email}`;
      const resendTo = async () =>
        (await app.request("/forgot", { method: "POST", body: fd({ email }) })).headers.get("location");
      const sent = () => sentEmails.filter((m) => m.to === email).length;
      const failed = "/forgot?error=send_failed";
      const before = sent();
      try {
        mResend.emails.send = () => Promise.reject(new Error("resend down"));
        await age("10 minutes");
        await logged(async () => assertEquals(await resendTo(), failed));
        // The signup form frees the cooldown the same way, and its page links the one form that sends the mail again.
        await logged(async () => {
          const body = fd({ name: "cooldown_user", email });
          const res = await app.request("/signup", { method: "POST", body });
          const at = `/signup?error=email_failed&email=${encodeURIComponent(email)}`;
          assertEquals(res.headers.get("location"), at);
          assertStringIncludes(await (await app.request(at)).text(), `href="/forgot"`);
        });
        mResend.emails.send = send;
        // Two concurrent retries send one mail.
        assertEquals(await Promise.all([resendTo(), resendTo()]), ["/forgot?sent=1", "/forgot?sent=1"]);
        assertEquals(sent() - before, 1);

        mResend.emails.send = async () => {
          await age("1 second"); // another request claims while this send hangs
          return { data: null, error: { message: "resend down" } };
        };
        await age("10 minutes");
        await logged(async () => assertEquals(await resendTo(), failed));
        assertEquals(
          (await sql`select verify_sent_at from usr where email = ${email}`)[0].verify_sent_at !== null,
          true,
        );
      } finally {
        mResend.emails.send = send;
      }
    });

    await t.step("GET /signup renders error message for ?error=name_taken", async () => {
      const res = await app.request("/signup?error=name_taken&email=x%40y.com");
      const html = await res.text();
      assertEquals(html.includes("already taken"), true);
      const conflict = await (await app.request("/signup?error=conflict&email=x%40y.com")).text();
      assertEquals([conflict.includes(`href="/forgot"`), conflict.includes("/signup/resend")], [true, false]);
    });

    await t.step("GET /u with valid credentials", async () => {
      const saved = await app.request("http://api.ding.bar/u", {
        method: "POST",
        headers: basic("john@example.com", "password1!"),
        body: fd({ bio: "sample bio" }),
      });
      assertEquals(saved.status, 204);
      const res = await app.request("/u", { headers: basic("john@example.com", "password1!") });
      assertEquals(res.status, 200);
      assertStringIncludes(await res.text(), `action="/logout"`); // the login form is a 200 too
    });

    await t.step("GET /u with invalid credentials", async () => {
      const res = await app.request("/u", {
        headers: basic("john@example.com", "wrong!"),
      });
      assertEquals(res.status, 401);
    });

    await t.step("GET /u with next param shows login form with redirect", async () => {
      const res = await app.request("/u?next=%2Fc%2F123");
      assertEquals(res.status, 200);
      const text = await res.text();
      assertEquals(text.includes("/login?next=%2Fc%2F123"), true);
    });

    await t.step("pages load client.js from /public, not inline", async () => {
      const text = await (await app.request("/")).text();
      assertStringIncludes(text, `<script src="/client.js" defer></script>`);
      assertEquals(text.includes("document.querySelectorAll"), false);
      const js = await app.request("/client.js");
      assertEquals(js.status, 200);
      assertStringIncludes(await js.text(), "ding:compose:");
    });

    // Unversioned (local dev): assets must stay revalidated so edits show up.
    await t.step("assets are not cached without a deploy version", async () => {
      for (const p of ["/client.js", "/style.css", "/client.js?v=whatever"])
        assertEquals((await app.request(p)).headers.get("cache-control"), null, p);
    });

    // Versioned (deployed): ?v=<DENO_DEPLOYMENT_ID> is a fresh URL every deploy, so the old
    // one is never requested again and immutable is safe. server.tsx reads DENO_DEPLOYMENT_ID for
    // assets once, at import (setting it before import would also register the crons), hence setAssetV.
    await t.step("a versioned asset URL is immutable, a bare or stale one is not", async () => {
      setAssetV("deploy123");
      try {
        const html = await (await app.request("/")).text();
        assertStringIncludes(html, `<script src="/client.js?v=deploy123" defer></script>`);
        assertStringIncludes(html, `<link rel="stylesheet" href="/style.css?v=deploy123" />`);
        assertStringIncludes(
          await (await app.request("/embed?url=https://x.example/a")).text(),
          `href="https://ding.bar/style.css?v=deploy123"`,
        );

        const cc = async (p: string) => (await app.request(p)).headers.get("cache-control");
        assertEquals(await cc("/client.js?v=deploy123"), "public, max-age=31536000, immutable");
        assertEquals(await cc("/style.css?v=deploy123"), "public, max-age=31536000, immutable");
        assertEquals(await cc("/client.js"), null); // bare path must not be pinned for a year
        assertEquals(await cc("/client.js?v=olddeploy"), null); // a stale version must revalidate
      } finally {
        setAssetV("");
      }
    });

    await t.step(
      "a plain-http page load on ding.bar redirects to https, and the session cookie is Secure",
      async () => {
        const get = (url: string, headers: Record<string, string> = {}, method = "GET") =>
          app.request(url, { method, headers: { host: new URL(url).host, "x-forwarded-proto": "http", ...headers } });
        for (
          const [path, want] of [
            ["/", "/"],
            ["/c?q=a%20b&p=1", "/c?q=a%20b&p=1"],
            ["//evil.example/x", "//evil.example/x"], // a path on ding.bar, because the origin comes before it
            ["/\\evil.example", "//evil.example"],
          ]
        ) {
          for (const method of ["GET", "HEAD"]) {
            const res = await get(`http://ding.bar${path}`, {}, method);
            assertEquals([res.status, res.headers.get("location")], [301, `https://ding.bar${want}`]);
            assertEquals(new URL(res.headers.get("location")!).host, "ding.bar");
            assertEquals(res.headers.get("cache-control"), "no-store");
          }
        }
        const forged = await get("http://ding.bar/u", { host: "evil" });
        assertEquals(forged.headers.get("location"), "https://ding.bar/u");
        for (
          const [url, headers, method] of [
            ["http://ding.bar/", { "x-forwarded-proto": "https" }],
            ["http://ding.bar/logout", {}, "POST"],
            ["http://api.ding.bar/c", {}],
            ["http://db.ding.bar/", {}],
          ] as [string, Record<string, string>, string?][]
        ) {
          const res = await get(url, headers, method);
          await res.body?.cancel();
          assertEquals(res.status === 301, false, url);
        }
        const plain = await app.request("http://ding.bar/"); // no header: local dev and the status check
        assertEquals([plain.status, plain.headers.get("strict-transport-security")], [200, null]);
        const hsts = async (url: string) =>
          (await get(url, { "x-forwarded-proto": "https" })).headers.get("strict-transport-security");
        assertEquals(await hsts("http://ding.bar/"), "max-age=31536000");
        assertEquals(await hsts("http://ding.bar/no-such-page"), "max-age=31536000");
        assertEquals(await hsts("http://db.ding.bar/"), null);
        const login = await app.request("/login", {
          method: "POST",
          body: fd({ email: "john@example.com", password: "password1!" }),
        });
        const cookie = login.headers.get("set-cookie") ?? "";
        for (const attr of ["; Secure", "; HttpOnly", "; SameSite=Lax"]) assertStringIncludes(cookie, attr);
      },
    );

    await t.step("only anonymous public pages are shared-cacheable", async () => {
      const cc = async (p: string, headers: Record<string, string> = {}) =>
        (await app.request(p, { headers })).headers.get("cache-control");
      const [shared, own] = ["public, max-age=0, s-maxage=60", "private, no-cache"];
      const { cid } = (await (await app.request("/c", { headers: { accept: "application/json" } })).json())[0];
      for (const p of ["/", "/?sort=new", "/c", `/c/${cid}`, "/u/john_doe", "/embed?url=https://x.example/a"])
        assertEquals(await cc(p), shared, p);
      for (const p of ["/u", "/signup", "/forgot", "/password?token=x", "/n", "/c/99999999", "/embed"])
        assertEquals(await cc(p), own, p);
      const cookie = await loginCookie("john@example.com");
      for (const p of ["/", "/c", "/u/john_doe"]) {
        assertEquals(await cc(p, { cookie }), own, p);
        assertEquals(await cc(p, { cookie: "a=b; name=forged" }), own, p);
        assertEquals(await cc(p, { authorization: "Basic eDp5" }), own, p);
      }
      assertEquals(await cc("/c", { accept: "application/json" }), null); // same URL as the HTML page
    });

    // The edge answers a hit before the crawler checks run, so the rule must send every crawler to the origin.
    await t.step("the readme's Cache Rule skips every AI crawler", async () => {
      const rule = (await Deno.readTextFile("readme.md")).match(/http\.host eq "ding\.bar"[\s\S]*?```/)![0];
      const terms = [...rule.matchAll(/lower\(http\.user_agent\) contains "([^"]+)"/g)].map((m) => m[1]);
      for (const ua of AI_CRAWLERS) assertEquals(terms.some((w) => ua.toLowerCase().includes(w)), true, ua);
    });

    await t.step("data-unread is present only for logged-in viewers", async () => {
      assertEquals((await (await app.request("/")).text()).includes("data-unread"), false);
      const cookie = await loginCookie("john@example.com");
      assertStringIncludes(await (await app.request("/", { headers: { cookie } })).text(), `data-unread="`);
    });

    // Regression: the p param must be REPLACED, not appended. c.req.query reads the first
    // value, so an appended p made every prev/next link back to the page you were on.
    await t.step("pagination links replace p instead of appending it", async () => {
      const html = await (await app.request("/?p=1&sort=new")).text();
      const links = [...html.matchAll(/<a href="([^"]*p=[^"]*)"[^>]*>(prev|next)</g)].map((m) => m[1]);
      assertEquals(links.length > 0, true);
      for (const href of links) {
        const ps = new URLSearchParams(href.split("?")[1]).getAll("p");
        assertEquals(ps.length, 1);
        assertEquals(ps[0] === "1", false);
      }
      assertStringIncludes(html, "sort=new");
    });

    await t.step("GET /c with an unknown sort marks hot as the current order, as the feed sorts", async () => {
      const html = await (await app.request("/c?sort=HOT")).text();
      assertEquals(html.includes(">hot</a>"), false);
      assertStringIncludes(html, `<a href="/c?sort=new">new</a>`);
    });

    await t.step("GET /c/:cid for private post (access denied - shows 404)", async () => {
      // 355 is a secret post in seedSql. Unauthenticated access should return 404 for privacy.
      const res = await app.request("/c/355");
      assertEquals(res.status, 404);
    });

    await t.step("GET /c/:cid for non-existent post (404)", async () => {
      const cookie = await loginCookie("john@example.com");
      for (const p of ["/c/999999", "/c/abc", "/c/1.5", "/c/9999999999", "/c/abc/delete"])
        assertEquals([p, (await app.request(p, { headers: { cookie } })).status], [p, 404]);
      // 355 is a secret post.
      for (const url of ["http://api.ding.bar/c/999999", "http://rss.ding.bar/c/999999", "http://api.ding.bar/c/355"])
        assertEquals([url, (await app.request(url)).status], [url, 404]);
      const post = await app.request("/c/abc/delete", { method: "POST", body: new FormData(), headers: { cookie } });
      assertEquals(post.status, 404);
    });

    await t.step("GET /c/:cid logged out shows signup form", async () => {
      const res = await app.request("/c/301");
      assertEquals(res.status, 200);
      const html = await res.text();
      assertEquals(html.includes("create an account to reply"), true);
      assertEquals(html.includes(`action="/signup"`), true);
      assertEquals(html.includes(`pattern="^[0-9a-zA-Z_]{4,32}$"`), true);
      assertEquals(html.includes(`/u?next=%2Fc%2F301`), true);
      assertEquals(html.includes('class="hp"'), true);
    });

    await t.step("GET /c?tag=humor renders single-tag header and 'post to' action", async () => {
      const res = await app.request("/c?tag=humor");
      const html = await res.text();
      assertEquals(html.includes(`<h2>#humor</h2>`), true);
      assertEquals(html.includes("post to #humor"), true);
      assertEquals(html.includes(`href="/?tag=humor"`), true);

      // A reaction copies its parent's tags, and the count must not take it for a post.
      const [{ cid }] = await sql`
        insert into com (created_by, body, tags) values ('jane_doe', 'one of a kind', '{countme}') returning cid`;
      // Deleting a root blanks its body and keeps the row. The feed hides it, so each count does too.
      await sql`insert into com (created_by, body, tags) values ('jane_doe', '', '{countme}')`;
      await sql`insert into com (parent_cid, created_by, body, tags) values (${cid}, 'john_doe', '▲', '{countme}')`;
      assertStringIncludes(await (await app.request("/c?tag=countme")).text(), `<p class="note">1 post</p>`);
      const posts = async () => (await (await app.request("/c?usr=jane_doe")).text()).match(/(\d+) post/)?.[1];
      const before = await posts();
      await sql`insert into com (created_by, body, tags) values ('jane_doe', '', '{blanktag}')`;
      assertEquals([typeof before, await posts()], ["string", before]);
      assertEquals((await (await app.request("/u/jane_doe")).text()).includes("blanktag"), false);
      assertStringIncludes(await (await app.request("/c?tag=c%23")).text(), `href="/?tag=c%23"`);
    });

    await t.step(
      "GET /c refuses more than 10 filters, because the filter pills cost the square of their count",
      async () => {
        const get = (n: number) => app.request("/c?" + Array.from({ length: n }, (_, i) => `usr=user${i}`).join("&"));
        const [ok, refused] = [await get(10), await get(11)];
        assertEquals([ok.status, refused.status], [200, 400]);
        assertStringIncludes(await refused.text(), "received: 11");
        const html = await ok.text(); // the pill of user3 links to the other nine
        assertStringIncludes(html, `href="/c?${[0, 1, 2, 4, 5, 6, 7, 8, 9].map((i) => `usr=user${i}`).join("&amp;")}"`);
      },
    );

    await t.step("GET /c?search= redirects to the filters that the box names", async () => {
      const go = async (search: string, base = "", headers: Record<string, string> = {}) => {
        const res = await app.request(`${base}/c?${new URLSearchParams({ search })}`, { headers });
        await res.body?.cancel();
        return { status: res.status, to: res.headers.get("location"), cache: res.headers.get("cache-control") };
      };
      assertEquals(await go("#humor cats"), { status: 302, to: "/c?tag=humor&q=cats", cache: null });
      // The feed page fills the box, and the box leads back to the same filters.
      for (
        const filters of [
          "tag=humor&tag=c%23&org=secret&usr=BugHunter42&www=taylor.town&mention=BugHunter42&mention=jane_doe" +
          "&replies_to=John_Doe&reactions=1&comments=1&q=two+words",
          "tag=c%2B%2B&tag=100%25&tag=a%26b",
          "www=not/a?host",
          "q=c%23+100%25+a%2Bb+x%26y%3D1+caf%C3%A9+%2500",
          "q=https://x.org/?a=1%23b+key:value+//evil.example",
        ]
      ) {
        const page = await app.request(`/c?${filters}`);
        assertEquals([filters, page.status], [filters, 200]);
        const box = parseHTML(await page.text()).document.querySelector("input[name=search]")!.getAttribute("value")!;
        assertEquals(box, decodeLabels(new URLSearchParams(filters)));
        const { status, to } = await go(box);
        assertEquals([status, to?.startsWith("/c?")], [302, true], box);
        const pairs = (query: string) => [...new URLSearchParams(query)].map((kv) => kv.join("=")).sort();
        assertEquals(pairs(to!.slice(3)), pairs(filters));
      }
      // A search that names nothing is the whole feed, which does not redirect again.
      for (const empty of ["", "  ", "# @ ** ~"]) assertEquals((await go(empty)).to, "/c", JSON.stringify(empty));
      assertEquals((await app.request("/c")).status, 200);
      // The filter caps grade the redirect target.
      const many = await go(Array.from({ length: 11 }, (_, i) => `@user${i}`).join(" "));
      assertEquals([many.status, (await app.request(many.to!)).status], [302, 400]);
      assertEquals((await go("cats", "", { "user-agent": "Googlebot/2.1" })).status, 403);
      for (const sub of ["api", "rss"]) assertEquals((await go("cats", `http://${sub}.ding.bar`)).status, 200, sub);
      const [{ cid }] = await sql`select min(cid) as cid from com where parent_cid is null and tags @> '{humor}'`;
      assertEquals((await app.request(`/c/${cid}?search=cats`)).status, 200);
    });

    await t.step("a feed card shows its real vote counts, and no emoji reactions", async () => {
      const [{ cid }] = await sql`insert into com (created_by, body, tags) values ('jane_doe', 'votable', '{votable}')
        returning cid`;
      for (const [by, r] of [["john_doe", "▲"], ["BugHunter42", "▲"], ["john_doe", "🎉"]])
        await sql`insert into com (parent_cid, created_by, body) values (${cid}, ${by}, ${r})`;
      const html = (await (await app.request("/?tag=votable")).text()).replace(/\s+/g, " ");
      assertEquals([/▲ 2 ?</.test(html), /▼ 0 ?</.test(html), html.includes("🎉")], [true, true, false]);
    });

    await t.step("GET /c?tag=humor&tag=bugs does not render single-tag header", async () => {
      const res = await app.request("/c?tag=humor&tag=bugs");
      assertEquals(res.status, 200);
      const html = await res.text();
      assertEquals(html.includes("post to #humor"), false);
      assertEquals(html.includes("post to #bugs"), false);
    });

    await t.step("GET /c?usr=BugHunter42 renders single-user header and 'post to' action", async () => {
      const res = await app.request("/c?usr=BugHunter42");
      const html = await res.text();
      assertEquals(html.includes(`<h2>@BugHunter42</h2>`), true);
      assertEquals(html.includes(`href="/u/BugHunter42"`), true);
      assertEquals(html.includes("post to @BugHunter42"), true);

      // The count follows the ACL: 357 is a DM and 355 is *secret, so only a recipient or a member counts them.
      const count = (h: string) => +h.match(/(\d+) posts? · /)![1];
      const listed = async (headers: Record<string, string>) => {
        const posts = await (await app.request("/c?usr=BugHunter42&limit=100", { headers })).json();
        assertEquals(posts.every((p: { created_by: string }) => p.created_by === "BugHunter42"), true);
        return posts.length;
      };
      const asJson = { Accept: "application/json" };
      assertEquals(count(html), await listed(asJson));
      const john = await loginCookie("john@example.com");
      const johnHtml = await (await app.request("/c?usr=BugHunter42", { headers: { cookie: john } })).text();
      assertEquals(count(johnHtml), await listed({ ...asJson, cookie: john }));
      assertEquals(count(johnHtml), count(html) + 1);
    });

    await t.step("GET /c?org=secret renders single-org header for member", async () => {
      const cookie = await loginCookie("john@example.com");
      const res = await app.request("/c?org=secret", { headers: { cookie } });
      const html = await res.text();
      assertEquals(html.includes(`<h2>*secret</h2>`), true);
      assertEquals(html.includes("post to *secret"), true);
    });

    await t.step("GET /c?org= shows a non-member the same page for a real org as for no org", async () => {
      await sql`insert into org (name, created_by) values ('secret', 'john_doe')`;
      for (const headers of [undefined, { cookie: await loginCookie("jane@example.com") }]) {
        const page = async (org: string) => (await (await app.request(`/c?org=${org}`, { headers })).text());
        assertEquals(await page("secret"), (await page("no_such_org")).replaceAll("no_such_org", "secret"));
      }
    });

    await t.step("GET /c with browser Accept header returns HTML, not RSS", async () => {
      const res = await app.request("/c", {
        headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      });
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("content-type")?.includes("text/html"), true);
      const body = await res.text();
      assertEquals(body.startsWith("<?xml"), false);
    });

    await t.step("GET /c with feed-reader Accept returns RSS", async () => {
      const res = await app.request("/c", { headers: { Accept: "application/rss+xml" } });
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("content-type")?.includes("xml"), true);
      const body = await res.text();
      assertEquals(body.startsWith("<?xml"), true);
      assertStringIncludes(body, "<link>https://ding.bar/</link><description>"); // RSS 2.0 requires it
    });

    await t.step("RSS drops the characters that XML 1.0 forbids", async () => {
      await sql`insert into com (created_by, body, tags)
        values ('john_doe', ${"a\fb\x1b\ufffe <c>\t😀"}, '{rssctl}')`;
      const body = await (await app.request("http://rss.ding.bar/c?tag=rssctl")).text();
      assertStringIncludes(body, "<title>ab &lt;c&gt;\t😀</title>");
    });

    await t.step("GET /c/:cid with Accept: application/json returns JSON", async () => {
      const res = await app.request("/c/301", { headers: { Accept: "application/json" } });
      assertEquals(res.status, 200);
      const data = await res.json();
      assertEquals(Array.isArray(data), true);
      assertEquals(data[0].cid, 301);
      assertEquals(data[0].created_by, "BugHunter42");
      assertEquals(data[0].tags, ["humor", "bugs"]);
    });

    await t.step(
      "GET /u/:name shows the bio, and names the inviter of an invited user but none for a self-signup",
      async () => {
        assertStringIncludes(
          await (await app.request("/u/jane_doe")).text(),
          `<a href="/u/john_doe">invited by @john_doe</a>`,
        );
        const john = await (await app.request("/u/john_doe")).text();
        assertEquals(john.includes("invited by"), false);
        assertStringIncludes(john, '<div class="body"><p>sample bio</p></div>');
      },
    );

    await t.step("GET /u/:name JSON hides orgs_r/orgs_w from anonymous", async () => {
      const body = await (await app.request("/u/john_doe", { headers: { Accept: "application/json" } })).json();
      assertEquals([body.name, "orgs_r" in body, "orgs_w" in body], ["john_doe", false, false]);
    });

    await t.step("a read with bad Basic credentials is a 401 on every host, not an anonymous page", async () => {
      const good = basic("john@example.com", "password1!"), bad = basic("john@example.com", "wrong!");
      const get = (url: string, headers: Record<string, string>, method = "GET") =>
        app.request(url, { method, headers: { "cf-connecting-ip": "203.0.113.24", ...headers } });
      for (const host of ["http://api.ding.bar", "http://rss.ding.bar", ""]) {
        // 355 is a secret post, which john reads.
        for (const path of ["/c", "/c/301", "/c/355", "/u/john_doe"]) {
          const res = await get(host + path, bad), text = await res.text();
          assertEquals([host, path, res.status], [host, path, 401]);
          assertStringIncludes(text, "expected Basic Auth");
          if (host) assertStringIncludes(res.headers.get("www-authenticate") ?? "", "Basic");
          else assertEquals(res.headers.get("cache-control"), "private, no-cache");
        }
        assertEquals((await get(`${host}/c`, bad, "HEAD")).status, 401);
        assertEquals((await get(`${host}/c/355`, good)).status, 200);
      }
      // A login cookie wins over the header, and a header of another scheme is no credential for a page.
      assertEquals((await get("/c/355", { ...bad, cookie: await loginCookie("john@example.com") })).status, 200);
      assertEquals((await get("/c", { Authorization: "Bearer abc" })).status, 200);
    });

    await t.step("GET /u/:name JSON as owner via Basic Auth exposes orgs_r/orgs_w", async () => {
      const res = await app.request("/u/john_doe", {
        headers: {
          Accept: "application/json",
          ...basic("john@example.com", "password1!"),
        },
      });
      assertEquals(res.status, 200);
      const body = await res.json();
      assertEquals(body.name, "john_doe");
      assertEquals(body.bio, "sample bio");
      assertEquals(body.invited_by, "john_doe");
      assertEquals(body.orgs_r, ["secret"]);
      assertEquals(body.orgs_w, ["secret"]);
    });

    await t.step(
      "write API: POST /c, react, POST /p and GET /n answer JSON over Basic Auth; bad credentials answer 401 JSON",
      async () => {
        const auth = basic("john@example.com", "password1!"), bad = basic("john@example.com", "wrong!");
        const post = (path: string, o: Record<string, string>, headers: Record<string, string>) =>
          app.request(`http://api.ding.bar${path}`, { method: "POST", body: fd(o), headers });

        for (
          const [path, o] of [["/c", { body: "hi", tags: "#misc" }], ["/p", { label: "#humor", vote: "1" }]] as const
        ) {
          for (const headers of [{}, bad]) {
            const res = await post(path, o, headers);
            assertEquals(res.status, 401, `POST ${path}`);
            assertStringIncludes(res.headers.get("www-authenticate") ?? "", "Basic");
            assertStringIncludes((await res.json()).error, "Basic Auth");
          }
        }
        for (const headers of [{}, bad]) {
          const res = await app.request("http://api.ding.bar/n", { headers });
          assertEquals(res.status, 401);
          // The JSON body must not drop basicAuth's challenge.
          assertStringIncludes(res.headers.get("www-authenticate") ?? "", "Basic");
          assertStringIncludes((await res.json()).error, "Basic Auth");
        }

        const created = await post("/c", { body: "write api post", tags: "#misc" }, auth);
        assertEquals(created.status, 201);
        const [row] = await created.json();
        assertEquals(row.body, "write api post");
        const cid = row.cid;

        const other = basic("jane@example.com", "password1!");
        const reacted = await post(`/c/${cid}`, { body: "▲" }, other);
        assertEquals(reacted.status, 201);
        const unreacted = await post(`/c/${cid}`, { body: "▲" }, other);
        assertEquals(unreacted.status, 200);
        assertEquals(await unreacted.json(), { kind: "unreacted", parent_cid: cid });

        // A double-click counts once: concurrent reactions by one user store one row (com_reaction_once).
        postRate.clear();
        await Promise.all(
          Array.from(
            { length: 4 },
            () => Promise.resolve(post(`/c/${cid}`, { body: "🔥" }, other)).then((r) => r.body?.cancel()),
          ),
        );
        const [fire] = await sql`
          select count(*)::int as n, (select c_reactions->'🔥' from com where cid = ${cid}) as counted
          from com where parent_cid = ${cid} and body = '🔥'`;
        assertEquals([fire.n, fire.counted], [1, "1"]);

        const own = await post(`/c/${cid}`, { body: "▲" }, auth);
        assertEquals(own.status, 400);
        assertEquals(await own.json(), { error: "you cannot react to your own post." });

        const long = await post("/c", { body: "x".repeat(100_000), tags: "#misc" }, auth);
        assertEquals(long.status, 400);
        assertEquals(typeof (await long.json()).error, "string");

        const voted = await post("/p", { label: "#humor", vote: "1" }, auth);
        assertEquals(voted.status, 200);
        assertEquals(await voted.json(), { label: "#humor", vote: 1, ups: 1 });
        const cleared = await post("/p", { label: "#humor", vote: "1" }, auth);
        assertEquals(await cleared.json(), { label: "#humor", vote: null, ups: 0 });

        // Bad input answers a 4xx that names it, never a 500.
        const json = await app.request("http://api.ding.bar/c", {
          method: "POST",
          body: JSON.stringify({ body: "hi", tags: "#misc" }),
          headers: { ...auth, "content-type": "application/json" },
        });
        assertEquals(json.status, 400);
        assertStringIncludes((await json.json()).error, "expected a form body");
        for (
          const [path, o, status] of [
            ["/c", { body: "   ", tags: "#misc" }, 400],
            ["/c", { body: "\u200B", tags: "#misc" }, 400],
            ["/c", { body: "nul\0byte", tags: "#misc" }, 400],
            ["/c/abc", { body: "re" }, 404],
            ["/c/%20" + cid, { body: "re" }, 404],
          ] as const
        ) {
          const res = await post(path, o, auth);
          assertEquals(res.status, status, `POST ${path} ${JSON.stringify(o)}`);
          assertEquals(typeof (await res.json()).error, "string");
        }
        // RFC 7235: the scheme name is case-insensitive.
        const lower = await post("/c", { body: "lowercase scheme", tags: "#misc" }, {
          authorization: auth.Authorization.replace("Basic", "basic"),
        });
        assertEquals(lower.status, 201);
        await lower.body?.cancel();

        // A reply in a DM reaches the DM's sender, and two concurrent flags by one user count once.
        const [dm] = await (await post("/c", { body: "just for jane", tags: "@jane_doe" }, auth)).json();
        assertEquals((await post(`/c/${dm.cid}`, { body: "jane answers" }, other)).status, 201);
        const [thread] = await (await app.request(`http://api.ding.bar/c/${dm.cid}`, { headers: auth })).json();
        assertEquals(thread.child_comments.map((c: { body: string }) => c.body), ["jane answers"]);
        await Promise.all(Array.from({ length: 4 }, () => post(`/c/${dm.cid}`, { body: "flag" }, other)));
        const [flags] = await sql`select c_flags, flaggers from com where cid = ${dm.cid}`;
        assertEquals([flags.c_flags, flags.flaggers], [1, ["jane_doe"]]);

        // A body @mention notifies; a DM to someone else that mentions you does not, because you cannot read it.
        postRate.clear();
        for (const [body, tags] of [["hey @john_doe", "#misc"], ["psst about @john_doe", "@BugHunter42"]]) {
          const res = await post("/c", { body, tags }, other);
          assertEquals(res.status, 201, body);
          await res.body?.cancel();
        }
        const n = await app.request("http://api.ding.bar/n", { headers: auth });
        assertEquals(n.status, 200);
        const items: { body: string; kind: string }[] = await n.json();
        assertEquals(items.map((i) => [i.body, i.kind]), [["hey @john_doe", "mention"], ["jane answers", "reply"], [
          "🔥",
          "reply",
        ]]);

        // A DM reaches its recipient whatever case the sender types, and a name nobody holds is refused.
        const queen = basic("nullpointerqueen@example.com", "segfaults4ever!");
        const typed = await (await post("/c", { body: "for the queen", tags: "@nullpointerqueen" }, auth)).json();
        assertEquals(typed[0].usrs, ["NullPointerQueen"]);
        for (const path of ["/c?usr=john_doe&sort=new", "/n"]) {
          const got: { body: string }[] = await (await app.request("http://api.ding.bar" + path, { headers: queen }))
            .json();
          assertEquals([path, got.some((p) => p.body === "for the queen")], [path, true]);
        }
        const cookie = await loginCookie("nullpointerqueen@example.com", "segfaults4ever!");
        for (const path of ["/?usr=nullpointerqueen", "/c?mention=nullpointerqueen"]) {
          const html = await (await app.request(path, { headers: { cookie } })).text();
          assertEquals([path, html.includes("for the queen")], [path, true]);
        }
        const lost = await post("/c", { body: "hi", tags: `@jane_doe @no_such_user @${"z".repeat(50)}` }, auth);
        assertEquals(lost.status, 400);
        const { error } = await lost.json();
        assertStringIncludes(error, `received: "@no_such_user", "@${"z".repeat(40)}…". source: the labels`);
        assertEquals(error.includes("@jane_doe"), false);

        // A thread keeps a recipient whose account is gone and a raw id, and still takes replies.
        const members = ["john_doe", "gone_user", "ab".repeat(32)];
        const [old] = await sql`insert into com (created_by, body, usrs) values ('jane_doe', 'old thread', ${members})
          returning cid`;
        const [thread2] = await (await post(`/c/${old.cid}`, { body: "still here" }, auth)).json();
        assertEquals(thread2.usrs, [...members, "jane_doe"]);

        // Credentials are UTF-8 on every route, as hono's basicAuth reads them.
        await sql`update usr set password = 'hashed:pässwörd' where name = 'jane_doe'`;
        const utf8 = {
          Authorization: "Basic " +
            btoa(String.fromCharCode(...new TextEncoder().encode("jane@example.com:pässwörd"))),
        };
        postRate.clear();
        const res = await post("/c", { body: "non-ascii password", tags: "#misc" }, utf8);
        assertEquals(res.status, 201);
        await res.body?.cancel();
      },
    );
  }),
);

//// ORG TESTS /////////////////////////////////////////////////////////////////

Deno.test(
  "Org Management",
  pgtest((sql) => async (t) => {
    const authHeaders = {
      ...basic("john@example.com", "password1!"),
    };

    await t.step("POST /o/new creates Checkout Session", async () => {
      const { sessions } = mStripe.checkout, { create } = sessions, calls: unknown[] = [];
      sessions.create = (args) => (calls.push(args), create(args));
      try {
        const body = fd({ name: "TestOrg" });
        const res = await app.request("/o/new", { method: "POST", body, headers: authHeaders });
        assertEquals(res.status, 302);
        assertEquals(res.headers.get("location"), "https://stripe.com/checkout");
      } finally {
        sessions.create = create;
      }
      const [{ success_url, cancel_url }] = calls as { success_url: string; cancel_url: string }[];
      assertEquals(success_url, "https://ding.bar/o/new/success?session_id={CHECKOUT_SESSION_ID}");
      assertEquals(cancel_url, "https://ding.bar/o/new");
    });

    await t.step("POST /api/stripe-webhook checkout.session.completed creates org", async () => {
      const res = await webhook("checkout.session.completed", {
        subscription: "sub_webhook",
        metadata: { orgName: "WebhookOrg", creatorName: "john_doe" },
      });
      assertEquals(res.status, 200);

      const [org] = await sql`select * from org where name = 'WebhookOrg'`;
      assertEquals(org.created_by, "john_doe");
      assertEquals(org.stripe_sub_id, "sub_webhook");
      const [usr] = await sql`select orgs_r, orgs_w from usr where name = 'john_doe'`;
      assertEquals(usr.orgs_r.includes("WebhookOrg"), true);
      assertEquals(usr.orgs_w.includes("WebhookOrg"), true);
    });

    await t.step("POST /api/stripe-webhook checkout.session.completed is idempotent", async () => {
      const replay = await webhook("checkout.session.completed", {
        subscription: "sub_webhook",
        metadata: { orgName: "WebhookOrg", creatorName: "john_doe" },
      });
      assertEquals(replay.status, 200);
      const [usr] = await sql`select orgs_r from usr where name = 'john_doe'`;
      assertEquals(usr.orgs_r.filter((o: string) => o === "WebhookOrg").length, 1);
    });

    await t.step("a checkout whose subscription ended, or that Stripe cannot confirm, creates no org", async () => {
      const { retrieve } = mStripe.subscriptions;
      const success = () => app.request("/o/new/success?session_id=cs_test_123", { headers: authHeaders });
      const ended = ["canceled", "incomplete_expired"];
      try {
        const log = await logged(async () => {
          for (const status of ended) {
            mStripe.subscriptions.retrieve = () => Promise.resolve({ status, items: { data: [] } });
            const res = await success();
            assertEquals(res.status, 409);
            assertStringIncludes(await res.text(), "expected an active subscription, received sub_123");
          }
          mStripe.subscriptions.retrieve = () => Promise.reject(new Error("stripe down"));
          assertEquals((await success()).status, 500);
        });
        for (const status of ended)
          assertStringIncludes(log, `"TestOrg" for john_doe (sub=sub_123) has a subscription with status "${status}"`);
        assertEquals((await sql`select 1 from org where name = 'TestOrg'`).length, 0);
        const [usr] = await sql`select orgs_r from usr where name = 'john_doe'`;
        assertEquals(usr.orgs_r.includes("TestOrg"), false);
        // Stripe's retry for a live org needs no Stripe call, so it answers 200 even now.
        const retry = await webhook("checkout.session.completed", {
          subscription: "sub_webhook",
          metadata: { orgName: "WebhookOrg", creatorName: "john_doe" },
        });
        assertEquals(retry.status, 200);
      } finally {
        mStripe.subscriptions.retrieve = retrieve;
      }
    });

    await t.step("GET /o/new/success creates org and updates user", async () => {
      const res = await app.request("/o/new/success?session_id=cs_test_123", { headers: authHeaders });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/o/TestOrg");

      // Verify DB
      const [org] = await sql`select * from org where name = 'TestOrg'`;
      assertEquals(org.name, "TestOrg");
      assertEquals(org.created_by, "john_doe");
      assertEquals(org.stripe_sub_id, "sub_123");

      const [usr] = await sql`select orgs_r, orgs_w from usr where name = 'john_doe'`;
      assertEquals(usr.orgs_r.includes("TestOrg"), true);
      assertEquals(usr.orgs_w.includes("TestOrg"), true);
    });

    await t.step("an org named success has a page, and a checkout from before the rename still lands", async () => {
      await sql`insert into org (name, created_by, stripe_sub_id) values ('success', 'john_doe', 'sub_success')`;
      await sql`update usr set orgs_r = orgs_r || '{success}', orgs_w = orgs_w || '{success}' where name = 'john_doe'`;
      const page = await app.request("/o/success", { headers: authHeaders });
      assertEquals(page.status, 200);
      const html = await page.text();
      for (const link of ["/o/success/invite", `href="/c?org=success"`]) assertStringIncludes(html, link);
      const old = await app.request("/o/success?session_id=cs_test_123", { headers: authHeaders });
      assertEquals([old.status, old.headers.get("location")], [302, "/o/new/success?session_id=cs_test_123"]);
    });

    await t.step("POST /o/:name/invite by email adds existing member and bumps Stripe quantity", async () => {
      mStripe.__updateCalls.length = sentEmails.length = 0;
      const body = fd({ email: "jane@example.com" });
      const res = await app.request("/o/TestOrg/invite", { method: "POST", body, headers: authHeaders });
      assertEquals([res.status, sentEmails.length], [302, 0]); // jane is verified, so no mail

      const [usr] = await sql`select orgs_r, orgs_w from usr where name = 'jane_doe'`;
      assertEquals(usr.orgs_r.includes("TestOrg"), true);
      assertEquals(usr.orgs_w.includes("TestOrg"), true);

      const calls = mStripe.__updateCalls;
      assertEquals(calls.length, 1);
      assertEquals(calls[0].args.items[0].quantity, 2);
    });

    await t.step("POST /o/:name/invite matches email case-insensitively", async () => {
      // jane is already a member from the prior step; mixed case should be idempotent, not create a placeholder
      mStripe.__updateCalls.length = 0;
      const body = fd({ email: "JANE@Example.com" });
      const res = await app.request("/o/TestOrg/invite", { method: "POST", body, headers: authHeaders });
      assertEquals(res.status, 302);
      assertEquals(mStripe.__updateCalls.length, 0);
      const users = await sql`select orgs_r from usr where email = 'jane@example.com'`;
      assertEquals(users.length, 1);
      assertEquals(users[0].orgs_r.filter((o: string) => o === "TestOrg").length, 1);
    });

    await t.step("POST /o/:name/invite new email creates placeholder user with org membership", async () => {
      mStripe.__updateCalls.length = 0;
      const body = fd({ email: "newbie@example.com" });
      const res = await app.request("/o/TestOrg/invite", { method: "POST", body, headers: authHeaders });
      assertEquals(res.status, 302);

      const [usr] =
        await sql`select name, password, email_verified_at, orgs_r, orgs_w, invited_by from usr where email = 'newbie@example.com'`;
      assertEquals(typeof usr.name, "string");
      assertEquals(usr.password, null);
      assertEquals(usr.email_verified_at, null);
      assertEquals(usr.invited_by, "john_doe");
      assertEquals(usr.orgs_r.includes("TestOrg"), true);
      assertEquals(usr.orgs_w.includes("TestOrg"), true);

      const calls = mStripe.__updateCalls;
      assertEquals(calls.length, 1);
      assertEquals(calls[0].args.items[0].quantity, 2);
    });

    await t.step("POST /o/:name/invite with a failed email keeps the member and logs no DRIFT", async () => {
      const { send } = mResend.emails;
      mResend.emails.send = () => Promise.reject(new Error("resend down"));
      let res!: Response, log: string;
      try {
        log = await logged(async () => {
          res = await app.request("/o/TestOrg/invite", {
            method: "POST",
            body: fd({ email: "bounced@example.com" }),
            headers: authHeaders,
          });
        });
      } finally {
        mResend.emails.send = send;
      }
      assertEquals(res.status, 502);
      assertStringIncludes(await res.text(), "bounced@example.com is now a member of TestOrg");
      assertStringIncludes(log, "email_failed for bounced@example.com");
      assertEquals(log.includes("DRIFT"), false);
      const [usr] = await sql`select orgs_r from usr where email = 'bounced@example.com'`;
      assertEquals(usr.orgs_r, ["TestOrg"]);
    });

    await t.step(
      "concurrent seat changes in one org bill every seat once, and a failed one frees the org",
      async () => {
        const saved = { ...mStripe.subscriptions };
        let quantity = 5, down = true;
        mStripe.subscriptions.retrieve = async () => {
          const data = [{ id: "si_123", quantity }];
          await new Promise((r) => setTimeout(r, 5));
          if (down) throw new Error("stripe down");
          return { items: { data } };
        };
        mStripe.subscriptions.update = (_id, args) => Promise.resolve(void (quantity = args.items[0].quantity));
        const seat = async (path: string, form: Record<string, string>) =>
          (await app.request(`/o/TestOrg/${path}`, { method: "POST", body: fd(form), headers: authHeaders })).status;
        try {
          await logged(async () => assertEquals(await seat("invite", { email: "seat1@example.com" }), 500));
          down = false;
          // seat1 is a double click: one seat, and no 500 from the unique email
          const emails = ["seat1@example.com", "seat1@example.com", "seat2@example.com"];
          assertEquals(await Promise.all(emails.map((email) => seat("invite", { email }))), [302, 302, 302]);
          assertEquals(quantity, 7);
          const rows = await sql<
            { name: string }[]
          >`select name from usr where email in ('seat1@example.com', 'seat2@example.com')`;
          assertEquals(await Promise.all(rows.map(({ name }) => seat("remove", { name }))), [302, 302]);
          assertEquals(quantity, 5);
          // Two orgs invite one new address at once: one account, a member of both.
          const both = ["TestOrg", "WebhookOrg"].map((org) =>
            app.request(`/o/${org}/invite`, {
              method: "POST",
              body: fd({ email: "seat3@example.com" }),
              headers: authHeaders,
            })
          );
          assertEquals((await Promise.all(both)).map((res) => res.status), [302, 302]);
          const seat3 = await sql`select orgs_r, orgs_w from usr where email = 'seat3@example.com'`;
          assertEquals(seat3.map((u) => [u.orgs_r.sort(), u.orgs_w.sort()]), [
            [["TestOrg", "WebhookOrg"], ["TestOrg", "WebhookOrg"]],
          ]);
          assertEquals(stripe.getApiField("timeout"), 10_000); // a hung Stripe must not hold the org's turn
        } finally {
          mStripe.subscriptions = saved;
        }
      },
    );

    await t.step("POST /o/:name/invite 400 for a new address that cannot take mail, no Stripe call", async () => {
      mStripe.__updateCalls.length = 0;
      const invite = (email: string) =>
        app.request("/o/TestOrg/invite", { method: "POST", body: fd({ email }), headers: authHeaders });
      for (const email of ["", "not-an-email", "abcd@", "bob@x.invalid"]) {
        assertEquals([email, (await invite(email)).status], [email, 400]);
        assertEquals((await sql`select 1 from usr where email = ${email}`).length, 0);
      }
      assertEquals(mStripe.__updateCalls.length, 0);
      // An account that exists stays invitable after its domain stops taking mail.
      await sql`insert into usr (name, email, bio, invited_by) values ('dead_mx', 'old@x.invalid', 'bio', 'john_doe')`;
      assertEquals((await invite("old@x.invalid")).status, 302);
      assertEquals(mStripe.__updateCalls.length, 1);
    });

    await t.step("an unverified self-signup invited to an org gets the mail and outlives the prune", async () => {
      await sql`insert into usr (name, email, bio, invited_by, created_at) values
        ('selfie', 'selfie@example.com', '...', 'selfie', now() - interval '8 days'),
        ('stale', 'stale@example.com', '...', 'stale', now() - interval '8 days'),
        ('dm_named', 'dm_named@example.com', '...', 'dm_named', now() - interval '8 days'),
        ('CaseName', 'casename@example.com', '...', 'CaseName', now() - interval '8 days')`;
      // A DM names dm_named, so its name must not go free: the next holder would read the DM.
      await sql`insert into com (created_by, body, usrs) values ('john_doe', 'for your eyes', '{dm_named}'),
        ('john_doe', 'an old spelling', '{jane_doe,casename}')`;
      mStripe.__updateCalls.length = sentEmails.length = 0;
      const invite = (email: string) =>
        app.request("/o/TestOrg/invite", { method: "POST", body: fd({ email }), headers: authHeaders });
      for (let i = 0; i < 2; i++) assertEquals((await invite("selfie@example.com")).status, 302);
      assertEquals([sentEmails.map((m) => m.to), mStripe.__updateCalls.length], [["selfie@example.com"], 1]);
      await runCron(CRONS.find((c) => c.name === "ding-prune-unverified")!);
      const left =
        await sql`select name from usr where name in ('selfie', 'stale', 'dm_named', 'casename') order by name`;
      assertEquals(left.map((r) => r.name), ["CaseName", "dm_named", "selfie"]);
    });

    await t.step("POST /o/:name/invite 403 for non-owner", async () => {
      const janeAuth = basic("jane@example.com", "password1!");
      mStripe.__updateCalls.length = 0;
      const body = fd({ email: "john@example.com" });
      const res = await app.request("/o/TestOrg/invite", { method: "POST", body, headers: janeAuth });
      assertEquals(res.status, 403);
      assertEquals(mStripe.__updateCalls.length, 0);
    });

    await t.step("POST /o/:name/remove removes member", async () => {
      const body = fd({ name: "jane_doe" });
      const res = await app.request("/o/TestOrg/remove", { method: "POST", body, headers: authHeaders });
      assertEquals(res.status, 302);

      const [usr] = await sql`select orgs_r, orgs_w from usr where name = 'jane_doe'`;
      assertEquals(usr.orgs_r.includes("TestOrg"), false);
      assertEquals(usr.orgs_w.includes("TestOrg"), false);
    });

    await t.step("POST /o/:name/remove non-member returns 404, no Stripe call", async () => {
      mStripe.__updateCalls.length = 0;
      const body = fd({ name: "jane_doe" });
      const res = await app.request("/o/TestOrg/remove", { method: "POST", body, headers: authHeaders });
      assertEquals(res.status, 404);
      assertEquals(mStripe.__updateCalls.length, 0);
    });

    await t.step("POST /o/:name/remove by self (non-owner) leaves org and decrements Stripe qty", async () => {
      await sql`update usr set orgs_r = array_append(orgs_r, 'TestOrg'), orgs_w = array_append(orgs_w, 'TestOrg') where name = 'jane_doe'`;
      mStripe.__updateCalls.length = 0;
      const origRetrieve = mStripe.subscriptions.retrieve;
      mStripe.subscriptions.retrieve = () => Promise.resolve({ items: { data: [{ id: "si_123", quantity: 2 }] } });

      const janeAuth = basic("jane@example.com", "password1!");
      const body = fd({ name: "jane_doe" });
      const res = await app.request("/o/TestOrg/remove", { method: "POST", body, headers: janeAuth });
      // /o/TestOrg would now answer 403.
      assertEquals([res.status, res.headers.get("location")], [302, "/u"]);

      const [usr] = await sql`select orgs_r, orgs_w from usr where name = 'jane_doe'`;
      assertEquals(usr.orgs_r.includes("TestOrg"), false);
      assertEquals(usr.orgs_w.includes("TestOrg"), false);

      const calls = mStripe.__updateCalls;
      assertEquals(calls.length, 1);
      assertEquals(calls[0].args.items[0].quantity, 1);

      mStripe.subscriptions.retrieve = origRetrieve;
    });

    await t.step("POST /o/:name/remove owner cannot leave own org", async () => {
      mStripe.__updateCalls.length = 0;
      for (const name of ["john_doe", "JOHN_DOE"]) { // usr.name is citext
        const res = await app.request("/o/TestOrg/remove", {
          method: "POST",
          body: fd({ name }),
          headers: authHeaders,
        });
        assertEquals([name, res.status], [name, 400]);
      }
      assertEquals(mStripe.__updateCalls.length, 0);
      const [usr] = await sql`select orgs_r from usr where name = 'john_doe'`;
      assertEquals(usr.orgs_r.includes("TestOrg"), true);
    });

    await t.step("POST /o/:name/remove by non-owner targeting another member returns 403", async () => {
      await sql`update usr set orgs_r = array_append(orgs_r, 'TestOrg'), orgs_w = array_append(orgs_w, 'TestOrg') where name = 'jane_doe'`;
      mStripe.__updateCalls.length = 0;
      const janeAuth = basic("jane@example.com", "password1!");
      const body = fd({ name: "john_doe" });
      const res = await app.request("/o/TestOrg/remove", { method: "POST", body, headers: janeAuth });
      assertEquals(res.status, 403);
      assertEquals(mStripe.__updateCalls.length, 0);
    });

    await t.step("POST /o/new with taken name returns 409, no Stripe Checkout", async () => {
      const stripeCreateCalls: unknown[] = [];
      const origCreate = mStripe.checkout.sessions.create;
      mStripe.checkout.sessions.create = (args) => {
        stripeCreateCalls.push(args);
        return origCreate(args);
      };
      const body = fd({ name: "TestOrg" });
      const res = await app.request("/o/new", { method: "POST", body, headers: authHeaders });
      assertEquals(res.status, 409);
      assertEquals(stripeCreateCalls.length, 0);
      mStripe.checkout.sessions.create = origCreate;
    });

    await t.step("a mixed-case org takes posts at any case, and its name is retired while they exist", async () => {
      const buy = async (subscription: string, creatorName: string) =>
        (await webhook("checkout.session.completed", { subscription, metadata: { orgName: "CapsOrg", creatorName } }))
          .status;
      assertEquals(await buy("sub_caps", "john_doe"), 200);
      const post = await app.request("/c", {
        method: "POST",
        body: fd({ body: "caps secret", tags: "#x *CapsOrg" }),
        headers: authHeaders,
      });
      assertEquals(post.status, 302);
      const cid = cidFromLocation(post.headers.get("location")!);
      assertEquals((await sql`select orgs from com where cid = ${cid}`)[0].orgs, ["CapsOrg"]);
      const cookie = await loginCookie("john@example.com");
      for (const path of ["/o/CapsOrg", "/o/capsorg"])
        assertEquals([path, (await app.request(path, { headers: { cookie } })).status], [path, 200]);
      const page = async (headers: Record<string, string>) => (await app.request("/o/CapsOrg", { headers })).status;
      assertEquals([await page(authHeaders), await page(basic("jane@example.com", "password1!"))], [200, 403]);
      assertEquals([await page({}), (await app.request("/n")).status], [401, 401]);
      for (const path of ["/?org=capsorg", "/c?org=capsorg", "/c?org=CapsOrg"]) { // the search box lowercases *org
        const html = await (await app.request(path, { headers: { cookie } })).text();
        assertEquals([path, html.includes("caps secret")], [path, true]);
      }

      assertEquals(await buy("sub_caps", "john_doe"), 200); // Stripe's retry still answers 200 after the org has posts
      assertEquals((await webhook("customer.subscription.deleted", { id: "sub_caps" })).status, 200);
      const jane = basic("jane@example.com", "password1!");
      const again = await app.request("/o/new", { method: "POST", body: fd({ name: "CapsOrg" }), headers: jane });
      assertEquals(again.status, 409);
      // a checkout that began before the first post
      const log = await logged(async () => assertEquals(await buy("sub_jane", "jane_doe"), 409));
      assertStringIncludes(log, "still has posts from a cancelled org");
      assertEquals((await sql`select 1 from org where name = 'CapsOrg'`).length, 0);
      assertEquals((await sql`select orgs_r from usr where name = 'jane_doe'`)[0].orgs_r.includes("CapsOrg"), false);
      assertEquals((await app.request(`/c/${cid}`, { headers: jane })).status, 404);
    });
  }),
);

//// WRITE PATH TESTS //////////////////////////////////////////////////////////

Deno.test(
  "write paths",
  pgtest((sql) => async (t) => {
    const jAuth = basic("john@example.com", "password1!");
    const janeAuth = basic("jane@example.com", "password1!");

    await t.step("POST /c root happy path", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "hello world", tags: "#test #bot" }),
        headers: jAuth,
      });
      assertEquals(res.status, 302);
      const cid = cidFromLocation(res.headers.get("location")!);
      const [row] = await sql`select body, tags, orgs, thumb from com where cid = ${cid}`;
      assertEquals(row.body, "hello world");
      assertEquals(row.tags, ["test", "bot"]); // com.tags keeps submission order (dht.tags is sorted)
      assertEquals(row.orgs, []);
      assertEquals(row.thumb, null);
    });

    await t.step("POST /c root whose first URL does not parse saves with no thumbnail", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "see https://?x", tags: "#pub" }),
        headers: jAuth,
      });
      assertEquals(res.status, 302);
      const [row] = await sql`select thumb from com where cid = ${cidFromLocation(res.headers.get("location")!)}`;
      assertEquals(row.thumb, null);
    });

    await t.step("POST /c root 400 with helpful message when no tag and no recipient (api caller)", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "no tag", tags: "" }),
        headers: { ...jAuth, accept: "application/json" },
      });
      assertEquals(res.status, 400);
      const body = await res.text();
      assertStringIncludes(body, "This post has no #tag or @user");
      assertStringIncludes(body, "an *org post needs a #tag too");
    });

    await t.step("POST /c over 4096 characters answers 400 with the count, not a database 500", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "x".repeat(4097), tags: "#pub" }),
        headers: jAuth,
      });
      assertEquals(res.status, 400);
      const text = await res.text();
      for (const word of ["expected:", "received: 4097", "fix:"]) assertStringIncludes(text, word);
    });

    await t.step("POST /c root DM happy path: tagless post with @recipient", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "psst", tags: "@john_doe" }),
        headers: janeAuth,
      });
      assertEquals(res.status, 302);
      const cid = cidFromLocation(res.headers.get("location")!);
      const [row] = await sql`select tags, usrs, created_by from com where cid = ${cid}`;
      assertEquals(row.tags, []);
      assertEquals(row.usrs, ["john_doe"]);
      assertEquals(row.created_by, "jane_doe");

      const senderView = await app.request(`/c/${cid}`, { headers: janeAuth });
      assertEquals(senderView.status, 200);
      assertStringIncludes(await senderView.text(), "psst");

      const recipientView = await app.request(`/c/${cid}`, { headers: jAuth });
      assertEquals(recipientView.status, 200);
      assertStringIncludes(await recipientView.text(), "psst");

      const anonView = await app.request(`/c/${cid}`);
      assertEquals(anonView.status, 404);
    });

    await t.step("POST /c root mixed tag + recipient still works", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "hi all", tags: "#pub @john_doe" }),
        headers: janeAuth,
      });
      assertEquals(res.status, 302);
      const cid = cidFromLocation(res.headers.get("location")!);
      const [row] = await sql`select tags, usrs from com where cid = ${cid}`;
      assertEquals(row.tags, ["pub"]);
      assertEquals(row.usrs, ["john_doe"]);
    });

    await t.step("POST /c root 403 when *org not in orgs_w", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "x", tags: "#pub *nonmember" }),
        headers: jAuth,
      });
      assertEquals(res.status, 403);
    });

    await t.step("POST /c root extracts thumbnail from image URL", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "look https://example.com/pic.jpg", tags: "#pub" }),
        headers: jAuth,
      });
      assertEquals(res.status, 302);
      const cid = cidFromLocation(res.headers.get("location")!);
      const [row] = await sql`select thumb from com where cid = ${cid}`;
      assertEquals(row.thumb, "https://example.com/pic.jpg");
    });

    await t.step("POST /c/:p reply happy path + c_comments increments", async () => {
      const [before] = await sql`select c_comments from com where cid = 301`;
      const res = await app.request("/c/301", { method: "POST", body: fd({ body: "reply text" }), headers: jAuth });
      assertEquals(res.status, 302);
      const replyCid = res.headers.get("location")!.match(/^\/c\/301#(\d+)$/)![1];
      const [after] = await sql`select c_comments from com where cid = 301`;
      assertEquals(+after.c_comments, +before.c_comments + 1);

      // A reply to a reply lands on the grandparent's thread, at the reply it answers.
      const nested = await app.request(`/c/${replyCid}`, {
        method: "POST",
        body: fd({ body: "nested reply" }),
        headers: jAuth,
      });
      assertEquals(nested.status, 302);
      assertEquals(nested.headers.get("location"), `/c/301#${replyCid}`);
      const [row] = await sql`select body, created_by from com where parent_cid = ${replyCid}`;
      assertEquals({ ...row }, { body: "nested reply", created_by: "john_doe" });
    });

    await t.step("POST /c/:p flag twice counts once, records the flagger, and adds no com row", async () => {
      const [seed] =
        await sql`insert into com (created_by, body, tags) values ('BugHunter42', 'flag me', '{humor}') returning cid`;
      const [childrenBefore] = await sql`select count(*)::int as n from com where parent_cid = ${seed.cid}`;
      for (let i = 0; i < 2; i++) {
        const res = await app.request(`/c/${seed.cid}`, { method: "POST", body: fd({ body: "flag" }), headers: jAuth });
        assertEquals(res.status, 302);
      }
      const [after] = await sql`select c_flags, c_comments, flaggers from com where cid = ${seed.cid}`;
      assertEquals(+after.c_flags, 1);
      assertEquals(+after.c_comments, 0);
      assertEquals(after.flaggers, ["john_doe"]);
      const [seen] = await (await app.request(`http://api.ding.bar/c/${seed.cid}`)).json();
      assertEquals([seen.cid, seen.flaggers], [seed.cid, null]); // who flagged a post is not public
      const [childrenAfter] = await sql`select count(*)::int as n from com where parent_cid = ${seed.cid}`;
      assertEquals(childrenAfter.n, childrenBefore.n);
    });

    await t.step("POST /c/:p self-flag blocked with err=self-flag", async () => {
      const [seed] =
        await sql`insert into com (created_by, body, tags) values ('jane_doe', 'mine', '{humor}') returning cid`;
      const res = await app.request(`/c/${seed.cid}`, {
        method: "POST",
        body: fd({ body: "flag" }),
        headers: janeAuth,
      });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location")?.includes("err=self-flag"), true);
      const [row] = await sql`select c_flags, flaggers from com where cid = ${seed.cid}`;
      assertEquals(+row.c_flags, 0);
      assertEquals(row.flaggers, []);
    });

    await t.step("GET /c/:cid hides body when c_flags >= threshold for non-author", async () => {
      const [seed] =
        await sql`insert into com (created_by, body, tags, c_flags, flaggers) values ('BugHunter42', 'secret body text', '{humor}', 3, '{a,b,c}') returning cid`;
      const res = await app.request(`/c/${seed.cid}`, { headers: jAuth });
      const html = await res.text();
      assertEquals(html.includes(`class="body body-full"`), true);
      const [{ cid }] =
        await sql`insert into com (created_by, body, tags) values ('john_doe', 'linked', '{x}') returning cid`;
      await sql`update com set links = ${[cid]} where cid = ${seed.cid}`;
      // the <title>, a backlink, and an RSS item title
      for (const url of [`/c/${seed.cid}`, `/c/${cid}`, "http://rss.ding.bar/c?sort=new"]) {
        const text = await (await app.request(url, { headers: jAuth })).text();
        assertStringIncludes(text, "[flagged]", url);
        assertEquals(text.includes("secret body"), false, url);
      }
    });

    await t.step(
      "a feed card hides the text, link, and image of a flagged post from everyone but its author",
      async () => {
        await sql`insert into com (created_by, body, tags, thumb, c_flags) values
        ('jane_doe', 'flagged card https://bad.example/x', '{flagcard}', 'https://i.ding.bar/flagged1.png', 3)`;
        const html =
          await (await app.request("/c?tag=flagcard", { headers: { cookie: await loginCookie("john@example.com") } }))
            .text();
        assertStringIncludes(html, "[flagged]");
        for (const s of ["flagged card", "bad.example", "flagged1.png"]) assertEquals(html.includes(s), false, s);
        const own =
          await (await app.request("/c?tag=flagcard", { headers: { cookie: await loginCookie("jane@example.com") } }))
            .text();
        for (const s of ["flagged card", "bad.example", "flagged1.png"]) assertStringIncludes(own, s);
      },
    );

    await t.step("POST /c/:p reply 403 on private parent from non-member", async () => {
      const res = await app.request("/c/355", { method: "POST", body: fd({ body: "sneaky" }), headers: janeAuth });
      assertEquals(res.status, 403);
    });

    await t.step("POST /c/:cid/delete owner soft-deletes", async () => {
      const [seed] = await sql`insert into com (created_by, body, tags, thumb, links, mentions, domains) values
          ('john_doe', 'to delete', '{humor}', 'https://x.example/a.png', '{301}', '{jane_doe}', '{x.example}') returning cid`;
      const listed = async () => {
        const res = await app.request("/c?tag=humor&sort=new", { headers: { accept: "application/json" } });
        return ((await res.json()) as { cid: number }[]).some((p) => p.cid === seed.cid);
      };
      assertEquals(await listed(), true);
      const res = await app.request(`/c/${seed.cid}/delete`, { method: "POST", body: new FormData(), headers: jAuth });
      assertEquals([res.status, await listed()], [302, false]);
      assertStringIncludes(await (await app.request(`/c/${seed.cid}`)).text(), "[deleted by author]");
      assertEquals(res.headers.get("location"), "/");
      const [row] = await sql`select body, thumb, links, mentions, domains from com where cid = ${seed.cid}`;
      assertEquals({ ...row }, { body: "", thumb: null, links: [], mentions: [], domains: [] });
    });

    await t.step(
      "a deleted reply leaves ?replies_to= and its parent's c_comments once, whatever the parent is",
      async () => {
        postRate.clear();
        for (const body of ["a parent", "", "👍"]) {
          const [p] = await sql`insert into com (parent_cid, created_by, body, c_comments, c_reactions)
          values (301, 'jane_doe', ${body}, 2, '▲=>1') returning cid`;
          const counts = async () => {
            const [row] = await sql`select c_comments, c_reactions->'▲' as ups from com where cid = ${p.cid}`;
            return [body, row.c_comments, row.ups];
          };
          const reply = await app.request(`/c/${p.cid}`, { method: "POST", body: fd({ body: "hi" }), headers: jAuth });
          assertEquals([reply.status, await counts()], [302, [body, 3, "1"]]);
          const [mine] = await sql`select cid from com where parent_cid = ${p.cid}`;
          const listed = async () => {
            const res = await app.request("/c?replies_to=jane_doe&sort=new", {
              headers: { accept: "application/json" },
            });
            return ((await res.json()) as { cid: number }[]).some((r) => r.cid === mine.cid);
          };
          assertEquals(await listed(), true);
          for (let i = 0; i < 2; i++) {
            const del = await app.request(`/c/${mine.cid}/delete`, { method: "POST", body: fd({}), headers: jAuth });
            assertEquals([del.status, await counts(), await listed()], [302, [body, 2, "1"], false]);
          }
        }
        postRate.clear();
      },
    );

    await t.step("the delete page of a signed public post says that the public log keeps it", async () => {
      postRate.clear();
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "logged", tags: "#c++ #a&b" }),
        headers: jAuth,
      });
      const cid = cidFromLocation(res.headers.get("location")!);
      const html = await (await app.request(`/c/${cid}`)).text();
      for (const href of ["/c?tag=c%2B%2B", "/c?tag=a%26b"]) assertStringIncludes(html, `href="${href}"`); // each label links to its own feed
      // An unsigned post is in no log, and a signed DM is not public.
      const [unsigned, dm] = await sql`insert into com (created_by, body, tags, usrs, hash) values
        ('john_doe', 'legacy', '{x}', '{}', null), ('john_doe', 'signed dm', '{}', '{jane_doe}', ${
        "d".repeat(64)
      }) returning cid`;
      for (const [id, warns] of [[cid, true], [unsigned.cid, false], [dm.cid, false]]) {
        const page = await (await app.request(`/c/${id}/delete`, { headers: jAuth })).text();
        assertEquals([page.includes("Delete?"), page.includes("copies in the public log stay")], [true, warns]);
      }
      postRate.clear();
    });

    await t.step("POST /c/:cid/delete by a non-owner is a 404 and changes nothing", async () => {
      const [before] = await sql`select body from com where cid = 301`;
      const res = await app.request("/c/301/delete", { method: "POST", body: new FormData(), headers: jAuth });
      assertEquals(res.status, 404);
      const [after] = await sql`select body from com where cid = 301`;
      assertEquals(after.body, before.body);
    });

    await t.step("GET /c/355 returns 200 for member (positive private access)", async () => {
      const cookie = await loginCookie("john@example.com");
      const res = await app.request("/c/355", { headers: { cookie } });
      assertEquals(res.status, 200);
    });

    await t.step("POST /api/stripe-webhook customer.subscription.deleted cleans up", async () => {
      await sql`insert into org (name, created_by, stripe_sub_id) values ('WipeMe', 'john_doe', 'sub_wipe')`;
      await sql`update usr set orgs_r = array_append(orgs_r, 'WipeMe'), orgs_w = array_append(orgs_w, 'WipeMe') where name = 'john_doe'`;
      const res = await webhook("customer.subscription.deleted", { id: "sub_wipe" });
      assertEquals(res.status, 200);
      assertEquals(await res.text(), "Received");
      const [{ count }] = await sql`select count(*)::int as count from org where name = 'WipeMe'`;
      assertEquals(count, 0);
      const [usr] = await sql`select orgs_r, orgs_w from usr where name = 'john_doe'`;
      assertEquals(usr.orgs_r.includes("WipeMe"), false);
      assertEquals(usr.orgs_w.includes("WipeMe"), false);
      assertEquals(usr.orgs_r.includes("secret"), true);
      assertEquals(usr.orgs_w.includes("secret"), true);
    });

    await t.step("POST /api/stripe-webhook invalid signature returns 400", async () => {
      const res = await webhook("customer.subscription.deleted", { id: "whatever" }, "bad");
      assertEquals(res.status, 400);
    });

    await t.step("POST /c/:p reaction toggle removes on second click, and a delete uncounts it too", async () => {
      const [seed] =
        await sql`insert into com (created_by, body, tags) values ('BugHunter42', 'toggle test', '{humor}') returning cid`;
      const res1 = await app.request(`/c/${seed.cid}`, { method: "POST", body: fd({ body: "👍" }), headers: janeAuth });
      assertEquals(res1.status, 302);
      const [after1] = await sql`select (c_reactions->'👍') as r from com where cid = ${seed.cid}`;
      assertEquals(after1.r, "1");
      const res2 = await app.request(`/c/${seed.cid}`, { method: "POST", body: fd({ body: "👍" }), headers: janeAuth });
      assertEquals(res2.status, 302);
      const [after2] = await sql`select (c_reactions->'👍') as r from com where cid = ${seed.cid}`;
      assertEquals(after2.r, "0");
      const [gone] = await sql`select count(*)::int as c from com where parent_cid = ${seed.cid}`;
      assertEquals(gone.c, 0);

      // A delete of the reaction row, twice, subtracts it once, so the next reaction counts from 0 again.
      const react = () =>
        app.request(`/c/${seed.cid}`, { method: "POST", body: fd({ body: "👍" }), headers: janeAuth });
      const count = async () => (await sql`select c_reactions->'👍' as r from com where cid = ${seed.cid}`)[0].r;
      assertEquals((await react()).status, 302);
      const [mine] = await sql`select cid from com where parent_cid = ${seed.cid} and body = '👍'`;
      for (let i = 0; i < 2; i++) {
        const del = await app.request(`/c/${mine.cid}/delete`, {
          method: "POST",
          body: new FormData(),
          headers: janeAuth,
        });
        assertEquals([del.status, del.headers.get("location"), await count()], [302, `/c/${seed.cid}`, "0"]);
      }
      assertEquals((await react()).status, 302);
      assertEquals(await count(), "1");

      postRate.clear();
      // An un-react of a reaction that has a reply blanks the row, so the reply keeps its parent.
      const [liked] = await sql`select cid from com where parent_cid = ${seed.cid} and body = '👍'`;
      const reply = await app.request(`/c/${liked.cid}`, {
        method: "POST",
        body: fd({ body: "why the thumb?" }),
        headers: jAuth,
      });
      assertEquals([reply.status, (await react()).status, await count()], [302, 302, "0"]);
      const kept = await sql`select body from com where cid = ${liked.cid} or parent_cid = ${liked.cid} order by cid`;
      assertEquals(kept.map((r) => r.body), ["", "why the thumb?"]);
      assertEquals([(await react()).status, await count()], [302, "1"]);

      // The reaction and its count land together or not at all.
      assertEquals([(await react()).status, await count()], [302, "0"]);
      const mineNow = () => sql`select 1 from com where parent_cid = ${seed.cid} and body = '👍'`.then((r) => r.length);
      await sql`alter table com add constraint no_thumb check (cid <> ${sql.unsafe(String(seed.cid))}
        or c_reactions->'👍' = '0')`;
      assertEquals([(await react()).status, await mineNow(), await count()], [400, 0, "0"]);
      await sql`alter table com drop constraint no_thumb`;

      // A concurrent click stores the same reaction first, then a third click takes it back: no row and no count.
      setSql(
        new Proxy(sql, {
          get: (target, key) =>
            key === "begin"
              ? async (f: (tx: pg.TransactionSql) => Promise<unknown>) => {
                const [twin] = await sql`insert into com (parent_cid, created_by, body)
                  values (${seed.cid}, 'jane_doe', '👍') returning cid`;
                const res = await target.begin(f);
                await sql`delete from com where cid = ${twin.cid}`;
                return res;
              }
              : Reflect.get(target, key),
        }),
      );
      try {
        assertEquals([(await react()).status, await mineNow(), await count()], [302, 0, "0"]);
      } finally {
        setSql(sql);
      }
    });

    await t.step("POST /c/:p self-reaction blocked with error feedback", async () => {
      const [seed] =
        await sql`insert into com (created_by, body, tags) values ('jane_doe', 'jane own post', '{humor}') returning cid`;
      const res = await app.request(`/c/${seed.cid}`, { method: "POST", body: fd({ body: "▲" }), headers: janeAuth });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), `/c/${seed.cid}?err=self-react`);
      // On a reply the error must not land behind the #fragment, where the server never sees it.
      const [own] =
        await sql`insert into com (created_by, body, parent_cid) values ('jane_doe', 'my reply', ${seed.cid})
        returning cid`;
      const again = await app.request(`/c/${own.cid}`, { method: "POST", body: fd({ body: "▲" }), headers: janeAuth });
      assertEquals(again.headers.get("location"), `/c/${own.cid}?err=self-react`);
      // The next vote from that error page works, so it does not show the error again.
      const [theirs] =
        await sql`insert into com (created_by, body, parent_cid) values ('john_doe', 'john reply', ${seed.cid})
        returning cid`;
      const vote = await app.request(`/c/${theirs.cid}`, {
        method: "POST",
        body: fd({ body: "▲" }),
        headers: { ...janeAuth, host: "localhost", referer: `http://localhost/c/${seed.cid}?err=self-react&p=0` },
      });
      assertEquals(vote.headers.get("location"), `/c/${seed.cid}?p=0#${theirs.cid}`);
      // A vote on a list returns to the card of that post.
      const list = await (await app.request("/c?usr=jane_doe&sort=new")).text();
      assertStringIncludes(list, `id="${seed.cid}"`);
      const [cnt] = await sql`select count(*)::int as c from com where parent_cid = ${seed.cid} and body = '▲'`;
      assertEquals(cnt.c, 0);
      const [row] = await sql`select (c_reactions->'▲') as r from com where cid = ${seed.cid}`;
      assertEquals(row.r, null);
    });

    await t.step("GET /c/:cid shows backlinks from posts linking to it", async () => {
      const [p1] =
        await sql`insert into com (created_by, body, tags) values ('john_doe', 'target post', '{backtest}') returning cid`;
      await sql`insert into com (created_by, body, tags, links) values ('john_doe', ${
        "check out https://ding.bar/c/" + p1.cid + " cool"
      }, '{backtest}', ${[p1.cid]}) returning cid`;
      const res = await app.request(`/c/${p1.cid}`);
      assertEquals(res.status, 200);
      const text = await res.text();
      assertEquals(text.includes("backlinks"), true);
      assertEquals(text.includes(`check out https://ding.bar/c/${p1.cid}`), true);
    });

    await t.step("GET /c/:cid no backlinks when no posts link to it", async () => {
      const [p] =
        await sql`insert into com (created_by, body, tags) values ('john_doe', 'lonely post', '{uniquetag_xyz}') returning cid`;
      const res = await app.request(`/c/${p.cid}`);
      assertEquals(res.status, 200);
      const text = await res.text();
      assertEquals(text.includes("backlinks"), false);
    });

    await t.step("POST /c rate-limits after 10 posts per 60s", async () => {
      await sql`insert into usr (name, email, password, bio, invited_by, email_verified_at) values ('rate_tester', 'rate@example.com', 'hashed:rate!', 'bio', 'john_doe', now())`;
      const auth = basic("rate@example.com", "rate!");
      for (let i = 0; i < 10; i++) {
        const res = await app.request("/c", {
          method: "POST",
          body: fd({ body: `post ${i}`, tags: "#pub" }),
          headers: auth,
        });
        assertEquals(res.status, 302);
      }
      const res = await app.request("/c", {
        method: "POST",
        body: fd({ body: "overflow", tags: "#pub" }),
        headers: auth,
      });
      assertEquals(res.status, 429);
    });
  }),
);

//// RECOMMENDATION SCORING TESTS //////////////////////////////////////////////

Deno.test(
  "recommendation scoring",
  pgtest((sql) => async (t) => {
    const mkPost = async (author: string, body: string, tags: string[], domains: string[] = []) => {
      const [r] =
        await sql`insert into com (created_by, body, tags, domains) values (${author}, ${body}, ${tags}, ${domains}) returning cid`;
      await sql`select refresh_score(array(select cid from com where created_by = ${author}))`;
      return r.cid as number;
    };
    const rescore = async (pid: number) => {
      const [p] = await sql`select created_by, tags, domains from com where cid = ${pid}`;
      // stat_tag/stat_domain are snapshots, so the reputation this reaction just changed is
      // invisible to refresh_score until they are refreshed — in prod that is the cron; here
      // it has to be explicit, or these steps would be measuring the refresh cadence.
      await refreshStats();
      await sql`select refresh_score(array(
        select cid from com where cid = ${pid} or created_by = ${p.created_by} or tags && ${p.tags}::text[]
          ${p.domains.length ? sql`or domains && ${p.domains}::text[]` : sql``}
      ))`;
    };
    const react = async (reactor: string, pid: number, body: string) => {
      await sql`insert into com (parent_cid, created_by, body, tags) values (${pid}, ${reactor}, ${body}, '{x}')`;
      await sql`update com set c_reactions = c_reactions || hstore(${body}, (coalesce((c_reactions->${body})::int,0)+1)::text) where cid = ${pid}`;
      await rescore(pid);
    };
    const unreact = async (reactor: string, pid: number, body: string) => {
      await sql`delete from com where parent_cid = ${pid} and created_by = ${reactor} and body = ${body}`;
      await sql`update com set c_reactions = c_reactions || hstore(${body}, greatest(coalesce((c_reactions->${body})::int,0)-1, 0)::text) where cid = ${pid}`;
      await rescore(pid);
    };
    const score = async (cid: number) => {
      const [r] = await sql`select score from com where cid = ${cid}`;
      return new Date(r.score).getTime();
    };
    const mkUser = async (name: string) => {
      await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by) values (${name}, ${
        name + "@x.com"
      }, 'x', 'x', now(), 'john_doe')`;
    };

    await t.step("heavily-upvoted author ranks above new author", async () => {
      for (const u of ["rep_high", "rep_low", "rater1", "rater2"]) await mkUser(u);
      const seed = await mkPost("rep_high", "old", ["aa"]);
      await react("rater1", seed, "▲");
      await react("rater2", seed, "▲");
      const hi = await mkPost("rep_high", "new hi", ["bb"]);
      const lo = await mkPost("rep_low", "new lo", ["bb"]);
      assertEquals((await score(hi)) > (await score(lo)), true);
    });

    // A later post outscores an equal earlier one, so each penalty step creates its control first. The control also
    // matches the penalized post in the other penalties, posts_count included, so only the named one can sink it.
    await t.step("a ▼ outweighs a ▲ on the same post", async () => {
      for (const u of ["postA1", "postB1"]) await mkUser(u);
      const x = await mkPost("postA1", "a", ["cc"]);
      const y = await mkPost("postB1", "b", ["dd"]);
      await sql`update com set c_reactions = '▲=>1,▼=>1' where cid = ${y}`;
      await sql`select refresh_score(array[${y}]::int[])`;
      assertEquals((await score(y)) < (await score(x)), true);
    });

    await t.step("mass-downvoted author drags their other posts down", async () => {
      for (const u of ["dragged", "cleanuser", "dvoter1", "dvoter2", "dvoter3"]) await mkUser(u);
      await mkPost("cleanuser", "clean first", ["ee"]);
      const other = await mkPost("cleanuser", "clean", ["ff"]);
      const first = await mkPost("dragged", "first", ["gg"]);
      for (const v of ["dvoter1", "dvoter2", "dvoter3"]) await react(v, first, "▼");
      const second = await mkPost("dragged", "second", ["hh"]);
      assertEquals((await score(second)) < (await score(other)), true);
    });

    await t.step("post on reputable domain beats post on unknown domain", async () => {
      for (const u of ["domA1", "domB1", "ranker1", "ranker2"]) await mkUser(u);
      const seed = await mkPost("domA1", "good", ["ii"], ["good.example"]);
      await react("ranker1", seed, "▲");
      await react("ranker2", seed, "▲");
      const reputable = await mkPost("domB1", "news", ["jj"], ["good.example"]);
      const fresh = await mkPost("domB1", "news2", ["jj"], ["unknown.example"]);
      assertEquals((await score(reputable)) > (await score(fresh)), true);
    });

    await t.step("heavy poster ranks below infrequent poster", async () => {
      for (const u of ["heavy", "light"]) await mkUser(u);
      await sql`insert into com (created_by, body, tags, created_at)
        select 'heavy', 'filler ' || i, '{kk}'::text[], now() - interval '2 days' from generate_series(1, 20) i`;
      const l = await mkPost("light", "hot take", ["ll"]);
      const h = await mkPost("heavy", "hot take", ["ll"]);
      assertEquals((await score(h)) < (await score(l)), true);
    });

    await t.step("burst-poster (5+ posts in 1h) ranks below calm poster", async () => {
      for (const u of ["bursty", "calm"]) await mkUser(u);
      // both write 5 earlier posts: bursty within minutes, calm two days ago
      await sql`insert into com (created_by, body, tags, created_at)
        select v.name, 'early ' || i, '{burst1}'::text[], v.at
        from generate_series(1, 5) i, (values ('bursty', now()), ('calm', now() - interval '2 days')) v (name, at)`;
      const c = await mkPost("calm", "single", ["burst2"]);
      const b = await mkPost("bursty", "buried?", ["burst2"]);
      assertEquals((await score(b)) < (await score(c)), true);
    });

    await t.step("repost (linking to upvoted post) ranks below original content", async () => {
      for (const u of ["origauth", "repostr", "upvtr1", "upvtr2", "upvtr3"]) await mkUser(u);
      const original = await mkPost("origauth", "original content", ["nn"]);
      for (const v of ["upvtr1", "upvtr2", "upvtr3"]) await react(v, original, "▲");
      const fresh = await mkPost("repostr", "own thought", ["pp"]);
      const [r] = await sql`insert into com (created_by, body, tags, links) values ('repostr', 'see this', '{oo}', ${[
        original,
      ]}::int[]) returning cid`;
      await sql`select refresh_score(array[${fresh}, ${r.cid}]::int[])`;
      assertEquals((await score(r.cid as number)) < (await score(fresh)), true);
    });

    await t.step("reaction remove restores score (idempotent)", async () => {
      for (const u of ["idemuser", "idemvote"]) await mkUser(u);
      const p = await mkPost("idemuser", "ping", ["mm"]);
      const before = await score(p);
      await react("idemvote", p, "▲");
      assertEquals((await score(p)) > before, true);
      await unreact("idemvote", p, "▲");
      assertEquals(await score(p), before);
    });

    await t.step("bot_ user posts rank below regular user posts", async () => {
      for (const u of ["bot_demo", "human_demo"]) await mkUser(u);
      const humanPost = await mkPost("human_demo", "human post", ["zz"]);
      const botPost = await mkPost("bot_demo", "bot post", ["zz"]);
      assertEquals((await score(botPost)) < (await score(humanPost)), true);
      await mkUser("botanist"); // "bot" plus any character but _ is a human name
      const botanist = await mkPost("botanist", "human post", ["zz"]);
      assertEquals(Math.abs((await score(botanist)) - (await score(humanPost))) < 3_600_000, true);
    });

    await t.step("stat_domain counts reactions on public root posts only", async () => {
      const [root, dm, org, reply] =
        await sql`insert into com (parent_cid, created_by, body, tags, orgs, usrs, domains) values
        (null, 'john_doe', 'public root', '{dom}', '{}', '{}', '{root.scope.example}'),
        (null, 'john_doe', 'a dm', '{}', '{}', '{jane_doe}', '{dm.scope.example}'),
        (null, 'john_doe', 'an org post', '{dom}', '{secret}', '{}', '{org.scope.example}'),
        (301, 'john_doe', 'a public reply', '{}', '{}', '{}', '{reply.scope.example}') returning cid`;
      for (const { cid } of [root, dm, org, reply]) await react("jane_doe", cid, "▼");
      const rows = await sql`select domain, downs_received from stat_domain where domain like '%.scope.example'`;
      assertEquals(rows.map((r) => [r.domain, r.downs_received]), [["root.scope.example", 1]]);
    });
  }),
);

//// BOT INTERACTION TESTS //////////////////////////////////////////////////////

Deno.test(
  "bot interactions",
  pgtest((sql) => async (t) => {
    // Create a bot user
    await sql`insert into usr (name, email, password, bio, invited_by, email_verified_at)
      values ('bot_test', 'bot-test@ding.bar', 'hashed:botpass!', 'I am a test bot', 'john_doe', now())`;
    const botAuth = basic("bot-test@ding.bar", "botpass!");

    await t.step("reactions don't appear in child_comments", async () => {
      // Seed directly to avoid rate limiter
      const [root] =
        await sql`insert into com (created_by, body, tags) values ('bot_test', 'react to me', '{test}') returning cid`;
      // Add reaction via DB
      await sql`insert into com (parent_cid, created_by, body, tags, orgs, usrs) values (${root.cid}, 'john_doe', '▲', '{test}', '{}', '{}')`;
      await sql`update com set c_reactions = c_reactions || hstore('▲', '1') where cid = ${root.cid}`;
      // Add regular comment via DB
      await sql`insert into com (parent_cid, created_by, body, tags, orgs, usrs) values (${root.cid}, 'jane_doe', 'real comment', '{test}', '{}', '{}')`;
      await sql`update com set c_comments = c_comments + 1 where cid = ${root.cid}`;

      const res = await app.request(`/c/${root.cid}`, {
        headers: { Accept: "application/json" },
      });
      const items = await res.json();
      const post = items[0];
      assertEquals(post.child_comments.length, 1);
      assertEquals(post.child_comments[0].body, "real comment");
      assertEquals(+post.reaction_counts["▲"], 1);
    });

    await t.step("post view returns grandchildren two levels deep", async () => {
      const [root] =
        await sql`insert into com (created_by, body, tags) values ('bot_test', 'root for depth', '{depth}') returning cid`;
      const [child] =
        await sql`insert into com (parent_cid, created_by, body, tags) values (${root.cid}, 'john_doe', 'child reply', '{depth}') returning cid`;
      await sql`insert into com (parent_cid, created_by, body, tags) values (${child.cid}, 'jane_doe', 'grandchild reply', '{depth}')`;

      const res = await app.request(`/c/${root.cid}`, {
        headers: { Accept: "application/json", ...botAuth },
      });
      const [post] = await res.json();
      assertEquals(post.child_comments.length, 1);
      const { cid, created_by, created_at, body } = post.child_comments[0];
      assertEquals([cid, created_by, typeof created_at, body], [child.cid, "john_doe", "string", "child reply"]);
      assertEquals(post.child_comments[0].child_comments.length, 1);
      assertEquals(post.child_comments[0].child_comments[0].body, "grandchild reply");
      assertStringIncludes(await (await app.request(`/c/${root.cid}`)).text(), "grandchild reply");
    });

    await t.step(
      "a deleted comment or un-reacted reaction stays as a marker while a reader sees a reply to it",
      async () => {
        const add = async (parent: number | null, by: string, body: string, usrs: string[] = []) =>
          (await sql`insert into com (parent_cid, created_by, body, tags, usrs)
          values (${parent}, ${by}, ${body}, '{marker}', ${usrs}) returning cid`)[0].cid as number;
        const jane = basic("jane@example.com", "password1!");
        const post = (path: string, form: Record<string, string>) =>
          app.request(path, { method: "POST", body: fd(form), headers: jane });
        postRate.clear();
        const root = await add(null, "john_doe", "marker root");
        const gone = await add(root, "jane_doe", "goner");
        const survivor = await add(gone, "john_doe", "first survivor");
        const live = await add(root, "john_doe", "still here");
        const nested = await add(live, "jane_doe", "nested goner");
        await add(nested, "john_doe", "too deep to show");
        const childless = await add(root, "jane_doe", "no replies");
        const dm = await add(root, "jane_doe", "only a dm below");
        const answer = await add(dm, "john_doe", "private answer", ["john_doe"]);
        const reacted = await add(root, "jane_doe", "only a reaction below");
        await add(reacted, "john_doe", "▲");
        // Two deleted comments in a row: one chain ends in a public reply, and one in a DM.
        const outer = await add(root, "jane_doe", "outer goner"), inner = await add(outer, "jane_doe", "inner goner");
        await add(inner, "john_doe", "below two goners");
        const outerDm = await add(root, "jane_doe", "outer dm goner"),
          innerDm = await add(outerDm, "jane_doe", "gone too");
        await add(innerDm, "john_doe", "private below two", ["john_doe"]);
        for (const cid of [gone, nested, childless, dm, reacted, outer, inner, outerDm, innerDm])
          assertEquals((await post(`/c/${cid}/delete`, {})).status, 302);
        assertEquals((await post(`/c/${root}`, { body: "👍" })).status, 302);
        const [thumb] = await sql`select cid from com where parent_cid = ${root} and body = '👍'`;
        const why = await add(thumb.cid, "john_doe", "why the thumb");
        assertEquals((await post(`/c/${root}`, { body: "👍" })).status, 302);

        type Node = { cid: number; body: string; child_comments?: Node[] };
        const tree = (n: Node): unknown => [n.cid, n.body, ...(n.child_comments ?? []).map(tree)];
        const seen = async (headers: Record<string, string>) => {
          const res = await app.request(`/c/${root}`, { headers: { Accept: "application/json", ...headers } });
          const [{ child_comments }] = await res.json();
          return child_comments.map(tree).sort((a: number[], b: number[]) => a[0] - b[0]);
        };
        const open = [
          [gone, "", [survivor, "first survivor"]],
          [live, "still here", [nested, ""]],
          [outer, "", [inner, ""]],
          [thumb.cid, "", [why, "why the thumb"]],
        ];
        assertEquals(await seen({}), open);
        assertEquals(await seen(basic("john@example.com", "password1!")), [
          ...open.slice(0, 2),
          [dm, "", [answer, "private answer"]],
          open[2],
          [outerDm, "", [innerDm, ""]],
          open[3],
        ]);
        const html = await (await app.request(`/c/${root}`)).text();
        assertEquals(html.split("[deleted by author]").length - 1, 5);
        assertStringIncludes(html, "first survivor");
        assertEquals(html.includes("private answer"), false);

        // The feed of a thread holds what its page shows the same reader, markers and flagged replies included.
        const [{ cid: flagged }] = await sql`insert into com (parent_cid, created_by, body, tags, c_flags)
          values (${live}, 'jane_doe', 'flagged words', '{marker}', 3) returning cid`;
        const both = async (headers: Record<string, string>) => {
          const get = async (origin: string) => await (await app.request(`${origin}/c/${root}`, { headers })).text();
          const page = [...(await get("")).matchAll(
            /class="comment" id="(\d+)">(?:(?!class="comment").)*?<div class="body">(.*?)<\/div>/gs,
          )].map((m) => [+m[1], m[2].replace(/<[^>]*>/g, "").trim()]);
          const feed = [...(await get("http://rss.ding.bar")).matchAll(
            /<item><title>(.*?)<\/title><link>https:\/\/ding\.bar\/c\/(\d+)<\/link>/g,
          )].map((m) => [+m[2], m[1]]);
          const byCid = (rows: (string | number)[][]) => rows.sort((a, b) => +a[0] - +b[0]);
          assertEquals(byCid(feed), byCid([[root, "marker root"], ...page]));
          return new Map(feed as [number, string][]);
        };
        const anon = await both({});
        assertEquals(
          [survivor, gone, flagged, answer].map((cid) => anon.get(cid)),
          ["first survivor", "[deleted by author]", "[flagged]", undefined],
        );
        const john = await both(basic("john@example.com", "password1!"));
        assertEquals([john.get(answer), john.get(flagged)], ["private answer", "[flagged]"]);
        assertEquals((await both(jane)).get(flagged), "flagged words");
      },
    );

    await t.step("the feed of a long thread holds its newest items, at most ?limit= of them", async () => {
      const [{ cid }] = await sql`insert into com (created_by, body, tags, created_at)
        values ('john_doe', 'long root', '{long}', now() - interval '1 day') returning cid`;
      await sql`insert into com (parent_cid, created_by, body, tags, created_at)
        select ${cid}, 'jane_doe', 'long ' || i, '{long}', now() - i * interval '1 minute' from generate_series(1, 200) i`;
      const titles = async (query: string) =>
        [...(await (await app.request(`http://rss.ding.bar/c/${cid}${query}`)).text()).matchAll(
          /<item><title>(.*?)<\/title>/g,
        )].map((m) => m[1]);
      const newest = Array.from({ length: 100 }, (_, i) => `long ${i + 1}`);
      assertEquals(await titles(""), newest.slice(0, 25));
      assertEquals(await titles("?limit=1000"), newest);
    });

    await t.step("POST /c with no or malformed Basic Auth redirects to login", async () => {
      const cases: Record<string, string>[] = [
        {},
        { Authorization: "Basic !!!invalid-base64!!!" },
        { Authorization: "Basic " },
      ];
      for (const headers of cases) {
        const res = await app.request("/c", {
          method: "POST",
          body: fd({ body: "test", tags: "#pub" }),
          headers,
        });
        assertEquals(res.status, 302, JSON.stringify(headers));
        assertEquals(res.headers.get("location")?.startsWith("/u?next="), true, JSON.stringify(headers));
      }
    });
  }),
);

Deno.test(
  "synthetic domain tags",
  pgtest((sql) => async (t) => {
    const jAuth = basic("john@example.com", "password1!");

    await t.step("POST /c root stores a distinct ~host tag per URL", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: fd({
          body: "links https://example.com/a and https://taylor.town/foo.png plus https://example.com/b",
          tags: "#pub",
        }),
        headers: jAuth,
      });
      assertEquals(res.status, 302);
      const cid = cidFromLocation(res.headers.get("location")!);
      const [row] = await sql`select domains from com where cid = ${cid}`;
      assertEquals((row.domains as string[]).sort(), ["example.com", "taylor.town"]);
    });

    await t.step("POST /c reply also stores domains (not just root posts)", async () => {
      const res = await app.request("/c/301", {
        method: "POST",
        body: fd({ body: "see https://taylor.town/thing" }),
        headers: jAuth,
      });
      assertEquals(res.status, 302);
      const newCid = +res.headers.get("location")!.match(/#(\d+)$/)![1];
      const [row] = await sql`select domains from com where cid = ${newCid}`;
      assertEquals(row.domains, ["taylor.town"]);
    });

    await t.step("GET /c?www=host returns posts whose domains contain host", async () => {
      const res = await app.request("/c?www=taylor.town", { headers: { Accept: "application/json", ...jAuth } });
      assertEquals(res.status, 200);
      const items = await res.json();
      assertEquals(items.length >= 1, true);
      for (const i of items) assertEquals((i.domains as string[]).includes("taylor.town"), true);
    });

    await t.step("GET /c?www=host returns empty for unused host", async () => {
      const res = await app.request("/c?www=nonexistent.invalid", {
        headers: { Accept: "application/json", ...jAuth },
      });
      assertEquals(res.status, 200);
      assertEquals((await res.json()).length, 0);
    });

    await t.step("GET /?www=host filters the front page, for a visitor and for a personalized feed", async () => {
      await sql`insert into com (created_by, body, tags, orgs, domains) values
        ('john_doe', 'secret town', '{town}', '{secret}', '{taylor.town}'),
        ('john_doe', 'elsewhere', '{pub}', '{}', '{elsewhere.example}')`;
      await sql`insert into com (created_by, body, tags, domains, score)
        select 'john_doe', 'paged ' || i, '{pub}', '{paged.example}', now() from generate_series(1, 26) i`;
      const cookie = await loginCookie("jane@example.com");
      for (const headers of [{}, { cookie }] as Record<string, string>[]) {
        const get = async (qs: string) => await (await app.request(`/?${qs}`, { headers })).text();
        assertStringIncludes(await get("www=nonexistent.invalid"), "no posts yet.");
        const town = await get("www=WWW.taylor.town");
        // Two hosts match either one, as on /c.
        assertEquals((await get("www=nonexistent.invalid&www=taylor.town")).includes("no posts yet."), false);
        assertStringIncludes(town, "taylor.town/foo.png");
        assertEquals([town.includes("secret town"), town.includes("elsewhere")], [false, false]);
        const [p0, p1] = [await get("www=paged.example"), await get("www=paged.example&p=1")];
        assertEquals([p0, p1].map((h) => new Set(h.match(/paged \d+/g)).size), [25, 1]);
        assertStringIncludes(p0.replaceAll("&amp;", "&"), "/?www=paged.example&p=1");
      }
    });

    await t.step("GET /c?www=host1&www=host2 returns posts on either host (array overlap)", async () => {
      await app.request("/c", {
        method: "POST",
        body: fd({ body: "one https://alpha.example/x", tags: "#pub" }),
        headers: jAuth,
      });
      await app.request("/c", {
        method: "POST",
        body: fd({ body: "two https://beta.example/y", tags: "#pub" }),
        headers: jAuth,
      });
      const res = await app.request("/c?www=alpha.example&www=beta.example", {
        headers: { Accept: "application/json", ...jAuth },
      });
      const items = await res.json();
      const bodies = items.map((i: { body: string }) => i.body);
      assertEquals(bodies.some((b: string) => b.includes("alpha.example")), true);
      assertEquals(bodies.some((b: string) => b.includes("beta.example")), true);
    });
  }),
);

Deno.test(
  "notifications inbox",
  pgtest((_sql) => async (t) => {
    const jAuth = basic("john@example.com", "password1!");
    const janeAuth = basic("jane@example.com", "password1!");

    await t.step("mention shows up as unread in /n", async () => {
      // jane posts mentioning john
      const r = await app.request("/c", {
        method: "POST",
        body: fd({ body: "hey @john_doe check this out", tags: "#hi @john_doe" }),
        headers: janeAuth,
      });
      assertEquals(r.status, 302);

      const res = await app.request("/n", { headers: { Accept: "application/json", ...jAuth } });
      assertEquals(res.status, 200);
      const items = await res.json();
      assertEquals(items.length >= 1, true);
      const mention = items.find((i: { body: string }) => i.body.includes("@john_doe check"));
      assertEquals(mention?.unread, true);
      assertEquals(mention?.kind, "mention");
      assertEquals(mention?.created_by, "jane_doe");
    });

    await t.step("second GET /n shows prior mention as read", async () => {
      // Previous call updated last_seen_at; a fresh call with no new posts should show unread=false
      const res = await app.request("/n", { headers: { Accept: "application/json", ...jAuth } });
      const items = await res.json();
      const mention = items.find((i: { body: string }) => i.body.includes("@john_doe check"));
      assertEquals(mention?.unread, false);
    });

    await t.step("a page address in an <img> or <video> does nothing as the reader", async () => {
      const seen = async () => (await _sql`select last_seen_at::text from usr where name = 'john_doe'`)[0].last_seen_at;
      const before = await seen();
      for (const dest of ["image", "video"]) {
        const res = await app.request("/n?.png", { headers: { ...jAuth, "sec-fetch-dest": dest } });
        assertEquals([res.status, await seen()], [403, before]);
      }
      const img = await app.request("/img?url=nope", { headers: { ...jAuth, "sec-fetch-dest": "image" } });
      assertEquals(img.status, 400);
    });

    await t.step("reply to john's post shows up in /n", async () => {
      // john posts
      const r1 = await app.request("/c", {
        method: "POST",
        body: fd({ body: "john post body", tags: "#johntag" }),
        headers: jAuth,
      });
      const cid = cidFromLocation(r1.headers.get("location")!);

      // jane replies
      await app.request(`/c/${cid}`, {
        method: "POST",
        body: fd({ body: "reply from jane" }),
        headers: janeAuth,
      });

      const res = await app.request("/n", { headers: { Accept: "application/json", ...jAuth } });
      const items = await res.json();
      const reply = items.find((i: { body: string }) => i.body === "reply from jane");
      assertEquals(reply?.kind, "reply");
      assertEquals(reply?.unread, true);

      await app.request(`/c/${reply.cid}`, { method: "POST", body: fd({ body: "▲" }), headers: jAuth });
      const html = await (await app.request("/n", { headers: { Accept: "text/html", ...jAuth } })).text();
      assertEquals(/class="reaction reacted">.*?▲ 1/s.test(html), true);
    });

    await t.step("own replies are excluded from /n", async () => {
      const r1 = await app.request("/c", {
        method: "POST",
        body: fd({ body: "jane root post", tags: "#solo" }),
        headers: janeAuth,
      });
      const cid = cidFromLocation(r1.headers.get("location")!);
      await app.request(`/c/${cid}`, { method: "POST", body: fd({ body: "jane replies to self" }), headers: janeAuth });

      const res = await app.request("/n", { headers: { Accept: "application/json", ...janeAuth } });
      const items = await res.json();
      assertEquals(items.some((i: { body: string }) => i.body === "jane replies to self"), false);
    });

    await t.step("/n/unread returns count and latest", async () => {
      // fresh post mentioning john
      await app.request("/c", {
        method: "POST",
        body: fd({ body: "hi @john_doe again", tags: "#hi @john_doe" }),
        headers: janeAuth,
      });
      const res = await app.request("/n/unread", { headers: jAuth });
      assertEquals(res.status, 200);
      const d = await res.json();
      assertEquals(d.count >= 1, true);
      assertEquals(d.latest[0].url.startsWith("/c/"), true);
      assertEquals(d.latest[0].title.includes("@jane_doe"), true);
    });

    await t.step("a deleted reply or DM leaves the badge and both inbox reads", async () => {
      const unread = async () => await (await app.request("/n/unread", { headers: jAuth })).json();
      const badge = async () =>
        (await (await app.request("/", { headers: { cookie: await loginCookie("john@example.com") } })).text())
          .match(/data-unread="(\d+)"/)?.[1];
      const post = async (path: string, form: Record<string, string>, headers: Record<string, string>) =>
        await app.request(path, { method: "POST", body: fd(form), headers });
      const r = await post("/c", { body: "john wants replies", tags: "#johntag" }, jAuth);
      const parent = cidFromLocation(r.headers.get("location")!);
      const before = await unread();
      await post(`/c/${parent}`, { body: "jane regrets this reply" }, janeAuth);
      await post("/c", { body: "jane regrets this DM", tags: "@john_doe" }, janeAuth);
      assertEquals((await unread()).count, before.count + 2);
      const cids = (await _sql`select cid from com where body like 'jane regrets this %'`).map((x) => x.cid);
      assertEquals(cids.length, 2);
      for (const cid of cids) assertEquals((await post(`/c/${cid}/delete`, {}, janeAuth)).status, 302);
      assertEquals(await unread(), before);
      assertEquals(await badge(), `${before.count}`);
      const items = await (await app.request("/n", { headers: { Accept: "application/json", ...jAuth } })).json();
      assertEquals(items.filter((i: { cid: number }) => cids.includes(i.cid)), []);
    });

    await t.step("a reply from a key with no local account notifies, in the badge and both inbox reads", async () => {
      const r = await app.request("/c", {
        method: "POST",
        body: fd({ body: "john asks the mesh", tags: "#mesh" }),
        headers: jAuth,
      });
      const [parent] = await _sql`select hash from com where cid = ${cidFromLocation(r.headers.get("location")!)}`;
      const unread = async () => (await (await app.request("/n/unread", { headers: jAuth })).json());
      const before = (await unread()).count;
      const { priv, pub } = await mkKey();
      const row = await signRow("msg", nowSec(), buildMsg({ parent: parent.hash, body: "a foreign reply" }), priv, pub);
      assertEquals(await (await postDb([row])).json(), { ok: 1, bad: 0, errors: [] });

      const { count, latest } = await unread();
      assertEquals(count, before + 1);
      assertEquals(latest[0].title, "@anon: a foreign reply");
      const html = await (await app.request("/", { headers: { cookie: await loginCookie("john@example.com") } }))
        .text();
      assertStringIncludes(html, `data-unread="${count}"`);
      assertStringIncludes(html, `inbox (${count})`);
      const items = await (await app.request("/n", { headers: { Accept: "application/json", ...jAuth } })).json();
      assertEquals(items.find((i: { body: string }) => i.body === "a foreign reply")?.kind, "reply");
    });

    await t.step("a DM to others under my public post reaches neither my badge nor my inbox", async () => {
      const [mine] = await _sql`insert into com (created_by, body, tags) values ('john_doe', 'john root', '{x}')
        returning cid`;
      const unread = async () => (await (await app.request("/n/unread", { headers: jAuth })).json());
      const before = await unread();
      await _sql`insert into com (parent_cid, created_by, body, usrs)
        values (${mine.cid}, 'jane_doe', 'not for john', '{BugHunter42}')`;
      assertEquals(await unread(), before);
      const items = await (await app.request("/n", { headers: { Accept: "application/json", ...jAuth } })).json();
      assertEquals(items.some((i: { body: string }) => i.body === "not for john"), false);
    });

    await t.step(
      "the badge and both inbox reads agree on orgs, on the case of a name, and to the microsecond",
      async () => {
        const get = async (path: string, headers = jAuth) =>
          await (await app.request(path, { headers: { Accept: "application/json", ...headers } })).json();
        const badge = async () =>
          +(await (await app.request("/", { headers: { cookie: await loginCookie("john@example.com") } })).text())
            .match(/data-unread="(\d+)"/)![1];
        const [{ orgs_r }] = await _sql`select orgs_r from usr where name = 'john_doe'`;
        const read = "2026-01-02 03:04:05.678900+00";
        await _sql`update usr set last_seen_at = ${read}::text::timestamptz, orgs_r = '{inside}' where name = 'john_doe'`;
        const before = [await badge(), (await get("/n/unread")).count];
        assertEquals(before[0], before[1]);
        await _sql`insert into com (created_by, body, tags, orgs, usrs, mentions, created_at) values
        ('jane_doe', 'case in my org', '{x}', '{inside}', '{}', '{john_doe}', now()),
        ('jane_doe', 'case in two orgs', '{x}', '{inside,outside}', '{}', '{john_doe}', now()),
        ('jane_doe', 'case other spelling', '{x}', '{}', '{John_Doe}', '{}', now()),
        ('John_Doe', 'case my own', '{x}', '{}', '{john_doe}', '{}', now()),
        ('jane_doe', 'case read', '{x}', '{}', '{john_doe}', '{}', '2026-01-02 03:04:05.678800+00')`;
        assertEquals([await badge(), (await get("/n/unread")).count], before.map((n) => n + 1));
        const items = (await get("/n")).filter((i: { body: string }) => i.body.startsWith("case "));
        assertEquals(items.map((i: { body: string; unread: boolean }) => [i.body, i.unread]), [
          ["case in my org", true],
          ["case read", false],
        ]);
        await _sql`update usr set orgs_r = ${orgs_r} where name = 'john_doe'`;
      },
    );

    await t.step("/n/unread counts past the 10 rows it lists", async () => {
      await _sql`insert into com (created_by, body, tags, usrs)
        select 'jane_doe', 'ping ' || i, '{hi}', '{john_doe}' from generate_series(1, 12) i`;
      const d = await (await app.request("/n/unread", { headers: jAuth })).json();
      assertEquals([d.count, d.latest.length], [12, 10]);
      // client.js shows each title as a browser notification, so a flagged post must not put its text there.
      const top = async () => (await (await app.request("/n/unread", { headers: jAuth })).json()).latest[0].title;
      await _sql`update com set created_at = created_at + interval '1 second' where body = 'ping 12'`;
      assertEquals(await top(), "@jane_doe: ping 12");
      await _sql`update com set c_flags = 3 where body = 'ping 12'`;
      assertEquals(await top(), "@jane_doe: [flagged]");
    });

    // Only the JSON /c feed and the post page expose child bodies. GET / and the HTML and RSS lists of /c render roots
    // only, so they must not pay for a child_comments subquery they throw away.
    await t.step("a private reply under a public root never reaches a stranger", async () => {
      const [root] = await _sql`
        insert into com (parent_cid, created_by, tags, body)
        values (null, 'jane_doe', array['leaktest'], 'public root here') returning cid`;
      await _sql`
        insert into com (parent_cid, created_by, orgs, body)
        values (${root.cid}, 'john_doe', array['secret'], 'org-only reply body')`;
      // authored by jane, addressed to a third party: john is neither author nor recipient
      await _sql`
        insert into com (parent_cid, created_by, usrs, body)
        values (${root.cid}, 'jane_doe', array['BugHunter42'], 'dm-only reply body')`;

      const bodies = async (headers: Record<string, string>) => {
        const feed = await (await app.request("/c?tag=leaktest", { headers })).json();
        assertEquals(feed.length, 1);
        return (feed[0].child_comments ?? []).map((ch: { body: string }) => ch.body);
      };
      const asJson = { Accept: "application/json" };
      assertEquals(await bodies(asJson), []); // stranger sees neither
      // the *secret member sees the org reply, still not jane's DM
      assertEquals(await bodies({ ...asJson, ...basic("john@example.com", "password1!") }), ["org-only reply body"]);

      // These render roots only: they must not even fetch children, for a stranger or for a member
      const cookie = await loginCookie("john@example.com");
      const seen: string[] = [];
      try {
        setSql(
          new Proxy(_sql, {
            apply: (target, self, args) => {
              seen.push(String((args[0] as string[])?.join?.("|") ?? ""));
              return Reflect.apply(target as never, self, args);
            },
          }),
        );
        assertEquals((await (await app.request("/?tag=leaktest")).text()).includes("org-only reply body"), false);
        await (await app.request("/?tag=leaktest", { headers: { cookie } })).text();
        for (const url of ["/c?tag=leaktest", "http://rss.ding.bar/c?tag=leaktest"])
          assertStringIncludes(await (await app.request(url)).text(), "public root here");
      } finally {
        setSql(_sql);
      }
      // GET /: one global query for the stranger, one personalized query for the member. GET /c: one per list.
      assertEquals(seen.filter((q) => q.includes("from com c where")).length, 4, "the spy missed a feed query");
      assertEquals(seen.filter((q) => q.includes("child_comments")), [], "a roots-only page selects child_comments");
    });

    await t.step("/c?mention= matches body @refs (top-level, no usrs)", async () => {
      // jane posts a top-level with @john_doe only in body; tags field has no @
      await app.request("/c", {
        method: "POST",
        body: fd({ body: "shout out to @john_doe here", tags: "#shout" }),
        headers: janeAuth,
      });
      // An email address and a name of over 32 characters mention nobody.
      const edges = `write bob@john_doe.me, @${"z".repeat(33)}, (@BugHunter42), or @jane_doe.`;
      await app.request("/c", { method: "POST", body: fd({ body: edges, tags: "#shout" }), headers: janeAuth });
      const [{ mentions }] = await _sql`select mentions from com where body = ${edges}`;
      assertEquals(mentions, ["bughunter42", "jane_doe"]);

      const res = await app.request("/c?mention=john_doe", {
        headers: { Accept: "application/json", ...jAuth },
      });
      assertEquals(res.status, 200);
      const items = await res.json();
      assertEquals(items.some((i: { body: string }) => i.body === "shout out to @john_doe here"), true);
    });

    await t.step("/c?mention=&comments=1 matches body @refs in replies", async () => {
      // john posts a tagged root
      const r1 = await app.request("/c", {
        method: "POST",
        body: fd({ body: "john root", tags: "#rootx" }),
        headers: jAuth,
      });
      const parent = cidFromLocation(r1.headers.get("location")!);
      // jane replies summoning a bot-style handle
      await app.request(`/c/${parent}`, {
        method: "POST",
        body: fd({ body: "@bot_dither" }),
        headers: janeAuth,
      });

      const res = await app.request("/c?mention=bot_dither&comments=1", {
        headers: { Accept: "application/json", ...jAuth },
      });
      assertEquals(res.status, 200);
      const items = await res.json();
      assertEquals(items.some((i: { body: string }) => i.body === "@bot_dither"), true);
    });
  }),
);

//// UPLOAD TESTS /////////////////////////////////////////////////////////////

Deno.test(
  "uploads",
  pgtest((_sql) => async (t) => {
    const jAuth = basic("john@example.com", "password1!");
    type Call = { filename: string; contentType: string; prefix: string; size: number };
    const calls: Call[] = [];
    const original = r2.uploadToR2;
    r2.uploadToR2 = (data, filename, contentType, keyPrefix = "bots/", noOverwrite) => {
      // Stands in for R2's conditional write: a second PUT at the same key is refused.
      if (noOverwrite && calls.some((c) => c.filename === filename))
        return Promise.reject(new R2Conflict(`R2 key ${keyPrefix}${filename} already exists.`));
      calls.push({ filename, contentType, prefix: keyPrefix, size: data.byteLength });
      return Promise.resolve(`mock://${keyPrefix}${filename}`);
    };

    try {
      await t.step("POST /i happy path image", async () => {
        calls.length = 0;
        const fd = new FormData();
        fd.append("id", "abc12345.png");
        fd.append("file", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "test.png");
        const res = await app.request("/i", { method: "POST", body: fd, headers: jAuth });
        assertEquals(res.status, 204);
        assertEquals(calls.length, 1);
        assertEquals(calls[0].filename, "abc12345.png");
        assertEquals(calls[0].contentType, "image/png");
        assertEquals(calls[0].prefix, "i/");
        assertEquals(calls[0].size, 3);
      });

      await t.step("POST /i happy path pdf, mp4, and webm", async () => {
        calls.length = 0; // the 409 step below needs abc12345.mp4 to stay in calls
        const cases = [
          ["Xy7Zq8Aa.pdf", "application/pdf"],
          ["abc12345.mp4", "video/mp4"],
          ["Zz1234Aa.webm", "video/webm"],
        ];
        for (const [filename, type] of cases) {
          const fd = new FormData();
          fd.append("id", filename);
          fd.append("file", new Blob([new Uint8Array([1, 2])], { type }), filename);
          const res = await app.request("/i", { method: "POST", body: fd, headers: jAuth });
          assertEquals([filename, res.status], [filename, 204]);
        }
        assertEquals(
          calls,
          cases.map(([filename, contentType]) => ({ filename, contentType, prefix: "i/", size: 2 })),
        );
      });

      await t.step("POST /i 409s on an id that is already taken", async () => {
        const fd = new FormData();
        fd.append("id", "abc12345.mp4");
        fd.append("file", new Blob([new Uint8Array([9])], { type: "video/mp4" }), "other.mp4");
        const res = await app.request("/i", { method: "POST", body: fd, headers: jAuth });
        assertEquals(res.status, 409);
      });

      await t.step("POST /i refuses a bad id and says what shape it wanted", async () => {
        // .svg can carry script (XSS).
        for (const id of ["abc.png", "abc12345.exe", "../etc/pw.png", "nope.exe", "abc12345.svg", "abc12345.mov"]) {
          const body = new FormData();
          body.append("id", id);
          body.append("file", new Blob([new Uint8Array([1])], { type: "image/png" }), "x.png");
          const res = await app.request("/i", { method: "POST", body, headers: jAuth });
          assertEquals(res.status, 400, id);
          const msg = await res.text();
          assertStringIncludes(msg, id);
          assertStringIncludes(msg, "a1b2c3d4.png");
        }
      });

      await t.step("POST /i missing file", async () => {
        const body = fd({ id: "abc12345.png" });
        const res = await app.request("/i", { method: "POST", body, headers: jAuth });
        assertEquals(res.status, 400);
      });

      await t.step("POST /i oversized 413", async () => {
        const big = new Uint8Array(25 * 1024 * 1024 + 1); // under the cap on the whole body, over the one on the file
        const fd = new FormData();
        fd.append("id", "xyz98765.png");
        fd.append("file", new Blob([big], { type: "image/png" }), "big.png");
        const res = await app.request("/i", { method: "POST", body: fd, headers: jAuth });
        assertEquals(res.status, 413);
        assertStringIncludes(await res.text(), "big.png is 25.0 MB");
      });

      await t.step("POST /i takes 30 files a minute from one user, apart from posts", async () => {
        postRate.clear();
        const up = (i: number, headers = jAuth) => {
          const body = fd({ id: `rate${1000 + i}.png` });
          body.append("file", new Blob([new Uint8Array([1])], { type: "image/png" }), "x.png");
          return app.request("/i", { method: "POST", body, headers });
        };
        for (let i = 0; i < 30; i++) assertEquals([i, (await up(i)).status], [i, 204]);
        const over = await up(30);
        assertEquals([over.status, (await over.text()).includes("too many uploads")], [429, true]);
        const body = fd({ body: "still posting", tags: "#up" });
        assertEquals((await app.request("/c", { method: "POST", body, headers: jAuth })).status, 302);
        assertEquals((await up(31, basic("jane@example.com", "password1!"))).status, 204);
        postRate.clear();
      });

      // The reported prod 500: a client that goes away mid-upload makes formData() throw
      // "error reading a body from connection", which became a bare 500 and a stack trace.
      // It is a truncated request, so it must read as one.
      await t.step("POST /i names a truncated upload instead of 500ing", async () => {
        const body = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('--x\r\nContent-Disposition: form-data; name="id"\r\n\r\n'));
            ctrl.error(new Error("connection reset"));
          },
        });
        const res = await app.request("/i", {
          method: "POST",
          body,
          headers: { ...jAuth, "content-type": "multipart/form-data; boundary=x" },
          // @ts-expect-error: required by fetch whenever the body is a stream
          duplex: "half",
        });
        assertEquals(res.status, 400, "a dropped upload must not be a 500");
        assertStringIncludes(await res.text(), "upload did not finish");
      });

      // The size checks all run after the body is buffered, so a caller that skips the
      // client-side guard would otherwise make the server read the whole thing to refuse it.
      // The body here fails if read, so 413 (rather than the truncated-upload 400 above) is
      // what proves the declared-length check ran first.
      await t.step("POST /i refuses an oversized declared length before reading the body", async () => {
        const body = new ReadableStream({
          pull: (ctrl) => ctrl.error(new Error("body should never have been read")),
        });
        const res = await app.request("/i", {
          method: "POST",
          body,
          headers: {
            ...jAuth,
            "content-type": "multipart/form-data; boundary=x",
            "content-length": String(500 * 1024 * 1024),
          },
          // @ts-expect-error: required by fetch whenever the body is a stream
          duplex: "half",
        });
        assertEquals(res.status, 413, "the body was read before the declared length was checked");
        assertStringIncludes(await res.text(), "expected at most 25 MB of body, received 500.0 MB");
      });

      // No content-length, so the server must count the bytes as they stream. /login needs no account.
      await t.step("a chunked body over the cap is a 413 on every form route", async () => {
        for (
          const [path, headers, status, most] of [["/i", jAuth, 413, 30], ["/login", {}, 413, 5], [
            "/i",
            {},
            401,
            5,
          ]] as const
        ) {
          const chunk = new Uint8Array(1024 * 1024);
          let sent = 0;
          const body = new ReadableStream<Uint8Array>({
            pull: (ctl) => sent++ < 40 ? ctl.enqueue(chunk) : ctl.close(),
          });
          const res = await app.request(path, {
            method: "POST",
            body,
            headers: { ...headers, "content-type": "multipart/form-data; boundary=x" },
            duplex: "half",
          } as RequestInit);
          assertEquals([path, res.status], [path, status]);
          assertEquals((await res.text()).includes("received more"), status === 413);
          assertEquals(sent < most, true, `${path} read ${sent} MB`); // a stranger's upload is not read
        }
      });

      // fetch refuses to send TRACE, so this writes the request by hand.
      await t.step("TRACE and TRACK are a 405", async () => {
        const server = Deno.serve({ port: 0, onListen() {} }, app.fetch);
        try {
          for (const method of ["TRACE", "TRACK"]) {
            using conn = await Deno.connect({ hostname: "127.0.0.1", port: server.addr.port });
            const req = `${method} /c HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi`;
            await conn.write(new TextEncoder().encode(req));
            assertStringIncludes(await new Response(conn.readable).text(), "HTTP/1.1 405");
          }
        } finally {
          await server.shutdown();
        }
      });

      await t.step("a form body that does not parse is a 400 on every form route", async () => {
        for (const path of ["/i", "/login"]) {
          const headers = { ...jAuth, "content-type": "multipart/form-data; boundary=x" };
          const res = await app.request(path, { method: "POST", body: "junk", headers });
          assertEquals([path, res.status], [path, 400]);
          assertStringIncludes(await res.text(), "does not parse");
        }
      });

      await t.step("i.ding.bar proxy serves valid path", async () => {
        const orig = globalThis.fetch;
        const prevUrl = Deno.env.get("R2_PUBLIC_URL");
        Deno.env.set("R2_PUBLIC_URL", "https://r2-pub.example");
        globalThis.fetch = ((input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url === "https://r2-pub.example/i/abc12345.png") {
            return Promise.resolve(
              new Response(new Uint8Array([7, 8, 9]), {
                status: 200,
                headers: { "content-type": "image/png" },
              }),
            );
          }
          return orig(input as RequestInfo);
        }) as typeof fetch;
        try {
          const res = await app.request("/abc12345.png", { headers: { Host: "i.ding.bar" } });
          assertEquals(res.status, 200);
          assertEquals(res.headers.get("content-type"), "image/png");
          assertEquals(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
        } finally {
          globalThis.fetch = orig;
          prevUrl === undefined ? Deno.env.delete("R2_PUBLIC_URL") : Deno.env.set("R2_PUBLIC_URL", prevUrl);
        }
      });

      await t.step("i.ding.bar proxy 404 for malformed path", async () => {
        const res = await app.request("/not-valid", { headers: { Host: "i.ding.bar" } });
        assertEquals(res.status, 404);
      });

      await t.step("i.ding.bar proxy 404 for traversal attempt", async () => {
        const res = await app.request("/..%2Fetc%2Fpw.png", { headers: { Host: "i.ding.bar" } });
        assertEquals(res.status, 404);
      });

      await t.step("i.ding.bar proxy 500 when R2_PUBLIC_URL unset", async () => {
        const prev = Deno.env.get("R2_PUBLIC_URL");
        Deno.env.delete("R2_PUBLIC_URL");
        try {
          const log = await logged(async () => {
            const res = await app.request("/abc12345.png", { headers: { Host: "i.ding.bar" } });
            assertEquals(res.status, 500);
          });
          assertStringIncludes(log, "R2_PUBLIC_URL"); // the page is generic, so the reason must reach the log
        } finally {
          if (prev) Deno.env.set("R2_PUBLIC_URL", prev);
        }
      });
    } finally {
      r2.uploadToR2 = original;
    }
  }),
);

//// TAG DISCOVERY TESTS ///////////////////////////////////////////////////////

// Seeded tag facts these steps lean on: `general` appears ONLY on the DM (357), `secret`/
// `internal` orgs own 355/356, and BugHunter42's public roots are 301/311 (humor,bugs) +
// 322 (humor,learning) — 355 (*secret, humor) and 357 (DM, general) must never count.
Deno.test(
  "tag discovery",
  pgtest((sql) => async (t) => {
    // `GET /` reads the signed cookie, not Basic Auth — the compose form (and with it the
    // preset chips) only renders for a cookie session.
    // The chips live in one `.tag-presets` div; the feed below renders its own label links,
    // so a whole-page substring search would happily match the wrong thing.
    const presetsOf = (html: string) => html.match(/<div class="tag-presets">([\s\S]*?)<\/div>/)?.[1] ?? "";
    const frontpage = async (cookie: string) =>
      presetsOf(await (await app.request("/", { headers: { cookie } })).text());

    await t.step("stat_tag counts public root posts only", async () => {
      const rows = await sql<
        { tag: string; posts_count: number }[]
      >`select tag, posts_count from stat_tag order by tag`;
      const byTag = Object.fromEntries(rows.map((r) => [r.tag, r.posts_count]));
      assertEquals(byTag.general, undefined, "DM-only tag leaked into stat_tag");
      assertEquals(byTag.humor, 14); // 355 is *secret-scoped and also tagged #humor
      assertEquals(byTag.coding, 7); // 356 is *internal-scoped and tagged #coding
    });

    await t.step("GET /u/:name shows top tags, ranked by ups, public posts only", async () => {
      // Two upvotes on 322 (#humor #learning) lift `learning` above `bugs` (2 posts, 0 ups).
      // `humor` has the same 2 ups and more posts, so it stays first.
      await sql`insert into com (parent_cid, created_by, body) values
        (322, 'DebuggerDiva', '▲'), (322, 'SyntaxSamurai', '▲')`;
      const res = await app.request("/u/BugHunter42");
      assertEquals(res.status, 200);
      const html = await res.text();
      assertStringIncludes(html, `href="/c?tag=humor" class="tag-preset"`);
      assertStringIncludes(html, `href="/c?tag=learning" class="tag-preset"`);
      assertStringIncludes(html, `href="/c?tag=bugs" class="tag-preset"`);
      assertEquals(html.includes(`href="/c?tag=general"`), false, "DM-only tag rendered on a public profile");

      const order = ["humor", "learning", "bugs"].map((tg) => html.indexOf(`/c?tag=${tg}`));
      assertEquals(order[0] < order[1] && order[1] < order[2], true, `ups-first ordering broken: ${order}`);
      assertStringIncludes(html, "▲2"); // count chip renders when ups > 0
      assertEquals(html.includes("▲0"), false, "zero-up tags should render no count");
    });

    // stat_tag is a snapshot, so a brand-new tag is invisible to discovery until the cron
    // refreshes. That is the trade this materialization buys, and it should stay deliberate:
    // if someone reverts it to a plain view this step starts failing on the first assertion.
    await t.step("a new tag reaches discovery only after refreshStats", async () => {
      await sql`insert into com (parent_cid, created_by, body, tags) values
        (null, 'SyntaxSamurai', 'fresh a', '{freshtag}'),
        (null, 'SyntaxSamurai', 'fresh b', '{freshtag}'),
        (null, 'SyntaxSamurai', 'fresh c', '{freshtag}')`;
      assertEquals(
        (await sql`select 1 from stat_tag where tag = 'freshtag'`).length,
        0,
        "stat_tag is not a snapshot — the refresh cron is now pointless",
      );
      await refreshStats();
      assertEquals((await sql`select posts_count from stat_tag where tag = 'freshtag'`)[0].posts_count, 3);
      await sql`update com set body = '' where tags @> '{freshtag}'`; // what POST /c/:cid/delete leaves: the tags stay
      await refreshStats();
      assertEquals(await sql`select 1 from stat_tag where tag = 'freshtag'`.then((r) => r.length), 0);
      await sql`delete from com where tags @> '{freshtag}'`;
      await refreshStats();
    });

    await t.step("GET /u/:name for a user with no posts renders no tag chips", async () => {
      const html = await (await app.request("/u/jane_doe")).text();
      assertEquals(html.includes("tag-preset"), false);
    });

    await t.step("frontpage presets keep personal tags past the alphabetical cutoff", async () => {
      // The old query was `distinct on (tag) … order by tag … limit 20`, which kept the
      // alphabetically-FIRST 20 and silently dropped the ranking. These z-tags sort last.
      const zTags = Array.from({ length: 25 }, (_, i) => `zz_own_${String(i).padStart(2, "0")}`);
      for (const tg of zTags) {
        await sql`insert into com (parent_cid, created_by, body, tags) values (null, 'john_doe', ${"post " + tg}, ${[
          tg,
        ]})`;
      }
      const chips = await frontpage(await loginCookie("john@example.com"));
      assertEquals(zTags.some((tg) => chips.includes(`>#${tg}<`)), true, "personal tags lost to alphabetical cutoff");
      assertStringIncludes(chips, `>*secret<`); // writable org still pinned first
    });

    await t.step("frontpage presets never leak a private-only tag", async () => {
      await sql`insert into com (parent_cid, created_by, body, tags, orgs) values
        (null, 'BugHunter42', 'roadmap a', '{roadmap}', '{secret}'),
        (null, 'BugHunter42', 'roadmap b', '{roadmap}', '{secret}'),
        (null, 'BugHunter42', 'roadmap c', '{roadmap}', '{secret}')`;
      await refreshStats(); // else a stale snapshot hides #roadmap and the step proves nothing
      // jane_doe reads no orgs. Fewer than 8 tags are eligible for the 8 discovery slots, so one draw shows them all.
      const chips = await frontpage(await loginCookie("jane@example.com"));
      assertEquals(chips.includes(">#roadmap<"), false, "private-only tag surfaced as a public chip");
    });

    await t.step("frontpage presets reserve discovery slots behind capped personal tags", async () => {
      // john_doe now owns 25 z-tags + *secret. Personal chips must cap at 12 so the
      // discovery slice can't be crowded out, and the whole row stays within 20.
      const labels = [
        ...(await frontpage(await loginCookie("john@example.com"))).matchAll(/class="tag-preset">([^<]*)/g),
      ]
        .map((m) => m[1]);
      assertEquals(labels.length <= 20, true, `too many chips: ${labels.length}`);
      assertEquals(labels.filter((l) => l.startsWith("#zz_own_") || l === "*secret").length, 12);
      assertEquals(labels.some((l) => !l.startsWith("#zz_own_") && l !== "*secret"), true, "no discovery chips");
    });

    // An explicit ▲ on a tag is the user naming it; `own`/`affinity` only infer interest from
    // having posted or upvoted. So a pref must surface as a chip on its own, with no post and
    // no upvote behind it.
    await t.step("an explicit ▲ on a tag surfaces as a compose chip", async () => {
      await sql`delete from pref where uid = 'jane_doe'`;
      const cookie = await loginCookie("jane@example.com");
      assertEquals((await frontpage(cookie)).includes(">#astronomy<"), false, "precondition: not already a chip");
      await sql`insert into pref (uid, kind, val, vote) values ('jane_doe', 'tag', 'astronomy', 1)`;
      assertStringIncludes(await frontpage(cookie), ">#astronomy<");
      await sql`delete from pref where uid = 'jane_doe'`;
    });

    // top_mine caps at 12, so priority decides who gets the slots. john owns 25 z-tags; an
    // explicitly picked tag must not have to win a recency race against them.
    await t.step("an explicit ▲ outranks own posts for the capped personal slots", async () => {
      await sql`delete from pref where uid = 'john_doe'`;
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', 'zz_picked', 1)`;
      const chips = await frontpage(await loginCookie("john@example.com"));
      assertStringIncludes(chips, ">#zz_picked<");
      const labels = [...chips.matchAll(/class="tag-preset">([^<]*)/g)].map((m) => m[1]);
      assertEquals(labels.indexOf("#zz_picked"), 1, `picked tag should sit right after *secret: ${labels.slice(0, 3)}`);
      await sql`delete from pref where uid = 'john_doe'`;
    });

    // A ▼ is "less of this". It has to suppress the tag on every path into the row, or the
    // chip the user just muted comes straight back through `own`.
    await t.step("a ▼ on a tag removes it from the chips it would otherwise reach", async () => {
      await sql`delete from pref where uid = 'john_doe'`;
      // john's newest root post, so `own` ranks this tag first and it clears the 12-slot cap
      // that the 25 seeded z-tags are competing for.
      await sql`insert into com (parent_cid, created_by, body, tags)
                values (null, 'john_doe', 'mute me', '{zz_muteme}')`;
      const cookie = await loginCookie("john@example.com");
      assertStringIncludes(await frontpage(cookie), ">#zz_muteme<"); // reaches the row via own
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', 'zz_muteme', -1)`;
      assertEquals((await frontpage(cookie)).includes(">#zz_muteme<"), false, "a muted tag came back as a chip");
      await sql`delete from pref where uid = 'john_doe'`;
      await sql`delete from com where tags @> '{zz_muteme}'`;
    });

    await t.step("a ▼ on a tag also keeps it out of the discovery slice", async () => {
      await sql`delete from pref where uid = 'jane_doe'`;
      await sql`insert into com (parent_cid, created_by, body, tags) values
        (null, 'SyntaxSamurai', 'mute a', '{mutedisco}'),
        (null, 'SyntaxSamurai', 'mute b', '{mutedisco}'),
        (null, 'SyntaxSamurai', 'mute c', '{mutedisco}')`;
      await refreshStats();
      await sql`insert into pref (uid, kind, val, vote) values ('jane_doe', 'tag', 'mutedisco', -1)`;
      // Fewer than 8 tags are eligible for the 8 discovery slots, so one draw shows every eligible tag.
      const chips = await frontpage(await loginCookie("jane@example.com"));
      assertEquals(chips.includes(">#mutedisco<"), false, "muted tag surfaced via discovery");
      await sql`delete from pref where uid = 'jane_doe'`;
      await sql`delete from com where tags @> '{mutedisco}'`;
      await refreshStats();
    });

    await t.step("frontpage discovery samples a rotating subset of an oversized pool", async () => {
      // The seed only has 4 tags clearing `posts_count >= 3`, which is under the 8 disco
      // slots — every load would return all 4 and the sampling would be untested. Widen the
      // pool to 20 so selection genuinely has to choose.
      for (let i = 0; i < 20; i++) {
        const tg = `pool_${String(i).padStart(2, "0")}`;
        await sql`insert into com (parent_cid, created_by, body, tags) values
          (null, 'SyntaxSamurai', ${"a " + tg}, ${[tg]}),
          (null, 'SyntaxSamurai', ${"b " + tg}, ${[tg]}),
          (null, 'SyntaxSamurai', ${"c " + tg}, ${[tg]})`;
      }
      await refreshStats();
      // jane_doe has no posts, orgs or upvotes, so every chip she sees is a discovery chip.
      const cookie = await loginCookie("jane@example.com");
      const union = new Set<string>();
      for (let i = 0; i < 6; i++) {
        const chips = [...(await frontpage(cookie)).matchAll(/class="tag-preset">([^<]*)/g)].map((m) => m[1]);
        assertEquals(chips.length, 8, `discovery slice should fill its 8 slots, got ${chips.length}`);
        assertEquals(new Set(chips).size, 8, `duplicate chips in one row: ${chips}`);
        chips.forEach((ch) => union.add(ch));
      }
      assertEquals(union.size > 8, true, `discovery never rotated past one slate: ${[...union]}`);
    });
  }),
);

//// LABEL PARSING TESTS ///////////////////////////////////////////////////////

Deno.test("parseLabels", async (t) => {
  await t.step("parses all label types", () => {
    const result = parseLabels("#pub *org @User ~example.com lorem ipsum");
    assertEquals(result.tag, ["pub"]);
    assertEquals(result.org, ["org"]);
    assertEquals(result.usr, ["User"]);
    assertEquals(result.www, ["example.com"]);
    assertEquals(result.text, "lorem ipsum");
  });

  await t.step("lowercases tags, orgs, and www but preserves usr case", () => {
    const result = parseLabels("#PUB *ORG @UserName ~EXAMPLE.COM");
    assertEquals(result.tag, ["pub"]);
    assertEquals(result.org, ["org"]);
    assertEquals(result.usr, ["UserName"]);
    assertEquals(result.www, ["example.com"]);
  });

  await t.step("handles empty input", () => {
    const result = parseLabels("");
    assertEquals(result.tag, []);
    assertEquals(result.org, []);
    assertEquals(result.usr, []);
    assertEquals(result.www, []);
    assertEquals(result.text, "");
  });

  await t.step("handles multiple of same type", () => {
    const result = parseLabels("#tag1 #tag2 *org1 *org2");
    assertEquals(result.tag, ["tag1", "tag2"]);
    assertEquals(result.org, ["org1", "org2"]);
  });
});

Deno.test("decodeLabels", async (t) => {
  await t.step("decodes URLSearchParams to search string", () => {
    const params = new URLSearchParams("tag=pub&org=org&usr=user&www=example.com&q=query");
    const result = decodeLabels(params);
    assertEquals(result, "#pub *org @user ~example.com query");
    assertEquals(
      decodeLabels(new URLSearchParams("mention=bob&replies_to=amy&reactions=1&comments=1")),
      "mention:bob replies_to:amy reactions:1 comments:1",
    );
  });

  await t.step("handles empty params", () => {
    const params = new URLSearchParams();
    const result = decodeLabels(params);
    assertEquals(result, "");
  });
});

Deno.test("formatLabels", async (t) => {
  await t.step("formats database record to display strings", () => {
    const record = { tags: ["humor", "coding"], orgs: ["secret"], usrs: ["john"] };
    const result = formatLabels(record);
    assertEquals(result, ["#humor", "#coding", "*secret", "@john"]);
  });

  await t.step("emits ~host chips for domains", () => {
    const record = { tags: ["news"], domains: ["example.com", "taylor.town"] };
    const result = formatLabels(record);
    assertEquals(result, ["#news", "~example.com", "~taylor.town"]);
  });
});

//// EXTRACT DOMAINS TESTS ////////////////////////////////////////////////////

// /c/:cid shows the first line as a title and the rest below it.
const renderPost = (body: string): string =>
  String(Comment({ cid: 1, body, created_by: "john_doe", c_flags: 0 } as Parameters<typeof Comment>[0], "", true));

// The hosts that a browser opens from the links in the html, as com.domains spells them.
const linkedHosts = (html: string): string[] =>
  [
    ...new Set(
      [...parseHTML(`<main>${html}</main>`).document.querySelectorAll("a[href]")]
        .map((a) => URL.parse(a.getAttribute("href")!)?.hostname.replace(/^www\.|\.$/g, "") ?? "")
        .filter((h) =>
          h.startsWith("[") || (h.includes(".") && h.split(".").every((l) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l)))
        ),
    ),
  ].sort();

// Each "[" once scanned the rest of the line for its "]", so 30 such replies held their page for seconds.
Deno.test("formatBody: a body of open brackets costs no more than other text", () => {
  for (const [start, part] of [["https://x.org—", "["], ["https://x.org/", "("], ["", "[a](https://x.org/(b"]]) {
    const body = start + part.repeat(4080 / part.length);
    const t = performance.now();
    for (let i = 0; i < 30; i++) formatBody(body);
    const ms = performance.now() - t;
    assertEquals(ms < 1000, true, `${part}: expected 30 bodies in under 1000 ms, received ${Math.round(ms)} ms`);
  }
});

Deno.test("extractDomains: the hosts of the links that a feed and the post's own page render", () => {
  for (
    const [input, expected] of [
      ["just some text", []],
      ["", []],
      ["see https://example.com/foo", ["example.com"]],
      ["links https://example.com and https://taylor.town/foo.png", ["example.com", "taylor.town"]],
      ["https://example.com/a and https://example.com/b", ["example.com"]],
      ["visit https://EXAMPLE.com/x", ["example.com"]],
      ["http://a.example https://b.example", ["a.example", "b.example"]],
      ["https:// not-a-url", []],
      ["See https://example.com/path. Done.", ["example.com"]],
      ["https://www.example.com/x https://x.org./a", ["example.com", "x.org"]],
      ["[a](https://x.org)", ["x.org"]],
      ["see https://x.org.", ["x.org"]],
      ["**https://x.org**", ["x.org"]],
      ["https://x.org, and", ["x.org"]],
      ["`https://x.org`", []], // code holds no link
      ["```\nhttps://x.org\n```\n\n    https://y.org", []],
      ["    https://x.org", []],
      ["\thttps://x.org\nhttps://y.org", ["y.org"]],
      [">     https://x.org", []],
      ["a ``` b\nhttps://x.org\n```", []],
      ["_https://x.org_", ["x.org"]],
      ["https://_", []],
      ["[https://x.org](https://y.org)", ["y.org"]],
      ["[https://x.org/a](https://y.org/a)", ["y.org"]],
      ["https://x.org,https://y.org", ["x.org", "y.org"]],
      ["https://x.org—dash", ["x.org"]],
      ["https://bücher.example/a https://x.org:8080/a", ["x.org", "xn--bcher-kva.example"]],
      ["http://[::1]:80/a", ["[::1]"]],
      ["https://i❤.ws", ["xn--i-7iq.ws"]],
      ["https://a.example@b.example/x", ["b.example"]],
      ["https://a.example/web/https://b.example/x?u=https://c.example", ["a.example"]],
      ["https://www.example.com/a https://example.com/b", ["example.com"]],
      ["[a](https://x.org)@nytimes.com", ["x.org"]],
      // A host that a browser reads in full must not be cut to the name it starts with.
      ["https://nytimes.com$.evil.org/a", []], // HOST_RE refuses it, as POST /p does
      ["https://nytimes.com,.evil.org", []],
      ["https://nytimes.com”.evil.org/a", ["nytimes.xn--com-9o0a.evil.org"]],
      ["https://nytimes.com,%2eevil%2eorg/a", []],
      ["https://nytimes.com]@evil.org/a", ["evil.org"]],
      ['https://nytimes.com"@evil.org/a', ["evil.org"]],
      ["https://nytimes.com>@evil.org/a", ["evil.org"]],
      ['https://nytimes.com".evil.org/a', []],
      ['see <https://x.org> and "https://y.org".', ["x.org", "y.org"]],
      ["https://user:p(w@y.org/a", ["y.org"]],
      ["[w](https://x.org/a_(b))", ["x.org"]],
      ["[w](https://x.org(a).evil.example)", []],
      ["[w](https://x.org(a)@evil.example)", ["evil.example"]],
      ["[w](https://x.org(a)<@evil.example)", ["evil.example"]],
      ["https://x.org(a(b)).evil.example", []],
      ["https://x.org,.evil.example<b", []],
      ["https://👍🏽.ws", ["xn--on8h5e.ws"]],
      ["https://🇺🇸.ws", ["xn--w77hd.ws"]],
      ["https://€.com", ["xn--lzg.com"]],
      ["https://a‑b.org", ["xn--ab-v1t.org"]],
      ["https://example。com/x", ["example.com"]],
      ["“https://x.org” (https://y.org).", ["x.org", "y.org"]],
      ["https://x.org… https://y.org:8080, and", ["x.org", "y.org"]],
    ] as [string, string[]][]
  ) {
    assertEquals(extractDomains(input).sort(), expected, input);
    for (const html of [render(input), renderPost(input)]) assertEquals(linkedHosts(html), expected, input);
  }

  const hosts = ["x.org", "www.y.org", "user:pw@x.org", "[::1]:80", "é.org", "x.org/a_(b)", "x.org?u="];
  const marks = [
    ..."`*_\"'.,;|!&$%\\—…”。>< ()[]@#/\na1",
    "](",
    "[a](",
    "```",
    "\n    ",
    ".evil.org",
    "@evil.org",
    "http://",
  ];
  const rng = seededRng(19);
  const pick = (xs: string[]) => xs[Math.floor(rng() * xs.length)] ?? "";
  let linked = 0;
  for (let n = 0; n < 500; n++) {
    const body = Array.from({ length: 4 }, () => pick(marks) + pick(marks) + "https://" + pick(hosts) + pick(marks))
      .join(pick(marks));
    const want = linkedHosts(render(body));
    if (want.length) linked++;
    assertEquals([extractDomains(body).sort(), linkedHosts(renderPost(body))], [want, want], JSON.stringify(body));
  }
  assert(linked > 300, `${linked} of 500 random bodies hold a link`);
  // A first line that opens a code block is no title, so the block stays whole.
  for (const code of ["```\na\n```", "    a"]) {
    assertStringIncludes(renderPost(code), `<pre>${code}</pre>`);
    assertEquals(renderPost(code).includes("post-title"), false, code);
  }
});

//// IMAGE URL EXTRACTION TESTS ////////////////////////////////////////////////

Deno.test("extractImageUrl", () => {
  for (
    const [input, expected] of [
      ["Check this https://i.imgur.com/abc.jpg out", "https://i.imgur.com/abc.jpg"],
      ["https://example.com/photo.jpeg", "https://example.com/photo.jpeg"],
      ["Image: https://cdn.site.com/img.png", "https://cdn.site.com/img.png"],
      ["https://i.redd.it/animation.gif", "https://i.redd.it/animation.gif"],
      ["https://images.site.com/photo.webp", "https://images.site.com/photo.webp"],
      ["https://example.com/icon.svg", "https://example.com/icon.svg"],
      ["https://example.com/photo.JPG", "https://example.com/photo.JPG"],
      ["https://example.com/photo.PNG", "https://example.com/photo.PNG"],
      ["https://cdn.site.com/img.jpg?w=800&h=600", "https://cdn.site.com/img.jpg?w=800&h=600"],
      ["Just text with https://example.com link", null],
      ["https://www.giffgaff.com/sim", null],
      ["https://x.org/a.jpg/view", null],
      ["https://x.org/a.png.html", null],
      ["See https://x.org/a.png.", "https://x.org/a.png"],
      ["No URLs here", null],
      ["First https://a.com/one.jpg then https://b.com/two.png", "https://a.com/one.jpg"],
      [
        "Test post\n\nhttps://www.reddit.com/r/hmmm/comments/abc\n\nhttps://i.redd.it/xyz123.jpg\n\nvia /u/someone",
        "https://i.redd.it/xyz123.jpg",
      ],
    ] as const
  ) { assertEquals(extractImageUrl(input), expected, input); }
});

// This same server answers i.ding.bar (the `host(c) === "i"` middleware proxies R2), so image fetches of i.ding.bar go
// straight to R2 through directImageUrl and skip that round trip. A run without R2_PUBLIC_URL fetches i.ding.bar normally.
Deno.test("directImageUrl", async (t) => {
  const prev = Deno.env.get("R2_PUBLIC_URL");
  try {
    Deno.env.set("R2_PUBLIC_URL", "https://r2-pub.example");

    await t.step("rewrites i.ding.bar to the R2 origin", () => {
      assertEquals(
        directImageUrl("https://i.ding.bar/UUvGLX1G.png"),
        "https://r2-pub.example/i/UUvGLX1G.png",
      );
    });

    await t.step("leaves external hosts alone", () => {
      assertEquals(directImageUrl("https://i.redd.it/xyz.jpg"), "https://i.redd.it/xyz.jpg");
      assertEquals(directImageUrl("https://r2-pub.example/i/a.png"), "https://r2-pub.example/i/a.png");
    });

    await t.step("does not rewrite other ding.bar hosts", () => {
      assertEquals(directImageUrl("https://ding.bar/c/92802"), "https://ding.bar/c/92802");
      assertEquals(directImageUrl("https://r2.ding.bar/i/a.png"), "https://r2.ding.bar/i/a.png");
    });

    await t.step("passes through when R2_PUBLIC_URL is unset (standalone bot run)", () => {
      Deno.env.delete("R2_PUBLIC_URL");
      assertEquals(directImageUrl("https://i.ding.bar/UUvGLX1G.png"), "https://i.ding.bar/UUvGLX1G.png");
    });
  } finally {
    if (prev) Deno.env.set("R2_PUBLIC_URL", prev);
    else Deno.env.delete("R2_PUBLIC_URL");
  }
});

//// EXTRACT LINKS TESTS ///////////////////////////////////////////////////////

Deno.test("extractLinks", () => {
  for (
    const [input, expected] of [
      ["see https://ding.bar/c/42 cool", [42]],
      ["https://ding.bar/c/1 and https://ding.bar/c/2", [1, 2]],
      ["no links here", []],
      ["https://example.com/c/42", []],
      ["see /c/42", []],
      ["https://ding.bar/c/2147483647 and https://ding.bar/c/2147483648", [2147483647]], // com.links is int[]
    ] as [string, number[]][]
  ) { assertEquals(extractLinks(input), expected, input); }
});

//// FORMAT BODY TESTS ////////////////////////////////////////////////////////

// Render formatBody output inside a real JSX element so Hono's text-escaping
// applies, matching what users actually see.
// deno-lint-ignore no-explicit-any
const render = (body: string): string => String((jsx as any)("div", {}, formatBody(body)));

Deno.test("formatBody", async (t) => {
  await t.step("a body of only > marks renders, and its quotes stop nesting at 9", () => {
    assertEquals(render(">".repeat(4096)).match(/<blockquote>/g)?.length, 9);
    assertEquals(render("> a\n>> b").match(/<blockquote>/g)?.length, 2);
  });

  await t.step("preserves symbols around italic, bold, code", () => {
    const out = render("_foo_ and **bar** and `baz`");
    assertEquals(out.includes("<em>_foo_</em>"), true);
    assertEquals(out.includes("<strong>**bar**</strong>"), true);
    assertEquals(out.includes("<code>`baz`</code>"), true);
  });

  await t.step("renders link with brackets and parens kept", () => {
    const out = render("see [site](https://example.com) now");
    assertEquals(out.includes(`href="https://example.com"`), true);
    assertEquals(out.includes(`<span class="md-syntax">[</span>`), true);
    assertEquals(out.includes(`<span class="md-syntax">](https://example.com)</span>`), true);
    assertEquals(out.includes(">site<"), true);
  });

  await t.step("fenced code becomes <pre> with fences kept", () => {
    const out = render("text\n```\ncode here\n```\nafter");
    assertEquals(out.includes("<pre>```\ncode here\n```</pre>"), true);
  });

  await t.step("indented code becomes <pre>", () => {
    const out = render("para\n\n    indent1\n    indent2\n\nafter");
    assertEquals(out.includes("<pre>    indent1\n    indent2</pre>"), true);
  });

  await t.step("heading preserves # symbols", () => {
    const out = render("# title");
    assertEquals(out.includes("<h3>"), true);
    assertEquals(out.includes("# title"), true);
  });

  await t.step("blockquote wraps content in <blockquote>", () => {
    const out = render("> quoted line");
    assertEquals(out.includes("<blockquote>"), true);
    assertEquals(out.includes("quoted line"), true);
  });

  await t.step("blockquote recurses: list inside quote", () => {
    const out = render("> - item");
    assertEquals(/<blockquote>\s*<ul class="body-list">/.test(out), true);
    assertEquals(out.includes("<li>- item</li>"), true);
  });

  await t.step("blockquote recurses: nested quote", () => {
    const out = render("> > nested");
    assertEquals(/<blockquote>\s*<blockquote>/.test(out), true);
    assertEquals(out.includes("nested"), true);
  });

  await t.step("nested inline emphasis keeps both sets of symbols", () => {
    const out = render("**_both_**");
    assertEquals(out.includes("<strong>**<em>_both_</em>**</strong>"), true);
  });

  await t.step("bare URL becomes clickable link", () => {
    const out = render("see https://example.com now");
    assertEquals(out.includes(`href="https://example.com"`), true);
    assertEquals(out.includes(">https://example.com</a>"), true);
  });

  await t.step("bare URL trailing punctuation trimmed", () => {
    const out = render("visit https://example.com.");
    assertEquals(out.includes(`href="https://example.com"`), true);
    assertEquals(out.includes("https://example.com.</a>"), false);
  });

  await t.step("bare URL ends where markup or prose starts, but never inside a host that a browser reads on", () => {
    for (
      const [body, want] of [
        ['say "https://x.org".', ["https://x.org"]],
        ['<a href="https://x.org/a">b</a>', ["https://x.org/a"]],
        ["<https://x.org/a>", ["https://x.org/a"]],
        ["_https://x.org_ *https://y.org/a*", ["https://x.org", "https://y.org/a"]],
        ["https://x.org—dash https://y.org's", ["https://x.org", "https://y.org"]],
        ["https://x.org&#x2f;a", ["https://x.org"]],
        ["https://x.org/a,https://y.org/b", ["https://x.org/a", "https://y.org/b"]],
        ["https://x.org](https://y.org)", ["https://x.org", "https://y.org"]],
        ["https://x.org/a[1]. http://[::1]:80", ["https://x.org/a[1]", "http://[::1]:80"]],
        ["https://x.org/?a[]=1&b=c,d", ["https://x.org/?a[]=1&b=c,d"]],
        ["https://x.org,.evil.org", ["https://x.org,.evil.org"]],
        ["https://x.org—a.evil.org", ["https://x.org—a.evil.org"]],
        ["https://x.org(a@evil.org", ["https://x.org(a@evil.org"]],
      ] as [string, string[]][]
    ) {
      const { document } = parseHTML(`<main>${render(body)}</main>`);
      assertEquals([...document.querySelectorAll("a")].map((a) => a.getAttribute("href")), want, body);
      assertEquals(document.querySelector("main")!.textContent, body);
    }
  });

  await t.step("bare URL with balanced parens keeps closing paren", () => {
    const out = render("see https://en.wikipedia.org/wiki/Foo_(bar) now");
    assertEquals(out.includes(`href="https://en.wikipedia.org/wiki/Foo_(bar)"`), true);
  });

  await t.step("markdown link keeps balanced parens, and any other link renders as before", () => {
    const wiki = "https://en.wikipedia.org/wiki/Mercury_(planet)";
    const link = (url: string) =>
      `<a href="${url}"><span class="md-syntax">[</span>w<span class="md-syntax">](${url})</span></a>`;
    for (
      const [body, want] of [
        [`[w](${wiki}).`, `${link(wiki)}.`],
        [`([w](${wiki}))`, `(${link(wiki)})`],
        ["[w](https://x.org/a) (b)", `${link("https://x.org/a")} (b)`],
        ["[w](https://x.org/a(b)", link("https://x.org/a(b")],
        ["[w](https://x.org/a(b(c)))", link("https://x.org/a(b(c))")],
        ["[w](https://x.org/a(b(c(d))))", `${link("https://x.org/a(b(c(d")})))`],
      ]
    ) { assertEquals(render(body), `<div><p>${want}</p></div>`, body); }
  });

  await t.step("bare URL wrapped in parens keeps parens outside link", () => {
    const out = render("(see https://example.com)");
    assertEquals(out.includes(`href="https://example.com"`), true);
    assertEquals(out.includes("https://example.com)</a>"), false);
  });

  await t.step("list renders <ul class=body-list> with items", () => {
    const out = render("- one\n- two");
    assertEquals(out.includes(`class="body-list"`), true);
    assertEquals(out.includes("<li>- one</li>"), true);
    assertEquals(out.includes("<li>- two</li>"), true);
  });

  await t.step("escapes HTML injection in body", () => {
    const out = render("<script>alert(1)</script>");
    assertEquals(out.includes("<script>"), false);
    assertEquals(out.includes("&lt;script&gt;"), true);
  });

  await t.step("unmatched markers render literally", () => {
    const out = render("**bold without close and _italic without close");
    assertEquals(out.includes("<strong>"), false);
    assertEquals(out.includes("<em>"), false);
  });

  await t.step("non-http link schemes not linkified", () => {
    const out = render("[x](javascript:alert(1))");
    assertEquals(out.includes(`href="javascript:`), false);
  });
});

//// CLIENT JS TESTS //////////////////////////////////////////////////////////

Deno.test("client.js: a draft is saved without its unfinished uploads, and is gone once published or cleared", async () => {
  const js = await Deno.readTextFile(new URL("./public/client.js", import.meta.url));
  const store = new Map<string, string>();
  const sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  const load = (prefill = "") => {
    const { document, Event: DomEvent } = parseHTML(
      `<form class="upload-form" action="/c"><textarea name="body"></textarea><input type="file" data-upload></form>`,
    );
    // deno-lint-ignore no-explicit-any
    const [form, ta, file] = ["form", "textarea", "input"].map((s) => document.querySelector(s) as any);
    // linkedom has no form owner and no text selection.
    Object.defineProperty(ta, "form", { value: form });
    ta.setSelectionRange = ta.focus = () => {};
    // linkedom has no defaultValue either: the text that the server put in the textarea.
    ta.value = ta.defaultValue = prefill;
    const win = new EventTarget();
    // Each upload stays unfinished, as when the navigation aborts it.
    new Function("document", "sessionStorage", "globalThis", "Event", "fetch", js)(
      document,
      sessionStorage,
      win,
      DomEvent, // linkedom refuses Deno's own Event
      () => new Promise(() => {}),
    );
    const leave = () => (win.dispatchEvent(new Event("pagehide")), [...store.values()].map((v) => JSON.parse(v).draft));
    const publish = () => form.dispatchEvent(new DomEvent("submit"));
    return { ta, file, leave, publish, document, DomEvent };
  };

  const page = load();
  page.ta.value = "hello";
  assertEquals(page.leave(), ["hello"]);
  // Back: the browser shows the same page again, and its script does not rerun.
  page.ta.value = "";
  assertEquals(page.leave(), []);
  page.ta.value = "hello";
  page.leave();
  page.publish();
  assertEquals(page.leave(), []);
  // The server refused the post, and the user came Back and edited it.
  page.ta.dispatchEvent(new page.DomEvent("input"));
  assertEquals(page.leave(), ["hello"]);
  page.publish();
  assertEquals(page.leave(), []);

  const next = load();
  assertEquals(next.ta.value, "");
  // The previews under the textarea are the images that the post will show.
  assert(js.includes(BARE_URL.source), "expected client.js to hold a copy of BARE_URL in bots.ts");
  for (
    const body of [
      'https://x.org/a.png". https://x.org/b_(1).png) <https://x.org/c.png>',
      "https://x.org/a.png,https://x.org/b.jpg—and *https://x.org/c.gif*",
      "https://x.org/a.png[1] https://x.org/a.png?b[]",
      "https://x.org.a.png",
    ]
  ) {
    next.ta.value = body;
    next.ta.dispatchEvent(new next.DomEvent("input", { bubbles: true }));
    assertEquals(
      [...next.document.querySelectorAll(".body-image img")].map((i) => i.getAttribute("src")),
      [...parseHTML(`<main>${render(body)}</main>`).document.querySelectorAll("img")].map((i) => i.getAttribute("src")),
      body,
    );
  }
  next.ta.value = "look";
  next.file.files = [new File(["x"], "clip.mp4", { type: "video/mp4" })];
  next.file.onchange();
  assertStringIncludes(next.ta.value, "look\nhttps://i.ding.bar/");
  assertEquals(next.leave(), ["look"]);
  assertEquals(load().ta.value, "look");

  // A tag chip reloads a prefilled page, and the edit comes back. A page with another prefill keeps its own text.
  const prefilled = load("Title\nhttps://x.org");
  assertEquals(prefilled.ta.value, "Title\nhttps://x.org");
  prefilled.ta.value += "\nmy words";
  prefilled.leave();
  const chip = load("Title\nhttps://x.org");
  assertEquals(chip.ta.value, "Title\nhttps://x.org\nmy words");
  chip.leave();
  assertEquals(load("Other").ta.value, "Other");
  assertEquals(load().ta.value, "");
});

Deno.test("client.js: a refused unread poll is reported in the console, and Chromium on Android does not poll", async () => {
  const js = await Deno.readTextFile(new URL("./public/client.js", import.meta.url));
  const Notification = { permission: "default" };
  const warned: string[] = [];
  const load = (userAgent: string) => {
    const { document } = parseHTML(`<html><body data-unread="0"></body></html>`);
    const polls: (() => void)[] = [];
    new Function("document", "globalThis", "Notification", "fetch", "setInterval", "console", "navigator", js)(
      document,
      { Notification },
      Notification,
      () => Promise.resolve(new Response("", { status: 401 })),
      (f: () => void) => polls.push(f),
      { warn: (...args: unknown[]) => warned.push(args.join(" ")) },
      { userAgent },
    );
    return { polls, buttons: document.querySelectorAll("button.notify-enable").length };
  };
  const { polls, buttons } = load("Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0");
  assertEquals([polls.length, buttons], [1, 1]);
  polls[0]();
  await new Promise((r) => setTimeout(r));
  assertEquals(warned, ["unread poll failed: Error: /n/unread answered HTTP 401"]);
  const android = load(
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
  );
  assertEquals([android.polls.length, android.buttons], [0, 0]);
});

//// DHT ////////////////////////////////////////////////////////////////////////

// Committed ALICE identity + golden vectors. Ed25519 is deterministic, so these are
// frozen: server, CLI, and node MUST hash/sign byte-identically or dedup breaks.
const ALICE = {
  jwk: {
    kty: "OKP",
    crv: "Ed25519",
    d: "cbihUYW3AuCfyH0P7-sWjvsiWnspAKhLFtPxvrJtEtY",
    x: "Uaodxp4LE7S2G3jiPqqkJYgP9yRBH1u5ZSQLbv0ir4g",
    key_ops: ["sign"],
    ext: true,
  } as JsonWebKey,
  pub: "51aa1dc69e0b13b4b61b78e23eaaa425880ff724411f5bb965240b6efd22af88",
  id: "0dd317d1fef8965ff8e820e71c2f5f643795b6057ef05e2c5b8c2066f63d8022",
};
const GOLDEN_TS = 1782000000;
const GOLDEN_K = "919d0441e507957cc8934a22b6d0cabbc8704b3858d29a9b1a82150ac338fbac";
const GOLDEN_SIG =
  "d3cf25ac12ba2607ecf082273bf616218698bf2497ee9c9e3fe7972ab67a82c57e2d65ebdbbd7ee2f0122b718164740a81a0b2a87bb3eec5d56056a53201fb02";
const GOLDEN_CANON = '["msg","51aa1dc69e0b13b4b61b78e23eaaa425880ff724411f5bb965240b6efd22af88",1782000000,' +
  '{"body":"hello world https://nba.com","orgs":[],"tags":["lol","nba"],"usrs":[]}]';
// tags in mixed case/order/dupes — buildMsg must lowercase, dedupe, sort to ["lol","nba"]
const goldenPayload = () => buildMsg({ tags: ["Nba", "lol", "LOL"], body: "hello world https://nba.com" });

// The trust root configured in test_env.ts (DING_ORG_PK/SK).
const ORG = {
  jwk: JSON.parse(Deno.env.get("DING_ORG_SK")!) as JsonWebKey,
  pub: Deno.env.get("DING_ORG_PK")!,
};

const mkKey = async () => {
  const kp = await genKey();
  const pub = await pubHexOf(kp);
  return { kp, priv: kp.privateKey, pub, id: await idOf(pub) };
};

// Reset rate budgets per call so many same-IP test posts don't trip the limiter
// (the dedicated rate-limit step exercises the per-pubkey drop explicitly).
const postDb = (rows: Row[]) => {
  dbIngestRate.ip.clear();
  dbIngestRate.key.clear();
  return app.request("http://db.ding.bar/", {
    method: "POST",
    headers: { "content-type": "application/x-ndjson" },
    body: rows.map((r) => JSON.stringify(r)).join("\n"),
  });
};

// Prove an identity to the drain: sign a fresh single-use challenge nonce.
const authAs = async (kp: CryptoKeyPair, pub: string) => {
  const { nonce } = await (await app.request("http://db.ding.bar/challenge")).json();
  const sig = hex(
    new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, new TextEncoder().encode(nonce))),
  );
  return { Authorization: `Ding ${pub} ${nonce} ${sig}` };
};

Deno.test("node.tsx names NODE_KEY and the part that is wrong, and never prints the value", async () => {
  const { pub } = await mkKey();
  await Promise.all(
    [
      ['\'{"jwk":{"d":"hush"}}', "text that is not JSON"],
      ["null", "JSON that is no object"],
      [`{"jwk":{"d":"hush"}}`, "a pubkey that is not 64 lowercase hex digits"],
      [`{"pubkey":"${pub}"}`, "a jwk that is not an object"],
      [`{"pubkey":"${pub}","jwk":{"d":"hush"}}`, "a jwk that is not an Ed25519 private key"],
    ].map(async ([NODE_KEY, why]) => {
      const { code, stderr } = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", "--cached-only", "node.tsx"],
        env: { NODE_KEY, BOOTSTRAP: "http://127.0.0.1:1" },
        stdout: "null",
        stderr: "piped",
        signal: AbortSignal.timeout(20_000),
      }).output();
      const err = new TextDecoder().decode(stderr);
      assertEquals(code, 1, err);
      assertStringIncludes(err, "node: expected NODE_KEY to be");
      assertStringIncludes(err, `received ${why}`);
      assertEquals([err.includes("hush"), err.includes(pub)], [false, false]);
    }),
  );
});

Deno.test("dht golden vectors (canon/hash/sig frozen across server+CLI+node)", async () => {
  assertEquals(await idOf(ALICE.pub), ALICE.id);
  assertEquals(canon(["msg", ALICE.pub, GOLDEN_TS, goldenPayload()]), GOLDEN_CANON);
  const row = await signRow("msg", GOLDEN_TS, goldenPayload(), await importPriv(ALICE.jwk), ALICE.pub);
  assertEquals(row.k, GOLDEN_K);
  assertEquals(row.sig, GOLDEN_SIG);
  await verifyRow(row); // throws if invalid
});

Deno.test("dht canon rejects floats and unsafe ints (strict interfaces)", () => {
  assertThrows(() => canon({ x: 1.5 }), Error, "floats forbidden");
  assertThrows(() => canon({ x: Number.MAX_SAFE_INTEGER + 1 }), Error, "unsafe integer");
});

Deno.test("WS shared-listener matchesQ mirrors the q-filter containment semantics", () => {
  const row = { kind: "msg" as const, tags: ["lol", "nba"], orgs: [], usrs: [] };
  const q = (kind: string, tags: string[] = []) => ({ kind, tags, orgs: [] as string[], usrs: [] as string[] });
  assertEquals(matchesQ(row, []), true); // no filter → fan out to all
  assertEquals(matchesQ(row, [q("msg", ["lol"])]), true); // tag subset matches
  assertEquals(matchesQ(row, [q("msg", ["lol", "nba"])]), true); // exact tag set
  assertEquals(matchesQ(row, [q("msg", ["xyz"])]), false); // tag not present
  assertEquals(matchesQ(row, [q("usr")]), false); // kind mismatch
  assertEquals(matchesQ(row, [q("peer"), q("msg", ["nba"])]), true); // any-of
});

Deno.test(
  "dht ingest + projection + adversarial",
  pgtest((sql) => async (t) => {
    await sql`insert into usr (name, email, bio, invited_by, pubkey)
      values ('alice', 'alice@x.com', 'hi, i am alice', 'john_doe', ${ALICE.pub})`;
    await sql`insert into usr (name, email, password, bio, invited_by)
      values ('carol', 'carol@x.com', 'hashed:carolpass', 'hi, i am carol', 'john_doe')`;
    const priv = await importPriv(ALICE.jwk);
    const golden = await signRow("msg", GOLDEN_TS, goldenPayload(), priv, ALICE.pub);
    await t.step("POST /db ingests a signed msg and projects into com", async () => {
      const res = await postDb([golden]);
      assertEquals(res.status, 200);
      assertEquals(await res.json(), { ok: 1, bad: 0, errors: [] });
      const [d] = await sql`select kind, pubkey from dht where k = ${GOLDEN_K}`;
      assertEquals(d.kind, "msg");
      const [com] = await sql`select created_by, author_id, hash, body, tags from com where hash = ${GOLDEN_K}`;
      assertEquals(com.created_by, "alice"); // pubkey -> local name
      assertEquals(com.author_id, ALICE.id);
      assertEquals(com.tags, ["lol", "nba"]);
    });

    await t.step("GET /c?tag=lol renders the projected post for an anonymous viewer", async () => {
      const res = await app.request("http://api.ding.bar/c?tag=lol");
      const items = await res.json();
      assertEquals(items[0].comments, 0); // a number, as on a child row
      assertEquals(items[0].body, "hello world https://nba.com");
      assertEquals(items[0].created_by, "alice");
      assertEquals(items[0].author_id, ALICE.id);
    });

    await t.step("an anonymous viewer sees no delete link on a post with no local author", async () => {
      const { priv, pub } = await mkKey(); // no usr row, so the projected com row has created_by null
      const row = await signRow("msg", nowSec(), buildMsg({ tags: ["nolocal"], body: "from afar" }), priv, pub);
      assertEquals((await (await postDb([row])).json()).ok, 1);
      const [{ cid, created_by }] = await sql`select cid, created_by from com where hash = ${row.k}`;
      assertEquals(created_by, null);
      const html = await (await app.request(`/c/${cid}`)).text();
      assertStringIncludes(html, "from afar");
      assertEquals(html.includes(`/c/${cid}/delete`), false);
    });

    await t.step("one key's ▲ counts once per post, whatever its ts", async () => {
      const { priv, pub } = await mkKey();
      const ts = nowSec();
      const up = (ts: number) => signRow("msg", ts, buildMsg({ parent: GOLDEN_K, body: "▲" }), priv, pub);
      const { ok, bad, errors } = await (await postDb([await up(ts - 1), await up(ts)])).json();
      assertEquals([ok, bad], [1, 1]);
      assertStringIncludes(errors[0], "com_reaction_once_key");
      const [{ ups }] = await sql`select c_reactions->'▲' as ups from com where hash = ${GOLDEN_K}`;
      assertEquals(ups, "1");
    });

    await t.step("GET /db refuses a malformed ?t= instead of draining everything", async () => {
      for (const t of ["2026-11-18", "", "20261399000000", "20260230000000", "00000101000000"]) {
        const res = await app.request(`http://db.ding.bar/?q=$msg&t=${encodeURIComponent(t)}`);
        assertEquals([t, res.status], [t, 400]);
        assertStringIncludes(await res.text(), "YYYYMMDDhhmmss");
      }
      for (const after of ["abc", "-1", "99999999999999999999"]) {
        const res = await app.request(`http://db.ding.bar/?q=$msg&after=${after}`);
        assertEquals([after, res.status], [after, 400]);
        assertStringIncludes(await res.text(), "seq cursor");
      }
    });

    await t.step("GET /db refuses a ~domain in ?q= instead of draining the whole kind", async () => {
      const res = await app.request("http://db.ding.bar/?q=$msg%20~example.com");
      assertEquals(res.status, 400);
      assertStringIncludes(await res.text(), "~domain");
    });

    await t.step("GET /db drains the row verbatim as NDJSON", async () => {
      const res = await app.request("http://db.ding.bar/?q=" + encodeURIComponent("$msg #lol"));
      const lines = (await res.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      assertEquals(lines.length, 1);
      assertEquals(lines[0].k, GOLDEN_K);
      assertEquals(lines[0].sig, GOLDEN_SIG);
      assertEquals(lines[0].body, "hello world https://nba.com");
    });

    await t.step("replay is a no-op (dedup by content hash; counts not doubled)", async () => {
      assertEquals((await (await postDb([golden])).json()).ok, 1);
      const [{ count }] = await sql`select count(*)::int as count from com where hash = ${GOLDEN_K}`;
      assertEquals(count, 1);
    });

    await t.step("forged signature is dropped", async () => {
      const forged = { ...golden, sig: golden.sig.slice(0, -2) + "00" } as Row;
      const body = await (await postDb([forged])).json();
      assertEquals(body.ok, 0);
      assertStringIncludes(body.errors[0], "bad signature");
    });

    await t.step("tampered body (content-hash mismatch) is dropped", async () => {
      const tampered = { ...golden, body: "tampered" } as Row;
      const body = await (await postDb([tampered])).json();
      assertEquals(body.ok, 0);
      assertStringIncludes(body.errors[0], "content-hash mismatch");
    });

    await t.step("far-future ts is dropped on skew (no com row created)", async () => {
      const future = await signRow(
        "msg",
        nowSec() + 99 * 365 * 86400,
        buildMsg({ tags: ["future"], body: "from the year 9999" }),
        priv,
        ALICE.pub,
      );
      const body = await (await postDb([future])).json();
      assertEquals(body.ok, 0);
      assertStringIncludes(body.errors[0], "future");
      const [{ count }] = await sql`select count(*)::int as count from com where body = 'from the year 9999'`;
      assertEquals(count, 0);
    });

    await t.step("custodial web post signs into the dht log (com.hash + dht row), with CRLF as LF", async () => {
      const res = await app.request("/c", {
        method: "POST",
        body: "tags=%23cust&body=" + "x%0D%0A".repeat(2047) + "xy", // 4096 characters with LF, 6143 with CRLF
        headers: { ...basic("carol@x.com", "carolpass"), "content-type": "application/x-www-form-urlencoded" },
      });
      assertEquals(res.status, 302);
      const cid = cidFromLocation(res.headers.get("location")!);
      const [com] = await sql`select hash, author_id, created_by, body from com where cid = ${cid}`;
      assertExists(com.hash);
      assertEquals(com.created_by, "carol");
      const [d] = await sql`select val->>'body' as body from dht where k = ${com.hash}`;
      const lf = "x\n".repeat(2047) + "xy";
      assertEquals([com.body, d.body], [lf, lf]);
    });

    await t.step("a #tag holds 100 characters, and a longer one is a 400 on a public and a private post", async () => {
      const send = (tags: string) =>
        app.request("/c", {
          method: "POST",
          body: fd({ body: "long tag", tags }),
          headers: basic("carol@x.com", "carolpass"),
        });
      const long = "#" + hex(crypto.getRandomValues(new Uint8Array(8000))); // random, because Postgres compresses repeats
      for (const tags of [long, `${long} @jane_doe`, "#" + "x".repeat(101)]) {
        const res = await send(tags);
        assertEquals(res.status, 400);
        assertStringIncludes(await res.text(), "at most 100 characters");
      }
      assertEquals((await send("#" + "😀".repeat(100))).status, 302); // code points, not UTF-16 units
      assertEquals((await send("#twice #TWICE #once")).status, 302);
      const [twice] = await sql`select tags from com where 'twice' = any(tags)`;
      assertEquals(twice.tags, ["twice", "once"]);
      const many = await send(Array.from({ length: 101 }, (_, i) => `#t${i}`).join(" "));
      assertEquals(many.status, 400);
      assertStringIncludes(await many.text(), "at most 100 #tags, *orgs and @users. received: 101");
    });

    await t.step("a web post that db.sql refuses answers 400 with the reason, not a 500", async () => {
      const [{ cid }] = await sql`select cid from com where body = 'long tag'`;
      const url = `https://${hex(crypto.getRandomValues(new Uint8Array(2000)))}.example`;
      const cases: [string, Record<string, string>][] = [
        [`/c/${cid}`, { body: url }], // signed, through ingestMsg
        ["/c", { body: url, tags: "@jane_doe" }], // private, straight into com
      ];
      for (const [path, form] of cases) {
        const res = await app.request(path, {
          method: "POST",
          body: fd(form),
          headers: basic("carol@x.com", "carolpass"),
        });
        assertEquals(res.status, 400);
        const text = await res.text();
        assertStringIncludes(text, "index row");
        assertStringIncludes(text, "fix: ");
      }
    });

    await t.step(
      "a reply whose parent goes away before the insert is a 404, and a peer's retry stores it",
      async () => {
        postRate.clear();
        const gone = async <T>(hash: string | null, send: (cid: number) => T | Promise<T>) => {
          const [p] = await sql`insert into com (parent_cid, created_by, body, hash)
          values (301, 'jane_doe', '👍', ${hash}) returning cid`;
          // An un-react deletes the parent between its read and the insert of the reply.
          setSql(
            new Proxy(sql, {
              get: (target, key) =>
                key === "begin"
                  ? async (f: (tx: pg.TransactionSql) => Promise<unknown>) => {
                    await sql`delete from com where cid = ${p.cid}`;
                    return await target.begin(f);
                  }
                  : Reflect.get(target, key),
            }),
          );
          try {
            return { cid: p.cid, res: await send(p.cid) };
          } finally {
            setSql(sql);
          }
        };
        for (const hash of [null, "ab".repeat(32)]) {
          const { cid, res } = await gone(hash, (cid) =>
            app.request(`/c/${cid}`, {
              method: "POST",
              body: fd({ body: "too late" }),
              headers: basic("carol@x.com", "carolpass"),
            }));
          assertEquals([hash, res.status], [hash, 404]);
          assertStringIncludes(await res.text(), "Parent post not found.");
          assertEquals((await sql`select 1 from com where cid = ${cid} or body = 'too late'`).length, 0);
        }
        const orphan = (parent: string, body: string) =>
          signRow("msg", nowSec(), buildMsg({ parent, tags: ["x"], body }), priv, ALICE.pub);
        const stored = (row: Row) =>
          sql`select c.parent_cid from dht d join com c on c.hash = d.k where d.k = ${row.k}`.then((r) => [...r]);

        const pushed = await orphan("cd".repeat(32), "pushed late");
        assertEquals((await gone("cd".repeat(32), () => postDb([pushed]))).res.status, 500);
        assertEquals(await stored(pushed), []);
        assertEquals(await (await postDb([pushed])).json(), { ok: 1, bad: 0, errors: [] });
        assertEquals(await stored(pushed), [{ parent_cid: null }]);

        const pulled = await orphan("ef".repeat(32), "pulled late");
        const pull = () =>
          replicate(
            "http://boot.example",
            ["$msg"],
            "5",
            () => Promise.resolve(new Response(JSON.stringify(pulled), { headers: { "x-ding-cursor": "77" } })),
          );
        // The throw keeps the caller's cursor at 5.
        await gone("ef".repeat(32), () => assertRejects(pull, pg.PostgresError, "com_parent_cid_fkey"));
        assertEquals(await stored(pulled), []);
        assertEquals(await pull(), "77");
        assertEquals(await stored(pulled), [{ parent_cid: null }]);
      },
    );

    await t.step("private @user DM stays OFF the public log (unsigned com, no dht row)", async () => {
      const f = fd({
        body: "a private note for john",
        tags: "@john_doe", // DM recipient => private
      });
      const res = await app.request("/c", {
        method: "POST",
        body: f,
        headers: basic("carol@x.com", "carolpass"),
      });
      assertEquals(res.status, 302);
      const cid = cidFromLocation(res.headers.get("location")!);
      const [com] = await sql`select hash, usrs from com where cid = ${cid}`;
      assertEquals(com.usrs, ["john_doe"]);
      assertEquals(com.hash, null); // never signed
      const [{ count }] =
        await sql`select count(*)::int as count from dht where val->>'body' = 'a private note for john'`;
      assertEquals(count, 0); // body never entered the log
    });

    await t.step("/db ingest refuses a *org msg whose org is a name, not an id", async () => {
      const org = await signRow(
        "msg",
        nowSec(),
        { tags: [], orgs: ["secret"], usrs: [], body: "an org post trying to sneak in" },
        priv,
        ALICE.pub,
      );
      const body = await (await postDb([org])).json();
      assertEquals(body.ok, 0);
      assertStringIncludes(body.errors[0], "64-hex ids");
      const [{ count }] = await sql`select count(*)::int as count from dht where k = ${org.k}`;
      assertEquals(count, 0);
    });

    await t.step("3 distinct flaggers suppress a post; one flagger ×3 does not", async () => {
      const flag = async (f: { priv: CryptoKey; pub: string }, dt = 0) =>
        postDb([await signRow("flag", nowSec() + dt, { target: GOLDEN_K }, f.priv, f.pub)]);
      const [a, b, cc] = await Promise.all([mkKey(), mkKey(), mkKey()]);

      // one flagger flags 3× (distinct rows by ts) → still ONE distinct flagger
      await flag(a, 0), await flag(a, 1), await flag(a, 2);
      assertEquals((await sql`select c_flags from com where hash = ${GOLDEN_K}`)[0].c_flags, 1);

      // two more distinct flaggers → 3 total → suppressed
      await flag(b), await flag(cc);
      assertEquals((await sql`select c_flags from com where hash = ${GOLDEN_K}`)[0].c_flags, 3);
    });

    await t.step("only a valid, unexpired trust-root mark renders a ✓", async () => {
      const orgPriv = await importPriv(ORG.jwk);
      const now = nowSec();
      const checked = async () => (await (await app.request("http://api.ding.bar/c?tag=lol")).json())[0].checked;
      const orgMark = async (exp: number) =>
        postDb([await signRow("mark", now, buildMark(ALICE.id, "email", exp), orgPriv, ORG.pub)]);

      assertEquals(await checked(), false); // no mark yet
      // a mark from a NON-root key is ignored
      const stranger = await mkKey();
      await postDb([await signRow("mark", now, buildMark(ALICE.id, "email", now + YEAR), stranger.priv, stranger.pub)]);
      assertEquals(await checked(), false);
      // an EXPIRED trust-root mark is ignored
      await orgMark(now - 1);
      assertEquals(await checked(), false);
      // a valid, unexpired trust-root mark → ✓
      await orgMark(now + 100 * YEAR);
      assertEquals(await checked(), true);
    });

    await t.step("a verified handle renders a gray ✓ BEFORE the @name in HTML", async () => {
      verified.names = new Set(["jane_doe"]); // inject the cache; fresh `at` so the middleware skips re-query
      verified.at = Date.now();
      const html = await (await app.request("http://ding.bar/u/jane_doe")).text();
      const ci = html.indexOf('class="check"'), hi = html.indexOf("@jane_doe");
      assertEquals(ci !== -1 && ci < hi, true); // present AND before the handle
      const nav = await (await app.request("/forgot", { headers: { cookie: await loginCookie("jane@example.com") } }))
        .text();
      assertStringIncludes(nav, '<span class="check" title="verified">✓</span>@jane_doe</a>');
      verified.names = new Set(); // unverified → no ✓
      verified.at = Date.now();
      assertEquals((await (await app.request("http://ding.bar/u/jane_doe")).text()).includes('class="check"'), false);
      verified.at = 0; // restore normal refresh for later steps
    });

    await t.step("a flag that arrives before its target msg still suppresses (out-of-order)", async () => {
      const author = await mkKey();
      const post = await signRow(
        "msg",
        nowSec(),
        buildMsg({ tags: ["ooo"], body: "early-flagged" }),
        author.priv,
        author.pub,
      );
      // 3 distinct flags land FIRST, before the post is ingested
      for (let i = 0; i < 3; i++) {
        const f = await mkKey();
        await postDb([await signRow("flag", nowSec() + i, { target: post.k }, f.priv, f.pub)]);
      }
      assertEquals((await sql`select count(*)::int as n from com where hash = ${post.k}`)[0].n, 0); // not projected yet
      await postDb([post]); // now the msg arrives
      const [com] = await sql`select c_flags from com where hash = ${post.k}`;
      assertEquals(com.c_flags, 3); // backfilled from the pre-existing flags
    });

    await t.step("a signed row that db.sql or its shape refuses drops alone, and the batch goes on", async () => {
      const { priv, pub } = await mkKey();
      const msg = (p: Record<string, unknown>) => signRow("msg", nowSec(), p, priv, pub);
      const long = hex(crypto.getRandomValues(new Uint8Array(8000))); // random, because Postgres compresses a repeated character
      const bad: [Record<string, unknown>, string, ("org" | "usr" | "flag" | "peer")?][] = [
        [buildMsg({ body: "no tags" }), "com_tags_pub_check"],
        [buildMsg({ tags: ["bad"], body: "x".repeat(4097) }), "at most 4096 characters, received 4097"],
        [buildMsg({ tags: ["bad"], body: "nul \0 byte" }), 'lone surrogate in "body"'],
        [buildMsg({ tags: ["bad"], body: "half a pair \ud800" }), 'lone surrogate in "body"'],
        [buildMsg({ parent: "\0", body: "nul parent" }), 'lone surrogate in "parent"'],
        // Between two depths the hash still fits the stack and the next check overflowed it: a 500 on every retry.
        ...[101, 2900].map((n): [Record<string, unknown>, string] => [
          { tags: ["bad"], body: "deep", x: JSON.parse("[".repeat(n) + "]".repeat(n)) },
          "nested at most 100 deep",
        ]),
        [{ ...buildMsg({ tags: ["bad"], body: "x" }), x: "a".repeat(65_536) }, "a signed row of at most 65536 bytes"],
        [{ members: "not a list" }, "expected members to be an array of strings", "org"],
        [{ tags: "bad", body: "tags is a string" }, "expected tags to be an array of strings"],
        [{ tags: ["bad"], body: 7 }, "expected body to be a string"],
        [{ name: "bad", bio: "", links: 7 }, "expected links to be an array of strings", "usr"],
        [buildMsg({ tags: [long], body: "a tag too long to index" }), "index row"],
        [
          buildMsg({ tags: Array.from({ length: 101 }, (_, i) => `t${i}`), body: "x" }),
          "at most 100 labels, received 101",
        ],
        [{ target: long }, "index row", "flag"],
        // discoverPeers throws on a peer row without both arrays, which stopped gossip on every replica.
        [{}, "expected a peer row with string arrays ips and serves", "peer"],
        [{ ips: [1], serves: [] }, "expected a peer row with string arrays ips and serves", "peer"],
        [{ ips: [], serves: "$msg" }, "expected a peer row with string arrays ips and serves", "peer"],
        [{ ips: ["é".repeat(1000)], serves: [] }, "expected a peer row of at most 2048 bytes", "peer"],
      ];
      for (const [i, [payload, why, kind]] of bad.entries()) {
        const good = await msg(
          buildMsg({ tags: ["good"], body: `good after bad ${i}, https://ding.bar/c/3000000000` }),
        );
        const row = await signRow(kind ?? "msg", nowSec(), payload, priv, pub);
        const res = await postDb([row, good]);
        assertEquals([why, res.status], [why, 200]);
        const { ok, bad, errors } = await res.json();
        assertEquals([why, ok, bad], [why, 1, 1]);
        assertStringIncludes(errors[0], why);
        assertEquals((await sql`select k from dht where k = ${row.k}`).length, 0); // the whole row rolled back
      }
    });

    await t.step("a row takes its seq under the dht lock, so seq order equals commit order", async () => {
      const { priv, pub } = await mkKey();
      const row = await signRow("msg", nowSec(), buildMsg({ tags: ["lock"], body: "locked" }), priv, pub);
      await sql`create function want_lock() returns trigger language plpgsql as $$ begin
        if not exists (select 1 from pg_locks where locktype = 'advisory' and granted) then raise 'no dht lock'; end if;
        return new; end $$`;
      await sql`create trigger want_lock before insert on dht for each row execute function want_lock()`;
      try {
        assertEquals(await (await postDb([row])).json(), { ok: 1, bad: 0, errors: [] });
      } finally {
        await sql`drop function want_lock cascade`;
      }
    });

    await t.step("live rows go out in commit order, and one that cannot be read closes every subscriber", async () => {
      const { priv, pub } = await mkKey();
      const [lost, slow, next] = await Promise.all(
        ["lost once", "a slow read", "the next row"].map((body) =>
          signRow("msg", nowSec(), buildMsg({ tags: ["tail"], body }), priv, pub)
        ),
      );
      type Listen = { cb: (k: string) => Promise<void>; onlisten: () => void };
      const listens: Listen[] = [];
      const notify = (k: string) => listens.at(-1)!.cb(k);
      let failing = false, hold: Promise<void> | undefined;
      // PGlite holds one connection, so a stub stands in for LISTEN and the test sends each NOTIFY.
      setSql(
        new Proxy(sql, {
          get: (t, p) =>
            p === "listen"
              ? async (_c: string, cb: Listen["cb"], onlisten: Listen["onlisten"]) => {
                if (listens.push({ cb, onlisten }) === 1) throw new Error("listen refused");
                await Promise.resolve();
                onlisten();
                return { unlisten: () => Promise.resolve() };
              }
              : Reflect.get(t, p),
          apply: (t, _this, a) => {
            const run = () => Reflect.apply(t, undefined, a), held = hold;
            hold = undefined; // only the next query waits
            return failing ? Promise.reject(new Error("db blip")) : held ? held.then(run) : run();
          },
        }) as never,
      );
      const { error } = console, logs: string[] = [];
      const server = Deno.serve({ port: 0, onListen() {} }, (req) => {
        // host() routes on the Host header, and a WebSocket client cannot set it.
        const headers = new Headers(req.headers);
        headers.set("host", "db.ding.bar");
        return app.fetch(Object.defineProperty(req, "headers", { value: headers }));
      });
      const open = async (after: string) => {
        const url = `ws://127.0.0.1:${server.addr.port}/?after=${after}&q=${encodeURIComponent("$msg #tail")}`;
        const ws = new WebSocket(url);
        const got: string[] = [], closed = Promise.withResolvers<number>(), live = Promise.withResolvers<void>();
        ws.onmessage = (e) => {
          const m = JSON.parse(e.data);
          m.hb === undefined ? got.push(m.k) : live.resolve();
        };
        ws.onclose = (e) => (closed.resolve(e.code), live.reject(new Error(`closed ${e.code} before the hb`)));
        await live.promise;
        return { ws, got, closed: closed.promise };
      };
      try {
        const [{ seq }] = await sql`select max(seq) as seq from dht`;
        console.error = (...a: unknown[]) => void logs.push(a.join(" "));
        assertEquals(await (await open(seq)).closed, 1011); // the first LISTEN fails, and the next subscriber retries it
        const subs = await Promise.all([open(seq), open(seq)]);
        assertEquals((await (await postDb([lost])).json()).ok, 1);
        failing = true;
        await notify(lost.k);
        failing = false;
        const late = setTimeout(() => subs.forEach((x) => x.ws.close()), 20_000); // so a miss fails here and does not hang
        assertEquals(await Promise.all(subs.map((x) => x.closed)), [1011, 1011]);
        clearTimeout(late);
        assertStringIncludes(logs.join("\n"), `row ${lost.k} not delivered`);
        assertEquals(subs.map((x) => x.got), [[], []]);
        const again = await open(seq); // the same cursor drains the lost row, and the tail still works
        assertEquals(again.got, [lost.k]);
        assertEquals((await (await postDb([slow, next])).json()).ok, 2);
        const read = Promise.withResolvers<void>();
        hold = read.promise;
        const sends = [slow.k, next.k].map((k) => notify(k));
        await Promise.race([sends[1], new Promise((r) => setTimeout(r, 100))]);
        assertEquals(again.got, [lost.k]); // the second row waits for the first
        read.resolve();
        await Promise.all(sends);
        // postgres.js brings the refused LISTEN back by itself. It must not deliver each row a second time.
        listens[0].onlisten();
        await listens[0].cb(next.k);
        failing = true;
        await notify(next.k); // the server closes after it sends the row, so the row arrives first
        await again.closed;
        assertEquals(again.got, [lost.k, slow.k, next.k]);
        failing = false;
        const gap = await Promise.all([open(seq), open(seq)]);
        assertEquals(listens.length, 2); // one LISTEN serves the process, even after every subscriber left
        listens[1].onlisten(); // a second call means that the connection dropped, so NOTIFYs can be lost
        const miss = setTimeout(() => gap.forEach((x) => x.ws.close()), 20_000);
        assertEquals(await Promise.all(gap.map((x) => x.closed)), [1011, 1011]);
        clearTimeout(miss);
      } finally {
        console.error = error;
        await server.shutdown();
        setSql(sql);
      }
    });

    await t.step("a drain page stops at its byte bound, and a WebSocket sweep waits for a slow reader", async () => {
      const lastSeq = async () => (await sql`select max(seq) as seq from dht`)[0].seq as string;
      const start = await lastSeq(), MB = 1024 * 1024;
      // ingestMsg refuses rows this large, so SQL stands in for rows stored before it did. TOAST compresses them well.
      const seed = async (name: string, sizes: number[]) => {
        const ks = sizes.map((_, i) => name + i);
        for (const [i, k] of ks.entries()) {
          await sql`insert into dht (k, kind, pubkey, ts, sig, val, tags) values (${k}, 'msg', ${ALICE.pub}, 1,
            ${"0".repeat(128)}, jsonb_build_object('body', 'x', 'x', repeat('a', ${sizes[i] * MB}::int)), '{big}')`;
        }
        return ks;
      };
      type Fake = { bufferedAmount: number; onopen: () => Promise<void>; onclose: () => void };
      const connect = async (after: string, onSend = (_k: string) => {}, tag = "big") => {
        const got: string[] = [], waiting: number[] = [], codes: number[] = [];
        const hbs: [string, number][] = []; // each hb, and how many rows went out before it
        const sock = {
          readyState: 1,
          bufferedAmount: 0,
          send(m: string) {
            const { k, hb } = JSON.parse(m);
            sock.bufferedAmount += m.length;
            if (hb) return void hbs.push([hb, got.length]);
            waiting.push(sock.bufferedAmount - m.length);
            got.push(k);
            onSend(k);
          },
          close: (code: number) => (codes.push(code), sock.onclose()),
        } as unknown as Fake;
        Deno.upgradeWebSocket = ((_r: Request, o: Deno.UpgradeWebSocketOptions) => {
          assertEquals(o.idleTimeout, 120);
          return { response: new Response(null), socket: sock };
        }) as never;
        await app.request(`http://db.ding.bar/?after=${after}&q=$msg%20%23${tag}`, {
          headers: { upgrade: "websocket" },
        });
        return { sock, got, waiting, codes, hbs };
      };
      const { upgradeWebSocket } = Deno, { now } = performance;
      let notify = (_k: string): Promise<void> => Promise.reject(new Error("no listener"));
      let beforeListen = async () => {};
      const listen = async (_c: string, cb: typeof notify) => {
        await beforeListen();
        notify = cb;
        await notify("late1"); // a live row that arrives before the second sweep starts must not hide late0 from it
        return { unlisten: () => Promise.resolve() };
      };
      let pages: number[] = []; // how many rows each read of the log returned
      setSql(
        new Proxy(sql, {
          get: (t, p) => p === "listen" ? listen : Reflect.get(t, p),
          apply: (t, _this, a) => {
            const q = Reflect.apply(t, undefined, a);
            return String(a[0]).includes("val::text") ? q.then((r: unknown[]) => (pages.push(r.length), r)) : q;
          },
        }) as never,
      );
      let drain: ReturnType<typeof setInterval> | undefined;
      try {
        const big = await seed("big", [1, 16, 1]);
        const page = async (after: string, tag = "big") => {
          const res = await app.request(`http://db.ding.bar/?q=$msg%20%23${tag}&after=${after}`);
          const lines = (await res.text()).split("\n").filter(Boolean);
          return { got: lines.map((l) => JSON.parse(l).k as string), cursor: res.headers.get("x-ding-cursor")! };
        };
        const first = await page(start), rest = await page(first.cursor);
        assertEquals([first.got, rest.got], [big.slice(0, 2), big.slice(2)]); // no row skipped, none repeated
        assertEquals((await page(rest.cursor)).got, []);

        // Two pages arrive between the history sweep and the LISTEN, and the last row also goes out live in the middle.
        let late: string[] = [], live: Promise<void> | undefined;
        beforeListen = async () => {
          late = await seed("late", [16, 1]);
          slow.sock.bufferedAmount = 0;
        };
        const slow = await connect(start, (k) => {
          if (k === "late0") live = notify("late1");
        });
        drain = setInterval(() => slow.sock.bufferedAmount = Math.max(0, slow.sock.bufferedAmount - MB), 5);
        await slow.sock.onopen();
        await live;
        clearInterval(drain);
        assertEquals([...new Set(slow.got)].sort(), [...big, ...late]);
        assertEquals(slow.codes, []);
        // The live row does not wait, so it alone may go out on top of a full buffer.
        assertEquals(slow.waiting.filter((n) => n > 4 * MB).length <= 1, true, String(slow.waiting));

        const quick = await connect(await lastSeq());
        await quick.sock.onopen();
        slow.sock.bufferedAmount = 17 * MB;
        const sent = slow.got.length;
        assertStringIncludes(await logged(() => notify("late0")), "expected at most 16777216 bytes buffered");
        assertEquals([slow.got.length, slow.codes], [sent, [1011]]); // the live tail drops the reader that is too far behind
        assertEquals([quick.got, quick.codes], [["late0"], []]); // and only that one
        quick.sock.onclose();

        const stuck = await connect(start);
        let reads = 0; // the first read starts the wait, so 31 s pass before the second
        Object.defineProperty(stuck.sock, "bufferedAmount", {
          get: () => {
            if (reads++) performance.now = () => now.call(performance) + 31_000;
            return 5 * MB;
          },
        });
        const log = await logged(() => stuck.sock.onopen());
        assertStringIncludes(log, "received 5242880 bytes still buffered after 31");
        assertEquals([stuck.got, stuck.codes], [[], [1011]]);
        performance.now = now;

        // Many small pages. Every 70th row is private and every 50th has another tag.
        const from = await lastSeq();
        await sql`insert into dht (k, kind, pubkey, ts, sig, val, tags, orgs)
          select 'many' || i, 'msg', ${ALICE.pub}, 1, ${"0".repeat(128)}, '{"body":"x"}',
            case when i % 50 = 0 then '{other}' else '{many}' end::text[], case when i % 70 = 0 then '{x}' else '{}' end::text[]
          from generate_series(1, 10700) i order by i`;
        await sql`analyze dht`; // as autovacuum does. Without statistics each page sorts every match
        const rows = await sql`select k, seq from dht where tags = '{many}' and orgs = '{}' order by seq`;
        const ks = rows.map((r) => r.k as string);
        pages = [];
        const one = await page(from, "many"), two = await page(one.cursor, "many");
        assertEquals([one.got.length, one.cursor], [10_000, rows[9_999].seq]);
        assertEquals([...one.got, ...two.got], ks); // no row skipped, none repeated
        assertEquals((await page(two.cursor, "many")).got, []);
        assertEquals(Math.max(...pages), 250);
        assertEquals(pages.length, 40 + Math.ceil((ks.length - 10_000 + 1) / 250) + 1);

        pages = [];
        const tail = ks.slice(10_000), sweep = await connect(one.cursor, undefined, "many");
        await sweep.sock.onopen();
        assertEquals([sweep.got, Math.max(...pages)], [tail, 64]);
        assertEquals(sweep.hbs.length, pages.length);
        assertEquals(sweep.hbs[0], [rows[10_063].seq, 64]); // the first hb does not wait for the whole history
        // An hb says that every row up to its seq went out, so a reader can resume from each one.
        for (const [hb, sent] of sweep.hbs)
          assertEquals(sent, rows.slice(10_000).filter((r) => BigInt(r.seq) <= BigInt(hb)).length);
        const resumed = await connect(sweep.hbs[2][0], undefined, "many");
        await resumed.sock.onopen();
        assertEquals([...sweep.got.slice(0, sweep.hbs[2][1]), ...resumed.got], tail);
        for (const x of [sweep, resumed]) x.sock.onclose();
      } finally {
        clearInterval(drain);
        Deno.upgradeWebSocket = upgradeWebSocket;
        performance.now = now;
        setSql(sql);
        await sql`delete from dht where k like 'big%' or k like 'late%' or k like 'many%'`;
      }
    });

    await t.step("open WebSockets are capped per address and in all, and only a real close frees a slot", async () => {
      const { upgradeWebSocket } = Deno, { now } = performance;
      type Fake = { readyState: number; close: () => void; onclose: () => void };
      const socks: Fake[] = [];
      let accept = true;
      Deno.upgradeWebSocket = (() => {
        if (!accept) throw new TypeError("bad handshake");
        const socket = { readyState: 1, close() {} } as unknown as Fake;
        socks.push(socket);
        return { response: new Response(null), socket };
      }) as never;
      const open = async (ip: string) => {
        const headers = { upgrade: "WebSocket", "cf-connecting-ip": ip };
        const res = await app.request("http://db.ding.bar/?q=$msg", { headers });
        return [res.status, await res.text()] as const;
      };
      const fill = async (ip: string) => {
        for (let i = 0; i < 8; i++) assertEquals((await open(ip))[0], 200);
      };
      try {
        accept = false;
        await logged(async () => {
          for (let i = 0; i < 9; i++) assertEquals((await open("9.9.9.9"))[0], 400); // a failed upgrade takes no slot
        });
        accept = true;
        await fill("9.9.9.9");
        const [status, text] = await open("9.9.9.9");
        assertEquals([status, socks.length], [429, 8]); // refused before the upgrade
        assertStringIncludes(text, "expected at most 8 open live-tail sockets from your address");
        socks[0].readyState = 2; // the server closed it, but its reader still holds the buffer
        assertEquals((await open("9.9.9.9"))[0], 429);
        socks[0].onclose();
        socks[0].onclose(); // Deno fires it twice for a closing socket whose TCP connection drops
        assertEquals([(await open("9.9.9.9"))[0], (await open("9.9.9.9"))[0]], [200, 429]);
        // One IPv6 subscriber holds a /64.
        for (let i = 1; i < 9; i++) assertEquals((await open(`2001:db8::${i}`))[0], 200);
        assertEquals((await open("2001:db8::ffff"))[0], 429);

        for (let i = 1; i <= 10; i++) await fill(`9.9.8.${i}`);
        for (let i = 0; i < 4; i++) assertEquals((await open("9.9.7.1"))[0], 200);
        const full = await open("9.9.7.1");
        assertEquals(full[0], 503);
        assertStringIncludes(full[1], "expected at most 100 open live-tail sockets on this node");
        socks.at(-1)!.readyState = 0; // its client left before the 101, so no event ever fires
        assertEquals((await open("9.9.7.1"))[0], 503);
        performance.now = () => now.call(performance) + 31_000;
        assertEquals([(await open("9.9.7.1"))[0], (await open("9.9.7.1"))[0]], [200, 503]);
      } finally {
        for (const s of socks) s.onclose();
        performance.now = now;
        Deno.upgradeWebSocket = upgradeWebSocket;
      }
    });

    await t.step("an infrastructure error while a row is stored still answers 500", async () => {
      const { priv, pub } = await mkKey();
      const row = await signRow("msg", nowSec(), buildMsg({ tags: ["infra"], body: "stored later" }), priv, pub);
      await sql`alter table dht rename to dht_away`;
      try {
        const res = await postDb([row]), text = await res.text();
        assertEquals(res.status, 500);
        assertEquals([text.startsWith("Something broke on our end."), text.includes("<")], [true, false], text);
      } finally {
        await sql`alter table dht_away rename to dht`;
      }
      assertEquals((await (await postDb([row])).json()).ok, 1);
    });

    await t.step("POST /db rate-limits per pubkey (drops rows over the budget)", async () => {
      const saved = dbIngestRate.rowsPerKeyPerMin;
      dbIngestRate.rowsPerKeyPerMin = 2;
      try {
        const { priv, pub } = await mkKey();
        const now = nowSec();
        const rows = await Promise.all(
          [0, 1, 2].map((i) => signRow("msg", now + i, buildMsg({ tags: ["rl"], body: `rl ${i}` }), priv, pub)),
        );
        const res = await (await postDb(rows)).json(); // 3 rows, budget 2
        assertEquals(res.ok, 2);
        assertEquals(res.bad, 1);
        assertStringIncludes(res.errors[0], "rate limit");
        // Anyone can replay a public row, so a replay must not use up the budget of the key that signed it.
        const signer = await mkKey();
        const [a, b] = await Promise.all(
          [0, 1].map((i) =>
            signRow("msg", now, buildMsg({ tags: ["rl"], body: `replay ${i}` }), signer.priv, signer.pub)
          ),
        );
        assertEquals((await (await postDb([a, a, a, b])).json()).bad, 0);
        assertEquals((await sql`select 1 from dht where k = ${b.k}`).length, 1);
        // A newer peer row deletes the older one, so a replay of the older one finds no stored k.
        const peer = await mkKey();
        const [old, newer, fresh] = await Promise.all(
          [30, 20, 10].map((ago) =>
            signRow("peer", now - ago, { ips: [`https://p${ago}.example`], serves: ["$msg"] }, peer.priv, peer.pub)
          ),
        );
        assertEquals((await (await postDb([old, newer])).json()).bad, 0);
        assertEquals((await (await postDb([old, old, old, fresh])).json()).bad, 0);
        assertEquals((await sql`select k from dht where pubkey = ${peer.pub}`).map((r) => r.k), [fresh.k]);
      } finally {
        dbIngestRate.rowsPerKeyPerMin = saved;
      }
    });

    await t.step("/db refuses a mark with a non-integer exp (feed-cast safety)", async () => {
      const { priv, pub } = await mkKey();
      const bad = await signRow(
        "mark",
        nowSec(),
        { subject: "a".repeat(64), mark: { v: "email", exp: "soon" } },
        priv,
        pub,
      );
      const res = await (await postDb([bad])).json();
      assertEquals(res.ok, 0);
      assertStringIncludes(res.errors[0], "mark needs");
    });

    await t.step("a usr register (name/bio/links) is stored and drainable", async () => {
      const { priv, pub } = await mkKey();
      const reg = await signRow(
        "usr",
        nowSec(),
        { name: "taylor_town", bio: "hi", links: ["taylor.town", "github.com/surprisetalk"] },
        priv,
        pub,
      );
      assertEquals((await (await postDb([reg])).json()).ok, 1);
      const [d] = await sql`select kind, val from dht where k = ${reg.k}`;
      assertEquals(d.kind, "usr");
      assertEquals(d.val.name, "taylor_town");
      assertEquals(d.val.links, ["taylor.town", "github.com/surprisetalk"]);
    });

    await t.step("a stored register with a non-array links value does not stop the checkmark cron", async () => {
      const { priv, pub, id } = await mkKey();
      const good = await signRow("usr", nowSec(), { name: "good", bio: "", links: ["good.example"] }, priv, pub);
      assertEquals((await (await postDb([good])).json()).ok, 1);
      // ingestMsg refuses these rows, so SQL stands in for the rows stored before it did. They sort before every key.
      const broken = [["0".repeat(64), 7], ["0".repeat(63) + "1", "text.example"]] as const;
      for (const [pubkey, links] of broken) {
        await sql`insert into dht (k, kind, pubkey, ts, sig, val)
          values (${"bad" + links}, 'usr', ${pubkey}, 1, ${"0".repeat(128)}, ${sql.json({ links })})`;
      }
      const { resolveDns } = Deno, { fetch } = globalThis;
      const proved: string[] = [];
      let log: string;
      try {
        Deno.resolveDns = ((name: string) => (proved.push(name), Promise.resolve([[`ding_id=${id}`]]))) as never;
        globalThis.fetch = () => Promise.resolve(Response.json({ bio: "" }));
        log = await logged(async () => void await CRONS.find((c) => c.name === "ding-checkmark")!.run());
      } finally {
        Deno.resolveDns = resolveDns;
        globalThis.fetch = fetch;
        await sql`delete from dht where k like 'bad%'`;
      }
      const marks = await sql`select val->'mark'->>'v' as v from dht where kind = 'mark' and target = ${id}`;
      assertEquals(marks.map((r) => r.v), ["dns:good.example"]);
      assertEquals(proved.filter((n) => n.length < "_ding.x.example".length), []); // no lookup per letter of a string
      for (const [pubkey, links] of broken) {
        const line = log.split("\n").find((l) => l.includes(pubkey)) ?? "";
        assertStringIncludes(line, `received ${JSON.stringify(links)}`);
      }
    });

    await t.step("GET /db sets a resumable seq cursor and ?after= never re-fetches", async () => {
      const r1 = await app.request("http://db.ding.bar/?q=$msg");
      const cur = r1.headers.get("x-ding-cursor") ?? "";
      assertEquals(/^\d+$/.test(cur), true); // a dht seq
      // draining again from that cursor yields nothing — advances, never loops/re-fetches
      const r2 = await app.request(`http://db.ding.bar/?q=$msg&after=${cur}`);
      assertEquals((await r2.text()).trim(), "");
      assertEquals(r2.headers.get("x-ding-cursor"), null); // no rows → cursor unchanged
    });

    await t.step("replicate() pulls a bootstrap's rows and advances the cursor", async () => {
      const { priv, pub } = await mkKey();
      const row = await signRow(
        "msg",
        nowSec(),
        buildMsg({ tags: ["repl"], body: "replicated post, no links" }),
        priv,
        pub,
      );
      let calledUrl = "";
      // a stand-in bootstrap drain: one row + a seq cursor header
      const next = await replicate("http://boot.example", ["$msg #repl"], "0", (u) => {
        calledUrl = u;
        return Promise.resolve(new Response(JSON.stringify(row), { headers: { "x-ding-cursor": "42" } }));
      });
      assertEquals(next, "42"); // cursor advanced from the header
      assertStringIncludes(calledUrl, "after=0"); // resumes via the seq cursor
      // the pulled row was verified, stored, and projected locally
      assertEquals((await sql`select kind from dht where k = ${row.k}`)[0].kind, "msg");
      assertEquals((await sql`select body from com where hash = ${row.k}`)[0].body, "replicated post, no links");
    });

    await t.step("replicate() through fetchPublic refuses a discovered peer on a private address", async () => {
      for (const peer of ["http://10.0.0.1", "http://[::1]:1"])
        await assertRejects(() => replicate(peer, ["$msg"], "0", fetchPublic), Error, "not a public address");
    });

    await t.step("a private @user DM is auth-gated: only the recipient can drain it", async () => {
      // dave is the recipient (custodial key + id); a sender DMs dave by id
      const dave = await mkKey();
      await sql`insert into usr (name, email, bio, invited_by, pubkey, id)
        values ('dave', 'dave@x.com', 'hi', 'john_doe', ${dave.pub}, ${dave.id})`;
      const sender = await mkKey();
      const dm = await signRow(
        "msg",
        nowSec(),
        buildMsg({ usrs: [dave.id], body: "secret for dave" }),
        sender.priv,
        sender.pub,
      );
      assertEquals((await (await postDb([dm])).json()).ok, 1);
      // dht keeps the id-scoped recipient; com projects it to dave's name
      assertEquals((await sql`select usrs from dht where k = ${dm.k}`)[0].usrs, [dave.id]);
      assertEquals((await sql`select usrs from com where hash = ${dm.k}`)[0].usrs, ["dave"]);

      const drain = async (headers: Record<string, string> = {}) => {
        const res = await app.request("http://db.ding.bar/?q=$msg", { headers });
        return { status: res.status, text: await res.text() };
      };
      const drainHas = async (headers?: Record<string, string>) => (await drain(headers)).text.includes(dm.k);

      assertEquals(await drainHas(), false); // UNAUTHENTICATED: must NOT see the DM
      const once = await authAs(dave.kp, dave.pub);
      assertEquals(await drainHas(once), true); // the recipient sees it
      const stranger = await mkKey();
      assertEquals(await drainHas(await authAs(stranger.kp, stranger.pub)), false); // a third party does not
      // forge by FLIPPING the sig's last byte (always differs — appending a fixed "00"
      // collides with a real sig ending in 00 about 1 run in 256 and flaked)
      const bad = (await authAs(dave.kp, dave.pub)).Authorization;
      const flipped = (parseInt(bad.slice(-2), 16) ^ 0xff).toString(16).padStart(2, "0");
      const { now } = Date;
      Date.now = () => now() - 61_000; // a nonce lives 60 s
      const expired = await authAs(dave.kp, dave.pub).finally(() => Date.now = now);
      // A refused proof is a 401. A 200 with only public rows would move the cursor past the private ones.
      for (
        const [Authorization, why] of [
          ["Ding", "received another shape"],
          [`ding ${dave.pub}`, "received another shape"], // an auth scheme is case-insensitive (RFC 9110)
          [`Ding ${dave.pub}`, "received another shape"],
          [expired.Authorization, "expired"],
          [bad.slice(0, -2) + flipped, "signature"],
          [once.Authorization, "already used"],
        ]
      ) {
        const { status, text } = await drain({ Authorization });
        assertEquals([why, status, text.includes(dm.k)], [why, 401, false]);
        assertStringIncludes(text, why);
        assertStringIncludes(text, "GET /challenge");
      }
      // The forged signature did not spend its nonce.
      assertEquals(await drainHas({ Authorization: bad }), true);
      // No proof, or another scheme, reads the public log.
      const open = await drain();
      assertEquals([open.status, await drain({ Authorization: "Basic eDp5" })], [200, open]);

      // The recipient's `flag` reply counts, and the public log never names the DM.
      postRate.clear();
      const [carol] = await sql`select id from usr where name = 'carol'`;
      const toCarol = await signRow(
        "msg",
        nowSec(),
        buildMsg({ usrs: [carol.id], body: "spam for carol" }),
        sender.priv,
        sender.pub,
      );
      assertEquals((await (await postDb([toCarol])).json()).ok, 1);
      const [{ cid }] = await sql`select cid from com where hash = ${toCarol.k}`;
      const flagged = await app.request(`/c/${cid}`, {
        method: "POST",
        body: fd({ body: "flag" }),
        headers: basic("carol@x.com", "carolpass"),
      });
      assertEquals([flagged.status, flagged.headers.get("location")], [302, `/c/${cid}?err=flagged#${cid}`]);
      const thread = await app.request(`/c/${cid}?err=flagged`, { headers: basic("carol@x.com", "carolpass") });
      assertStringIncludes(await thread.text(), "flagged. a post is hidden after 3 people flag it");
      assertEquals((await sql`select 1 from dht where kind = 'flag' and val->>'target' = ${toCarol.k}`).length, 0);
      assertEquals([...await sql`select c_flags, flaggers from com where cid = ${cid}`], [{
        c_flags: 1,
        flaggers: ["carol"],
      }]);
    });

    await t.step("a DM to a NON-local recipient never renders publicly in the web feed", async () => {
      const remoteId = "f".repeat(64); // an id with no local usr row
      const sender = await mkKey();
      const dm = await signRow(
        "msg",
        nowSec(),
        buildMsg({ usrs: [remoteId], body: "offsite secret message" }),
        sender.priv,
        sender.pub,
      );
      assertEquals((await (await postDb([dm])).json()).ok, 1);
      // com.usrs falls back to the raw id (non-empty) → never the public '{}' branch
      assertEquals((await sql`select usrs from com where hash = ${dm.k}`)[0].usrs, [remoteId]);
      // anonymous viewers must NOT see it in the search feed or the homepage
      const feed = await (await app.request("http://api.ding.bar/c?q=offsite")).json();
      assertEquals(feed.some((p: { body: string }) => p.body === "offsite secret message"), false);
      assertEquals((await (await app.request("/")).text()).includes("offsite secret message"), false);
    });

    await t.step("/db refuses a private msg whose @recipient is a name, not an id", async () => {
      const { priv, pub } = await mkKey();
      const bad = await signRow(
        "msg",
        nowSec(),
        buildMsg({ usrs: ["dave"], body: "name-scoped, not allowed" }),
        priv,
        pub,
      );
      const res = await (await postDb([bad])).json();
      assertEquals(res.ok, 0);
      assertStringIncludes(res.errors[0], "64-hex ids");
    });

    await t.step("ingest refuses a chunked body over 8 MB that declares no content-length", async () => {
      dbIngestRate.ip.clear();
      const chunk = new Uint8Array(1024 * 1024).fill(0x20);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull: (ctl) => sent++ < 9 ? ctl.enqueue(chunk) : ctl.close(),
      });
      const res = await app.request("http://db.ding.bar/", { method: "POST", body, duplex: "half" } as RequestInit);
      assertEquals(res.status, 413);
      await res.body?.cancel();
    });

    await t.step("peer rows ingest, drain via $peer, and discoverPeers lists the newest first", async () => {
      const { priv, pub } = await mkKey();
      const peer = await signRow("peer", nowSec(), { ips: ["https://node-b.example"], serves: ["$msg"] }, priv, pub);
      assertEquals((await (await postDb([peer])).json()).ok, 1);
      assertEquals((await sql`select kind from dht where k = ${peer.k}`)[0].kind, "peer");
      // discoverPeers reads them from a node's $peer drain, which is oldest first
      const older = { ips: ["https://dead.example"], serves: ["$msg"] };
      const orig = globalThis.fetch;
      try {
        globalThis.fetch = (() =>
          Promise.resolve(
            new Response([older, peer].map((r) => JSON.stringify(r)).join("\n"), { status: 200 }),
          )) as unknown as typeof fetch;
        const peers = await discoverPeers("http://boot.example");
        assertEquals(peers, [{ ips: ["https://node-b.example"], serves: ["$msg"] }, older]);
        // Free keys can fill the drain past the read bound. The rows before the cut still count, and no part of a row does.
        const flood = Array.from(
          { length: 600 },
          (_, i) => ({ ips: [`https://${i}.example/${"x".repeat(2000)}`], serves: [] }),
        );
        globalThis.fetch = (() =>
          Promise.resolve(
            new Response([older, ...flood].map((r) => JSON.stringify(r)).join("\n")),
          )) as typeof fetch;
        const cut = await discoverPeers("http://boot.example");
        assertEquals([cut.at(-1), cut.length > 500, cut.length < 600], [older, true, true]);
        assertEquals(cut.slice(0, -1).reverse(), flood.slice(0, cut.length - 1));
      } finally {
        globalThis.fetch = orig;
      }
    });

    await t.step("a newer peer row replaces the key's older ones, and a replay cannot bring one back", async () => {
      const node = await mkKey(), other = await mkKey(), now = nowSec();
      const at = (ts: number, key: typeof node) =>
        signRow("peer", ts, { ips: [`https://n${ts}.example`], serves: ["$msg"] }, key.priv, key.pub);
      const [bystander, old, mid, last] = await Promise.all([
        at(now - 9000, other),
        at(now - 7200, node),
        at(now - 3600, node),
        at(now, node),
      ]);
      const drained = async () => {
        const text = await (await app.request("http://db.ding.bar/?q=$peer")).text();
        return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row)
          .filter((r) => [node.pub, other.pub].includes(r.pubkey)).map((r) => r.k);
      };
      for (const row of [bystander, old, last]) assertEquals((await (await postDb([row])).json()).ok, 1);
      assertEquals(await drained(), [bystander.k, last.k]);
      // Anybody can post these signed rows again. `mid` reaches this node only after `last`.
      assertEquals((await (await postDb([old, mid])).json()).bad, 0);
      assertEquals(await drained(), [bystander.k, last.k]);
    });

    await t.step("publishPeer signs and POSTs a verifiable peer row, and throws when the node rejects it", async () => {
      const { priv, pub } = await mkKey();
      const orig = globalThis.fetch;
      let posted = "", answer = '{"ok":1,"bad":0,"errors":[]}';
      try {
        globalThis.fetch = ((_u: string, init: { body: string }) => {
          posted = init.body;
          return Promise.resolve(new Response(answer, { status: 200 }));
        }) as unknown as typeof fetch;
        const announce = () => publishPeer("http://boot.example", ["https://me.example"], ["$msg"], priv, pub);
        await announce();
        answer = '{"ok":0,"bad":1,"errors":["clock skew"]}';
        await assertRejects(announce, Error, "clock skew");
      } finally {
        globalThis.fetch = orig;
      }
      // the posted row, fed back through /db ingest, verifies and stores
      assertEquals((await (await postDb([JSON.parse(posted)])).json()).ok, 1);
      assertEquals(JSON.parse(posted).ips, ["https://me.example"]);
    });

    await t.step("a *org msg is auth-gated by the org's signed member lease", async () => {
      const org = await mkKey(), member = await mkKey();
      await postDb([
        await signRow("org", nowSec(), { name: "nba", bio: "", links: [], members: [member.id] }, org.priv, org.pub),
      ]);
      assertEquals((await sql`select members from dht where pubkey = ${org.pub} and kind = 'org'`)[0].members, [
        member.id,
      ]);
      const sender = await mkKey();
      const post = await signRow(
        "msg",
        nowSec(),
        buildMsg({ orgs: [org.id], body: "team-only secret https://private.example/plan" }),
        sender.priv,
        sender.pub,
      );
      // resolveThumbnail logs each page it cannot fetch, so an empty log means the server never visited the private link.
      const log = await logged(async () => assertEquals((await (await postDb([post])).json()).ok, 1));
      assertEquals(log.includes("private.example"), false, log);
      assertEquals((await sql`select orgs from dht where k = ${post.k}`)[0].orgs, [org.id]);
      assertEquals((await sql`select count(*)::int as n from com where hash = ${post.k}`)[0].n, 0); // dht-only

      const drainHas = async (headers: Record<string, string> = {}) =>
        (await (await app.request("http://db.ding.bar/?q=$msg", { headers })).text()).includes(post.k);
      assertEquals(await drainHas(), false); // unauthenticated → no org content
      assertEquals(await drainHas(await authAs(member.kp, member.pub)), true); // a member sees it
      const outsider = await mkKey();
      assertEquals(await drainHas(await authAs(outsider.kp, outsider.pub)), false); // a non-member does not
    });

    await t.step("the ding CLI mints a key and signs each kind, and the node ingests every row", async () => {
      const home = await Deno.makeTempDir();
      let cliHome = home;
      let answer: string | ReadableStream | null = null; // a node that is not ding
      let perms = ["-A"];
      const server = Deno.serve({ port: 0, onListen() {} }, async (req) => {
        if (answer !== null) return new Response(answer);
        dbIngestRate.ip.clear();
        // host() reads the Host header first, so pass only the CLI's content type.
        const headers = { "content-type": req.headers.get("content-type") ?? "" };
        return app.request("http://db.ding.bar/", { method: req.method, headers, body: await req.text() });
      });
      try {
        const run = async (...args: string[]) => {
          const out = await new Deno.Command(Deno.execPath(), {
            args: ["run", ...perms, "ding.ts", ...args],
            env: { HOME: cliHome, DING_DB: `http://127.0.0.1:${server.addr.port}/` },
            stdout: "piped",
            stderr: "piped",
          }).output();
          const [stdout, stderr] = [out.stdout, out.stderr].map((b) => new TextDecoder().decode(b));
          return { code: out.code, stdout, stderr };
        };
        const ding = async (...args: string[]) => {
          const { code, stdout, stderr } = await run(...args);
          assertEquals(code, 0, stderr);
          return stdout;
        };
        // First runs at the same time agree on one key: a run that loses the race fails, and does not replace the key.
        const firsts = await Promise.all([run("id"), run("id"), run("id")]);
        const { pubkey } = JSON.parse(await ding("id"));
        const minted = firsts.filter((r) => r.code === 0).map((r) => JSON.parse(r.stdout).pubkey);
        assertEquals([minted.length > 0, minted.filter((p) => p !== pubkey)], [true, []]);
        cliHome = ""; // the key path must not fall back to another folder
        const homeless = await run("id");
        assertEquals(homeless.code, 1);
        assertStringIncludes(homeless.stderr, "expected HOME in the environment, received none");
        cliHome = home;
        const keyPath = `${home}/.ding/key.json`;
        const keyMode = async () => (await Deno.stat(keyPath)).mode! & 0o777;
        assertEquals(await keyMode(), 0o600);
        await Deno.chmod(keyPath, 0o644); // an older CLI left keys like this
        assertEquals(JSON.parse(await ding("id")).pubkey, pubkey);
        assertEquals(await keyMode(), 0o600);
        perms = ["-A", "--deny-write"]; // stands in for a read-only mount, where chmod fails
        assertEquals(JSON.parse(await ding("id")).pubkey, pubkey);
        perms = ["-A"];
        const refused = await Promise.all([
          run("msg", "hello", "world", "#cli"),
          run("msg", "hello", "#cli", "~cli.example"),
          run("msg", "hello", "@bob"),
          run("msg", "hello"),
        ]);
        assertEquals(refused.map((r) => r.code), [1, 1, 1, 1]);
        for (const r of refused) assertStringIncludes(r.stderr, "usage: ding msg"); // refused here, not by the node
        await Promise.all(
          [
            ["--name", "usr", "--name", "--bio=x"],
            ["--name", "usr", "--bio=x", "--name"],
            ["--link", "usr", "--name=me", "--link=me.com"],
            ["links=me.com", "usr", "--name=me", "links=me.com"],
            ["--members", "usr", "--name=me", `--members=${ALICE.id}`],
            ["--member", "org", "--name=nba", "--member=x"],
            [ALICE.id, "org", "--name=nba", ALICE.id],
            ["--members", "org", "--name=nba", `--members=${ALICE.id}`, `--members=${pubkey}`],
            ["jane_doe", "org", "--name=nba", `--members=${ALICE.id},jane_doe`],
            [ALICE.id.toUpperCase(), "org", "--name=nba", `--members=${ALICE.id.toUpperCase()}`],
            ["--usr", "msg", "hi", "#cli", `--usr=${ALICE.id}`],
            ["--note", "flag", ALICE.id, "--note=spam"],
            [pubkey, "flag", ALICE.id, pubkey],
            [pubkey, "mark", ALICE.id, pubkey],
            ["extra", "id", "extra"],
            ["http://b.example", "status", "http://127.0.0.1:1", "http://b.example"],
          ].map(async ([received, ...args]) => {
            const r = await run(...args);
            assertEquals(r.code, 1, args.join(" "));
            assertStringIncludes(r.stderr, `received "${received}"`);
          }),
        );
        for (answer of ["{}", "<html>"]) {
          const r = await run("mark", ALICE.id);
          assertEquals(r.code, 1, answer);
          assertStringIncludes(r.stderr, `expected {"ok":1}, received: ${answer}`);
        }
        let pulls = 0; // a node that drops the connection after the headers and one byte
        answer = new ReadableStream({
          pull: (c) => pulls++ ? c.error(new Error("dropped")) : c.enqueue(new Uint8Array([123])),
        });
        const dropped = await run("mark", ALICE.id);
        assertEquals(dropped.code, 1);
        assertStringIncludes(dropped.stderr, "expected an answer from node http://127.0.0.1:");
        answer = null;
        await ding("msg", "signed by the cli", "#cli");
        const [{ k }] = await sql`select k from dht where pubkey = ${pubkey} and kind = 'msg'`;
        await ding("usr", "--name", "cli_user", "--links=cli.example");
        await ding("org", "--name=cli_org", `--members=${ALICE.id}`);
        await ding("mark", ALICE.id);
        await ding("flag", k);
        assertEquals((await sql`select kind from dht where pubkey = ${pubkey} order by seq`).map((r) => r.kind), [
          "msg",
          "usr",
          "org",
          "mark",
          "flag",
        ]);
        const [com] = await sql`select body, tags from com where hash = ${k}`;
        assertEquals([com.body, com.tags], ["signed by the cli", ["cli"]]);
        // The key file from GET /key is the CLI's key file: the CLI then posts as the account that downloaded it.
        const john = basic("john@example.com", "password1!");
        postRate.clear();
        await app.request("/c", { method: "POST", body: fd({ body: "makes a key", tags: "#cli" }), headers: john });
        const download = await app.request("/key", { headers: john });
        assertEquals(download.status, 200);
        cliHome = `${home}/download`;
        await Deno.mkdir(`${cliHome}/.ding`, { recursive: true });
        await Deno.writeTextFile(`${cliHome}/.ding/key.json`, await download.text());
        const [{ pubkey: held }] = await sql`select pubkey from usr where name = 'john_doe'`;
        assertEquals(JSON.parse(await ding("id")).pubkey, held);
        await ding("msg", "john by the cli", "#cli");
        assertEquals((await sql`select created_by from com where body = 'john by the cli'`)[0].created_by, "john_doe");
        // With the server's copy gone, the web refuses a public post and says what the CLI can do.
        await app.request("/key/delete", { method: "POST", headers: john });
        const refusal = await app.request("/c", {
          method: "POST",
          body: fd({ body: "needs a key", tags: "#cli" }),
          headers: john,
        });
        assertEquals(refusal.status, 409);
        assertStringIncludes(await refusal.text(), "It cannot reply");
      } finally {
        await server.shutdown();
        await Deno.remove(home, { recursive: true });
      }
    });
  }),
);

const YEAR = 365 * 86400;

// botApi calls the database directly. This test pins feed, post, posted, and users without HTTP.
Deno.test(
  "bot fleet direct transport (feedPosts/createPost)",
  pgtest((sql) => async (t) => {
    Deno.env.set("BOT_JOHN_EMAIL", "john@example.com");
    Deno.env.set("BOT_JOHN_PASSWORD", "password1!");
    const api = (await botApi("JOHN"))!;

    await t.step("botApi resolves the real usr.name, not a guess from the email", () => {
      assertEquals(api.botUsername, "john_doe");
    });

    await t.step("post() writes straight to the database", async () => {
      assertEquals(await post(api, "transport check https://example.com/xyz", "#bot"), true);
    });

    await t.step("getPostedUrls() reads the same row back, and only the candidates asked for", async () => {
      const got = await getPostedUrls(api, [
        "https://example.com/xyz",
        "https://example.com/xy",
        "https://example.com/new",
      ]);
      assertEquals([...got], ["https://example.com/xyz"]);
    });

    await t.step("getPostedUrls() ends a URL where JS \\s does, whatever the database locale", async () => {
      await sql`insert into com (created_by, body, tags) values
        ('john_doe', ${"a https://ws.example/nbsp\u00a0b https://ws.example/feff\ufeffc https://ws.example/nel\u0085d"}, '{bot}')`;
      const got = await getPostedUrls(api, [
        "https://ws.example/nbsp",
        "https://ws.example/feff",
        "https://ws.example/nel\u0085d",
      ]);
      assertEquals([...got].sort(), [
        "https://ws.example/feff",
        "https://ws.example/nbsp",
        "https://ws.example/nel\u0085d",
      ]);
    });

    await t.step("getPostedUrls() answers for a bot with 6,000 posts in the window", async () => {
      await sql`insert into com (created_by, body, tags)
        select 'john_doe', 'bulk https://bulk.example/' || g, '{bot}' from generate_series(1, 6000) g`;
      const got = await getPostedUrls(api, ["https://bulk.example/5999", "https://bulk.example/6001"]);
      assertEquals([...got], ["https://bulk.example/5999"]);
      assertEquals((await getPostedUrls(api, ["https://bulk.example/5999"], { since: Date.now() + 60_000 })).size, 0);
      await sql`delete from com where body like 'bulk https://bulk.example/%'`;
    });

    await t.step("api.feed hides the body of a flagged post, but not of the bot's own", async () => {
      await sql`insert into com (created_by, body, tags, c_flags) values
        ('jane_doe', 'flagged https://spam.example/x', '{flagfeed}', 3), ('john_doe', 'flagged but mine', '{flagfeed}', 3)`;
      const rows = await api.feed({ tags: ["flagfeed"] }) as { created_by: string; body: string }[];
      assertEquals(rows.map((r) => [r.created_by, r.body]).sort(), [
        ["jane_doe", "[flagged]"],
        ["john_doe", "flagged but mine"],
      ]);
      const [{ cid }] = await sql`select cid from com where body = 'flagged but mine'`;
      await sql`insert into com (parent_cid, created_by, body, c_flags) values (${cid}, 'jane_doe', 'flagged reply', 3)`;
      const [mine] = await api.feed({ tags: ["flagfeed"], usrs: ["john_doe"] }) as {
        child_comments: { body: string }[];
      }[];
      assertEquals(mine.child_comments.map((r) => r.body), ["[flagged]"]);
      await sql`delete from com where parent_cid = ${cid}`;
      await sql`delete from com where 'flagfeed' = any(tags)`;
    });

    // The password is still verified — once per run instead of once per request. It is what
    // stops a mistyped BOT_<N>_EMAIL from posting as somebody else.
    await t.step("bad credentials cannot build an Api at all", async () => {
      Deno.env.set("BOT_BADCRED_EMAIL", "john@example.com");
      Deno.env.set("BOT_BADCRED_PASSWORD", "wrong!");
      await assertRejects(() => botApi("BADCRED"), Error, "do not match any user");
      Deno.env.delete("BOT_BADCRED_EMAIL");
      Deno.env.delete("BOT_BADCRED_PASSWORD");
    });

    await t.step("a missing credential is a skip, not a throw", async () => {
      assertEquals(await botApi("NOSUCHBOT"), null);
    });

    // welcome reads the verified-user list, which is not a /c path: it used to throw
    // "bot api: unsupported path" on every tick.
    await t.step("welcome greets a fresh signup through api.users", async () => {
      await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by)
        values ('fresh_face', 'fresh@example.com', 'x', 'hi', now(), 'john_doe')`;
      await BOTS["welcome"](api);
      const rows = await sql`select body from com where created_by = 'john_doe' and body = 'welcome @fresh_face!'`;
      assertEquals(rows.length, 1);
    });

    // A run where every welcome bounced used to return normally, so the fleet beat it as finished.
    await t.step("welcome throws when every welcome bounces", async () => {
      await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by)
        values ('late_face', 'late@example.com', 'x', 'hi', now(), 'john_doe')`;
      postRate.set("john_doe", Array(10).fill(Date.now()));
      try {
        await assertRejects(() => Promise.resolve(BOTS["welcome"](api)), Error, "1 welcomes attempted, none landed");
      } finally {
        postRate.clear();
      }
    });

    // The mocked bots.test.ts harness can't see this: only the real `/c` knows that
    // `comments=1` selects `parent_cid is not null` — comments INSTEAD OF roots. A
    // single-query unansweredMentions silently answers one kind and drops the other.
    await t.step("unansweredMentions sees BOTH a root mention and a reply mention", async () => {
      const janeApi = { ...api, botUsername: "jane_doe" };
      const rootBody = fd({ body: "summoning the bot from a brand new post", tags: "@jane_doe #bots" });
      const rootRes = await app.request("/c", {
        method: "POST",
        body: rootBody,
        headers: basic("john@example.com", "password1!"),
      });
      const rootCid = cidFromLocation(rootRes.headers.get("location")!);

      const replyBody = fd({ body: "and again from a reply @jane_doe" });
      await app.request(`/c/${rootCid}`, {
        method: "POST",
        body: replyBody,
        headers: basic("john@example.com", "password1!"),
      });

      const seen = await unansweredMentions(janeApi);
      const bodies = seen.map((p) => p.body);
      assertEquals(bodies.some((b) => b.includes("brand new post")), true, `root mention dropped: ${bodies}`);
      assertEquals(bodies.some((b) => b.includes("from a reply")), true, `reply mention dropped: ${bodies}`);
    });
  }),
);

//// ACCOUNT HUB TESTS ////////////////////////////////////////////////////////

Deno.test(
  "account hub (/u)",
  pgtest((sql) => async (t) => {
    const cookie = await loginCookie("john@example.com");

    await t.step("owner hub shows logout, invite form, orgs, self-custody status", async () => {
      const res = await app.request("/u", { headers: { cookie } });
      assertEquals(res.status, 200);
      const html = await res.text();
      assertEquals(html.includes(`action="/logout"`), true);
      assertEquals(html.includes(`action="/invite"`), true);
      assertEquals(html.includes(`href="/o/secret"`), true);
      assertEquals(html.includes(">account</h2>"), true);
      // john_doe has no key: the server makes one at the first public post, so this is not self-custody.
      assertEquals([html.includes("no key yet"), html.includes("self-custody")], [true, false]);
      const key = async () => (await app.request("http://api.ding.bar/key", { headers: { cookie } })).text();
      assertStringIncludes(await key(), "No key yet");
      await sql`update usr set pubkey = ${"a".repeat(64)} where name = 'john_doe'`;
      assertStringIncludes(await (await app.request("/u", { headers: { cookie } })).text(), "self-custody key");
      assertStringIncludes(await key(), "self-custody");
      await sql`update usr set pubkey = null where name = 'john_doe'`;
      assertEquals(html.includes(`href="/key"`), false);
      assertEquals(html.includes("1 of 4 used"), true); // jane_doe is seeded as john's invitee
      assertEquals(html.includes(`href="/u/jane_doe"`), true);
    });

    // The hub folds prefs, mutuals and both counts into one query via `counts left join mine
    // on true`. With no prefs of your own that join is the only thing keeping a row — and so
    // the only thing keeping a follower count that isn't yours to zero out.
    await t.step("hub counts survive a user with followers but no prefs of their own", async () => {
      await sql`delete from pref`;
      await sql`insert into pref (uid, kind, val, vote) values ('jane_doe', 'usr', 'john_doe', 1)`;
      const html = await (await app.request("/u", { headers: { cookie } })).text();
      assertStringIncludes(html, "1 follower");
      assertStringIncludes(html, "0 following");
      assertStringIncludes(html, "no prefs yet");
      assertStringIncludes(html, "no mutuals yet");
      await sql`delete from pref`;
    });

    await t.step("POST /u saves bio and pref_weight; a bad weight answers 400 and changes nothing", async () => {
      const html = await (await app.request("/u", { headers: { cookie } })).text();
      assertStringIncludes(html, `name="pref_weight"`);
      const save = async (weight?: string, bio: string | null = "new bio") => {
        const f = new FormData();
        if (bio !== null) f.append("bio", bio);
        if (weight !== undefined) f.append("pref_weight", weight);
        return await app.request("/u", { method: "POST", body: f, headers: { cookie } });
      };
      const row = async () => (await sql`select bio, pref_weight from usr where name = 'john_doe'`)[0];
      const res = await save("1.5");
      assertEquals(res.status, 302);
      assertEquals(await row(), { bio: "new bio", pref_weight: 1.5 });
      await sql`update usr set bio = 'old bio' where name = 'john_doe'`;
      for (const bad of ["3", "abc", "", "0x1"]) {
        const r = await save(bad);
        assertEquals(r.status, 400, `weight ${bad}`);
        assertStringIncludes(await r.text(), "Expected a number from 0 to 2");
        assertEquals(await row(), { bio: "old bio", pref_weight: 1.5 }, `weight ${bad} changed the row`);
      }
      // A form loaded before the slider existed, or an API caller, sends no pref_weight; a weight-only post sends no bio.
      assertEquals((await save(undefined, "bio only")).status, 302);
      assertEquals(await row(), { bio: "bio only", pref_weight: 1.5 });
      for (const edge of [0.5, 0, 2]) {
        assertEquals((await save(String(edge), null)).status, 302);
        assertEquals(await row(), { bio: "bio only", pref_weight: edge });
      }
      for (const bad of ["", "x".repeat(4097)]) {
        const r = await save(undefined, bad);
        assertEquals(r.status, 400, `bio of ${bad.length}`);
        assertStringIncludes(await r.text(), "Expected a bio of 1 to 4096 characters");
      }
      await sql`update usr set pref_weight = 1 where name = 'john_doe'`;
    });

    await t.step("custodial user sees key download and delete confirm", async () => {
      await sql`update usr set seckey_enc = ${new Uint8Array([0])} where name = 'john_doe'`;
      const res = await app.request("/u", { headers: { cookie } });
      const html = await res.text();
      assertEquals(html.includes(`href="/key"`), true);
      assertEquals(html.includes(`action="/key/delete"`), true);
      assertEquals(html.includes("<summary>"), true);
      for (const s of ["~/.ding/key.json", "cannot reply"]) assertStringIncludes(html, s);
    });

    await t.step("public profile hides account controls; JSON shape unchanged", async () => {
      const res = await app.request("/u/john_doe");
      const html = await res.text();
      assertEquals(html.includes("@john_doe"), true);
      assertEquals(html.includes(`href="/c?usr=john_doe"`), true);
      assertEquals(html.includes(`action="/logout"`), false);
      assertEquals(html.includes(`action="/invite"`), false);
      assertEquals(html.includes(`href="/key"`), false);
      const jres = await app.request("http://api.ding.bar/u/john_doe");
      const j = await jres.json();
      assertEquals(j.name, "john_doe");
      assertEquals("pubkey" in j, false);
      assertEquals("custodial" in j, false);
      assertEquals("seckey_enc" in j, false);
    });

    await t.step("owner sees a pointer from public profile back to /u", async () => {
      const res = await app.request("/u/john_doe", { headers: { cookie } });
      const html = await res.text();
      assertEquals(html.includes("your public profile"), true);
      const other = await (await app.request("/u/John_Doe", { headers: { cookie } })).text(); // names are citext
      assertEquals(other.includes("your public profile"), true);
    });

    await t.step("POST /invite creates invitee, sends email, hub lists it as pending", async () => {
      const body = fd({ email: "friend@example.com" });
      const res = await app.request("/invite", { method: "POST", body, headers: { cookie } });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/u");
      assertEquals(sentEmails.at(-1)?.to, "friend@example.com");
      const hub = await app.request("/u", { headers: { cookie } });
      const html = await hub.text();
      assertEquals(html.includes("2 of 4 used"), true);
      assertEquals(html.includes("(pending)"), true);
    });

    await t.step(
      "an invited person picks a username with the password, and what named the placeholder follows",
      async () => {
        const email = "friend@example.com";
        const [{ name: old }] = await sql`select name::text from usr where email = ${email}`;
        const link = async (email: string) => {
          const token = await emailToken(new Date(), email);
          const url = `/password?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`;
          const form = async () => (await app.request(url)).text();
          const set = (fields: Record<string, string>) =>
            app.request("/password", { method: "POST", body: fd({ email, token, password: "password1!", ...fields }) });
          return { form, set };
        };
        const john = basic("john@example.com", "password1!");
        const post = async (body: string, tags: string) =>
          cidFromLocation(
            (await app.request("/c", { method: "POST", body: fd({ body, tags }), headers: john })).headers
              .get("location")!,
          );
        const dm = await post("a private hello", `@${old} @jane_doe`);
        const mention = await post(`thanks @${old}`, "#thanks");
        const others = await post("for jane only", "@jane_doe");
        // john follows the placeholder, and jane voted on both names before the second one had an account.
        await sql`insert into pref (uid, kind, val, vote) values
        ('john_doe', 'usr', ${old}, 1), ('jane_doe', 'usr', ${old}, 1), ('jane_doe', 'usr', 'New_Friend', -1)`;

        const first = await link(email);
        for (let i = 0; i < 2; i++) assertStringIncludes(await first.form(), `name="name"`); // opened twice
        // A name that is missing, malformed, or taken in another letter case sets nothing, and the link still works.
        for (
          const [fields, why] of [
            [{}, "username of 4 to 32"],
            [{ name: "a b" }, "username of 4 to 32"],
            [{ name: "JANE_doe" }, "already taken"],
          ] as const
        ) {
          const res = await first.set(fields);
          assertEquals([res.status, res.headers.get("set-cookie")], [400, null], why);
          assertStringIncludes(await res.text(), why);
          assertEquals([...await sql`select name, password, email_verified_at from usr where email = ${email}`], [
            { name: old, password: null, email_verified_at: null },
          ]);
        }
        const res = await first.set({ name: "New_Friend" });
        assertEquals(res.status, 302);
        const cookie = res.headers.get("set-cookie")!.split(";")[0];
        assertStringIncludes(await (await app.request("/u", { headers: { cookie } })).text(), "@New_Friend");
        assertEquals((await sql`select 1 from usr where name = ${old}`).length, 0);
        assertEquals((await sql`select usrs from com where cid = ${dm}`)[0].usrs.toSorted(), [
          "New_Friend",
          "jane_doe",
        ]);
        assertEquals((await sql`select mentions from com where cid = ${mention}`)[0].mentions, ["new_friend"]);
        const read = async (cid: number) => (await app.request(`/c/${cid}`, { headers: { cookie } })).status;
        assertEquals([await read(dm), await read(others)], [200, 404]);
        const inbox = await (await app.request("/n", { headers: { cookie } })).text();
        for (const s of ["a private hello", "thanks"]) assertStringIncludes(inbox, s);
        assertEquals([...await sql`select uid, val, vote from pref where kind = 'usr' order by uid`], [
          { uid: "jane_doe", val: "New_Friend", vote: 1 },
          { uid: "john_doe", val: "New_Friend", vote: 1 },
        ]);
        await sql`delete from pref`;

        // The name is chosen once: a later reset link has no username field, and neither has a self-signup's first link.
        assertEquals((await (await link(email)).form()).includes(`name="name"`), false);
        await app.request("/signup", { method: "POST", body: fd({ name: "self_made", email: "self@example.com" }) });
        const own = await link("self@example.com");
        const form = await own.form();
        assertEquals([form.includes(`name="password"`), form.includes(`name="name"`)], [true, false]);
        assertEquals((await own.set({})).status, 302);
        assertEquals((await sql`select name from usr where email = 'self@example.com'`)[0].name, "self_made");
      },
    );

    await t.step("POST /invite 400s on a value that usr_email_check refuses, and creates nobody", async () => {
      for (
        const [email, why] of [
          ["notanemail", "malformed"],
          ["a@b", "received 3"],
          ["x".repeat(60) + "@example.com", "received 72"],
        ]
      ) {
        const res = await app.request("/invite", { method: "POST", body: fd({ email }), headers: { cookie } });
        assertEquals([email, res.status], [email, 400]);
        assertStringIncludes(await res.text(), why);
        assertEquals((await sql`select 1 from usr where email = ${email}`).length, 0);
      }
    });

    await t.step(
      "POST /invite with a failed email points at /forgot, because a second /invite sends nothing",
      async () => {
        const { send } = mResend.emails;
        let signal: AbortSignal | undefined;
        mResend.emails.send = (_msg, opts) => {
          signal = opts?.signal;
          return Promise.resolve({ data: null, error: { message: "resend down" } });
        };
        try {
          await logged(async () => {
            const body = fd({ email: "unsent@example.com" });
            const res = await app.request("/invite", { method: "POST", body, headers: { cookie } });
            assertEquals(res.status, 502);
            assertStringIncludes(await res.text(), "enter that email at /forgot");
            assertEquals(signal instanceof AbortSignal, true); // the send has a time limit
          });
        } finally {
          mResend.emails.send = send;
        }
      },
    );

    await t.step("POST /invite duplicate email surfaces an error banner, not silent success", async () => {
      const body = fd({
        email: "jane@example.com", // already registered
      });
      const res = await app.request("/invite", { method: "POST", body, headers: { cookie } });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/u?error=already_invited");
      const hub = await app.request("/u?error=already_invited", { headers: { cookie } });
      assertEquals((await hub.text()).includes("already has an account"), true);
      const api = await app.request("http://api.ding.bar/invite", {
        method: "POST",
        body: fd({ email: "jane@example.com" }),
        headers: { cookie },
      });
      assertEquals(api.status, 409);
      assertStringIncludes((await api.json()).error, "already has an account");
    });
  }),
);

//// EMBED TESTS //////////////////////////////////////////////////////////////

Deno.test(
  "embed widget (/embed)",
  pgtest((sql) => async (t) => {
    // Direct inserts (not POST /c) so resolveThumbnail never fetches the URL.
    const [{ cid }] = await sql`
      insert into com (created_by, body, tags, domains)
      values ('john_doe', 'great read https://example.com/article discuss', '{reading}', '{example.com}')
      returning cid`;
    await sql`insert into com (parent_cid, created_by, body) values (${cid}, 'jane_doe', 'i agree completely')`;
    await sql`
      insert into com (parent_cid, created_by, body, orgs) values (${cid}, 'BugHunter42', 'org-only aside', '{secret}')`;
    await sql`
      insert into com (parent_cid, created_by, body, usrs) values (${cid}, 'john_doe', 'psst a dm aside', '{jane_doe}')`;
    await sql`
      insert into com (parent_cid, body, hash, author_id)
      values (${cid}, 'a foreign aside', ${"a".repeat(64)}, ${"b".repeat(64)})`;
    await sql`
      insert into com (created_by, body, tags, orgs, domains)
      values ('john_doe', 'secret scoop about https://example.com/article', '{reading}', '{secret}', '{example.com}')`;

    await t.step("renders matching public post, its comments, and click-through", async () => {
      const res = await app.request("/embed?url=https://example.com/article");
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("content-security-policy"), "frame-ancestors *");
      assertEquals(res.headers.get("x-robots-tag"), "noindex");
      const html = await res.text();
      assertEquals(html.includes("great read"), true);
      assertEquals(html.includes("i agree completely"), true);
      assertStringIncludes(html, `<p class="note-sm">@bbbbbbbb</p>`); // a foreign author's id, as Meta shows it
      assertEquals(html.includes(`https://ding.bar/c/${cid}`), true);
      assertEquals(html.includes("secret scoop"), false); // org-scoped post never leaks
      assertEquals(html.includes("org-only aside"), false); // org child under a public root never leaks
      assertEquals(html.includes("psst a dm aside"), false); // DM child under a public root never leaks
      assertEquals(html.includes(`class="brand"`), false); // no site layout inside the iframe
    });

    await t.step("a long run of slashes in ?url= does not block the server", async () => {
      const start = performance.now();
      await (await app.request(`/embed?url=https://x.example/${"/".repeat(64_000)}a`)).body?.cancel();
      assertEquals(performance.now() - start < 1000, true); // a quadratic regex took over 3 s
    });

    await t.step("a link to a longer URL is another page; prose around the URL is not", async () => {
      const shown = async (url: string, body: string) => {
        const [{ cid }] = await sql`
          insert into com (created_by, body, tags, domains) values ('john_doe', ${body}, '{reading}', ${
          extractDomains(body)
        }) returning cid`;
        const html = await (await app.request(`/embed?url=${encodeURIComponent(url)}`)).text();
        await sql`delete from com where cid = ${cid}`;
        return html.includes(`https://ding.bar/c/${cid}`);
      };
      const page = "https://pages.example/post";
      for (
        const rest of [
          "2",
          "-2",
          "/sub",
          "?utm=1",
          "/?utm=1",
          ".html",
          "_2",
          "_(x)",
          "@2",
          "/@user/p",
          "/$1",
          "/(b)",
          "/'b'",
        ]
      ) {
        assertEquals([rest, await shown(page, `see ${page}${rest}`)], [rest, false]);
      }
      for (
        const rest of [
          "",
          "/",
          ".",
          ", and",
          ") ok",
          "#a",
          "`",
          "_",
          "**",
          "/**",
          "/) ok",
          "”",
          "—so",
          "…",
          `2 and ${page}`,
        ]
      ) {
        assertEquals([rest, await shown(page, `see ${page}${rest}`)], [rest, true]);
      }
      // The home page's widget does not collect every link on the site.
      assertEquals(await shown("https://pages.example/", `see ${page}`), false);
      assertEquals(await shown("https://pages.example/", "see https://pages.example/"), true);
      // The post is stored under dot.example, so the read must drop the dot too.
      assertEquals(await shown("https://dot.example./a", "see https://dot.example./a"), true);
    });

    await t.step("missing or invalid ?url= → 400 with the iframe snippet", async () => {
      for (const path of ["/embed", "/embed?url=notaurl"]) {
        const res = await app.request(path);
        assertEquals(res.status, 400);
        assertEquals((await res.text()).includes("&lt;iframe"), true);
      }
    });

    await t.step("no matches → empty state linking prefilled compose", async () => {
      const res = await app.request("/embed?url=https://nomatch.example/x");
      assertEquals(res.status, 200);
      const html = await res.text();
      assertEquals(html.includes("no discussion yet"), true);
      assertEquals(html.includes("https://ding.bar/?www=nomatch.example&body=https%3A%2F%2Fnomatch.example%2Fx"), true);
    });
  }),
);

Deno.test(
  "thread children respect the visibility ACL",
  pgtest((sql) => async (t) => {
    await sql`insert into com (parent_cid, created_by, body, usrs) values (301, 'john_doe', 'dm aside for jane', '{jane_doe}')`;
    await sql`insert into com (parent_cid, created_by, body, orgs) values (301, 'BugHunter42', 'secret org aside', '{secret}')`;

    await t.step("stranger sees neither DM nor org children under a public root", async () => {
      const html = await (await app.request("/c/301")).text();
      assertEquals(html.includes("dm aside for jane"), false);
      assertEquals(html.includes("secret org aside"), false);
    });

    await t.step("DM recipient and org member see their own", async () => {
      const jane = await loginCookie("jane@example.com");
      const janeHtml = await (await app.request("/c/301", { headers: { cookie: jane } })).text();
      assertEquals(janeHtml.includes("dm aside for jane"), true);
      assertEquals(janeHtml.includes("secret org aside"), false); // jane has no orgs
      const john = await loginCookie("john@example.com");
      const johnHtml = await (await app.request("/c/301", { headers: { cookie: john } })).text();
      assertEquals(johnHtml.includes("secret org aside"), true); // orgs_r = {secret}
    });

    await t.step("a foreign author shows a short id and a ✓ on every page and at every depth", async () => {
      const [id, john] = ["b".repeat(64), await loginCookie("john@example.com")];
      await sql`insert into dht (k, kind, pubkey, ts, sig, val, target) values ('m', 'mark', ${ORG.pub}, 1, ${
        "0".repeat(128)
      },
        ${sql.json({ mark: { v: "email", exp: nowSec() + YEAR } })}, ${id})`;
      const [{ cid }] = await sql`insert into com (body, tags, mentions, author_id)
        values ('root @john_doe', '{far}', '{john_doe}', ${id}) returning cid`;
      const [ch] =
        await sql`insert into com (parent_cid, body, author_id) values (${cid}, 'child', ${id}) returning cid`;
      await sql`insert into com (parent_cid, body, author_id) values (${ch.cid}, 'grandchild', ${id})`;
      for (
        const [url, headers, n] of [
          [`/c/${cid}`, {}, 3],
          ["/?tag=far", {}, 1],
          ["/?tag=far", { cookie: john }, 1], // the personalized window
          ["/n", { cookie: john }, 1],
        ] as [string, Record<string, string>, number][]
      ) {
        const html = await (await app.request(url, { headers })).text();
        const signed = html.match(/title="verified">✓<\/span><span class="author-foreign">@bbbbbbbb</g);
        assertEquals([url, signed?.length], [url, n]);
      }
    });

    await t.step("GET /?body= prefills the compose textarea", async () => {
      const cookie = await loginCookie("john@example.com");
      const html = await (await app.request("/?body=https%3A%2F%2Fnomatch.example%2Fx", { headers: { cookie } }))
        .text();
      assertEquals(html.includes("https://nomatch.example/x"), true);
      // /embed links here, and its reader is often logged out. The login page then brings the URL back.
      const anon = await app.request("/?www=nomatch.example&body=x");
      assertEquals([anon.status, anon.headers.get("location")], [
        302,
        `/u?next=${encodeURIComponent("/?www=nomatch.example&body=x")}`,
      ]);
    });
  }),
);

//// VIDEO TESTS //////////////////////////////////////////////////////////////

Deno.test("formatBody video urls", async (t) => {
  await t.step("bare .mp4 url renders muted looping video plus anchor", () => {
    const out = render("watch https://x.com/clip.mp4 now");
    assertEquals(out.includes("<video"), true);
    assertEquals(out.includes(`src="https://x.com/clip.mp4"`), true);
    assertEquals(out.includes(`class="pre-img"`), true);
    for (const attr of ["muted", "loop", "autoplay", "playsinline", `preload="metadata"`])
      assertEquals(out.includes(attr), true, `missing ${attr}: ${out}`);
    assertEquals(out.includes(`<a href="https://x.com/clip.mp4">`), true);
  });

  await t.step(".webm renders video", () => {
    assertEquals(render("https://x.com/clip.webm").includes("<video"), true);
  });

  await t.step("markdown link to video renders video plus visible link", () => {
    const out = render("[clip](https://x.com/clip.mp4)");
    assertEquals(out.includes("<video"), true);
    assertEquals(out.includes(">clip<"), true);
  });

  await t.step("trailing punctuation is trimmed before matching", () => {
    const out = render("see https://x.com/clip.mp4.");
    assertEquals(out.includes(`src="https://x.com/clip.mp4"`), true);
  });

  await t.step("non-video suffix does not render video", () => {
    assertEquals(render("https://x.com/clip.mp4x").includes("<video"), false);
    assertEquals(render("https://x.com/page").includes("<video"), false);
  });
});

//// SUMMONER LOOP ////////////////////////////////////////////////////////////

// Reproduces the reported bug: bot_summoner leaves a bare "@bot_cowsay" comment on a
// fresh post, and the summoned bot must answer it. Runs the REAL cowsay bot function
// against the real /c semantics — only the transport is in-process.
Deno.test(
  "summoner loop: a bare @bot mention comment gets answered",
  pgtest((sql) => async (t) => {
    await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by) values
      ('bot_summoner', 'bot-summoner@ding.bar', 'hashed:sumpw!', 'beep', now(), 'john_doe'),
      ('bot_cowsay', 'bot-cowsay@ding.bar', 'hashed:cowpw!', 'moo', now(), 'john_doe')`;

    const rootBody = fd({ body: "please draw me a cow, internet", tags: "#bots" });
    const rootRes = await app.request("/c", {
      method: "POST",
      body: rootBody,
      headers: basic("john@example.com", "password1!"),
    });
    const rootCid = cidFromLocation(rootRes.headers.get("location")!);

    Deno.env.set("BOT_SUMMONER_EMAIL", "bot-summoner@ding.bar");
    Deno.env.set("BOT_SUMMONER_PASSWORD", "sumpw!");
    const sumApi = (await botApi("SUMMONER"))!;
    Deno.env.set("BOT_COWSAY_EMAIL", "bot-cowsay@ding.bar");
    Deno.env.set("BOT_COWSAY_PASSWORD", "cowpw!");
    const cowApi = (await botApi("COWSAY"))!;

    await t.step("summon comment lands and carries the mention", async () => {
      assertEquals(await reply(sumApi, rootCid, "@bot_cowsay"), true);
      const [row] = await sql`select mentions from com where created_by = 'bot_summoner'`;
      assertEquals(row.mentions, ["bot_cowsay"]);
    });

    await t.step("cowsay answers the summon with the parent's text", async () => {
      await cowsayBot(cowApi);
      const replies = await sql`select body from com where created_by = 'bot_cowsay'`;
      assertEquals(replies.length, 1, "cowsay did not answer the summon");
      assertEquals(replies[0].body.includes("please draw me a"), true, replies[0].body);
    });
  }),
);

// summoner's 2h self-throttle: its gap probe must read the NEWEST own comment. Without
// sort=new the probe gets the default hot sort — an old-but-hot comment reads as "last
// post 3h ago" every tick, and summoner summons every 5 minutes instead of every 2 hours
// (observed in prod: ~400 summons in 3 days).
Deno.test(
  "summoner throttles on its newest comment, not its hottest",
  pgtest((sql) => async (t) => {
    await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by) values
      ('bot_summoner', 'bot-summoner@ding.bar', 'hashed:sumpw!', 'beep', now(), 'john_doe')`;
    // old-but-hot comment (score = now) vs fresh-but-cold comment (score = 2 days ago)
    await sql`insert into com (parent_cid, created_by, body, created_at, score)
      values (301, 'bot_summoner', '@bot_cowsay', now() - interval '3 hours', now())`;
    await sql`insert into com (parent_cid, created_by, body, created_at, score)
      values (302, 'bot_summoner', '@bot_cowsay', now() - interval '1 minute', now() - interval '2 days')`;

    Deno.env.set("BOT_SUMMONER_EMAIL", "bot-summoner@ding.bar");
    Deno.env.set("BOT_SUMMONER_PASSWORD", "sumpw!");
    const api = (await botApi("SUMMONER"))!;

    await t.step("a 1-minute-old comment means the run skips", async () => {
      const before = (await sql`select count(*)::int as n from com where created_by = 'bot_summoner'`)[0].n;
      await BOTS["summoner"](api);
      const after = (await sql`select count(*)::int as n from com where created_by = 'bot_summoner'`)[0].n;
      assertEquals(after, before, "summoner posted despite a fresh comment — gap probe read the wrong row");
    });
  }),
);

//// IMAGE MENTION BOTS ////////////////////////////////////////////////////////

// Reproduces https://ding.bar/c/92802: bot_summoner left a bare "@bot_pixel" on a post whose image
// was uploaded through POST /i, and the image bot never answered. Image fetches of i.ding.bar go straight to R2 through
// directImageUrl, which skips the round trip to this same server. A run without R2_PUBLIC_URL fetches i.ding.bar
// normally.
Deno.test(
  "imageMentionBot fetches i.ding.bar images from R2, not from its own origin",
  pgtest((sql) => async (t) => {
    await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by) values
      ('bot_summoner', 'bot-summoner@ding.bar', 'hashed:sumpw!', 'beep', now(), 'john_doe'),
      ('bot_pixel', 'bot-pixel@ding.bar', 'hashed:pixpw!', 'art', now(), 'john_doe')`;

    Deno.env.set("BOT_SUMMONER_EMAIL", "bot-summoner@ding.bar");
    Deno.env.set("BOT_SUMMONER_PASSWORD", "sumpw!");
    const sumApi = (await botApi("SUMMONER"))!;
    Deno.env.set("BOT_PIXEL_EMAIL", "bot-pixel@ding.bar");
    Deno.env.set("BOT_PIXEL_PASSWORD", "pixpw!");
    const pixApi = (await botApi("PIXEL"))!;

    // Each step starts from an empty thread. A skipped or failed mention is deliberately never
    // marked answered, so without this the leftovers from earlier steps get retried in later ones.
    // One statement, so the self-referencing parent_cid FK is checked only after both are gone.
    const reset = () => sql`delete from com where created_by in ('john_doe', 'bot_summoner', 'bot_pixel')`;

    // Summon on a comment, so the image has to resolve one level up from the parent root — the
    // exact shape of the reported post.
    const summon = async (imageUrl: string) => {
      const body = fd({ body: `Holocloth\n\nhttps://holocloth.example\n\n${imageUrl}`, tags: "#pics" });
      const res = await app.request("/c", {
        method: "POST",
        body,
        headers: basic("john@example.com", "password1!"),
      });
      const cid = cidFromLocation(res.headers.get("location")!);
      assertEquals(await reply(sumApi, cid, "@bot_pixel"), true);
      return cid;
    };

    // The bot Api goes straight at the database, so only the outbound image fetch is stubbed here.
    const withImageFetch = async (
      handler: (url: string) => Response,
      body: () => Promise<void>,
    ): Promise<string[]> => {
      const orig = globalThis.fetch;
      const seen: string[] = [];
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (/\.(png|jpe?g|gif|webp|svg)$/i.test(new URL(url).pathname)) {
          seen.push(url);
          return Promise.resolve(handler(url));
        }
        return orig(input as RequestInfo, init);
      }) as typeof fetch;
      try {
        await body();
      } finally {
        globalThis.fetch = orig;
      }
      return seen;
    };

    const prevR2 = Deno.env.get("R2_PUBLIC_URL");
    Deno.env.set("R2_PUBLIC_URL", "https://r2-pub.example");
    const png = () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 });

    try {
      await t.step("an i.ding.bar image is fetched from the R2 origin and answered", async () => {
        await reset();
        await summon("https://i.ding.bar/UUvGLX1G.png");
        const seen = await withImageFetch(
          png,
          () => imageMentionBot(pixApi, { transform: () => Promise.resolve("⣿⣿⣿") }),
        );
        assertEquals(seen, ["https://r2-pub.example/i/UUvGLX1G.png"]);
        const replies = await sql`select body from com where created_by = 'bot_pixel'`;
        assertEquals(replies.length, 1, "image bot did not answer the summon");
        assertEquals(replies[0].body, "⣿⣿⣿");
      });

      // The old harness console.error'd and continued, so a run where every image bounced
      // reported green to the fleet and re-burned the same work every 5-minute tick for 4h.
      await t.step("a run where every image bounces throws", async () => {
        await reset();
        await summon("https://i.ding.bar/DEADBEEF.png");
        let err: Error | null = null;
        await withImageFetch(() => new Response("nope", { status: 500 }), async () => {
          await imageMentionBot(pixApi, { transform: () => Promise.resolve("x") })
            .catch((e) => err = e);
        });
        assertExists(err, "imageMentionBot swallowed a run where nothing landed");
        assertStringIncludes((err as Error).message, "none landed");
        assertStringIncludes((err as Error).message, "HTTP 500");
        assertEquals((await sql`select cid from com where created_by = 'bot_pixel'`).length, 0);
      });

      // A user chooses the image URL, so a post must not aim the bot at cloud metadata or the LAN.
      await t.step("a mention whose image is a private address is refused before any fetch", async () => {
        await reset();
        await summon("http://169.254.169.254/x.png");
        let err: Error | null = null;
        const seen = await withImageFetch(png, async () => {
          await imageMentionBot(pixApi, { transform: () => Promise.resolve("x") }).catch((e) => err = e);
        });
        assertExists(err, "imageMentionBot fetched a private address");
        assertStringIncludes((err as Error).message, "not a public address");
        assertEquals(seen, []);
        assertEquals((await sql`select cid from com where created_by = 'bot_pixel'`).length, 0);
      });

      // One unreachable image must not abort the mentions behind it.
      await t.step("one bad image does not block the rest of the run", async () => {
        await reset();
        await summon("https://i.ding.bar/BADBAD01.png");
        await summon("https://i.ding.bar/GOODGOOD.png");
        const seen = await withImageFetch(
          (url) =>
            url.includes("BADBAD01")
              ? (() => {
                throw new TypeError("redirect count exceeded");
              })()
              : png(),
          () => imageMentionBot(pixApi, { transform: () => Promise.resolve("⡇") }),
        );
        assertEquals(seen.length, 2);
        const replies = await sql`select body from com where created_by = 'bot_pixel'`;
        assertEquals(replies.length, 1, "the good mention was skipped after the bad one");
      });

      // A mention with no image anywhere is a legitimate decline, not a failure.
      await t.step("no image found is a silent skip, not a throw", async () => {
        await reset();
        const body = fd({ body: "no pictures here @bot_pixel", tags: "#pics" });
        await app.request("/c", { method: "POST", body, headers: basic("john@example.com", "password1!") });
        const seen = await withImageFetch(
          png,
          () => imageMentionBot(pixApi, { transform: () => Promise.resolve("x") }),
        );
        assertEquals(seen, []);
        assertEquals((await sql`select cid from com where created_by = 'bot_pixel'`).length, 0);
      });
    } finally {
      if (prevR2) Deno.env.set("R2_PUBLIC_URL", prevR2);
      else Deno.env.delete("R2_PUBLIC_URL");
    }
  }),
);

//// LABEL PREF TESTS //////////////////////////////////////////////////////////

// A pref is a label plus a vote: (uid, kind, val) is the primary key, so re-sending the
// same vote clears it and the opposite vote replaces it. ▲ is public (follower counts,
// mutuals); ▼ is private to the voter and must not surface anywhere else.
Deno.test(
  "label prefs",
  pgtest((sql) => async (t) => {
    const jAuth = basic("john@example.com", "password1!");
    const janeAuth = basic("jane@example.com", "password1!");
    const vote = (label: string, v: string, headers: Record<string, string> = jAuth) => {
      const f = fd({ label, vote: v });
      return app.request("/p", { method: "POST", body: f, headers });
    };
    const rows = (uid = "john_doe") =>
      sql`select kind, val::text, vote from pref where uid = ${uid} order by kind, val`;

    await t.step("▲ a #tag, @user and ~domain writes one row each", async () => {
      for (const [l, v] of [["#humor", "1"], ["@jane_doe", "1"], ["~arxiv.org", "-1"]])
        assertEquals((await vote(l, v)).status, 302);
      assertEquals([...await rows()], [
        { kind: "tag", val: "humor", vote: 1 },
        { kind: "usr", val: "jane_doe", vote: 1 },
        { kind: "www", val: "arxiv.org", vote: -1 },
      ]);
    });

    // The write path normalizes `www.`, so the read path must too — otherwise the button on
    // /c?www=www.arxiv.org renders un-voted, and clicking the ▲ silently DELETES the pref.
    await t.step("a ~domain vote reads back the same on both host spellings", async () => {
      await sql`delete from pref where uid = 'john_doe' and kind = 'www'`;
      await vote("~www.arxiv.org", "1");
      for (const q of ["arxiv.org", "www.arxiv.org"]) {
        const html = await (await app.request(`/c?www=${q}`, { headers: jAuth })).text();
        assertStringIncludes(html, "reaction reacted", `?www=${q} showed the vote as unset`);
      }
    });

    await t.step("~www.host and ~host collapse to the same row", async () => {
      await vote("~www.example.org", "1");
      assertEquals(
        [...await sql`select val::text, vote from pref where uid = 'john_doe' and kind = 'www' and val = 'example.org'`],
        [{ val: "example.org", vote: 1 }],
      );
      await vote("~example.org", "1"); // same row -> toggles the first one off
      assertEquals(
        (await sql`select 1 from pref where uid = 'john_doe' and kind = 'www' and val = 'example.org'`).length,
        0,
      );
    });

    await t.step("@user prefs are case-insensitive (citext), like usr.name", async () => {
      await sql`delete from pref where uid = 'john_doe' and kind = 'usr'`;
      await vote("@jane_doe", "1");
      await vote("@JANE_DOE", "-1"); // same row, so this replaces rather than adding a second
      assertEquals(
        [...await sql`select val::text, vote from pref where uid = 'john_doe' and kind = 'usr'`],
        [{ val: "jane_doe", vote: -1 }],
      );
    });

    // `kind = 'org'` could never appear (the check constraint forbids it), so asserting its
    // absence proves nothing — assert instead that the table did not move at all.
    await t.step("*org and bare text are rejected with a message naming the input", async () => {
      const before = [...await rows()];
      for (const bad of ["*secret", "hello", "", "#humor @jane_doe", "#"]) {
        const res = await vote(bad, "1");
        assertEquals(res.status, 400, `expected 400 for label "${bad}"`);
        assertStringIncludes(await res.text(), bad || "exactly one");
      }
      // A NUL would otherwise reach the driver and surface as an opaque 500.
      const nul = await vote("#a\u0000b", "1");
      assertEquals(nul.status, 400);
      assertStringIncludes(await nul.text(), "NUL byte");
      assertEquals([...await rows()], before, "a rejected label still wrote a row");
    });

    // ~domain has a closed vocabulary: extractDomains only ever produces bare hostnames, so a
    // URL/path/scheme pref would be accepted and then never match anything.
    await t.step("~domain must be a bare hostname", async () => {
      const before = [...await rows()];
      for (const bad of ["~https://arxiv.org", "~arxiv.org/abs/1", "~.", "~-", "~localhost"]) {
        const res = await vote(bad, "1");
        assertEquals(res.status, 400, `expected 400 for label "${bad}"`);
        assertStringIncludes(await res.text(), "is not a hostname");
      }
      assertEquals([...await rows()], before);
    });

    await t.step(
      "a label too long for the index is a 400, and an older row with one can still be cleared",
      async () => {
        const host = "a.".repeat(126) + "aa"; // 254 characters
        for (const [bad, max] of [["#" + "é".repeat(101), 100], ["~" + host, 253]] as const) {
          const res = await vote(bad, "1");
          assertEquals(res.status, 400);
          assertStringIncludes(await res.text(), `expected at most ${max} characters, received ${max + 1}`);
        }
        for (const fits of ["#" + "é".repeat(100), "~" + host.slice(2)])
          for (const _ of ["set", "clear"]) assertEquals((await vote(fits, "1")).status, 302);
        const old = "o".repeat(200);
        await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', ${old}, 1)`;
        assertEquals((await vote("#" + old, "1")).status, 302);
        assertEquals((await sql`select 1 from pref where val = ${old}`).length, 0);
      },
    );

    await t.step("a vote other than 1 / -1 is rejected", async () => {
      for (const v of ["0", "5", "up", ""]) {
        const res = await vote("#votecheck", v);
        assertEquals(res.status, 400, `expected 400 for vote "${v}"`);
        assertStringIncludes(await res.text(), "▲");
      }
      assertEquals((await sql`select 1 from pref where val = 'votecheck'`).length, 0);
    });

    await t.step("voting on yourself is refused; an unknown @user 404s", async () => {
      const self = await vote("@JOHN_DOE", "1"); // citext, so the check can't be case-dodged
      assertEquals(self.status, 400);
      assertStringIncludes(await self.text(), "cannot follow or mute yourself");
      const missing = await vote("@nosuchuser", "1");
      assertEquals(missing.status, 404);
      assertStringIncludes(await missing.text(), "no user named @nosuchuser");
      assertEquals((await sql`select 1 from pref where uid = 'john_doe' and val = 'john_doe'`).length, 0);
    });

    // refBack sanitizes the Referer, and `https://host//evil.com` passes a bare host check
    // while its pathname is a protocol-relative URL browsers follow off-site.
    await t.step("a protocol-relative Referer cannot redirect off-site", async () => {
      const f = fd({ label: "#refcheck", vote: "1" });
      const res = await app.request("/p", {
        method: "POST",
        body: f,
        headers: { ...jAuth, referer: "http://localhost//evil.example", host: "localhost" },
      });
      assertEquals(res.status, 302);
      assertEquals(res.headers.get("location"), "/", "an off-site redirect escaped refBack");
    });

    // #tag is free-form by design — it names content, not an account. A 302 alone would also
    // be returned by a write that silently did nothing, so assert the rows.
    await t.step("unknown #tags and ~domains are accepted and stored", async () => {
      assertEquals((await vote("#nobodyhasusedthis", "1")).status, 302);
      assertEquals((await vote("~nowhere.invalid", "1")).status, 302);
      assertEquals(
        [
          ...await sql`select kind, val::text from pref
                       where uid = 'john_doe' and val in ('nobodyhasusedthis', 'nowhere.invalid') order by kind`,
        ],
        [{ kind: "tag", val: "nobodyhasusedthis" }, { kind: "www", val: "nowhere.invalid" }],
      );
    });

    await t.step("anonymous POST /p redirects to login and writes nothing", async () => {
      const f = fd({ label: "#anonshouldnotwrite", vote: "1" });
      const res = await app.request("/p", { method: "POST", body: f });
      assertEquals(res.status, 302);
      assertStringIncludes(res.headers.get("location") ?? "", "/u");
      // pref.uid is NOT NULL, so `where uid is null` could never match. Use a label no other
      // step touches, so this measures the anonymous write and not leftover state.
      assertEquals((await sql`select 1 from pref where val = 'anonshouldnotwrite'`).length, 0);
    });

    // pref.val has no FK (a partial one isn't expressible), so following an account that is
    // later deleted — ding-prune-unverified does exactly that — leaves the row behind. If the
    // un-follow also validated existence, the chip on /u would 404 forever and "N following"
    // would never settle. Only creating a pref may require the target to exist.
    await t.step("a follow of a since-deleted user can still be removed", async () => {
      await sql`delete from pref where uid = 'john_doe' and kind = 'usr'`;
      await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by)
                values ('ghostuser', 'ghost@example.com', 'x', 'x', now(), 'john_doe')`;
      assertEquals((await vote("@ghostuser", "1")).status, 302);
      await sql`delete from usr where name = 'ghostuser'`;
      assertEquals((await sql`select 1 from pref where uid = 'john_doe' and val = 'ghostuser'`).length, 1);
      assertEquals((await vote("@ghostuser", "1")).status, 302, "the un-follow was rejected");
      assertEquals((await sql`select 1 from pref where uid = 'john_doe' and val = 'ghostuser'`).length, 0);
    });

    await t.step("deleting a user cascades their prefs away", async () => {
      await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by)
                values ('pref_goner', 'goner@x.com', 'x', 'x', now(), 'john_doe')`;
      await sql`insert into pref (uid, kind, val, vote) values ('pref_goner', 'tag', 'humor', 1)`;
      await sql`delete from usr where name = 'pref_goner'`;
      assertEquals((await sql`select 1 from pref where uid = 'pref_goner'`).length, 0);
    });

    await t.step("mutuals appear only when both sides ▲, and vanish on un-follow", async () => {
      await sql`delete from pref`;
      const mutualsOf = async (cookie: string) => {
        const html = await (await app.request("/u", { headers: { cookie } })).text();
        return html.slice(html.indexOf("<h2>people</h2>"), html.indexOf("<h2>interests</h2>"));
      };
      const [jCookie, janeCookie] = [await loginCookie("john@example.com"), await loginCookie("jane@example.com")];

      await vote("@jane_doe", "1");
      assertStringIncludes(await mutualsOf(jCookie), "no mutuals yet", "one-sided follow is not a mutual");
      assertStringIncludes(await (await app.request("/u/jane_doe")).text(), "1 follower");

      await vote("@john_doe", "1", janeAuth);
      assertStringIncludes(await mutualsOf(jCookie), "/u/jane_doe");
      assertStringIncludes(await mutualsOf(janeCookie), "/u/john_doe");
      const profile = await (await app.request("/u/jane_doe", { headers: { cookie: jCookie } })).text();
      assertStringIncludes(profile, "mutual");
      // The hub shows your own counts, so you never have to visit /u/<yourself> to read them.
      const hub = await (await app.request("/u", { headers: { cookie: jCookie } })).text();
      assertStringIncludes(hub, "1 follower");
      assertStringIncludes(hub, "1 following");

      await vote("@jane_doe", "1"); // toggle off
      assertStringIncludes(await mutualsOf(jCookie), "no mutuals yet");
      assertStringIncludes(await mutualsOf(janeCookie), "no mutuals yet");
    });

    // ▼ is private: it must not move a follower count and must not render on the target's
    // profile for anyone but the voter. The owner and an anonymous visitor both get no vote
    // control at all, so testing only those would be vacuous — a logged-in THIRD PARTY is
    // the viewer that can actually leak, and john is the positive control.
    await t.step("a ▼ on a user is invisible to everyone else", async () => {
      await sql`delete from pref`;
      await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by)
                values ('third_party', 'third@example.com', 'hashed:password1!', 'x', now(), 'john_doe')`;
      await vote("@jane_doe", "-1");

      const seenBy = async (headers: Record<string, string>) =>
        await (await app.request("/u/jane_doe", { headers })).text();
      for (
        const [who, headers] of [["anon", {}], ["owner", janeAuth], [
          "third party",
          basic("third@example.com", "password1!"),
        ]] as const
      ) {
        const html = await seenBy(headers);
        assertStringIncludes(html, "0 followers");
        assertEquals(html.includes("reaction reacted"), false, `john's ▼ leaked to ${who}`);
      }
      // Positive control: the voter DOES see their own ▼ latched, so the check above is
      // measuring privacy rather than a vote control that never renders.
      assertStringIncludes(await seenBy(jAuth), "reaction reacted");
    });
  }),
);

Deno.test(
  "a crawler cannot make the server do unbounded work",
  pgtest((sql) => async (t) => {
    await t.step("db.ding.bar drains the log at / only, so a probe for /.env gets a 404", async () => {
      assertEquals((await app.request("http://db.ding.bar/")).status, 200);
      assertEquals((await app.request("http://db.ding.bar//?after=0")).status, 200, "a BOOTSTRAP with a final slash");
      for (const path of ["/.env", "/robots.txt", "/wp-login.php"]) {
        const res = await app.request(`http://db.ding.bar${path}`);
        assertEquals([path, res.status], [path, 404]);
        await res.body?.cancel();
      }
    });

    await t.step("an anonymous label link replaces the filters, and a logged-in one adds to them", async () => {
      await sql`insert into com (created_by, body, tags) values ('jane_doe', 'two tags', '{trapone,traptwo}')`;
      const get = async (cookie?: string) =>
        await (await app.request("/?tag=trapone", cookie ? { headers: { cookie } } : {})).text();
      const anon = await get();
      assertStringIncludes(anon, `href="/?tag=traptwo"`);
      assertEquals(anon.includes("tag=trapone&amp;tag="), false);
      assertStringIncludes(
        await get(await loginCookie("john@example.com")),
        `href="/?tag=trapone&amp;tag=traptwo"`,
      );
    });

    await t.step("?sort=top orders by the reaction total, then by age, and reads com_top_idx", async () => {
      await sql`insert into com (created_by, body, tags, c_reactions, created_at) values
        ('jane_doe', 'topsort-old',  '{topsort}', '',             now() - interval '2 hours'),
        ('jane_doe', 'topsort-new',  '{topsort}', '',             now() - interval '1 hour'),
        ('jane_doe', 'topsort-some', '{topsort}', '▲=>2',         now() - interval '4 hours'),
        ('jane_doe', 'topsort-most', '{topsort}', '▲=>2,👍=>1',   now() - interval '3 hours')`;
      for (const page of ["/", "/c"]) {
        const html = await (await app.request(`${page}?tag=topsort&sort=top`)).text();
        assertEquals(
          [...html.matchAll(/>(topsort-[a-z]+)</g)].map((m) => m[1]),
          ["topsort-most", "topsort-some", "topsort-new", "topsort-old"],
        );
      }
      const plan = await sql.begin(async (tx) => {
        await tx`set local enable_seqscan = off`;
        await tx`set local enable_sort = off`;
        return await tx`explain select cid from com where parent_cid is null and orgs = '{}' and usrs = '{}'
          order by ${orderBy("top")} limit 25`;
      });
      assertStringIncludes(JSON.stringify(plan), "com_top_idx");
    });
  }),
);

// The frontpage takes a window of the global ranking and re-sorts it by the viewer's prefs.
// Everything here is about what that must NOT disturb: anonymous viewers, other users,
// `sort=new`/`sort=top`, and deep pages.
Deno.test(
  "pref-personalized frontpage",
  pgtest((sql) => async (t) => {
    // Post titles are the first body line and each renders as `>title</a>`, so reading the
    // order off the rendered feed is what actually proves the ORDER BY.
    const feed = async (qs = "", cookie?: string) => {
      const html = await (await app.request(`/${qs}`, cookie ? { headers: { cookie } } : {})).text();
      return [...html.matchAll(/>(prefpost-[a-z]+)</g)].map((m) => m[1]);
    };

    // Three posts with distinct tags/domains/authors, scored an hour apart and a day ahead of
    // everything seeded, so they sit at the top of page 1 in a fixed order. Equal scores would
    // make the baseline a tie, and ties are ordered arbitrarily — the assertions below would
    // then be measuring the planner, not the prefs.
    const top = sql`now() + interval '1 day'`;
    await sql`insert into com (cid, created_by, body, tags, domains, created_at, score) values
      (901, 'BugHunter42', 'prefpost-alpha', '{alphatag}', '{alpha.example}', ${top},                          ${top}),
      (902, 'BugHunter42', 'prefpost-beta',  '{betatag}',  '{beta.example}',  ${top} - interval '1 hour',  ${top} - interval '1 hour'),
      (903, 'jane_doe',    'prefpost-gamma', '{gammatag}', '{gamma.example}', ${top} - interval '2 hours', ${top} - interval '2 hours')`;
    const jCookie = await loginCookie("john@example.com");
    const janeCookie = await loginCookie("jane@example.com");
    const baseline = ["prefpost-alpha", "prefpost-beta", "prefpost-gamma"];

    await t.step("a viewer with no prefs sees the global ranking", async () => {
      assertEquals(await feed(), baseline, "anonymous");
      assertEquals(await feed("", jCookie), baseline, "logged in, no prefs");
    });

    await t.step("▲ on a #tag lifts its posts, and toggling off restores the order", async () => {
      const f = fd({ label: "#betatag", vote: "1" });
      await app.request("/p", { method: "POST", body: f, headers: { cookie: jCookie } });
      // The full array, not a relative rank: indexOf returns -1 for a missing post and
      // -1 < 0 is true, so a rank comparison passes when the boosted post has vanished.
      assertEquals(await feed("", jCookie), ["prefpost-beta", "prefpost-alpha", "prefpost-gamma"]);
      await app.request("/p", { method: "POST", body: f, headers: { cookie: jCookie } });
      assertEquals(await feed("", jCookie), baseline);
    });

    await t.step("▼ on a ~domain sinks its posts", async () => {
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'www', 'alpha.example', -1)`;
      assertEquals(await feed("", jCookie), ["prefpost-beta", "prefpost-gamma", "prefpost-alpha"]);
      await sql`delete from pref where uid = 'john_doe'`;
    });

    await t.step("▲ on a @user lifts their posts (upvoting a user is following)", async () => {
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'usr', 'jane_doe', 1)`;
      assertEquals(await feed("", jCookie), ["prefpost-gamma", "prefpost-alpha", "prefpost-beta"]);
      await sql`delete from pref where uid = 'john_doe'`;
    });

    await t.step("one user's prefs never move another viewer's feed", async () => {
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', 'betatag', 1)`;
      assertEquals(await feed(), baseline, "anonymous feed shifted");
      assertEquals(await feed("", janeCookie), baseline, "jane's feed shifted");
      assertEquals((await feed("", jCookie))[0], "prefpost-beta", "john's own feed did not shift");
      await sql`delete from pref where uid = 'john_doe'`;
    });

    // `new` is chronological and `top` is most-voted. Re-ranking either would be a lie, so
    // prefs must only touch the default `hot` sort.
    // An unknown sort must behave exactly like `hot`: orderBy falls through to `score desc`
    // for anything it doesn't recognize, so the personalization branch has to agree or the
    // two silently disagree about what page the user is looking at.
    await t.step("sort=new/top ignore prefs; an unknown sort is still personalized", async () => {
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', 'betatag', 1)`;
      for (const s of ["new", "top"])
        assertEquals(await feed(`?sort=${s}`, jCookie), baseline, `sort=${s} was re-ranked`);
      const boosted = ["prefpost-beta", "prefpost-alpha", "prefpost-gamma"];
      for (const qs of ["", "?sort=hot", "?sort=HOT", "?sort=banana"])
        assertEquals(await feed(qs, jCookie), boosted, `${qs || "(default)"} took the wrong branch`);
      await sql`delete from pref where uid = 'john_doe'`;
    });

    await t.step("pref_weight scales the boost: 0 is the global order, 2 doubles it", async () => {
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', 'betatag', 1)`;
      await sql`update usr set pref_weight = 0 where name = 'john_doe'`;
      assertEquals(await feed("", jCookie), baseline, "weight 0 still re-ranked");
      await sql`delete from pref where uid = 'john_doe'`;

      // B leads A by 12h; a ▲ tag is worth 8h, so A wins only when the weight is above 1.5.
      const top = sql`now() + interval '3 days'`;
      await sql`insert into com (cid, created_by, body, tags, created_at, score) values
        (911, 'BugHunter42', 'prefpost-wa', '{wtag}',  ${top} - interval '12 hours', ${top} - interval '12 hours'),
        (912, 'BugHunter42', 'prefpost-wb', '{wother}', ${top}, ${top})`;
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', 'wtag', 1)`;
      for (const [w, want] of [[1, ["prefpost-wb", "prefpost-wa"]], [2, ["prefpost-wa", "prefpost-wb"]]] as const) {
        await sql`update usr set pref_weight = ${w} where name = 'john_doe'`;
        assertEquals((await feed("", jCookie)).slice(0, 2), [...want], `weight ${w}`);
      }
      await sql`delete from com where cid in (911, 912)`;
      await sql`delete from pref where uid = 'john_doe'`;
      await sql`update usr set pref_weight = 1 where name = 'john_doe'`;
    });

    // Paging must be a stable slice of ONE ordered list. A window whose membership grows with
    // the page is not: a row that only enters at page p sorts to the top of that page's window,
    // into a slot page p-1 already used — so it is emitted on no page at all, and the row it
    // displaced is emitted twice. Walking every page is the only way to see that. Pages past PREF_WINDOW
    // fall back to the global order, where the personalized list's tail lives, and must still return rows.
    await t.step("walking every page yields each post exactly once", async () => {
      await sql`delete from pref`;
      await sql`insert into com (created_by, body, tags, created_at, score)
                select 'BugHunter42', 'walk-' || lpad(g::text, 3, '0'), '{walktag}',
                       now() + interval '9 days' + (g || ' seconds')::interval,
                       now() + interval '9 days' + (g || ' seconds')::interval
                  from generate_series(1, 400) g`;
      // Deep enough to sit outside a 300-row window at page 0, tagged so a ▲ lifts it.
      await sql`update com set tags = '{walktag,liftme}' where body = 'walk-089'`;
      await sql`insert into pref (uid, kind, val, vote) values ('john_doe', 'tag', 'liftme', 1)`;

      const seen: string[] = [];
      for (let page = 0; page < 17; page++) {
        const html = await (await app.request(`/?p=${page}`, { headers: { cookie: jCookie } })).text();
        seen.push(...[...html.matchAll(/>(walk-\d+)</g)].map((m) => m[1]));
      }
      assertEquals(seen.filter((x, i) => seen.indexOf(x) !== i), [], "a post was shown on two pages");
      assertEquals(seen.includes("walk-089"), true, "the boosted post appeared on no page at all");
      assertEquals(new Set(seen).size, 400, "some posts were unreachable");
      await sql`delete from pref`;
      await sql`delete from com where body like 'walk-%'`;
    });

    await t.step("private posts stay private under personalized ranking", async () => {
      await sql`insert into pref (uid, kind, val, vote) values ('jane_doe', 'tag', 'general', 1)`;
      // 357 is a DM to BugHunter42/DebuggerDiva; jane is neither, so no boost may reveal it.
      const html = await (await app.request("/", { headers: { cookie: janeCookie } })).text();
      const [dm] = await sql`select body from com where cid = 357`;
      assertEquals(html.includes(dm.body.split("\n")[0]), false, "a DM leaked into a personalized feed");
    });
  }),
);

Deno.test(
  "status",
  pgtest((sql) => async (t) => {
    // nightly.dump exists only on pc, so every step sees a fresh one. The test runner burns CPU that ding would not,
    // so ding's CPU reads idle. The suite takes about 2.6 GB and pc's llama servers grow and shrink, so the host's RAM
    // reads half free. All three grades are plain arithmetic.
    const stat = Deno.stat, cpuUsage = process.cpuUsage, memInfo = Deno.systemMemoryInfo;
    process.cpuUsage = () => ({ user: 0, system: 0 });
    Deno.systemMemoryInfo = () => {
      const m = memInfo();
      return { ...m, available: m.total / 2 };
    };
    Deno.stat =
      ((p: string | URL) =>
        String(p).endsWith("/nightly.dump")
          ? Promise.resolve({ mtime: new Date() } as Deno.FileInfo)
          : stat(p)) as typeof Deno.stat;
    // ding.bar runs DEPLOYED, and GitHub's main is whatever `main` holds. Only its ref listing and ding.bar's edge are stubbed.
    const DEPLOYED = "d".repeat(40);
    let main = DEPLOYED;
    let edge = "HIT"; // cf-cache-status of https://ding.bar/
    const origFetch = globalThis.fetch;
    globalThis.fetch =
      ((input: string | URL | Request, init?: RequestInit) =>
        String(input).startsWith("https://github.com/surprisetalk/ding.git/info/refs")
          ? Promise.resolve(new Response(`001e# service=git-upload-pack\n0000003f${main} refs/heads/main\n0000`))
          : String(input) === "https://ding.bar/"
          ? Promise.resolve(new Response("", { headers: { "cf-cache-status": edge } }))
          : origFetch(input, init)) as typeof fetch;
    Deno.env.set("DENO_DEPLOYMENT_ID", DEPLOYED);
    // test_env.ts sets some of these, and the shell may hold others.
    const KEYS = [
      ...["RESEND_API_KEY", "ANTHROPIC_API_KEY", "DING_ORG_PK", "DING_ORG_SK"],
      ...["R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "R2_PUBLIC_URL"],
    ];
    const shell = KEYS.map((k) => [k, Deno.env.get(k)] as const);
    for (const k of KEYS) Deno.env.set(k, "test-value");
    try {
      const SENTENCES = [
        "Every bot in bots/mod.ts except reddit and hmmm finished a run in the past hour.",
        "bots/data/lectures.tsv holds 14 talks that @lectures has not posted.",
        "Every cron ran inside twice its period.",
        "The anonymous frontpage renders in 300ms.",
        "The dht ingested a row in the past 24h.",
        "The host has 10% of its RAM available.",
        "ding used under one CPU core on average since it started.",
        "The nightly pg_dump is under 26 hours old.",
        "The ?submit= tagger used under 80% of its daily cap of 200 Haiku calls.",
        "DNS lookups answer, so ding can fetch link previews and /img.",
        "Cloudflare caches the anonymous frontpage.",
        "Every integration key is set.",
        "ding.bar runs GitHub's main within 10 minutes of a push.",
      ];
      const get = async () => {
        gradeMemo.run = null;
        const res = await app.request("/status");
        return { res, body: await res.json() as Record<string, Record<string, number>> };
      };
      const grades = async () => Object.fromEntries((await gradeAll()).map((g) => [g.cond, g.grade]));

      await t.step("seeded db answers 503 with every sentence", async () => {
        const { res, body } = await get();
        assertEquals(res.status, 503);
        assertEquals(res.headers.get("cache-control"), "no-store");
        assertEquals(Object.keys(body), SENTENCES);
        for (const v of Object.values(body)) assertEquals(Object.keys(v), ["0"]);
      });

      await t.step("an uncached frontpage at the edge grades 0", async () => {
        assertEquals((await grades())["Cloudflare caches the anonymous frontpage."], 1);
        edge = "DYNAMIC";
        assertEquals((await grades())["Cloudflare caches the anonymous frontpage."], 0);
        edge = "HIT";
      });

      await t.step("only a response of 500 or more writes a log line", async () => {
        const logged: string[] = [];
        const [log, error] = [console.log, console.error];
        console.log = console.error = (...a: unknown[]) => void logged.push(a.join(" "));
        try {
          assertEquals((await app.request("/robots.txt")).status, 200);
          assertEquals(logged, []);
          assertEquals((await get()).res.status, 503);
        } finally {
          [console.log, console.error] = [log, error];
        }
        assertEquals(logged.filter((l) => /^GET \/status 503 \d+ms$/.test(l)).length, 1, logged.join("|"));
      });

      await t.step("the tagger cap grades today's spend row", async () => {
        await sql`delete from spend`;
        assertEquals((await grades())[SENTENCES[8]], 160);
        await sql`insert into spend (day, name, n) values ((now() at time zone 'utc')::date, 'tagger', 320)`;
        assertEquals((await grades())[SENTENCES[8]], 0.5);
        await sql`delete from spend`;
      });

      await t.step("a missing integration key drops the grade, and the log names it and never a value", async () => {
        const grade = async () => (await grades())["Every integration key is set."];
        assertEquals(await grade(), 1);
        for (const k of KEYS) {
          k === "R2_BUCKET" ? Deno.env.set(k, "") : Deno.env.delete(k); // a line `R2_BUCKET=` sets ""
          const log = await logged(async () => assertEquals(await grade(), 0.88));
          Deno.env.set(k, "test-value");
          assertEquals(log.match(/\w+(?= is missing)/g), [k]);
          assertEquals(log.includes("test-value"), false);
        }
      });

      await t.step("the lectures runway counts rows whose URL no bot_lectures post carries", async () => {
        const rows = parseLectures(await Deno.readTextFile(LECTURES_PATH));
        assertEquals((await grades())[SENTENCES[1]], Math.floor(rows.length / 14 * 100) / 100);
        await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by)
        values ('bot_lectures', 'bot-lectures@ding.bar', 'x', 'hi', now(), 'john_doe')`;
        await sql`insert into com (created_by, body, tags, orgs, usrs)
        values ('bot_lectures', ${"Ann: Talk " + rows[0].url}, '{lecture}', '{}', '{}')`;
        assertEquals((await grades())[SENTENCES[1]], Math.floor((rows.length - 1) / 14 * 100) / 100);
      });

      await t.step("the deploy check fails once GitHub's main runs 10 minutes ahead of ding.bar", async () => {
        const deploy = SENTENCES[SENTENCES.length - 1];
        assertEquals((await grades())[deploy], 10);
        main = "e".repeat(40); // a push lands, and ding-pull has 10 minutes to deploy it
        assertEquals((await grades())[deploy], 10);
        const now = Date.now;
        Date.now = () => now() + 11 * 60_000;
        try {
          assertEquals((await grades())[deploy] < 1, true);
        } finally {
          Date.now = now;
          main = DEPLOYED;
        }
        assertEquals((await grades())[deploy], 10);
      });

      await t.step("a healthy db answers 200", async () => {
        const names = [...Object.keys(BOTS).map((k) => `bot:${k}`), ...CRONS.map((c) => c.name)];
        for (const n of names) await beat(n);
        await sql`insert into dht (k, kind, pubkey, ts, sig, val)
        values ('k1', 'msg', ${"a".repeat(64)}, 1, ${"b".repeat(128)}, '{}')`;
        await app.request("/"); // warm the first render
        const { res, body } = await get();
        assertEquals(
          Object.entries(body).filter(([, v]) => v["0"] < 1),
          [],
        );
        assertEquals(res.status, 200);
      });

      await t.step("a stale bot is named in the log when the grade drops", async () => {
        await sql`delete from beat where name = 'bot:welcome'`;
        const log = await logged(async () => assertEquals((await grades())[SENTENCES[0]] < 1, true));
        const line = log.split("\n").find((l) => l.includes("finish a run"));
        assertEquals(line?.includes("welcome"), true, `no stale-bot log line naming welcome: ${log}`);
        await beat("bot:welcome");
        await sql`delete from beat where name in ('bot:reddit', 'bot:hmmm')`;
        assertEquals((await grades())[SENTENCES[0]], 1);
      });

      await t.step("runBotFleet beats only bots that finished", async () => {
        await sql`delete from beat where name like 'bot:%'`;
        await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by) values
        ('bot_cowsay', 'bot-cowsay@ding.bar', 'hashed:cowpw!', 'moo', now(), 'john_doe')`;
        Deno.env.set("BOT_COWSAY_EMAIL", "bot-cowsay@ding.bar");
        Deno.env.set("BOT_COWSAY_PASSWORD", "cowpw!");
        Deno.env.set("BOT_DICE_EMAIL", "bot-cowsay@ding.bar");
        Deno.env.set("BOT_DICE_PASSWORD", "wrong!");
        try {
          await runBotFleet(["cowsay", "dice"]);
        } finally {
          for (const k of ["COWSAY", "DICE"]) {
            Deno.env.delete(`BOT_${k}_EMAIL`);
            Deno.env.delete(`BOT_${k}_PASSWORD`);
          }
        }
        const rows = await sql`select name from beat where name like 'bot:%' order by name`;
        assertEquals(rows.map((r) => r.name), ["bot:cowsay"]);
      });

      await t.step("runBotFleet throws when every bot that ran failed", async () => {
        Deno.env.set("BOT_DICE_EMAIL", "bot-cowsay@ding.bar");
        Deno.env.set("BOT_DICE_PASSWORD", "wrong!");
        try {
          await assertRejects(() => runBotFleet(["dice"]), Error, "every bot that ran failed");
        } finally {
          Deno.env.delete("BOT_DICE_EMAIL");
          Deno.env.delete("BOT_DICE_PASSWORD");
        }
      });

      await t.step("runCron beats under its own name only when the job returns", async () => {
        await sql`delete from beat where name like 'ding-%'`;
        for (const cron of CRONS.filter((c) => ["ding-prune-unverified", "ding-refresh-stats"].includes(c.name)))
          await runCron(cron);
        const failing = { ...CRONS[0], name: "ding-fails", run: () => Promise.reject(new Error("boom")) };
        assertStringIncludes(await logged(() => runCron(failing)), "ding-fails cron failed: boom");
        assertEquals(
          (await sql`select name from beat where name like 'ding-%' order by name`).map((r) => r.name),
          ["ding-prune-unverified", "ding-refresh-stats"],
        );
        const cron = CRONS.map((c) => c.name).sort();
        assertEquals(cron, ["ding-bots", "ding-checkmark", "ding-prune-unverified", "ding-refresh-stats"]);
      });

      await t.step("ding status exits 1 when unhealthy and 0 when healthy", async () => {
        const server = Deno.serve({ port: 0, onListen() {} }, app.fetch);
        try {
          const url = `http://127.0.0.1:${server.addr.port}/status`;
          const run = async () => {
            gradeMemo.run = null;
            const out = await new Deno.Command(Deno.execPath(), {
              args: ["run", "-A", "ding.ts", "status", url],
              env: { HOME: "/nonexistent" },
              stdout: "piped",
              stderr: "piped",
            }).output();
            assertEquals(Object.keys(JSON.parse(new TextDecoder().decode(out.stdout))), SENTENCES);
            return out.code;
          };
          assertEquals(await run(), 1);
          for (const n of [...Object.keys(BOTS).map((k) => `bot:${k}`), ...CRONS.map((c) => c.name)]) await beat(n);
          assertEquals(await run(), 0);
        } finally {
          await server.shutdown();
        }
      });

      await t.step("a check that throws grades 0 and answers 503, not healthy", async () => {
        await sql`drop table dht`;
        const { res, body } = await get();
        assertEquals(res.status, 503);
        assertEquals(Object.keys(body), SENTENCES);
        assertEquals(body[SENTENCES[4]]["0"], 0);
      });

      await t.step("a resolver that fails grades the DNS condition 0", async () => {
        const dns = Deno.resolveDns;
        Deno.resolveDns = (() => Promise.reject(new Error("resolver unreachable"))) as typeof Deno.resolveDns;
        try {
          assertEquals((await get()).body[SENTENCES[9]]["0"], 0);
        } finally {
          Deno.resolveDns = dns;
        }
      });
    } finally {
      Deno.stat = stat;
      process.cpuUsage = cpuUsage;
      Deno.systemMemoryInfo = memInfo;
      globalThis.fetch = origFetch;
      Deno.env.delete("DENO_DEPLOYMENT_ID");
      for (const [k, v] of shell) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
    }
  }),
);

Deno.test(
  "share via ?submit=",
  pgtest((sql) => async (t) => {
    const prose = "Readability keeps an article only when it carries enough prose. ".repeat(20);
    let hits = 0;
    const fixture = Deno.serve({ port: 0, onListen() {} }, (req) => {
      hits++;
      const path = new URL(req.url).pathname;
      const html = (b: string | Uint8Array<ArrayBuffer>, type = "text/html; charset=utf-8") =>
        new Response(b, { headers: { "content-type": type } });
      if (path === "/latin") {
        const enc = new TextEncoder();
        return html(
          Uint8Array.from([...enc.encode("<title>Caf"), 0xe9, ...enc.encode("</title>")]),
          "text/html; charset=iso-8859-1",
        );
      }
      if (path === "/latin-article") {
        const body = `<html><head><title>Café</title></head><body><article><p>${
          "Le café est très chaud, voilà. ".repeat(20)
        }</p></article></body></html>`;
        return html(Uint8Array.from(body, (ch) => ch.charCodeAt(0)), "text/html; charset=iso-8859-1");
      }
      if (path === "/huge") return html(`<title>${"x".repeat(9000)}</title>`);
      if (path === "/uni") return html(`<title>uni</title>`);
      if (path === "/bogus") return html(`<title>Bogus</title>`, "text/html; charset=nonsense");
      if (path === "/json") return html(`{}`, "application/json");
      if (path === "/hop") return new Response(null, { status: 302, headers: { location: "http://10.0.0.1/secret" } });
      // Only 301/302/303/307/308 redirect; a 304 that names a Location is an answer, not a hop.
      if (path === "/304") return new Response(null, { status: 304, headers: { location: "/304" } });
      // A .png path that serves webp: the copy must take its extension from the bytes.
      if (path === "/pic.png") return html(new Uint8Array([0x52, 0x49, 0x46, 0x46]), "image/webp");
      if (path === "/x.svg") return html("<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml");
      if (path === "/article") {
        return html(
          `<html><head><title>No Meta</title></head><body><article><p>${prose}</p><img src="/inside.png"><p>${prose}</p></article></body></html>`,
        );
      }
      if (path !== "/page") return new Response("gone", { status: 404 });
      return new Response(
        `<html><head><title>Plain Title</title>
          <meta property="og:title" content="Fixture Title">
          <meta property="og:image" content="/og.png">
          <meta name="twitter:image" content="/tw.png"></head>
        <body><article><h1>Fixture Title</h1><p>${prose}</p>
          <img src="/a.png"><img src="data:image/gif;base64,R0lGOD"><img src="/og.png"><img src="/chart?id=1">
          <p>${prose}</p></article></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    });
    const origin = `http://127.0.0.1:${fixture.addr.port}`;
    const cookie = await loginCookie("jane@example.com");
    const share = async (url: string) => {
      const res = await app.request(`/?submit=${encodeURIComponent(url)}`, { headers: { cookie } });
      return { status: res.status, html: await res.text() };
    };
    const textarea = (html: string) =>
      html.match(/<textarea[^>]*name="body"[^>]*>([\s\S]*?)<\/textarea>/)?.[1].trim().replaceAll("&amp;", "&");
    const labels = (html: string) => html.match(/name="tags"[^>]*?value="([^"]*)"/)?.[1];
    // claude() reads globalThis.fetch and ANTHROPIC_API_KEY at call time, so the tagger never reaches the real API.
    const tagger = { status: 200, reply: "", prompt: "" };
    const origFetch = globalThis.fetch, origKey = Deno.env.get("ANTHROPIC_API_KEY");
    Deno.env.set("ANTHROPIC_API_KEY", "test");
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("https://api.anthropic.com/")) return origFetch(input, init);
      tagger.prompt = JSON.parse(String(init?.body)).messages[0].content;
      return Promise.resolve(new Response(JSON.stringify({ content: [{ text: tagger.reply }] }), tagger));
    }) as typeof fetch;
    // The page shows only a generic line, so the refusal detail is checked where the operator reads it: the log.
    try {
      await t.step("logged out redirects to login with the whole query, and fetches nothing", async () => {
        const res = await app.request(`/?submit=${encodeURIComponent(`${origin}/page`)}&tag=news`);
        assertEquals(res.status, 302);
        assertEquals(
          res.headers.get("location"),
          `/u?next=${encodeURIComponent(`/?submit=${encodeURIComponent(`${origin}/page`)}&tag=news`)}`,
        );
        assertEquals(hits, 0);
      });

      await t.step("a loopback, private, or metadata address is refused before any request", async () => {
        const dns = Deno.resolveDns;
        Deno.resolveDns = ((host: string, type: "A" | "AAAA") =>
          host === "intranet.test"
            ? Promise.resolve(type === "A" ? ["10.0.0.7"] : [])
            : dns(host, type)) as typeof Deno.resolveDns;
        try {
          const urls = [
            `${origin}/page`,
            "http://10.0.0.1/x",
            "http://[::1]/",
            "http://169.254.169.254/latest",
            "http://intranet.test/",
          ];
          const log = await logged(async () => {
            for (const url of urls) {
              const { status, html } = await share(url);
              assertEquals(status, 200, url);
              assertEquals(textarea(html), new URL(url).href);
              assertStringIncludes(html, "could not read the page");
            }
            const img = await app.request(`/img?url=${encodeURIComponent("http://169.254.169.254/x.png")}`);
            assertEquals(img.status, 502);
            await img.body?.cancel();
          });
          for (const ip of ["127.0.0.1", "10.0.0.1", "::1", "169.254.169.254", "10.0.0.7"])
            assertStringIncludes(log, `${ip}, not a public address`);
          assertEquals(hits, 0);
        } finally {
          Deno.resolveDns = dns;
        }
        // The rest of this test reads fixtures on 127.0.0.1.
        fetchGuard.allow.add("127.0.0.1");
      });

      await t.step("a redirect to a private address is refused at that hop", async () => {
        const log = await logged(async () => {
          const { html } = await share(`${origin}/hop`);
          assertEquals(textarea(html), `${origin}/hop`);
          assertStringIncludes(html, "could not read the page");
        });
        assertStringIncludes(log, "10.0.0.1, not a public address");
      });

      await t.step("extractArticle refuses a private address, at the first hop and at a redirect", async () => {
        await assertRejects(() => extractArticle("http://169.254.169.254/latest"), Error, "not a public address");
        await assertRejects(() => extractArticle(`${origin}/hop`), Error, "10.0.0.1, not a public address");
      });

      await t.step("extractArticle reads a page in the charset that its header names", async () => {
        const article = await extractArticle(`${origin}/latin-article`);
        assertStringIncludes(article!.text, "Le café est très chaud, voilà.");
      });

      await t.step("a 304 with a Location is not followed", async () => {
        const log = await logged(async () => {
          assertStringIncludes((await share(`${origin}/304`)).html, "could not read the page");
        });
        assertStringIncludes(log, "HTTP 304");
      });

      await t.step("an IPv4-compatible IPv6 literal is refused", async () => {
        const log = await logged(async () => {
          const { html } = await share("http://[::127.0.0.1]/");
          assertStringIncludes(html, "could not read the page");
        });
        assertStringIncludes(log, "not a public address");
      });

      await t.step("a page fills the title, the link, and the images a post renders", async () => {
        // /chart?id=1 has no image extension, so formatBody would render it as a link: the strip leaves it out.
        const { status, html } = await share(`${origin}/page`);
        assertEquals(status, 200);
        assertEquals(textarea(html), `Fixture Title\n${origin}/page`);
        const thumbs = [...html.matchAll(/data-url="([^"]+)"/g)].map((m) => m[1]);
        assertEquals(thumbs, [`${origin}/og.png`, `${origin}/tw.png`, `${origin}/a.png`]);
        assertStringIncludes(html, `src="/img?url=${encodeURIComponent(`${origin}/og.png`)}"`);
      });

      await t.step("an image click copies it to i.ding.bar with the extension of its bytes, or refuses", async () => {
        const calls: unknown[] = [], orig = r2.uploadToR2;
        r2.uploadToR2 = (_data, key, type, prefix, noOverwrite) => (
          calls.push({ key, type, prefix, noOverwrite }), Promise.resolve("")
        );
        const copy = async (url: string) => {
          const f = fd({ url });
          const res = await app.request("/i", { method: "POST", body: f, headers: { cookie } });
          return { status: res.status, text: await res.text() };
        };
        try {
          const { status, text } = await copy(`${origin}/pic.png`);
          assertEquals(status, 200);
          const key = text.match(/^https:\/\/i\.ding\.bar\/([A-Za-z0-9]{8}\.webp)$/)?.[1];
          assertEquals(calls, [{ key, type: "image/webp", prefix: "i/", noOverwrite: true }]);
          const log = await logged(async () => {
            assertEquals((await copy(`${origin}/x.svg`)).status, 415);
            assertEquals((await copy("http://10.0.0.1/x.png")).status, 502);
          });
          assertStringIncludes(log, "received: HTTP 200, image/svg+xml");
          assertStringIncludes(log, "10.0.0.1, not a public address");
          // A copy costs a server fetch of up to 25 MB, so it shares the per-user post rate.
          postRate.set("jane_doe", Array(10).fill(Date.now()));
          assertEquals((await copy(`${origin}/pic.png`)).status, 429);
          postRate.clear();
          assertEquals(calls.length, 1);
        } finally {
          r2.uploadToR2 = orig;
        }
      });

      await t.step("an image copy whose body takes longer than 5 s still lands", async () => {
        const started = Promise.withResolvers<void>(), send = Promise.withResolvers<void>();
        const slow = Deno.serve({ port: 0, onListen() {} }, () =>
          new Response(
            new ReadableStream({
              async start(ctl) {
                ctl.enqueue(new TextEncoder().encode("first "));
                started.resolve();
                await send.promise;
                try {
                  ctl.enqueue(new TextEncoder().encode("last"));
                  ctl.close();
                } catch { /* the reader is gone */ }
              },
            }),
            { headers: { "content-type": "image/png" } },
          ));
        const { timeout } = AbortSignal, orig = r2.uploadToR2, bounds: { ms: number; ctl: AbortController }[] = [];
        let stored = "";
        AbortSignal.timeout = (ms) => {
          const ctl = new AbortController();
          bounds.push({ ms, ctl });
          return ctl.signal;
        };
        r2.uploadToR2 = (data) => (stored = new TextDecoder().decode(data as Uint8Array), Promise.resolve(""));
        try {
          const body = fd({ url: `http://127.0.0.1:${slow.addr.port}/slow.png` });
          const copy = app.request("/i", { method: "POST", body, headers: { cookie } });
          await started.promise;
          assertEquals(bounds.length > 0, true, "the copy has no time bound");
          bounds.filter((b) => b.ms <= 5000).forEach((b) => b.ctl.abort(new Error("bound")));
          send.resolve();
          assertEquals([(await copy).status, stored], [200, "first last"]);
        } finally {
          AbortSignal.timeout = timeout;
          r2.uploadToR2 = orig;
          postRate.clear();
          send.resolve();
          await slow.shutdown();
        }
      });

      await t.step("a labelless root post comes back as compose with suggested tags and a note", async () => {
        await refreshStats();
        const note =
          "a post needs at least one #tag or @user (an *org post needs a #tag too). check the labels, then publish.";
        const post = (
          text: string,
          extra: Record<string, string> = {},
          headers: Record<string, string> = { cookie },
        ) => {
          const f = fd({ body: text, tags: "" });
          for (const [k, v] of Object.entries(extra)) f.set(k, v);
          return app.request("/c", { method: "POST", body: f, headers });
        };
        tagger.reply = "coding";
        // A form body carries CRLF line breaks, as a browser sends them. form() turns them into LF.
        const text = `Worth a read & more\r\n${origin}/page`;
        const res = await post(text);
        // Compose comes straight back from the POST: the text never travels in a URL.
        assertEquals([res.status, res.headers.get("location")], [200, null]);
        const html = await res.text();
        assertEquals(textarea(html), `Worth a read & more\n${origin}/page`);
        assertEquals(labels(html), "#coding");
        assertStringIncludes(html, note);
        assertEquals(html.includes("could not read the page"), false);
        assertEquals(/name="tags"[^>]*\brequired\b/.test(html), false);

        // No URL: the note, and the labels as typed. An *org alone is not enough, and it stays in the labels.
        const plain = await (await post("just words", { tags: "*acme rust" })).text();
        assertEquals(textarea(plain), "just words");
        assertEquals(labels(plain), "*acme rust");
        assertStringIncludes(plain, note);
        // Sigils alone name nothing. The URL in "(see URL)." is the page, not "URL).".
        for (const tags of ["#", "## @@"]) assertStringIncludes(await (await post("hello", { tags })).text(), note);
        assertEquals(labels(await (await post(`see (${origin}/page).`)).text()), "#coding");
        assertEquals((await post("a".repeat(4096))).status, 200);
        const lost = await (await post("keep me", { tags: "#coding @no_such_user" })).text();
        assertEquals([textarea(lost), labels(lost)], ["keep me", "#coding @no_such_user"]);
        assertStringIncludes(lost, "no account is named @no_such_user");

        // A label, a too-long body, an api caller, or a script with Basic Auth goes to createPost.
        const labelled = await post("hello", { tags: "#coding" });
        assertEquals(labelled.status, 302);
        await labelled.body?.cancel();
        const huge = await post("x".repeat(4000) + "é".repeat(100));
        assertEquals(huge.status, 400);
        assertStringIncludes(await huge.text(), "too long");
        for (const headers of [{ cookie, accept: "application/json" }, basic("jane@example.com", "password1!")]) {
          const refused = await post(text, { tags: "*acme" }, headers);
          assertEquals(refused.status, 400);
          assertStringIncludes(await refused.text(), "no #tag or @user");
        }

        // A NUL never echoes back into HTML, and a draft counts against postRate: it can fetch a page and call Haiku.
        const nul = await post("a\0b");
        assertEquals(nul.status, 400);
        await nul.body?.cancel();
        postRate.set("jane_doe", Array(10).fill(Date.now()));
        try {
          const limited = await post("one more draft");
          assertEquals(limited.status, 429);
          await limited.body?.cancel();
        } finally {
          postRate.clear();
        }

        const anon = await post(text, {}, {});
        assertEquals(anon.headers.get("location"), `/u?next=${encodeURIComponent("/")}`);
      });

      await t.step("the tagger prefills up to 3 known tags, merged with the link's labels", async () => {
        await refreshStats();
        // A guess may only name a candidate tag: never a new tag, a *org, or an @user.
        tagger.reply = "#coding rustlang *acme @jane_doe";
        let html = "";
        const log = await logged(async () => void ({ html } = await share(`${origin}/page`)));
        assertEquals(labels(html), "#coding");
        assertStringIncludes(log, `tagger answered "rustlang *acme @jane_doe", which is not a candidate tag`);
        assertStringIncludes(tagger.prompt, "title: Fixture Title\nsite: 127.0.0.1\ntext: Readability keeps");
        assertStringIncludes(tagger.prompt, " coding");

        tagger.reply = "humor, coding, debugging, motivation";
        const res = await app.request(`/?submit=${encodeURIComponent(`${origin}/page`)}&tag=humor`, {
          headers: { cookie },
        });
        assertEquals(labels(await res.text()), "#humor #coding #debugging");

        // A ▼ takes the tag out of the candidates, so even an answer that names it lands nothing.
        await sql`insert into pref (uid, kind, val, vote) values ('jane_doe', 'tag', 'coding', -1)`;
        tagger.reply = "coding";
        html = (await share(`${origin}/page`)).html;
        assertEquals(labels(html), "");
        assertEquals(/^tags: .*\bcoding\b/m.test(tagger.prompt), false);
      });

      await t.step("tagger candidates: human tags, your own tags, same-domain tags, never bot-only tags", async () => {
        await sql`insert into usr (name, email, password, bio, email_verified_at, invited_by)
          values ('bot_feed', 'bot-feed@ding.bar', 'x', 'beep', now(), 'john_doe')`;
        await sql`insert into com (created_by, body, tags) select 'bot_feed', 'feed item ' || g, '{botonly}'
          from generate_series(1, 5) g`;
        // One human post each, so neither tag clears the human_posts >= 2 bar: only its own source can add it.
        await sql`insert into com (created_by, body, tags, domains) values
          ('john_doe', ${`same host ${origin}/other`}, '{samehost}', '{127.0.0.1}'),
          ('jane_doe', 'mine', '{janeonly}', '{}')`;
        // A tag on your private post must never reach the Haiku prompt or a public share.
        await sql`insert into com (created_by, body, tags, orgs, usrs) values
          ('jane_doe', 'dm', '{janesecret}', '{}', '{john_doe}')`;
        await refreshStats();
        tagger.reply = "samehost";
        const { html } = await share(`${origin}/page`);
        const line = tagger.prompt.split("\n").find((l) => l.startsWith("tags: ")) ?? "";
        assertEquals(line.split(" ").includes("botonly"), false, line);
        assertEquals(line.split(" ").includes("samehost"), true, line);
        assertEquals(line.split(" ").includes("janeonly"), true, line);
        assertEquals(tagger.prompt.includes("janesecret"), false, line);
        assertEquals(labels(html), "#samehost");
      });

      await t.step("a tagger failure still fills the share and leaves the labels to the viewer", async () => {
        tagger.status = 529;
        let html = "";
        const log = await logged(async () => void ({ html } = await share(`${origin}/page`)));
        assertEquals(textarea(html), `Fixture Title\n${origin}/page`);
        assertEquals(labels(html), "");
        assertStringIncludes(log, "tags not suggested: Claude API 529");
        tagger.status = 200;
      });

      await t.step("past the daily cap the tagger makes no API call and leaves the labels empty", async () => {
        const calls = { n: 0 }, f = globalThis.fetch;
        globalThis.fetch = ((i: RequestInfo | URL, init?: RequestInit) => {
          if (String(i).startsWith("https://api.anthropic.com/")) calls.n++;
          return f(i, init);
        }) as typeof fetch;
        taggerCap.perDay = 1;
        try {
          await sql`delete from spend`;
          tagger.reply = "humor";
          assertEquals(labels((await share(`${origin}/page`)).html), "#humor");
          assertEquals(calls.n, 1);
          let html = "";
          const log = await logged(async () => void ({ html } = await share(`${origin}/page`)));
          assertEquals(calls.n, 1);
          assertEquals(labels(html), "");
          assertStringIncludes(log, "tags not suggested: daily cap of 1 Haiku calls reached");

          // One account past its own share spends nothing from the site's, and yesterday's per-user rows go away.
          taggerCap.perDay = 200;
          taggerCap.perUser = 1;
          await sql`delete from spend`;
          await sql`insert into spend (day, name, n) select (now() at time zone 'utc')::date - 1, unnest(${[
            "tagger",
            "tagger:john_doe",
          ]}::text[]), 7`;
          assertEquals(labels((await share(`${origin}/page`)).html), "#humor");
          const own = await logged(async () => void ({ html } = await share(`${origin}/page`)));
          assertEquals([calls.n, labels(html)], [2, ""]);
          assertStringIncludes(own, "tags not suggested: daily share of 1 Haiku calls per user reached");
          assertStringIncludes(own, "received: call 2 by @jane_doe");
          assertEquals([...await sql`select name, n from spend order by day, name collate "C"`], [
            { name: "tagger", n: 7 },
            { name: "tagger", n: 1 },
            { name: "tagger:jane_doe", n: 2 },
          ]);
        } finally {
          taggerCap.perDay = 200;
          taggerCap.perUser = 50;
          globalThis.fetch = f;
          await sql`delete from spend`;
        }
      });

      await t.step("a link post's thumbnail is its og:image, never an article image", async () => {
        const post = async (link: string) => {
          const f = fd({ body: link, tags: "#share" });
          await app.request("/c", { method: "POST", body: f, headers: { cookie } });
          return (await sql`select thumb from com where body = ${link}`)[0].thumb;
        };
        assertEquals(await post(`${origin}/page`), `${origin}/og.png`);
        assertEquals(await post(`\`${origin}/page\``), `${origin}/og.png`); // a code span
        assertEquals(await post(`${origin}/article`), "https://www.google.com/s2/favicons?domain=127.0.0.1&sz=128");
      });

      await t.step(
        "a 404 or a non-HTML page fills the bare link; the page says only that it could not read it",
        async () => {
          for (const [path, detail] of [["/missing", "HTTP 404"], ["/json", "not an HTML page"]]) {
            let html = "";
            const log = await logged(async () => void ({ html } = await share(`${origin}${path}`)));
            assertEquals(textarea(html), `${origin}${path}`);
            for (const word of ["could not read the page", "expected:", "fix:"]) assertStringIncludes(html, word);
            assertEquals(html.includes(detail), false, `the page shows "${detail}"`);
            assertStringIncludes(log, detail);
          }
        },
      );

      await t.step("a missing scheme becomes https", async () => {
        // The fixture speaks plain http, so the https fetch fails: the link is still filled in.
        const { status, html } = await share(`localhost:${fixture.addr.port}/page`);
        assertEquals(status, 200);
        assertEquals(textarea(html), `https://localhost:${fixture.addr.port}/page`);
      });

      await t.step("a scheme other than http or https is a 400 that names the value", async () => {
        for (const bad of ["javascript:alert(1)", "ftp://example.org/x", "file:///etc/passwd"]) {
          const { status, html } = await share(bad);
          assertEquals(status, 400, bad);
          assertStringIncludes(html, bad);
        }
      });
      await t.step("title edge cases: legacy charset, unknown charset, long title, normalized link", async () => {
        assertEquals(textarea((await share(`${origin}/latin`)).html), `Café\n${origin}/latin`);
        assertEquals(textarea((await share(`${origin}/bogus`)).html), `Bogus\n${origin}/bogus`);
        // A post body holds 4096 characters, so the title is cut.
        assertEquals(textarea((await share(`${origin}/huge`)).html)!.length < 400, true);
        assertEquals(textarea((await share(`${origin}/uni?a b`)).html), `uni\n${origin}/uni?a%20b`);
        assertEquals(textarea((await share(`  ${origin}/uni`)).html), `uni\n${origin}/uni`);
      });

      await t.step("/img bounds the headers at 5 s, and the whole image at 60 s", async () => {
        const send = Promise.withResolvers<void>(), cut = Promise.withResolvers<void>();
        const slow = Deno.serve({ port: 0, onListen() {} }, async (req) => {
          const { pathname } = new URL(req.url);
          if (pathname === "/silent") await cut.promise;
          return new Response(
            new ReadableStream({
              async start(ctl) {
                ctl.enqueue(new TextEncoder().encode("first "));
                await (pathname === "/slow" ? send : cut).promise;
                try {
                  ctl.enqueue(new TextEncoder().encode("last"));
                  ctl.close();
                } catch { /* the reader is gone */ }
              },
            }),
            { headers: { "content-type": "image/png" } },
          );
        });
        const img = (path: string) =>
          app.request(`/img?url=${encodeURIComponent(`http://127.0.0.1:${slow.addr.port}${path}`)}`);
        const { timeout } = AbortSignal, { setTimeout: later } = globalThis;
        let bounds: { ms: number; ctl: AbortController }[] = [];
        const pass = (ms: number) => bounds.filter((b) => b.ms <= ms).forEach((b) => b.ctl.abort(new Error("bound")));
        AbortSignal.timeout = (ms) => {
          const ctl = new AbortController();
          bounds.push({ ms, ctl });
          return ctl.signal;
        };
        try {
          const whole = await img("/slow");
          pass(5000);
          send.resolve();
          assertEquals(await whole.text().catch((e) => `cut: ${e.message}`), "first last");
          bounds = [];
          const endless = await img("/endless");
          pass(60_000);
          assertEquals(await endless.text().catch((e) => `cut: ${e.message}`), "cut: bound");
          // The 5 s header timer fires at once.
          globalThis.setTimeout = ((f: () => void, ms?: number) => later(f, ms === 5000 ? 0 : ms)) as typeof setTimeout;
          const lines = await logged(async () => assertEquals((await img("/silent")).status, 502));
          assertStringIncludes(lines, "expected headers within 5000 ms");
        } finally {
          globalThis.setTimeout = later;
          AbortSignal.timeout = timeout;
          send.resolve();
          cut.resolve();
          await slow.shutdown();
        }
      });

      await t.step("/img sandboxes what it relays, and refuses a body with no image type", async () => {
        const svg = Deno.serve(
          { port: 0, onListen() {} },
          (req) =>
            new URL(req.url).pathname === "/gone"
              ? new Response(null, { status: 404 })
              : new URL(req.url).pathname === "/bare"
              ? new Response(new Uint8Array([1, 2, 3])) // a byte body gets no content-type
              : new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", {
                headers: { "content-type": "image/svg+xml" },
              }),
        );
        try {
          const res = await app.request(`/img?url=${encodeURIComponent(`http://127.0.0.1:${svg.addr.port}/x.svg`)}`);
          assertEquals(res.headers.get("content-security-policy"), "sandbox");
          assertEquals(res.headers.get("x-content-type-options"), "nosniff");
          await res.body?.cancel();
          const bare = await app.request(`/img?url=${encodeURIComponent(`http://127.0.0.1:${svg.addr.port}/bare`)}`);
          assertEquals(bare.status, 400);
          await bare.body?.cancel();
          await logged(async () => { // the response does not say how the host answered
            const gone = await app.request(`/img?url=${encodeURIComponent(`http://127.0.0.1:${svg.addr.port}/gone`)}`);
            assertEquals(gone.status, 502);
            assertStringIncludes(await gone.text(), "could not fetch that image");
          });
          for (const [q, received] of [["", "none"], ["?url=ftp://x.example/a", "ftp://x.example/a"]]) {
            const res = await app.request(`http://api.ding.bar/img${q}`);
            assertEquals(res.status, 400);
            assertStringIncludes(await res.text(), received);
          }

          // A feed loads one /img per thumbnail, so /img skips the inbox count. Its error page still renders the nav.
          let counts = 0;
          setSql(
            new Proxy(sql, {
              apply: (target, self, args) => {
                if ((args[0] as string[])?.join?.("|").includes("select count(*)::int as c from com")) counts++;
                return Reflect.apply(target as never, self, args);
              },
            }),
          );
          try {
            const get = (path: string) => app.request(path, { headers: { cookie } });
            const img = (path: string) =>
              get(`/img?url=${encodeURIComponent(`http://127.0.0.1:${svg.addr.port}${path}`)}`);
            await (await img("/x.svg")).body?.cancel();
            const failed = await img("/bare");
            assertEquals(failed.status, 400);
            assertStringIncludes(await failed.text(), ">inbox</a>");
            assertEquals(counts, 0, "/img counts the inbox");
            await (await get("/forgot")).body?.cancel();
            assertEquals(counts, 1, "the spy missed the inbox count");
          } finally {
            setSql(sql);
          }
        } finally {
          await svg.shutdown();
        }
      });
    } finally {
      globalThis.fetch = origFetch;
      if (origKey === undefined) Deno.env.delete("ANTHROPIC_API_KEY");
      else Deno.env.set("ANTHROPIC_API_KEY", origKey);
      fetchGuard.allow.clear();
      await fixture.shutdown();
    }
  }),
);
