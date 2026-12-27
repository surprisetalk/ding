import { type Api, dailyPostBot, decodeEntities, extractPubDate, fetchFeedText, isFresh } from "../bots.ts";

const category = "cs";

interface ArxivItem {
  title: string;
  link: string;
  categories: string[];
}

async function fetchArxivFeed(): Promise<ArxivItem[]> {
  const url = `https://rss.arxiv.org/rss/${category}`;
  const xml = await fetchFeedText(url, "ding-bot/1.0 (+https://ding.bar)", "*/*", 15_000);
  // Zero items is normal: arXiv serves an empty channel on days with no announcement.
  if (!/<rss[\s>]/.test(xml)) {
    throw new Error(
      `arxiv ${category}: expected an <rss> feed from ${url}, received ${
        JSON.stringify(xml.slice(0, 80))
      }; likely fix: open the URL and check for a block page`,
    );
  }
  const items: ArxivItem[] = [];
  let stale = 0, undated = 0;
  for (const itemXml of xml.match(/<item>[\s\S]*?<\/item>/g) || []) {
    const pubDate = extractPubDate(itemXml);
    if (!pubDate) {
      undated++;
      continue;
    }
    if (!isFresh(pubDate)) {
      stale++;
      continue;
    }
    const title = decodeEntities(itemXml.match(/<title>([\s\S]*?)<\/title>/)?.[1] || "").trim();
    const link = itemXml.match(/<link>(.*?)<\/link>/)?.[1] || "";
    const cats = [...itemXml.matchAll(/<category>([^<]+)<\/category>/g)].map((m) => m[1].trim()).filter(Boolean);
    const categories = [...new Set(cats.length ? cats : [category])];
    if (title && link) items.push({ title, link, categories });
  }
  if (stale || undated) console.log(`Filtered ${stale} stale, ${undated} undated arxiv items`);
  return items;
}

const categoryToTag = (c: string) => "#" + c.toLowerCase().replace(/\./g, "-");

function buildDigest(items: ArxivItem[]): { body: string; included: ArxivItem[] } {
  const header = `arXiv ${category} — ${new Date().toISOString().slice(0, 10)}`;
  let body = header;
  const included: ArxivItem[] = [];
  for (const item of items) {
    const title = item.title.length > 80 ? item.title.slice(0, 77) + "..." : item.title;
    const entry = `\n- ${title}\n  ${item.link}`;
    if (body.length + entry.length > 1400) {
      body += `\n\n...and ${items.length - included.length} more`;
      break;
    }
    body += entry;
    included.push(item);
  }
  return { body, included };
}

const MAX_SUBCAT_TAGS = 8;

export default (api: Api) =>
  dailyPostBot(api, {
    tags: "#arxiv #bot",
    make: async () => {
      const items = await fetchArxivFeed();
      console.log(`Fetched ${items.length} items from arXiv/${category}`);
      if (!items.length) return null;
      const { body, included } = buildDigest(items);
      const freq = new Map<string, number>();
      for (const i of included) for (const c of i.categories) freq.set(c, (freq.get(c) ?? 0) + 1);
      const catTags = [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_SUBCAT_TAGS)
        .map(([c]) => categoryToTag(c));
      return { body, tags: [...catTags, "#arxiv", "#bot"].join(" ") };
    },
  });
