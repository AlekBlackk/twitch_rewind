// Runs on open twitch.tv/<channel> tabs via content-chat.js: quietly listens to the live channel's
// read-only IRC and saves deleted messages to chrome.storage.local under the stream's id.
import { createLiveChat } from "./chat.js";
import { saveDeletedMessages } from "./deleted.js";
import { getLiveStreams, parseLogin } from "./twitch.js";

const NAV_CHECK_MS = 2000;
const SAVE_DEBOUNCE_MS = 1000;

// Only match a live channel page ("/name"), not "/videos/123", "/name/videos" or "/directory/...".
export function channelFromPath(pathname) {
  const segments = pathname.split("/").filter(Boolean);
  return segments.length === 1 ? parseLogin(segments[0]) : null;
}

export function startChatWatcher() {
  let activeLogin = null;
  let activeStreamId = null;
  let activeChat = null;
  let saveTimer = null;
  let checkGeneration = 0;

  function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!activeStreamId || !activeChat) return;
    const deleted = activeChat.deletedMessages();
    if (deleted.length) saveDeletedMessages(activeStreamId, deleted).catch(() => {});
  }

  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
  }

  function stopActive() {
    flushSave();
    activeChat?.close();
    activeChat = null;
    activeStreamId = null;
  }

  async function checkChannel() {
    const login = channelFromPath(location.pathname);
    if (login === activeLogin) return;
    stopActive();
    activeLogin = login;
    if (!login) return;
    const generation = ++checkGeneration;
    try {
      const streams = await getLiveStreams([login]);
      if (generation !== checkGeneration || !streams.length) return;
      const [{ streamId, startedAt }] = streams;
      activeStreamId = streamId;
      activeChat = createLiveChat(login, startedAt, () => {
        if (activeChat?.deletedMessages().length) scheduleSave();
      });
    } catch {
      // network or Twitch API error: leave activeLogin set so we don't hammer the API every 2s
    }
  }

  checkChannel();
  addEventListener("popstate", checkChannel);
  // Twitch is an SPA and switches channels with history.pushState, which does not fire popstate.
  const timer = setInterval(checkChannel, NAV_CHECK_MS);
  addEventListener("pagehide", () => {
    clearInterval(timer);
    stopActive();
  });
}
