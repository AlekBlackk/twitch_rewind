// Chat badges: Twitch's own (global + per-channel) and third-party user badges (BTTV, FFZ, Chatterino).
import { getChannelBadges, getGlobalBadges } from "./twitch.js";

const THIRD_PARTY_TIMEOUT_MS = 4000;

export const EMPTY_BADGES = { twitch: new Map(), users: new Map() };

const getJson = (url) =>
  fetch(url, { signal: AbortSignal.timeout(THIRD_PARTY_TIMEOUT_MS) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);

const twitchKey = (id, version) => `${id}/${version}`;

function indexTwitchBadges(list) {
  const map = new Map();
  for (const badge of list ?? []) {
    if (!badge?.setID || !badge.imageURL) continue;
    map.set(twitchKey(badge.setID, badge.version), {
      url: badge.imageURL,
      title: badge.title || badge.setID,
    });
  }
  return map;
}

function addUserBadge(users, userId, badge) {
  if (!userId || !badge.url) return;
  const key = String(userId);
  let list = users.get(key);
  if (!list) {
    list = [];
    users.set(key, list);
  }
  list.push(badge);
}

function addBttvBadges(users, data) {
  for (const entry of Array.isArray(data) ? data : []) {
    if (!entry?.providerId || !entry.badge?.svg) continue;
    addUserBadge(users, entry.providerId, {
      url: entry.badge.svg,
      title: entry.badge.description || "BetterTTV",
    });
  }
}

function addFfzBadges(users, data) {
  if (!data?.badges || !data.users) return;
  const byId = new Map();
  for (const badge of data.badges) {
    const url = badge.urls?.["2"] ?? badge.urls?.["1"] ?? badge.image;
    if (!url) continue;
    byId.set(String(badge.id), {
      url,
      title: badge.title || badge.name || "FrankerFaceZ",
      ...(badge.color ? { color: badge.color } : {}),
    });
  }
  for (const [badgeId, userIds] of Object.entries(data.users)) {
    const badge = byId.get(badgeId);
    if (!badge) continue;
    for (const userId of userIds ?? []) addUserBadge(users, userId, badge);
  }
}

function addChatterinoBadges(users, data) {
  for (const badge of data?.badges ?? []) {
    const url = badge.image2 ?? badge.image1;
    if (!url) continue;
    const item = { url, title: badge.tooltip || "Chatterino" };
    for (const userId of badge.users ?? []) addUserBadge(users, userId, item);
  }
}

// Global Twitch badges and third-party user maps do not depend on the channel, so they are loaded once per session.
let globalCache = null;

function loadGlobalBadges() {
  if (!globalCache) {
    globalCache = Promise.all([
      getGlobalBadges().catch(() => []),
      getJson("https://api.betterttv.net/3/cached/badges/twitch"),
      getJson("https://api.frankerfacez.com/v1/badges/ids"),
      getJson("https://api.chatterino.com/badges"),
    ]).then(([twitchGlobal, bttv, ffz, chatterino]) => {
      const users = new Map();
      addBttvBadges(users, bttv);
      addFfzBadges(users, ffz);
      addChatterinoBadges(users, chatterino);
      return { twitch: indexTwitchBadges(twitchGlobal), users };
    });
  }
  return globalCache;
}

export function resetBadgeCache() {
  globalCache = null;
}

/** Badge catalog for `login`: global + channel Twitch badges and third-party user badges. */
export async function loadBadges(login) {
  const [global, channel] = await Promise.all([
    loadGlobalBadges(),
    getChannelBadges(login).catch(() => []),
  ]);
  // Channel badges (custom subscriber / bits tiers) override global defaults for the same setID/version.
  const twitch = new Map([...global.twitch, ...indexTwitchBadges(channel)]);
  return { twitch, users: global.users };
}

/** Ordered list of { url, title, color? } badges to show before a message's author. */
export function resolveBadges(catalog, { badges, userId }) {
  const resolved = [];
  for (const badge of badges ?? []) {
    const found = catalog.twitch.get(twitchKey(badge.id, badge.version));
    if (found) resolved.push(found);
  }
  if (userId) {
    const thirdParty = catalog.users.get(String(userId));
    if (thirdParty) resolved.push(...thirdParty);
  }
  return resolved;
}
