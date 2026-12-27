#!/usr/bin/env -S deno run -A
//// ding CLI ////////////////////////////////////////////////////////////////////
// Self-managed identity: signs rows with your own key and POSTs them to a node.
// Key lives at ~/.ding/key.json. No deps; shares dht.ts with the server so hashes
// are byte-identical. Commands: msg, usr, org, flag, mark, id, status.

import {
  buildMark,
  buildMsg,
  exportJwk,
  genKey,
  idOf,
  importPriv,
  nowSec,
  parseLabels,
  pubHexOf,
  type Row,
  signRow,
} from "./dht.ts";

const YEAR = 365 * 86400;

const DB = Deno.env.get("DING_DB") ?? "https://db.ding.bar";

const csv = (s?: string) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

const die = (msg: string): never => {
  console.error(`ding: ${msg}`);
  Deno.exit(1);
};

const loadKey = async (): Promise<{ priv: CryptoKey; pub: string }> => {
  const home = Deno.env.get("HOME");
  if (!home) {
    return die(
      "expected HOME in the environment, received none. source: the key path $HOME/.ding/key.json. fix: set HOME.",
    );
  }
  const path = `${home}/.ding/key.json`;
  try {
    // The mode below applies only to a new file, and older CLIs set none. A read-only mount refuses even a no-op chmod.
    if ((await Deno.stat(path)).mode! & 0o077) await Deno.chmod(path, 0o600);
    const { jwk, pubkey } = JSON.parse(await Deno.readTextFile(path));
    return { priv: await importPriv(jwk), pub: pubkey };
  } catch (e) {
    // Only mint a fresh identity when there is genuinely no key file. Any other
    // error (permissions, corrupt JSON, bad key) must NOT clobber an existing key.
    if (!(e instanceof Deno.errors.NotFound)) {
      return die(
        `could not load key at ${path}: ${e instanceof Error ? e.message : e}\n` +
          `  refusing to overwrite — fix or move the file, or delete it to mint a new identity.`,
      );
    }
    const kp = await genKey();
    const pub = await pubHexOf(kp);
    await Deno.mkdir(`${home}/.ding`, { recursive: true, mode: 0o700 });
    await Deno.writeTextFile(path, JSON.stringify({ pubkey: pub, jwk: await exportJwk(kp) }, null, 2), {
      mode: 0o600,
      createNew: true, // two first runs at once must not replace each other's key
    });
    console.error(`ding: created a new key at ${path} (id ${(await idOf(pub)).slice(0, 12)}…)`);
    return { priv: kp.privateKey, pub };
  }
};

const send = async (row: Row) => {
  let res: Response, text: string;
  try {
    res = await fetch(DB, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(10_000),
    });
    text = await res.text();
  } catch (e) {
    return die(`expected an answer from node ${DB} within 10 s, received: ${e instanceof Error ? e.message : e}`);
  }
  if (!res.ok) return die(`POST ${DB} → ${res.status}: ${text}`);
  // The node returns 200 with {ok,bad,errors} even for rejected rows — fail loudly.
  let ok: unknown;
  try {
    ok = JSON.parse(text)?.ok;
  } catch {
    // The check below rejects a body that is not JSON.
  }
  if (ok !== 1) {
    return die(
      `POST ${DB} → expected {"ok":1}, received: ${
        text.slice(0, 500)
      }\nFix: read any error above. Otherwise check that DING_DB is a ding node, this machine's clock, and the rate limit.`,
    );
  }
  console.log(`ok (id ${row.k.slice(0, 12)}…)`);
};

// --k=v | --k v | positional
const parseArgs = (argv: string[]) => {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      if (Object.hasOwn(flags, name)) {
        die(
          `expected --${name} once, received "--${name}" twice. Fix: write it once, and join the values of a list with commas.`,
        );
      }
      if (eq >= 0) flags[name] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[name] = argv[++i];
      else die(`expected a value after ${a}, received "${a}" alone. Fix: write ${a}=<value>.`);
    } else { positional.push(a); }
  }
  return { flags, positional };
};

const [cmd, ...rest] = Deno.args;
const { flags, positional } = parseArgs(rest);

// An argument that is dropped in silence does harm: a register without it deletes what it meant to set, and a private
// post without its --usr is public.
const only = (known: string[], maxPositional: number, usage: string) => {
  const extra = [
    ...Object.keys(flags).filter((f) => !known.includes(f)).map((f) => `--${f}`),
    ...positional.slice(maxPositional),
  ][0];
  if (extra !== undefined)
    die(`expected only the arguments below, received "${extra}". Fix: correct or remove it.\n${usage}`);
};

switch (cmd) {
  case "msg": {
    const body = positional[0];
    const usage = `usage: ding msg "hello world" "#tag *<org-id> @<user-id>"`;
    only([], Infinity, usage);
    if (!body) die(usage);
    const l = parseLabels(positional.slice(1).join(" "));
    const extra = [l.text, ...l.www.map((w) => `~${w}`)].filter(Boolean).join(" ");
    if (extra) {
      die(
        `expected only #tag, *<org-id>, and @<user-id> after the body, received "${extra}". Fix: quote the body as one argument.\n${usage}`,
      );
    }
    const badId = [...l.org.map((x) => `*${x}`), ...l.usr.map((x) => `@${x}`)]
      .find((x) => !/^[0-9a-f]{64}$/i.test(x.slice(1)));
    if (badId) {
      die(
        `expected a 64-hex id after * and @, received "${badId}". Fix: use the id that \`ding id\` prints.\n${usage}`,
      );
    }
    if (!l.tag.length && !l.org.length && !l.usr.length)
      die(`expected at least one label after the body, received none. Fix: add one, such as "#misc".\n${usage}`);
    const key = await loadKey();
    const payload = buildMsg({ tags: l.tag, orgs: l.org, usrs: l.usr, body });
    await send(await signRow("msg", nowSec(), payload, key.priv, key.pub));
    break;
  }
  case "usr": {
    // declare an identity register: a self-asserted name/bio + links the checkmark
    // cron will verify (DNS TXT, GitHub bio) into dns:/github: marks
    const usage = `usage: ding usr --name=taylor_town [--bio=hello] [--links=taylor.town,github.com/you]`;
    only(["name", "bio", "links"], 0, usage);
    if (!flags.name) die(usage);
    const links = csv(flags.links);
    const key = await loadKey();
    const payload = { name: flags.name, bio: flags.bio ?? "", links };
    await send(await signRow("usr", nowSec(), payload, key.priv, key.pub));
    break;
  }
  case "flag": {
    const target = positional[0];
    const usage = `usage: ding flag <content-hash>  (64 hex chars; identity flagging by handle is not yet supported)`;
    only([], 1, usage);
    if (!/^[0-9a-f]{64}$/.test(target ?? "")) die(usage);
    const key = await loadKey();
    await send(await signRow("flag", nowSec(), { target }, key.priv, key.pub));
    break;
  }
  case "org": {
    // an org register: the org IS this key. members are 64-hex ids who may read *org content.
    const usage = `usage: ding org --name=nba [--bio=...] [--links=nba.com] [--members=id1,id2]`;
    only(["name", "bio", "links", "members"], 0, usage);
    if (!flags.name) die(usage);
    const links = csv(flags.links);
    const members = csv(flags.members);
    const badId = members.find((m) => !/^[0-9a-f]{64}$/.test(m));
    if (badId !== undefined) {
      die(
        `expected a 64-hex lowercase id in --members, received "${badId}". Fix: use the id that \`ding id\` prints.\n${usage}`,
      );
    }
    const key = await loadKey();
    const payload = { name: flags.name, bio: flags.bio ?? "", links, members };
    await send(await signRow("org", nowSec(), payload, key.priv, key.pub));
    break;
  }
  case "mark": {
    // personal web-of-trust vouch: you, as issuer, endorse another identity id
    const subject = positional[0];
    const usage = `usage: ding mark <id>  (the 64-hex id of the identity you vouch for)`;
    only([], 1, usage);
    if (!/^[0-9a-f]{64}$/.test(subject ?? "")) die(usage);
    const key = await loadKey();
    const payload = buildMark(subject, "vouch", nowSec() + YEAR);
    await send(await signRow("mark", nowSec(), payload, key.priv, key.pub));
    break;
  }
  case "id": {
    only([], 0, "usage: ding id");
    const key = await loadKey();
    console.log(JSON.stringify({ pubkey: key.pub, id: await idOf(key.pub) }, null, 2));
    break;
  }
  case "status": {
    const url = positional[0];
    only([], 1, "usage: ding status <url>");
    if (!/^https?:\/\//.test(url ?? "") || !URL.canParse(url)) {
      die(
        `status takes the URL of /status.\n\n    expected: an http or https URL, such as https://ding.bar/status\n    received: ${
          JSON.stringify(url)
        }\n    source: ding status <url>\n\nRun \`deno task status\` to check production.`,
      );
    }
    let res: Response, text: string;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      text = await res.text();
    } catch (e) {
      die(
        `status cannot reach ${url}.\n\n    expected: an answer within 10 s\n    received: ${
          e instanceof Error ? e.message : e
        }\n    source: ${url}\n\nLikely fix: run 'systemctl status ding' and 'journalctl -u ding' on pc. For a local server, run it and pass its URL.`,
      );
    }
    let report: unknown;
    try {
      report = JSON.parse(text!);
    } catch {
      // The shape check below rejects a body that is not JSON.
    }
    const isRecord = (x: unknown): x is Record<string, unknown> =>
      typeof x === "object" && x !== null && !Array.isArray(x);
    const scores = isRecord(report) ? Object.values(report) : [];
    const nows = scores.flatMap((v) => isRecord(v) && typeof v["0"] === "number" ? [v["0"]] : []);
    const valid = nows.length > 0 && nows.length === scores.length;
    const healthy = valid && nows.every((n) => n >= 1);
    if (!valid || healthy !== (res!.status === 200)) {
      die(
        `status received an answer that is not a status report.\n\n    expected: HTTP 200 with every "0" at 1.0 or above, or HTTP 503 with a "0" below 1.0, as JSON such as {"<condition>": {"0": 1.5}}\n    received: HTTP ${
          res!.status
        }, ${
          JSON.stringify(text!.slice(0, 200))
        }\n    source: ${url}\n\nLikely fix: check that ${url} is the /status of ding, and that ding-pull on pc deployed main.`,
      );
    }
    console.log(text!);
    if (!healthy)
      console.error("A condition scored below 1.0. Each condition's likely fix is in `checks` in server.tsx.");
    Deno.exit(healthy ? 0 : 1);
    break; // deno lint no-fallthrough does not know Deno.exit never returns
  }
  default:
    die(`unknown command "${cmd ?? ""}". commands: msg, usr, org, flag, mark, id, status`);
}
