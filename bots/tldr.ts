import {
  type Api,
  claude,
  getAnsweredCids,
  MAX_AGE_MS,
  MAX_REPLIES,
  pickCandidates,
  reply,
  requireLanded,
} from "../bots.ts";

const SYSTEM = "Summarize in 1 short sentence (max 200 chars). " +
  "No preamble, no 'TLDR:' prefix, no sign-off, no hashtags, no quotes.";

const MIN_BODY_LEN = 600;
const MAX_OUTPUT_CHARS = 240;

const isQuoteHeavy = (body: string) => {
  const lines = body.split("\n").filter((l) => l.trim());
  if (lines.length < 3) return false;
  const q = lines.filter((l) => l.trimStart().startsWith(">")).length;
  return q / lines.length >= 0.6;
};

const cleanOutput = (s: string) => {
  let t = s.trim().replace(/\s+/g, " ");
  t = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  t = t.replace(/^(tl;?dr:?\s*|summary:?\s*)/i, "").trim();
  if (t.length <= MAX_OUTPUT_CHARS) return t;
  const cut = t.slice(0, MAX_OUTPUT_CHARS);
  const sent = cut.match(/^.*[.!?](?=\s|$)/);
  return (sent ? sent[0] : cut.replace(/\s+\S*$/, "")).trim() + "…";
};

export default async (api: Api) => {
  const answered = await getAnsweredCids(api, { since: Date.now() - MAX_AGE_MS });

  const candidates = await pickCandidates(api, answered, {
    minBodyLen: MIN_BODY_LEN,
    excludeLinkPosts: false,
    extra: (p) => !isQuoteHeavy(p.body),
  });

  console.log(`Found ${candidates.length} long-body candidates`);
  let attempted = 0, landed = 0;
  for (const p of candidates) {
    if (attempted >= MAX_REPLIES) break;
    const raw = await claude(p.body, { system: SYSTEM, maxTokens: 120, temperature: 0.3 });
    const text = cleanOutput(raw);
    if (text.length < 20) {
      console.error(`skip cid=${p.cid}: output too short (${text.length} chars): ${JSON.stringify(raw)}`);
      continue;
    }
    if (p.body.includes(text)) {
      console.error(`skip cid=${p.cid}: output is substring of original body`);
      continue;
    }
    attempted++;
    if (!await reply(api, p.cid, `tl;dr: ${text}`)) continue;
    landed++;
    console.log(`Replied to cid=${p.cid}: ${text.slice(0, 60)}...`);
  }
  requireLanded(api, "replies", attempted, landed);
};
