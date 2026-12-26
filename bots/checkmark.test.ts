import { assertEquals, assertRejects } from "@std/assert";
import type pg from "postgres";
import { exportJwk, genKey, idOf, pubHexOf, type Row } from "../dht.ts";
import { dnsDingId, githubDingId, parseLink, runCheckmark } from "./checkmark.ts";

Deno.test("parseLink", () => {
  assertEquals(parseLink("taylor.town"), { host: "taylor.town", handle: "" });
  assertEquals(parseLink("https://github.com/surprisetalk"), { host: "github.com", handle: "surprisetalk" });
  assertEquals(parseLink("www.NBA.com/teams/lakers"), { host: "nba.com", handle: "teams" });
  assertEquals(parseLink(""), null);
});

Deno.test("dnsDingId reads ding_id from a _ding TXT record", async () => {
  const id = "a".repeat(64);
  const orig = Deno.resolveDns;
  try {
    Deno.resolveDns = (() => Promise.resolve([[`ding_id=${id}`]])) as unknown as typeof Deno.resolveDns;
    assertEquals(await dnsDingId("taylor.town"), id);
    Deno.resolveDns = (() => Promise.resolve([["unrelated"]])) as unknown as typeof Deno.resolveDns;
    assertEquals(await dnsDingId("taylor.town"), null);
    Deno.resolveDns = (() => Promise.reject(new Deno.errors.NotFound())) as unknown as typeof Deno.resolveDns;
    assertEquals(await dnsDingId("taylor.town"), null);
    // A broken resolver is not "no record".
    Deno.resolveDns = (() => Promise.reject(new Error("resolver timeout"))) as unknown as typeof Deno.resolveDns;
    await assertRejects(() => dnsDingId("taylor.town"), Error, "resolver timeout");
  } finally {
    Deno.resolveDns = orig;
  }
});

Deno.test("githubDingId matches bio and sanitizes the handle", async () => {
  const id = "b".repeat(64);
  const orig = globalThis.fetch;
  let fetched = "";
  try {
    globalThis.fetch = ((url: string) => {
      fetched = url;
      return Promise.resolve(new Response(JSON.stringify({ bio: `hi ding_id=${id} bye` }), { status: 200 }));
    }) as unknown as typeof fetch;
    assertEquals(await githubDingId("surprisetalk", id), true);
    assertEquals(await githubDingId("surprisetalk", "c".repeat(64)), false); // id not in bio
    fetched = "";
    assertEquals(await githubDingId("bad handle!", id), false); // rejected BEFORE any fetch
    assertEquals(fetched, ""); // sanitization short-circuits — no request made
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("runCheckmark: a fresh mark is not proved again, and one register gets at most 10 proofs", async () => {
  const kp = await genKey(), pubkey = await pubHexOf(kp), id = await idOf(pubkey);
  const many = await pubHexOf(await genKey()), hosts = Array.from({ length: 11 }, (_, i) => `d${i}.example`);
  const links = ["fresh.example", "due.example", "github.com/fresh", "github.com/due"];
  const sql = ((q: TemplateStringsArray) =>
    Promise.resolve(
      q[0].includes("select target")
        ? [{ target: id, claim: "dns:fresh.example" }, { target: id, claim: "github:fresh" }]
        : q[0].includes("distinct on")
        ? [{ pubkey: many, val: { links: hosts } }, { pubkey, val: { links } }]
        : [],
    )) as unknown as ReturnType<typeof pg>;
  const env: Record<string, string> = { DING_ORG_PK: pubkey, DING_ORG_SK: JSON.stringify(await exportJwk(kp)) };
  const prev = Object.keys(env).map((k) => [k, Deno.env.get(k)] as const);
  const { resolveDns } = Deno, { fetch } = globalThis;
  const proved: string[] = [], marked: Row[] = [];
  try {
    for (const [k, v] of Object.entries(env)) Deno.env.set(k, v);
    Deno.resolveDns = ((
      name: string,
    ) => (proved.push(name), Promise.resolve([[`ding_id=${id}`]]))) as unknown as typeof Deno.resolveDns;
    globalThis.fetch = (url) => (proved.push(String(url)), Promise.resolve(Response.json({ bio: id })));
    await runCheckmark({ sql, sink: (rows) => (marked.push(...rows), Promise.resolve()) });
  } finally {
    Deno.resolveDns = resolveDns;
    globalThis.fetch = fetch;
    for (const [k, v] of prev) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
  assertEquals(proved, [
    ...hosts.slice(0, 10).map((h) => `_ding.${h}`),
    "_ding.due.example",
    "https://api.github.com/users/due",
  ]);
  assertEquals(marked.map((r) => (r.mark as { v: string }).v), ["dns:due.example", "github:due"]);
});
