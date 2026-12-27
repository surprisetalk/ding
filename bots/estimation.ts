// Daily Fermi estimation bot — posts a question, reveals answer next day with closest guesser.

import { type Api, dayNumber, getJson, post, reply } from "../bots.ts";

interface Question {
  q: string;
  a: number;
  unit: string;
}

const QUESTIONS: Question[] = [
  { q: "How many golf balls can fit in a school bus?", a: 500000, unit: "golf balls" },
  { q: "How many piano tuners are there in Chicago?", a: 225, unit: "piano tuners" },
  { q: "How many gas stations are there in the United States?", a: 150000, unit: "gas stations" },
  { q: "How many tennis balls can fit in this room (a 10m×10m×3m room)?", a: 1500000, unit: "tennis balls" },
  { q: "How many hot dogs are consumed at US baseball stadiums per year?", a: 21000000, unit: "hot dogs" },
  { q: "How many words does the average person speak per day?", a: 16000, unit: "words" },
  { q: "How many commercial flights take off worldwide each day?", a: 100000, unit: "flights" },
  { q: "How heavy is all the air in an average classroom (kg)?", a: 250, unit: "kg" },
  { q: "How many people are airborne at any given moment?", a: 1250000, unit: "people" },
  { q: "How many gallons of paint would it take to paint all the houses in the US?", a: 7000000000, unit: "gallons" },
  { q: "How many ping pong balls would fill the Taj Mahal?", a: 36000000000, unit: "ping pong balls" },
  { q: "How many drops of water are in Lake Michigan?", a: 4e21, unit: "drops" },
  { q: "How many barbers are there in the United States?", a: 700000, unit: "barbers" },
  { q: "How many jelly beans can fit in a 1-gallon jar?", a: 930, unit: "jelly beans" },
  { q: "How many dimples are on a standard golf ball?", a: 336, unit: "dimples" },
  { q: "How many grains of sand are on a typical beach (1km long)?", a: 1e17, unit: "grains" },
  { q: "How many calories does the world consume per day?", a: 1.5e13, unit: "calories" },
  { q: "How many active cell phones are there in the world?", a: 5400000000, unit: "phones" },
  { q: "How many different species of insects have been discovered?", a: 1000000, unit: "species" },
  { q: "How many times does the average human heart beat in a lifetime?", a: 2500000000, unit: "beats" },
  { q: "How many emails are sent worldwide per day?", a: 333000000000, unit: "emails" },
  { q: "How many cars are scrapped in the US each year?", a: 12000000, unit: "cars" },
  { q: "How many miles of paved road are there in the US?", a: 4200000, unit: "miles" },
  { q: "How far does light travel in one nanosecond (in inches)?", a: 11.8, unit: "inches" },
  { q: "How many soccer balls would it take to fill the Moon?", a: 1.3e24, unit: "soccer balls" },
  { q: "How many trees are there on Earth?", a: 3000000000000, unit: "trees" },
  { q: "How many transistors are in a modern smartphone chip?", a: 15000000000, unit: "transistors" },
  { q: "How many bacteria live on a single human hand?", a: 1500000, unit: "bacteria" },
  { q: "How many liters of blood does the average human heart pump per day?", a: 7570, unit: "liters" },
  { q: "How many books have been published in all of human history?", a: 130000000, unit: "books" },
  { q: "How many breaths does the average person take in a year?", a: 7900000, unit: "breaths" },
  { q: "How many neurons are in the human brain?", a: 86000000000, unit: "neurons" },
  { q: "How many cups of coffee are consumed worldwide per day?", a: 2250000000, unit: "cups" },
  { q: "How many photographs are taken per day globally?", a: 1400000000, unit: "photos" },
  { q: "How many Olympic-sized swimming pools would the Amazon River fill per day?", a: 58000, unit: "pools" },
  { q: "How many Earths could fit inside the Sun?", a: 1300000, unit: "Earths" },
  { q: "How many shipping containers are in transit across the ocean right now?", a: 6000000, unit: "containers" },
  { q: "How many songs are on Spotify?", a: 100000000, unit: "songs" },
  { q: "How many blades of grass on a football field?", a: 2000000000, unit: "blades" },
  { q: "How many megabytes of data does the average person generate per day?", a: 1700, unit: "megabytes" },
  { q: "How many satellites are currently orbiting Earth?", a: 10000, unit: "satellites" },
  { q: "How many bananas are consumed worldwide per year?", a: 100000000000, unit: "bananas" },
  { q: "How many stairs are in the Empire State Building?", a: 1576, unit: "stairs" },
  { q: "How many hairs are on a human head?", a: 100000, unit: "hairs" },
  { q: "How many different pizza combinations can a typical pizzeria make?", a: 34000000, unit: "combinations" },
  { q: "How many atoms are in a grain of sand?", a: 5e19, unit: "atoms" },
  { q: "How many hours of video are uploaded to YouTube per minute?", a: 500, unit: "hours" },
  { q: "How many earthquakes occur on Earth per year?", a: 500000, unit: "earthquakes" },
  { q: "How many paper clips laid end to end would span the Golden Gate Bridge?", a: 57000, unit: "paper clips" },
  { q: "How many ice cream cones are sold in the US per year?", a: 1500000000, unit: "cones" },
];

function parseNumber(s: string): number | null {
  const cleaned = s.replace(/,/g, "").trim();
  const sci = cleaned.match(/^(?:([\d.]+)\s*[xX×*]\s*)?10\s*\^\s*(\d+)\b/);
  // A lone letter counts only when it stands alone, so "3 miles", "5 trees" and "500 m&ms" are not multiplied.
  const suf = cleaned.match(/^([\d.]+)\s*(?:(thousand|million|billion|trillion)s?\b|([kmbt])(?![\w&'’-]))/i);
  const mult: Record<string, number> = {
    k: 1e3,
    thousand: 1e3,
    m: 1e6,
    million: 1e6,
    b: 1e9,
    billion: 1e9,
    t: 1e12,
    trillion: 1e12,
  };
  const n = sci
    ? parseFloat(sci[1] ?? "1") * Math.pow(10, +sci[2])
    : suf
    ? parseFloat(suf[1]) * mult[(suf[2] ?? suf[3]).toLowerCase()]
    : parseFloat(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const utcDay = (t: number) => Math.floor(t / 86_400_000);

const logDist = (guess: number, actual: number) => Math.abs(Math.log10(guess) - Math.log10(actual));

type ThreadPost = { cid: number; created_at: string; child_comments?: ChildComment[] };
type ChildComment = { cid: number; body: string; created_by: string | null };

export default async (api: Api) => {
  const posts = await getJson<ThreadPost[]>(api, `/c?usr=${api.botUsername}&sort=new&limit=1`);
  const lastPost = posts[0];
  const lastAgeHours = lastPost ? (Date.now() - new Date(lastPost.created_at).getTime()) / 3_600_000 : Infinity;

  // Phase 2: Reveal yesterday's answer if 20–48h elapsed
  let revealed = false;
  if (lastPost && lastAgeHours >= 20 && lastAgeHours < 48) {
    const dayIndex = utcDay(new Date(lastPost.created_at).getTime()) % QUESTIONS.length;
    const question = QUESTIONS[dayIndex];

    const [threadPost] = await getJson<ThreadPost[]>(api, `/c/${lastPost.cid}`);
    if (threadPost) {
      const alreadyRevealed = (threadPost.child_comments || []).some((c) => c.created_by === api.botUsername);
      if (!alreadyRevealed) {
        const playerReplies = (threadPost.child_comments || []).filter((c) => c.created_by !== api.botUsername);
        const guesses = playerReplies
          .map((c) => {
            const n = parseNumber(c.body);
            return n !== null
              ? { user: c.created_by ? `@${c.created_by}` : "anonymous", guess: n, dist: logDist(n, question.a) }
              : null;
          })
          .filter((g): g is { user: string; guess: number; dist: number } => g !== null);
        console.log(`Parsed ${guesses.length}/${playerReplies.length} guesses`);

        guesses.sort((a, b) => a.dist - b.dist);
        const winner = guesses[0];

        let reveal = `Answer: ${question.a.toLocaleString()} ${question.unit}`;
        if (winner) {
          reveal += `\n\nClosest guess: ${winner.user} with ${winner.guess.toLocaleString()} (${
            winner.dist < 0.5
              ? "within half an order of magnitude!"
              : `${winner.dist.toFixed(1)} orders of magnitude off`
          })`;
        }
        if (guesses.length > 1) reveal += `\n\n${guesses.length} total guesses`;

        console.log(`Revealing answer for cid=${lastPost.cid}`);
        if (!await reply(api, lastPost.cid, reveal)) {
          throw new Error(
            `estimation: expected reply to cid=${lastPost.cid} to land, received rejection (source: POST /c/${lastPost.cid}); check rate limit and bot credentials`,
          );
        }
        revealed = true;
      }
    }
  }

  // Phase 1: Post new question (skip same run as a reveal). The UTC day picks the question, so one day gets one post.
  if (
    !revealed && lastAgeHours >= 20 &&
    (!lastPost || utcDay(new Date(lastPost.created_at).getTime()) < utcDay(Date.now()))
  ) {
    const dayIndex = utcDay(Date.now()) % QUESTIONS.length;
    const question = QUESTIONS[dayIndex];
    const dayNum = dayNumber();
    const body = `Estimation #${dayNum}\n\n${question.q}\n\nReply with your best guess (just a number)!`;
    console.log(`Posting: Estimation #${dayNum}`);
    if (!await post(api, body, "#estimation #game #bot")) {
      throw new Error(
        "estimation: expected POST /c to land, received a rejected post (source: post() returned false; likely fix: check rate limit and bot credentials)",
      );
    }
    console.log("Posted!");
  } else {
    console.log(`Last post was ${lastAgeHours.toFixed(1)}h ago, skipping new question`);
  }
};
