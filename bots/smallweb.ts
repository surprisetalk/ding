import { type Api, atomTitleLink, elements, rssBot, tagText } from "../bots.ts";

export default (api: Api) =>
  rssBot(api, {
    feedUrl: "https://kagi.com/api/v1/smallweb/feed",
    itemTag: "entry",
    parseItem: (x) => {
      const { title, link } = atomTitleLink(x);
      const author = tagText("name", elements("author", x)[0] ?? "");
      if (!title || !link) return null;
      const attribution = author ? `via ${author} on Kagi Small Web` : "via Kagi Small Web";
      return {
        link,
        body: `${title}\n\n${link}\n\n${attribution}`,
        tags: "#smallweb #bot",
      };
    },
  });
