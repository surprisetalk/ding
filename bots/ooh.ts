import { type Api, parseTitleLinkComments, rssBot, tagText } from "../bots.ts";

const CATEGORY_HREF = /href="https:\/\/ooh\.directory\/blogs\/([a-z0-9-]+(?:\/[a-z0-9-]+)*)\/?"/g;

const extractCategoryTags = (item: string): string[] => {
  const slugs = new Set<string>();
  for (const match of item.matchAll(CATEGORY_HREF))
    for (const part of match[1].split("/")) if (part) slugs.add(part);
  return [...slugs];
};

export default (api: Api) =>
  rssBot(api, {
    feedUrl: "https://ooh.directory/feeds/recently-added.xml",
    parseItem: (x) => {
      const { title, link } = parseTitleLinkComments(x);
      if (!title || !link) return null;
      const tagline = tagText("q", x).replace(/\s+/g, " ");
      const body = tagline ? `${title}\n\n${link}\n\n“${tagline}”` : `${title}\n\n${link}`;
      const cats = extractCategoryTags(x).map((s) => `#${s}`).join(" ");
      return { link, body, tags: `#blog #ooh ${cats} #bot`.replace(/\s+/g, " ").trim() };
    },
    max: 5,
  });
