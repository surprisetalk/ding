// node.tsx — a replica / gossip node. Serves the same (www|api|rss|db) endpoints AND
// mirrors a mesh by polling the bootstrap + discovered peers (pull/short-poll; WS
// live-tail is a later optimization). Run: `deno serve -A node.tsx`.
//
//   BOOTSTRAP     trust-anchor node               (default https://db.ding.bar)
//   PEER_QUERIES  '&'-joined q filters to pull     (default the public kinds + $peer)
//   MY_IPS        ','-joined dialable origins to advertise (e.g. https://1.2.3.4:8443)
//   N_PEERS       how many discovered peers to also mirror (default 4)
//   NODE_KEY      this node's {pubkey,jwk} for signing its peer row (else ephemeral)

import app, { discoverPeers, publishPeer, replicate } from "./server.tsx";
import { fetchPublic } from "./bots.ts";
import { genKey, importPriv, pubHexOf } from "./dht.ts";

const BOOTSTRAP = Deno.env.get("BOOTSTRAP") ?? "https://db.ding.bar";
const QUERIES = (Deno.env.get("PEER_QUERIES") ?? "$msg&$usr&$org&$mark&$flag&$peer").split("&").filter(Boolean);
const MY_IPS = (Deno.env.get("MY_IPS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const rawPeers = Deno.env.get("N_PEERS") ?? "4";
if (!/^\d+$/.test(rawPeers)) {
  throw new Error(
    `node: expected N_PEERS to be a non-negative integer, received "${rawPeers}". fix: unset it, or set e.g. N_PEERS=4 (0 mirrors the bootstrap only).`,
  );
}
const N_PEERS = +rawPeers;

const nodeKey = await (async () => {
  const raw = Deno.env.get("NODE_KEY");
  if (raw) {
    // The value and the parser's message can both hold the private key, so the error names only the wrong part.
    const refuse = (received: string): never => {
      throw new Error(
        `node: expected NODE_KEY to be {"pubkey":"<64 hex>","jwk":{...}}, received ${received}. fix: unset it, or set both fields.`,
      );
    };
    let key: unknown;
    try {
      key = JSON.parse(raw);
    } catch {
      return refuse("text that is not JSON");
    }
    if (typeof key !== "object" || key === null) return refuse("JSON that is no object");
    const { pubkey, jwk } = key as { pubkey?: unknown; jwk?: unknown };
    if (typeof pubkey !== "string" || !/^[0-9a-f]{64}$/.test(pubkey))
      return refuse("a pubkey that is not 64 lowercase hex digits");
    if (typeof jwk !== "object" || jwk === null) return refuse("a jwk that is not an object");
    const priv = await importPriv(jwk).catch(() => refuse("a jwk that is not an Ed25519 private key"));
    return { priv, pub: pubkey };
  }
  const kp = await genKey();
  return { priv: kp.privateKey, pub: await pubHexOf(kp) };
})();

const cursors: Record<string, string> = {};
let peerUrls: string[] = []; // the bootstrap is always included as a trust anchor (anti-eclipse)

const mirrorAll = async () => {
  for (const url of [BOOTSTRAP, ...peerUrls]) {
    try {
      // NOTE: A discovered peer on a private or tailnet address is refused; only BOOTSTRAP may be private. Alternative:
      // plain fetch for every peer. Then anybody with a key makes each replica GET any host on its LAN.
      cursors[url] = await replicate(url, QUERIES, cursors[url] ?? "0", url === BOOTSTRAP ? fetch : fetchPublic);
    } catch (e) {
      console.error(`node: replicate ${url} failed (will retry): ${e instanceof Error ? e.message : e}`);
    }
  }
  setTimeout(mirrorAll, 30_000);
};

const gossip = async () => {
  try {
    const peers = await discoverPeers(BOOTSTRAP);
    peerUrls = [...new Set(peers.flatMap((p) => p.ips))]
      .filter((ip) => ip && ip !== BOOTSTRAP && !MY_IPS.includes(ip))
      .slice(0, N_PEERS);
    if (MY_IPS.length) await publishPeer(BOOTSTRAP, MY_IPS, QUERIES, nodeKey.priv, nodeKey.pub);
  } catch (e) {
    console.error(`node: gossip failed (will retry): ${e instanceof Error ? e.message : e}`);
  }
  setTimeout(gossip, 3_600_000); // ~hourly re-discover + re-broadcast
};

mirrorAll();
gossip();

export default app;
