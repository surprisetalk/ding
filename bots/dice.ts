// Dice roller bot — responds to @dice mentions. Supports NdS, NdSkhX, coin, pick X Y Z.

import { type Api, mentionResponderBot } from "../bots.ts";

const rollDice = (n: number, sides: number) => Array.from({ length: n }, () => Math.floor(Math.random() * sides) + 1);

function parseAndRoll(body: string): string | null {
  const lines: string[] = [];
  const diceRe = /(\d+)d(\d+)(?:(kh|kl)(\d+))?(?:\s*([+-]\s*\d+)(?!\d*d\d))?/gi;
  let m;
  while ((m = diceRe.exec(body)) !== null) {
    const n = +m[1];
    const sides = +m[2];
    if (n < 1 || n > 100 || sides < 1 || sides > 1000) continue; // over-limit rolls are skipped, never echoed as a different roll
    const keep = m[3]?.toLowerCase();
    const keepN = m[4] ? Math.min(+m[4], n) : n;
    const mod = m[5] ? parseInt(m[5].replace(/\s/g, "")) : 0;

    const rolls = rollDice(n, sides);
    let kept = rolls, dropNote = "";
    if (keep === "kh") {
      kept = [...rolls].sort((a, b) => b - a).slice(0, keepN);
      dropNote = ` (kept highest ${keepN})`;
    } else if (keep === "kl") {
      kept = [...rolls].sort((a, b) => a - b).slice(0, keepN);
      dropNote = ` (kept lowest ${keepN})`;
    }

    const sum = kept.reduce((a, b) => a + b, 0) + mod;
    const modStr = mod > 0 ? ` + ${mod}` : mod < 0 ? ` - ${Math.abs(mod)}` : "";
    lines.push(`🎲 ${m[0]}: [${rolls.join(", ")}]${dropNote}${modStr} = ${sum}`);
  }

  if (/\bcoin\b/i.test(body)) lines.push(`🪙 ${Math.random() < 0.5 ? "Heads" : "Tails"}`);

  const pick = body.match(/\bpick\s+(.+)/i);
  if (pick) {
    const opts = pick[1].split(/[,|]/).map((s) => s.trim()).filter(Boolean);
    if (opts.length >= 2) lines.push(`🎯 ${opts[Math.floor(Math.random() * opts.length)]}`);
  }

  return lines.length ? lines.join("\n") : null;
}

export default (api: Api) =>
  mentionResponderBot(api, {
    respond: (p) => parseAndRoll(p.body),
  });
