import { type Api, atomTitleLink, decodeEntities, rssBot } from "../bots.ts";

export default (api: Api) =>
  rssBot(api, {
    feedUrl: "https://kagi.com/api/v1/smallweb/feed",
    itemRe: /<entry[^>]*>[\s\S]*?<\/entry>/g,
    parseItem: (x) => {
      const { title, link } = atomTitleLink(x);
      const author = decodeEntities(x.match(/<author>[\s\S]*?<name>(.*?)<\/name>/)?.[1] || "");
      if (!title || !link) return null;
      const attribution = author ? `via ${author} on Kagi Small Web` : "via Kagi Small Web";
      return {
        link,
        body: `${title}\n\n${link}\n\n${attribution}`,
        tags: "#smallweb #bot",
      };
    },
  });
