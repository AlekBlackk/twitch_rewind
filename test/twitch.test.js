import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverServers, dvrPath, getBroadcasts, getComments, getPastStreams, parseLogin, parsePreviewUrl, searchChannels } from "../src/core/twitch.js";
import { parseIrcMessage } from "../src/core/chat.js";
import { twitchEmoteUrl } from "../src/core/emotes.js";

test("dvrPath matches a real DVR path seen on Twitch's CDN", async () => {
  assert.equal(
    await dvrPath("kato_junichi0817", "316597719537", Date.parse("2026-10-19T08:45:48Z")),
    "032a990a5aae368df829_kato_junichi0817_316597719537_1792399548",
  );
});

test("parsePreviewUrl turns a storyboard URL into the DVR playlist", () => {
  const preview = parsePreviewUrl(
    "https://d3fi1amfgojobc.cloudfront.net/e2ec5b5ecf05175441f1_melharucos_319061167846_1792394902/storyboards/2904894991-strip-0.jpg",
  );
  assert.deepEqual(preview, {
    server: "d3fi1amfgojobc",
    playlistUrl: "https://d3fi1amfgojobc.cloudfront.net/e2ec5b5ecf05175441f1_melharucos_319061167846_1792394902/chunked/index-dvr.m3u8",
    streamId: "319061167846",
    startedAt: 1792394902000,
  });
  assert.equal(parsePreviewUrl("https://vod-secure.twitch.tv/_404/404_processing_320x180.png"), null);
});

test("discoverServers lists each server of the live streams' previews once", async (t) => {
  const preview = (server, login) =>
    `https://${server}.cloudfront.net/${"a".repeat(20)}_${login}_1_2/storyboards/9-strip-0.jpg`;
  const edges = [
    { node: { archiveVideo: { animatedPreviewURL: preview("dnewserver12345", "a") } } },
    { node: { archiveVideo: null } },
    { node: { archiveVideo: { animatedPreviewURL: preview("dnewserver12345", "b") } } },
    { node: { archiveVideo: { animatedPreviewURL: preview("dother1234567", "c") } } },
  ];
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ data: { streams: { edges } } }) }));
  assert.deepEqual(await discoverServers(), ["dnewserver12345", "dother1234567"]);
});

test("getPastStreams reads sullygnome's table and drops streams older than 60 days", async (t) => {
  const recent = new Date(Date.now() - 5 * 86400000).toISOString();
  const rows = [
    { streamId: 318801965925, startDateTime: recent, length: 327 },
    { streamId: 1, startDateTime: new Date(Date.now() - 90 * 86400000).toISOString(), length: 10 },
  ];
  const fetched = t.mock.method(globalThis, "fetch", async (url) => url.endsWith("/streams")
    ? { text: async () => `var PageInfo = {"a":1,"id":26943720}` }
    : { ok: true, json: async () => ({ data: rows }) });
  assert.deepEqual(await getPastStreams("enzzai"), [
    { streamId: "318801965925", startedAt: Date.parse(recent), duration: 327 * 60 },
  ]);
  assert.match(fetched.mock.calls[1].arguments[0], /\/streams\/90\/26943720\//);
});

test("parseLogin accepts names and channel URLs, rejects junk", () => {
  assert.equal(parseLogin("  Arthurperti "), "arthurperti");
  assert.equal(parseLogin("https://www.twitch.tv/arthurperti?sr=a"), "arthurperti");
  assert.equal(parseLogin('x"){ evil }'), null);
  assert.equal(parseLogin(""), null);
  assert.equal(parseLogin("https://www.twitch.tv/directory/category/dota-2"), null); // a page, not a channel
});

test("parseIrcMessage reads a tagged PRIVMSG and ignores the rest", () => {
  const line = "@badges=moderator/1,subscriber/12;color=#1E90FF;display-name=Foo;id=abc;tmi-sent-ts=1792394912000;user-id=42 :foo!foo@foo.tmi.twitch.tv PRIVMSG #melharucos :привет: всем";
  assert.deepEqual(parseIrcMessage(line, 1792394902000), {
    id: "abc", at: 10, sentAt: 1792394912000, userId: "42", author: "Foo", color: "#1E90FF",
    badges: [{ id: "moderator", version: "1" }, { id: "subscriber", version: "12" }],
    parts: [{ text: "привет: всем" }],
  });
  assert.equal(parseIrcMessage(":tmi.twitch.tv 001 justinfan1 :Welcome", 0), null);
  // a one-word message has no ":" before it (seen in real recent-messages output)
  const oneWord = "@display-name=どーず;id=x;tmi-sent-ts=1000;emotes :dozz_ow!dozz_ow@dozz_ow.tmi.twitch.tv PRIVMSG #ow_esports_jp ここでクイーンか";
  const parsedOneWord = parseIrcMessage(oneWord, 0);
  assert.deepEqual(parsedOneWord.parts, [{ text: "ここでクイーンか" }]);
  assert.equal(parsedOneWord.userId, null);
  assert.deepEqual(parsedOneWord.badges, []);
});

test("getComments reads userId and badges, skipping empty badge placeholders", async (t) => {
  const edges = [{
    node: {
      id: "c1",
      createdAt: "2026-10-19T08:45:48Z",
      contentOffsetSeconds: 12,
      commenter: { id: "99", displayName: "Viewer" },
      message: {
        userColor: "#ff0000",
        userBadges: [
          { setID: "subscriber", version: "6" },
          { setID: "", version: "" },
        ],
        fragments: [{ text: "hi ", emote: null }, { text: "Kappa", emote: { emoteID: "25" } }],
      },
    },
  }];
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ data: { video: { comments: { edges } } } }) }));
  assert.deepEqual(await getComments("123", 10), [{
    id: "c1",
    at: 12,
    sentAt: Date.parse("2026-10-19T08:45:48Z"),
    userId: "99",
    author: "Viewer",
    color: "#ff0000",
    badges: [{ id: "subscriber", version: "6" }],
    parts: [{ text: "hi " }, { emote: twitchEmoteUrl("25"), name: "Kappa" }],
  }]);
});

test("parseIrcMessage splits Twitch emotes out of the text, counting positions in characters", () => {
  // "😀 Kappa hi Kappa": the emoji is one character but two UTF-16 units
  const line = "@id=e;tmi-sent-ts=1000;emotes=25:2-6,11-15 :foo!foo@foo.tmi.twitch.tv PRIVMSG #c :😀 Kappa hi Kappa";
  assert.deepEqual(parseIrcMessage(line, 0).parts, [
    { text: "😀 " },
    { emote: twitchEmoteUrl("25"), name: "Kappa" },
    { text: " hi " },
    { emote: twitchEmoteUrl("25"), name: "Kappa" },
  ]);
});

test("searchChannels returns the login and display name of each match", async (t) => {
  const edges = [
    { node: { login: "whyl", displayName: "whyl" } },
    { node: { login: "whyloverr", displayName: "WHYLOVERR" } },
  ];
  const fetched = t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ data: { searchUsers: { edges } } }) }));
  assert.deepEqual(await searchChannels("whyl"), [
    { login: "whyl", displayName: "whyl" },
    { login: "whyloverr", displayName: "WHYLOVERR" },
  ]);
  assert.deepEqual(JSON.parse(fetched.mock.calls[0].arguments[1].body).variables, { q: "whyl" }); // the text is a variable, not part of the query
});

test("getBroadcasts sets chatStartedAt from video.createdAt so live IRC aligns with VOD replay", async (t) => {
  const preview = `https://d3fi1amfgojobc.cloudfront.net/${"a".repeat(20)}_chan_42_1700000000/storyboards/9-strip-0.jpg`;
  const vodCreatedAt = "2023-11-14T22:13:27Z"; // 7 s after 1700000000
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({
      data: {
        user: {
          id: "7",
          stream: { id: "42", createdAt: "2023-11-14T22:13:20Z", previewImageURL: "https://img/live.jpg" },
          videos: {
            edges: [{
              node: {
                id: "99",
                title: "Live stream",
                createdAt: vodCreatedAt,
                lengthSeconds: 120,
                status: "RECORDING",
                animatedPreviewURL: preview,
                previewThumbnailURL: "https://img/vod.jpg",
              },
            }],
          },
        },
      },
    }),
  }));

  const { broadcasts } = await getBroadcasts("chan");
  assert.equal(broadcasts[0].startedAt, 1700000000 * 1000);
  assert.equal(broadcasts[0].chatStartedAt, Date.parse(vodCreatedAt));
});
