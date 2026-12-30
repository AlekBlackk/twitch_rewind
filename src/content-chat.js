// Content script entry point on twitch.tv: loads the ES module watcher so it shares core logic directly.
import(chrome.runtime.getURL("src/core/chat-watcher.js"))
  .then(({ startChatWatcher }) => startChatWatcher())
  .catch(() => {});
