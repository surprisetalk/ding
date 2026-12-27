import { type Api, firstMatch as m, parseTitleLinkComments, rssBot, tagText } from "../bots.ts";

export default (api: Api) =>
  rssBot(api, {
    feedUrl: "https://hnrss.org/frontpage",
    parseItem: (x) => {
      const { title, link, comments } = parseTitleLinkComments(x);
      const about = tagText("description", x);
      const points = parseInt(m(/Points:\s*(\d+)/, about) || "0");
      const ccount = parseInt(m(/Comments:\s*(\d+)/, about) || "0");
      if (!title || !link) return null;
      return {
        link,
        commentsUrl: comments,
        body: `${title}\n\n${link}\n\nHN: ${comments}\n(${points} points, ${ccount} comments)`,
        tags: "#hn #bot",
      };
    },
  });
