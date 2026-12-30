import { test } from "node:test";
import assert from "node:assert/strict";
import { deletedStorageKey, loadDeletedMessages, mergeDeletedMessages, saveDeletedMessages } from "../src/core/deleted.js";
import { channelFromPath } from "../src/core/chat-watcher.js";

function mockStorage(t, initial = {}) {
  const data = { ...initial };
  const pick = (keys) => (keys == null ? { ...data } : Object.fromEntries([keys].flat().filter((k) => k in data).map((k) => [k, data[k]])));
  globalThis.chrome = {
    storage: {
      local: {
        get: async (keys) => pick(keys),
        set: async (items) => void Object.assign(data, items),
        remove: async (keys) => void [keys].flat().forEach((k) => delete data[k]),
      },
    },
  };
  t.after(() => delete globalThis.chrome);
  return data;
}

const msg = (id, sentAt) => ({ id, at: sentAt / 1000, sentAt, author: "u", parts: [{ text: id }], deleted: true });

test("mergeDeletedMessages deduplicates by id and sorts by sentAt", () => {
  const merged = mergeDeletedMessages(
    [msg("b", 2000), msg("a", 1000)],
    [msg("c", 1500), { ...msg("b", 2000), deleted: false }],
  );
  assert.deepEqual(merged.map((m) => m.id), ["a", "c", "b"]);
  assert.ok(merged.every((m) => m.deleted === true));
});

test("saveDeletedMessages and loadDeletedMessages persist per streamId without duplicates", async (t) => {
  const data = mockStorage(t);
  await saveDeletedMessages("stream1", [msg("m2", 2000), msg("m1", 1000)]);
  await saveDeletedMessages("stream1", [msg("m2", 2000), msg("m3", 3000)]);
  await saveDeletedMessages("stream2", [msg("x1", 500)]);

  assert.deepEqual((await loadDeletedMessages("stream1")).map((m) => m.id), ["m1", "m2", "m3"]);
  assert.deepEqual((await loadDeletedMessages("stream2")).map((m) => m.id), ["x1"]);
  assert.deepEqual(await loadDeletedMessages("missing"), []);
  assert.ok(deletedStorageKey("stream1") in data);
});

test("channelFromPath accepts only single-segment channel paths", () => {
  assert.equal(channelFromPath("/ogor2metra"), "ogor2metra");
  assert.equal(channelFromPath("/Ogor2Metra/"), "ogor2metra");
  assert.equal(channelFromPath("/"), null);
  assert.equal(channelFromPath("/directory"), null);
  assert.equal(channelFromPath("/videos/12345"), null);
  assert.equal(channelFromPath("/ogor2metra/videos"), null);
});
