import {
  type Api,
  atomTitleLink,
  fetchFeedText,
  firstMatch as m,
  getPostedUrls,
  post,
  requireLanded,
  shuffle,
  slugTag,
  sweepFeeds,
} from "../bots.ts";

type Channel = { id: string; title: string };
type Item = { link: string; videoId: string; title: string; pubDate: Date; channelTitle: string };

const CHANNELS_PATH = new URL("./data/youtube_channels.txt", import.meta.url);
const FEED_URL = (id: string) => `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
const SAMPLE = 50;
const CONCURRENCY = 20;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_POSTS = 3;
const MAX_PROBES = 10;
const FRESHNESS_MS = 24 * 60 * 60 * 1000;
const UA = "Mozilla/5.0 ding-youtube-bot";

export default async (api: Api) => {
  const channelsText = await Deno.readTextFile(CHANNELS_PATH);
  const all: Channel[] = channelsText.split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [id, ...rest] = l.split("\t");
      const title = rest.join("\t").trim();
      if (!id.startsWith("UC") || !title) {
        throw new Error(
          `youtube_channels.txt: expected "UC…<tab>title", received ${
            JSON.stringify(l)
          }; fix that line in bots/data/youtube_channels.txt`,
        );
      }
      return { id, title };
    });

  shuffle(all);
  const sample = all.slice(0, SAMPLE);
  console.log(`Sampling ${sample.length} of ${all.length} channels`);

  const parseEntries = (xml: string, ch: Channel): Item[] => {
    const out: Item[] = [];
    for (const c of xml.match(/<entry[\s>][\s\S]*?<\/entry>/g) || []) {
      const { title, link } = atomTitleLink(c);
      const videoId = m(/<yt:videoId>([^<]+)<\/yt:videoId>/, c) ||
        m(/[?&]v=([A-Za-z0-9_-]{6,})/, link);
      const pub = m(/<published>([\s\S]*?)<\/published>/, c) ||
        m(/<updated>([\s\S]*?)<\/updated>/, c);
      if (!title || !link || !videoId || !pub || link.includes("/shorts/")) continue;
      const d = new Date(pub);
      if (isNaN(+d)) continue;
      out.push({ link, videoId, title, pubDate: d, channelTitle: ch.title });
    }
    return out;
  };

  const fetchFeed = async (ch: Channel): Promise<Item[]> => {
    const xml = await fetchFeedText(
      FEED_URL(ch.id),
      UA,
      "application/atom+xml, application/xml;q=0.9, */*;q=0.5",
      FETCH_TIMEOUT_MS,
    );
    return parseEntries(xml, ch);
  };

  // Real shorts return 200 at /shorts/{id}; regular videos return 303 to /watch?v=... A feed can still list a removed
  // video. It must not end the run, because each run would meet it again for a day.
  const isVideo = async (videoId: string): Promise<boolean> => {
    const res = await fetch(`https://www.youtube.com/shorts/${videoId}`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "user-agent": UA },
    });
    if (![200, 303, 404, 410].includes(res.status)) throw new Error(`HTTP ${res.status}, expected 200 or 303`);
    return res.status === 303;
  };

  const cutoff = Date.now() - FRESHNESS_MS;
  const newestPerChannel = await sweepFeeds(sample, CONCURRENCY, fetchFeed, (i) => +i.pubDate, cutoff);
  console.log(`Found ${newestPerChannel.length} recent videos across sampled channels`);

  const posted = await getPostedUrls(api, newestPerChannel.map((i) => i.link));
  const todo = newestPerChannel
    .filter((i) => !posted.has(i.link))
    .sort((a, b) => +b.pubDate - +a.pubDate);
  console.log(`${todo.length} items after dedup; posting up to ${MAX_POSTS}`);

  let attempted = 0, landed = 0;
  let probes = 0;
  for (const it of todo) {
    if (landed >= MAX_POSTS || probes >= MAX_PROBES) break;
    probes++;
    const video = await isVideo(it.videoId).catch((e) => {
      throw new Error(
        `youtube: expected an answer from https://www.youtube.com/shorts/${it.videoId} within ${FETCH_TIMEOUT_MS} ms, received ${e} (this run posted ${landed} and dropped the other ${
          todo.length - probes + 1
        } videos; likely fix: check this host's network, or whether YouTube is throttling this IP)`,
      );
    });
    if (!video) {
      console.log(`Skipping a short or removed video: ${it.title.slice(0, 60)}`);
      continue;
    }
    const thumb = `https://i.ytimg.com/vi/${it.videoId}/hqdefault.jpg`;
    const body = `${it.title}\n\n${thumb}\n\n${it.link}\n\nvia ${it.channelTitle}`;
    const channelTag = slugTag(it.channelTitle);
    const tags = `#youtube #video #bot${channelTag ? ` #${channelTag}` : ""}`;
    console.log(`Posting: ${body.slice(0, 80)}`);
    attempted++;
    if (await post(api, body, tags)) landed++;
  }
  requireLanded(api, "posts", attempted, landed);
};
