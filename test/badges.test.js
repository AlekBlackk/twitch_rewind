import { test } from "node:test";
import assert from "node:assert/strict";
import { EMPTY_BADGES, loadBadges, resetBadgeCache, resolveBadges } from "../src/core/badges.js";

test("loadBadges merges Twitch global/channel badges and third-party user badges", async (t) => {
  resetBadgeCache();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "https://gql.twitch.tv/gql") {
      const { query } = JSON.parse(init.body);
      if (query.includes("broadcastBadges")) {
        return {
          ok: true,
          json: async () => ({
            data: {
              user: {
                broadcastBadges: [
                  { setID: "subscriber", version: "6", title: "6-Month Sub (Channel)", imageURL: "https://cdn/sub-ch.png" },
                ],
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          data: {
            badges: [
              { setID: "moderator", version: "1", title: "Moderator", imageURL: "https://cdn/mod.png" },
              { setID: "subscriber", version: "6", title: "6-Month Sub (Global)", imageURL: "https://cdn/sub-global.png" },
            ],
          },
        }),
      };
    }
    if (url.includes("betterttv.net")) {
      return {
        ok: true,
        json: async () => [
          { providerId: "42", badge: { description: "BTTV Pro", svg: "https://cdn/bttv.svg" } },
        ],
      };
    }
    if (url.includes("frankerfacez.com")) {
      return {
        ok: true,
        json: async () => ({
          badges: [
            { id: 3, title: "FFZ Supporter", color: "#755000", image: "https://cdn/ffz-1.png", urls: { 1: "https://cdn/ffz-1.png", 2: "https://cdn/ffz-2.png" } },
          ],
          users: { 3: [42] },
        }),
      };
    }
    if (url.includes("chatterino.com")) {
      return {
        ok: true,
        json: async () => ({
          badges: [
            { tooltip: "Chatterino Supporter", image1: "https://cdn/ch1.png", image2: "https://cdn/ch2.png", users: ["42"] },
          ],
        }),
      };
    }
    throw new Error(`unexpected fetch: ${url}`);
  });

  const catalog = await loadBadges("enzzai");
  const resolved = resolveBadges(catalog, {
    userId: "42",
    badges: [
      { id: "moderator", version: "1" },
      { id: "subscriber", version: "6" },
      { id: "unknown", version: "1" },
    ],
  });

  assert.deepEqual(resolved, [
    { url: "https://cdn/mod.png", title: "Moderator" },
    { url: "https://cdn/sub-ch.png", title: "6-Month Sub (Channel)" },
    { url: "https://cdn/bttv.svg", title: "BTTV Pro" },
    { url: "https://cdn/ffz-2.png", title: "FFZ Supporter", color: "#755000" },
    { url: "https://cdn/ch2.png", title: "Chatterino Supporter" },
  ]);
});

test("loadBadges skips failing third-party services and caches global badges across channels", async (t) => {
  resetBadgeCache();
  let globalCalls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "https://gql.twitch.tv/gql") {
      const { query } = JSON.parse(init.body);
      if (query.includes("broadcastBadges")) {
        return { ok: true, json: async () => ({ data: { user: { broadcastBadges: [] } } }) };
      }
      globalCalls += 1;
      return {
        ok: true,
        json: async () => ({
          data: { badges: [{ setID: "vip", version: "1", title: "VIP", imageURL: "https://cdn/vip.png" }] },
        }),
      };
    }
    if (url.includes("chatterino.com")) {
      return { ok: true, json: async () => { throw new Error("aborted while reading body"); } };
    }
    throw new Error("network down");
  });

  const first = await loadBadges("channel1");
  const second = await loadBadges("channel2");
  assert.equal(globalCalls, 1);
  assert.deepEqual(resolveBadges(first, { userId: "1", badges: [{ id: "vip", version: "1" }] }), [
    { url: "https://cdn/vip.png", title: "VIP" },
  ]);
  assert.deepEqual(resolveBadges(second, { userId: "1", badges: [{ id: "vip", version: "1" }] }), [
    { url: "https://cdn/vip.png", title: "VIP" },
  ]);
});

test("resolveBadges returns an empty list for EMPTY_BADGES", () => {
  assert.deepEqual(resolveBadges(EMPTY_BADGES, { userId: "42", badges: [{ id: "vip", version: "1" }] }), []);
});
