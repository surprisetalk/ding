import { type Api, atomTitleLink, elements, firstMatch as m, rssBot, tagText } from "../bots.ts";

export default (api: Api) =>
  rssBot(api, {
    feedUrl: "https://bubbles.town/feed",
    itemTag: "entry",
    parseItem: (x) => {
      const { title, link } = atomTitleLink(x);
      if (!title || !link) return null;
      const author = tagText("name", elements("author", x)[0] ?? "").replace(/\s+/g, " ");
      const permalink = m(/(https:\/\/bubbles\.town\/entry\/\d+)/, x);
      return {
        link,
        commentsUrl: permalink,
        body: `${title}\n\n${link}${permalink ? `\n\nBubbles: ${permalink}` : ""}${author ? `\n\nvia ${author}` : ""}`,
        tags: "#blog #bubbles #bot",
      };
    },
    max: 5,
  });
