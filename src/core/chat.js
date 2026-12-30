// Chat synced to playback. Message `at` = seconds since the broadcast start, same clock as video.currentTime.
import { getComments } from "./twitch.js";
import { twitchEmoteUrl } from "./emotes.js";

const MAX_SHOWN = 150;

// The messages are in time order (pages are loaded forward, IRC lines arrive as they were sent), so the
// last visible one is found by bisection: this runs on every time update, over thousands of messages.
export function visibleMessages(messages, seconds) {
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (messages[middle].at <= seconds) low = middle + 1;
    else high = middle;
  }
  return messages.slice(Math.max(0, low - MAX_SHOWN), low);
}

// Mixes locally saved deleted messages into the visible chat window (e.g. on a VOD whose GQL
// comments no longer contain deleted messages) without duplicating messages already present.
export function mergeVisibleWithDeleted(messages, deleted, seconds) {
  if (!deleted.length) return messages;
  const present = new Set(messages.map((m) => m.id));
  const minSentAt = messages.length >= MAX_SHOWN ? (messages[0].sentAt ?? -Infinity) : -Infinity;
  const extra = deleted.filter((m) => m.at <= seconds && !present.has(m.id) && (m.sentAt ?? 0) >= minSentAt);
  if (!extra.length) return messages;
  const merged = [...messages, ...extra].sort((a, b) => (a.sentAt ?? a.at * 1000) - (b.sentAt ?? b.at * 1000));
  return merged.slice(Math.max(0, merged.length - MAX_SHOWN));
}

// Replay chat of a VOD (also while it is still recording). Twitch only serves it by offset
// (cursor paging needs an integrity token), ~50 messages per request, so it is loaded as playback moves.
// `onUpdate` is called when new messages arrive, so a paused player still shows them.
const POLL_INTERVAL_MS = 3000;
const SEEK_LEAD_SECONDS = 5;

export function createVodChat(videoId, onUpdate) {
  let messages = [];
  let ids = new Set(); // of `messages`, kept alongside so that a page is not compared against the whole list
  let loadedFrom = Infinity;
  let loadedTo = -Infinity;
  let pending = null; // the in-flight request: { offset }
  let nextPollAt = 0; // follow-up pages at most every 3 s once caught up, which also polls the live edge
  let stalls = 0; // consecutive pages that did not advance past loadedTo

  async function load(offset, isSeek) {
    const request = (pending = { offset });
    try {
      const page = await getComments(videoId, offset);
      if (pending !== request) return; // a newer seek replaced this request
      const prevLoadedTo = isSeek ? -Infinity : loadedTo;
      if (isSeek) {
        messages = [];
        ids = new Set();
        stalls = 0;
      }
      const fresh = page.filter((m) => !ids.has(m.id));
      for (const message of fresh) ids.add(message.id);
      if (fresh.length) {
        // Adjacent offset pages overlap by a few seconds, so fresh comments can belong before the current tail.
        const outOfOrder = messages.length > 0 && fresh[0].at < messages.at(-1).at;
        messages.push(...fresh);
        if (outOfOrder) messages.sort((a, b) => a.at - b.at || a.sentAt - b.sentAt);
      }
      if (isSeek) loadedFrom = Math.min(offset, page[0]?.at ?? offset);
      const lastAt = page.at(-1)?.at;
      loadedTo = Math.max(offset, lastAt ?? offset);
      const advanced = isSeek ? page.length > 0 : (lastAt !== undefined && lastAt > prevLoadedTo);
      stalls = advanced ? 0 : stalls + 1;
    } catch {
      // chat is secondary: a failed page must not break playback, wait POLL_INTERVAL_MS before retrying
      stalls = 2;
    } finally {
      if (pending === request) {
        pending = null;
        nextPollAt = Date.now() + POLL_INTERVAL_MS;
        onUpdate();
      }
    }
  }

  return {
    messagesAt(seconds) {
      const outsideLoaded = seconds < loadedFrom || seconds > loadedTo + 120;
      // Catch up immediately when playback is ahead of loadedTo (active chats return only a few seconds
      // per page), allowing one step past a bucket boundary before backing off to POLL_INTERVAL_MS.
      const canFetchNow = Date.now() >= nextPollAt || (seconds > loadedTo && stalls <= 1);
      if (outsideLoaded) {
        // Twitch returns comments starting before `offset`, so a small lead gives context
        // without leaving active chats tens of seconds behind playback.
        const offset = Math.max(0, Math.floor(seconds) - SEEK_LEAD_SECONDS);
        if (!pending || Math.abs(pending.offset - offset) > 120) load(offset, true);
      } else if (!pending && canFetchNow && seconds > loadedTo - 20) {
        load(Math.floor(loadedTo) + 1, false);
      }
      return visibleMessages(messages, seconds);
    },
    deletedMessages: () => [],
    emptyHint: "Сообщений пока нет",
    close() {},
  };
}

// An ended broadcast without a VOD (saved by the extension): Twitch keeps no chat for it.
export const noChat = {
  messagesAt: () => [],
  deletedMessages: () => [],
  emptyHint: "У сохранённого эфира чата нет: Twitch не хранит его без записи",
  close() {},
};

// Live chat of a broadcast without a VOD. Twitch keeps no history for it: older messages come
// from the recent-messages service (the last ~800 of the channel), newer ones from IRC.
// Moderation events (CLEARMSG, CLEARCHAT, rm-deleted=1) mark messages as deleted instead of removing them.
export function createLiveChat(login, startedAt, onUpdate) {
  let messages = [];
  const deletedIds = new Set();
  const clearedUsers = new Map(); // userId -> latest CLEARCHAT timestamp
  let chatClearedAt = -Infinity;

  function isDeleted(message) {
    if (message.deleted || deletedIds.has(message.id) || message.sentAt <= chatClearedAt) return true;
    return Boolean(message.userId && message.sentAt <= (clearedUsers.get(message.userId) ?? -Infinity));
  }

  function applyModeration(event) {
    let changed = false;
    if (event.type === "clearmsg") {
      deletedIds.add(event.messageId);
      for (const message of messages) {
        if (message.id === event.messageId && !message.deleted) {
          message.deleted = true;
          changed = true;
        }
      }
    } else if (event.userId) {
      clearedUsers.set(event.userId, Math.max(clearedUsers.get(event.userId) ?? -Infinity, event.at));
      for (const message of messages) {
        if (message.userId === event.userId && message.sentAt <= event.at && !message.deleted) {
          message.deleted = true;
          changed = true;
        }
      }
    } else {
      chatClearedAt = Math.max(chatClearedAt, event.at);
      for (const message of messages) {
        if (message.sentAt <= event.at && !message.deleted) {
          message.deleted = true;
          changed = true;
        }
      }
    }
    return changed;
  }

  getRecentMessages(login).then(
    (lines) => {
      const known = new Set(messages.map((m) => m.id));
      const backlog = [];
      for (const line of lines) {
        const mod = parseIrcModeration(line);
        if (mod) applyModeration(mod);
        const message = parseIrcMessage(line, startedAt);
        if (message && !known.has(message.id)) backlog.push(message);
      }
      for (const message of backlog) {
        if (isDeleted(message)) message.deleted = true;
      }
      messages = [...backlog, ...messages].sort((a, b) => a.at - b.at);
      onUpdate();
    },
    () => {}, // the backlog is optional: live messages still arrive
  );

  const socket = new WebSocket("wss://irc-ws.chat.twitch.tv");
  socket.onopen = () => {
    socket.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
    socket.send(`NICK justinfan${Math.floor(Math.random() * 100000)}`); // anonymous read-only login
    socket.send(`JOIN #${login}`);
  };
  socket.onmessage = ({ data }) => {
    let changed = false;
    for (const line of data.split("\r\n")) {
      if (line.startsWith("PING")) socket.send("PONG :tmi.twitch.tv");
      const message = parseIrcMessage(line, startedAt);
      if (message) {
        if (isDeleted(message)) message.deleted = true;
        messages.push(message);
        changed = true;
        continue;
      }
      const mod = parseIrcModeration(line);
      if (mod && applyModeration(mod)) changed = true;
    }
    if (changed) onUpdate();
  };
  return {
    messagesAt: (seconds) => visibleMessages(messages, seconds),
    deletedMessages: () => messages.filter((m) => m.deleted),
    earliestSentAt: () => messages[0]?.sentAt ?? Infinity,
    isDeleted,
    emptyHint: "Чата за этот момент нет: у эфиров без записи доступны только последние ~800 сообщений до открытия окна и всё, что пишут после",
    close: () => socket.close(),
  };
}

// Live broadcast with a recording VOD: VOD replay covers earlier history, while live IRC + recent-messages
// cover the recent ~800 messages and everything after, keeping deleted messages visible and marked.
export function createLiveVodChat(videoId, login, startedAt, onUpdate) {
  const vod = createVodChat(videoId, onUpdate);
  const live = createLiveChat(login, startedAt, onUpdate);
  return {
    messagesAt(seconds) {
      const liveVisible = live.messagesAt(seconds);
      if (liveVisible.length >= MAX_SHOWN) return liveVisible;
      const liveFrom = live.earliestSentAt();
      // Cut VOD strictly before live's earliest timestamp: GQL comment IDs do not match IRC message IDs.
      const vodBefore = vod.messagesAt(seconds).filter((m) => m.sentAt < liveFrom);
      for (const message of vodBefore) {
        if (live.isDeleted(message)) message.deleted = true;
      }
      const merged = [...vodBefore, ...liveVisible];
      return merged.slice(Math.max(0, merged.length - MAX_SHOWN));
    },
    deletedMessages: () => live.deletedMessages(),
    emptyHint: vod.emptyHint,
    close() {
      vod.close();
      live.close();
    },
  };
}

// Third-party service (recent-messages.robotty.de) that keeps the last ~800 messages of any channel.
async function getRecentMessages(login) {
  const res = await fetch(`https://recent-messages.robotty.de/api/v2/recent-messages/${login}`);
  if (!res.ok) throw new Error(`recent-messages ответил ${res.status}`);
  return (await res.json()).messages ?? [];
}

function parseIrcTags(raw) {
  return Object.fromEntries(raw.split(";").map((tag) => {
    const eq = tag.indexOf("=");
    return eq < 0 ? [tag, ""] : [tag.slice(0, eq), tag.slice(eq + 1)];
  }));
}

export function parseIrcModeration(line) {
  const match = line.match(/^@(\S+) :\S+ (CLEARMSG|CLEARCHAT) #\w+/);
  if (!match) return null;
  const tags = parseIrcTags(match[1]);
  if (match[2] === "CLEARMSG") {
    return tags["target-msg-id"] ? { type: "clearmsg", messageId: tags["target-msg-id"] } : null;
  }
  return {
    type: "clearchat",
    userId: tags["target-user-id"] || null,
    at: Number(tags["tmi-sent-ts"]) || Infinity,
  };
}

export function parseIrcMessage(line, startedAt) {
  // A one-word message comes without the ":" before it.
  const match = line.match(/^@(\S+) :(\w+)!\S+ PRIVMSG #\w+ :?(.*)$/);
  if (!match) return null;
  const tags = parseIrcTags(match[1]);
  const sentAt = Number(tags["tmi-sent-ts"]);
  const message = {
    id: tags.id,
    at: (sentAt - startedAt) / 1000,
    sentAt,
    userId: tags["user-id"] || null,
    author: tags["display-name"] || match[2],
    color: tags.color || null,
    badges: parseIrcBadges(tags.badges),
    parts: splitByEmotes(match[3], tags.emotes),
  };
  if (tags["rm-deleted"] === "1") message.deleted = true;
  return message;
}

// IRC badges come as "moderator/1,subscriber/12".
function parseIrcBadges(badgesTag) {
  if (!badgesTag) return [];
  return badgesTag.split(",").flatMap((entry) => {
    const slash = entry.indexOf("/");
    return slash > 0 ? [{ id: entry.slice(0, slash), version: entry.slice(slash + 1) }] : [];
  });
}

// Twitch's own emotes come as "id:start-end,start-end/id2:start-end", positions counted in characters.
function splitByEmotes(text, emotesTag) {
  if (!emotesTag) return [{ text }];
  const chars = Array.from(text);
  const spans = emotesTag.split("/").flatMap((entry) => {
    const [id, ranges] = entry.split(":");
    return ranges.split(",").map((range) => {
      const [start, end] = range.split("-").map(Number);
      return { id, start, end };
    });
  }).sort((a, b) => a.start - b.start);

  const parts = [];
  let position = 0;
  for (const { id, start, end } of spans) {
    if (start > position) parts.push({ text: chars.slice(position, start).join("") });
    parts.push({ emote: twitchEmoteUrl(id), name: chars.slice(start, end + 1).join("") });
    position = end + 1;
  }
  if (position < chars.length) parts.push({ text: chars.slice(position).join("") });
  return parts;
}
