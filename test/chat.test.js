import { test } from "node:test";
import assert from "node:assert/strict";
import { createLiveChat, createLiveVodChat, createVodChat, mergeVisibleWithDeleted, parseIrcMessage, parseIrcModeration, visibleMessages } from "../src/core/chat.js";

const at = (...times) => times.map((time, i) => ({ id: String(i), at: time }));

test("visibleMessages returns the messages sent up to the given second", () => {
  const messages = at(1, 2, 2, 5, 9);
  assert.deepEqual(visibleMessages(messages, 2).map((m) => m.id), ["0", "1", "2"]);
  assert.deepEqual(visibleMessages(messages, 100).map((m) => m.id), ["0", "1", "2", "3", "4"]);
});

test("visibleMessages is empty before the first message and for no messages", () => {
  assert.deepEqual(visibleMessages(at(5, 6), 4), []);
  assert.deepEqual(visibleMessages([], 4), []);
});

test("visibleMessages keeps only the newest 150", () => {
  const messages = at(...Array.from({ length: 400 }, (_, i) => i));
  const shown = visibleMessages(messages, 299);
  assert.equal(shown.length, 150);
  assert.equal(shown[0].id, "150");
  assert.equal(shown.at(-1).id, "299");
});

test("parseIrcMessage marks messages with rm-deleted=1 as deleted", () => {
  const deleted = "@display-name=Foo;id=m1;rm-deleted=1;tmi-sent-ts=1000;user-id=42 :foo!foo@foo.tmi.twitch.tv PRIVMSG #c :oops";
  assert.equal(parseIrcMessage(deleted, 0).deleted, true);

  const normal = "@display-name=Foo;id=m2;tmi-sent-ts=2000;user-id=42 :foo!foo@foo.tmi.twitch.tv PRIVMSG #c :ok";
  assert.equal(parseIrcMessage(normal, 0).deleted, undefined);
});

test("parseIrcModeration parses CLEARMSG and CLEARCHAT and ignores other lines", () => {
  assert.deepEqual(
    parseIrcModeration("@login=foo;room-id=1;target-msg-id=m1;tmi-sent-ts=5000 :tmi.twitch.tv CLEARMSG #c :oops"),
    { type: "clearmsg", messageId: "m1" },
  );
  assert.deepEqual(
    parseIrcModeration("@ban-duration=600;room-id=1;target-user-id=42;tmi-sent-ts=6000 :tmi.twitch.tv CLEARCHAT #c :foo"),
    { type: "clearchat", userId: "42", at: 6000 },
  );
  assert.deepEqual(
    parseIrcModeration("@room-id=1;tmi-sent-ts=7000 :tmi.twitch.tv CLEARCHAT #c"),
    { type: "clearchat", userId: null, at: 7000 },
  );
  assert.equal(
    parseIrcModeration("@id=m1;tmi-sent-ts=1000 :foo!foo@foo.tmi.twitch.tv PRIVMSG #c :hi"),
    null,
  );
});

function mockWebSocket(t) {
  const sockets = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) { this.sent.push(data); }
    close() { this.closed = true; }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  return sockets;
}

test("createLiveChat requests commands capability and marks deleted messages without removing them", async (t) => {
  const sockets = mockWebSocket(t);
  let resolveRecent;
  t.mock.method(globalThis, "fetch", () => new Promise((resolve) => { resolveRecent = resolve; }));

  let updates = 0;
  const chat = createLiveChat("chan", 0, () => { updates++; });
  const ws = sockets[0];
  ws.onopen();
  assert.ok(ws.sent.includes("CAP REQ :twitch.tv/tags twitch.tv/commands"));

  // Live PRIVMSG arrives, then CLEARMSG deletes it
  ws.onmessage({
    data: [
      "@display-name=A;id=m2;tmi-sent-ts=2000;user-id=10 :a!a@a.tmi.twitch.tv PRIVMSG #chan :second",
      "@display-name=B;id=m3;tmi-sent-ts=3000;user-id=20 :b!b@b.tmi.twitch.tv PRIVMSG #chan :third",
    ].join("\r\n"),
  });
  ws.onmessage({
    data: "@login=a;target-msg-id=m2;tmi-sent-ts=3500 :tmi.twitch.tv CLEARMSG #chan :second",
  });
  // CLEARCHAT times out user 20 at t=3600, then user 20 speaks again at t=5000
  ws.onmessage({
    data: "@ban-duration=1;target-user-id=20;tmi-sent-ts=3600 :tmi.twitch.tv CLEARCHAT #chan :b",
  });
  ws.onmessage({
    data: "@display-name=B;id=m4;tmi-sent-ts=5000;user-id=20 :b!b@b.tmi.twitch.tv PRIVMSG #chan :back",
  });

  // Recent-messages backlog arrives with an already rm-deleted message and a message from user 20 before timeout
  resolveRecent({
    ok: true,
    json: async () => ({
      messages: [
        "@display-name=A;id=m0;rm-deleted=1;tmi-sent-ts=500;user-id=10 :a!a@a.tmi.twitch.tv PRIVMSG #chan :old deleted",
        "@display-name=B;id=m1;tmi-sent-ts=1000;user-id=20 :b!b@b.tmi.twitch.tv PRIVMSG #chan :old user 20",
      ],
    }),
  });
  await new Promise((r) => setTimeout(r, 0));

  const shown = chat.messagesAt(10);
  assert.deepEqual(
    shown.map((m) => ({ id: m.id, deleted: Boolean(m.deleted) })),
    [
      { id: "m0", deleted: true },
      { id: "m1", deleted: true },
      { id: "m2", deleted: true },
      { id: "m3", deleted: true },
      { id: "m4", deleted: false },
    ],
  );
  assert.deepEqual(chat.deletedMessages().map((m) => m.id), ["m0", "m1", "m2", "m3"]);
  assert.ok(updates >= 4);
  chat.close();
  assert.equal(ws.closed, true);
});

test("createLiveVodChat merges VOD history before live chat without duplicates and keeps deleted live messages", async (t) => {
  const sockets = mockWebSocket(t);
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("recent-messages")) {
      return {
        ok: true,
        json: async () => ({
          messages: [
            "@display-name=Live1;id=irc1;rm-deleted=1;tmi-sent-ts=10000;user-id=1 :l1!l1@l1.tmi.twitch.tv PRIVMSG #chan :removed",
            "@display-name=Live2;id=irc2;tmi-sent-ts=12000;user-id=2 :l2!l2@l2.tmi.twitch.tv PRIVMSG #chan :kept",
          ],
        }),
      };
    }
    // Twitch GQL VOD comments: one before liveFrom (5000ms) and one overlapping (12000ms, different GQL id!)
    return {
      ok: true,
      json: async () => ({
        data: {
          video: {
            comments: {
              edges: [
                {
                  node: {
                    id: "vod1",
                    createdAt: new Date(5000).toISOString(),
                    contentOffsetSeconds: 5,
                    commenter: { id: "9", displayName: "VodUser" },
                    message: { userColor: null, userBadges: [], fragments: [{ text: "earlier", emote: null }] },
                  },
                },
                {
                  node: {
                    id: "vod-dup",
                    createdAt: new Date(12000).toISOString(),
                    contentOffsetSeconds: 12,
                    commenter: { id: "2", displayName: "Live2" },
                    message: { userColor: null, userBadges: [], fragments: [{ text: "kept", emote: null }] },
                  },
                },
              ],
            },
          },
        },
      }),
    };
  });

  const chat = createLiveVodChat("vid1", "chan", 0, () => {});
  // Trigger VOD load
  chat.messagesAt(15);
  await new Promise((r) => setTimeout(r, 0));

  const shown = chat.messagesAt(15);
  assert.deepEqual(
    shown.map((m) => ({ id: m.id, deleted: Boolean(m.deleted) })),
    [
      { id: "vod1", deleted: false },
      { id: "irc1", deleted: true },
      { id: "irc2", deleted: false },
    ],
  );
  chat.close();
  assert.equal(sockets[0].closed, true);
});

test("mergeVisibleWithDeleted inserts saved deleted messages into VOD chat in time order without duplicates", () => {
  const vod = [
    { id: "v1", at: 10, sentAt: 10000 },
    { id: "v2", at: 20, sentAt: 20000 },
  ];
  const saved = [
    { id: "d1", at: 15, sentAt: 15000, deleted: true },
    { id: "v2", at: 20, sentAt: 20000, deleted: true }, // duplicate id ignored
    { id: "d2", at: 30, sentAt: 30000, deleted: true }, // after playback time
  ];
  const merged = mergeVisibleWithDeleted(vod, saved, 25);
  assert.deepEqual(merged.map((m) => m.id), ["v1", "d1", "v2"]);
});

function gqlCommentsResponse(items) {
  return {
    ok: true,
    json: async () => ({
      data: {
        video: {
          comments: {
            edges: items.map(({ id, at: offset, sentAt = offset * 1000 }) => ({
              node: {
                id,
                createdAt: new Date(sentAt).toISOString(),
                contentOffsetSeconds: offset,
                commenter: { id: "1", displayName: "User" },
                message: { userColor: null, userBadges: [], fragments: [{ text: id, emote: null }] },
              },
            })),
          },
        },
      },
    }),
  };
}

test("createVodChat catches up to playback time immediately on active chats without waiting 3s per page", async (t) => {
  // Active chat: each page covers only 3 seconds, so a single page before `seconds` does not reach `seconds`.
  const requestedOffsets = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const { offset } = JSON.parse(init.body).variables;
    requestedOffsets.push(offset);
    if (offset < 98) return gqlCommentsResponse([{ id: "m95", at: 95 }, { id: "m97", at: 97 }]);
    return gqlCommentsResponse([{ id: "m97", at: 97 }, { id: "m99", at: 99 }, { id: "m100", at: 100 }, { id: "m102", at: 102 }]);
  });

  // Simulates a paused player: onUpdate re-queries messagesAt at the same second.
  const chat = createVodChat("v1", () => { chat.messagesAt(100); });
  chat.messagesAt(100);
  await new Promise((r) => setTimeout(r, 20));

  const visible = chat.messagesAt(100);
  assert.ok(visible.some((m) => m.id === "m100"), `expected m100 to be loaded, got ${visible.map((m) => m.id)}`);
  assert.ok(requestedOffsets.length <= 3, `expected quick catch-up, got ${requestedOffsets.length} requests`);
});

test("createVodChat advances past a page whose last comment is at or before the requested offset", async (t) => {
  const requestedOffsets = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const { offset } = JSON.parse(init.body).variables;
    requestedOffsets.push(offset);
    if (offset <= 100) return gqlCommentsResponse([{ id: "m96", at: 96 }, { id: "m99", at: 99 }]);
    return gqlCommentsResponse([{ id: "m101", at: 101 }, { id: "m105", at: 105 }]);
  });

  let now = 100;
  const chat = createVodChat("v1", () => { chat.messagesAt(now); });
  chat.messagesAt(now);
  await new Promise((r) => setTimeout(r, 10));
  // Playback moves forward past 100: must request > 100 instead of repeating 100 forever.
  now = 105;
  chat.messagesAt(now);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(requestedOffsets.some((o) => o > 100), `expected an offset > 100, got ${requestedOffsets}`);
  assert.ok(chat.messagesAt(105).some((m) => m.id === "m105"));
});

test("createVodChat keeps messages sorted when overlapping Twitch pages return earlier comments", async (t) => {
  let call = 0;
  t.mock.method(globalThis, "fetch", async () => {
    call++;
    if (call === 1) return gqlCommentsResponse([{ id: "a", at: 95 }, { id: "c", at: 99 }]);
    // Second page overlaps at second 98 (earlier than 99 from page 1) and continues to 105
    return gqlCommentsResponse([{ id: "b", at: 98 }, { id: "d", at: 102 }]);
  });

  const chat = createVodChat("v1", () => { chat.messagesAt(102); });
  chat.messagesAt(102);
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(chat.messagesAt(102).map((m) => m.id), ["a", "b", "c", "d"]);
});

test("createVodChat backs off when no newer comments are available at the live edge", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return gqlCommentsResponse([{ id: "m95", at: 95 }]);
  });

  const chat = createVodChat("v1", () => { chat.messagesAt(100); });
  chat.messagesAt(100);
  await new Promise((r) => setTimeout(r, 20));
  // Initial seek + at most two probes past the last comment, then 3s backoff (no tight loop).
  assert.ok(calls <= 3, `expected backoff at live edge, got ${calls} calls`);
});
