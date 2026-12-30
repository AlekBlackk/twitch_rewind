import { findLivePlaylist, getBroadcasts, getPastStreams, parseLogin, searchChannels } from "../core/twitch.js";
import { createLiveChat, createLiveVodChat, createVodChat, mergeVisibleWithDeleted, noChat } from "../core/chat.js";
import { deletedStorageKey, loadDeletedMessages, mergeDeletedMessages, saveDeletedMessages } from "../core/deleted.js";
import { getSavedBroadcasts, getWatchedChannels, unwatchChannel, watchChannel } from "../core/saved.js";
import { loadEmotes } from "../core/emotes.js";
import { EMPTY_BADGES, loadBadges, resolveBadges } from "../core/badges.js";
import { buildMasterPlaylist, findQualities, parseQuality, SOURCE } from "../core/quality.js";
import { ICONS } from "./icons.js";
import { openClipEditor } from "./clip-editor.js";
import { createMoments } from "./moments.js";
import { createSeekPreview } from "./seek-preview.js";
import { MIN_CLIP_SECONDS, storedUrl } from "../core/clip.js";

const $ = (id) => document.getElementById(id);
const [status, browse, list, watch, back, video, chatList, deletedList, deletedCount, search, period, sort] =
  ["status", "browse", "list", "watch", "back", "video", "chat", "deleted-list", "deleted-count", "search", "period", "sort"].map($);
const [stage, playButton, muteButton, volume, seek, timeLabel, goLive, fullscreenButton] =
  ["stage", "play", "mute", "volume", "seek", "time", "go-live", "fullscreen"].map($);
const [settingsButton, settingsMenu, speedMenu, qualitySection, qualityMenu] =
  ["settings", "settings-menu", "speed-menu", "quality-section", "quality-menu"].map($);

// The window starts on the channel of the Twitch tab (the overlay passes it in the URL); any other
// channel is opened by typing its name.
const pageLogin = parseLogin(new URLSearchParams(location.search).get("channel") ?? "");
let login = pageLogin;
let broadcasts = [];
let hls = null;
let masterUrl = null; // blob URL of the master playlist built for the current broadcast
let sourceUrl = null; // what hls.js loads: that master playlist, or the only quality's playlist
let activeLevel = -1; // quality level being played
let sourceHeight = 0; // the source playlist does not say its resolution: it is read from the video while the source plays
let chat = null;
let current = null;
let lastShownId; // last chat message rendered, to skip re-rendering an unchanged chat
let savedDeleted = []; // deleted messages loaded from storage for the current broadcast
let lastDeletedKey = "";
let deletedSaveTimer = null;
let emotes = new Map(); // third-party emote name -> image URL, filled in after the channel loads
let emotesRequested = false;
let badges = EMPTY_BADGES; // Twitch + third-party badge catalog for the current channel
let badgesRequested = false;
const moments = createMoments({ video, readSetting, writeSetting, formatTime });
const seekPreview = createSeekPreview({ seek, formatTime });

setView(readSetting("view") ?? "grid");
$("channel").value = login ?? "";
showList();
renderWatched();

// Typing a channel only opens it; looking after it (see saved.js) is the heart button.
$("channel-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const typed = parseLogin($("channel").value);
  if (typed) openChannel(typed);
  else status.textContent = "Введите ник канала или ссылку на него";
});

$("follow").addEventListener("click", async () => {
  const followed = $("follow").getAttribute("aria-pressed") === "true";
  await (followed ? unwatchChannel(login) : watchChannel(login));
  renderWatched();
});

// Suggestions while typing: Twitch's channel search, asked once the typing pauses.
const SUGGEST_DELAY_MS = 250;
const MIN_SUGGEST_LENGTH = 2;
let suggestTimer;
$("channel").addEventListener("input", () => {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(showSuggestions, SUGGEST_DELAY_MS);
});

async function showSuggestions() {
  const typed = parseLogin($("channel").value);
  if (!typed || typed.length < MIN_SUGGEST_LENGTH) return $("channel-suggestions").replaceChildren();
  try {
    const channels = await searchChannels(typed);
    if (parseLogin($("channel").value) !== typed) return; // typing went on: a newer search is coming
    $("channel-suggestions").replaceChildren(...channels.map(({ login: name, displayName }) => {
      const option = document.createElement("option");
      option.value = name;
      option.label = displayName;
      return option;
    }));
  } catch {
    // suggestions are a convenience: the name can still be typed in full
  }
}

function openChannel(channel) {
  $("channel").value = login = channel;
  emotes = new Map(); // emotes belong to the channel
  emotesRequested = false;
  badges = EMPTY_BADGES;
  badgesRequested = false;
  broadcasts = [];
  list.replaceChildren();
  showList();
  renderWatched();
}

$("page-channel").addEventListener("click", () => openChannel(pageLogin));

async function renderWatched() {
  const channels = await getWatchedChannels();
  const followed = channels.includes(login);
  $("follow").setAttribute("aria-pressed", followed);
  $("follow").title = $("follow").ariaLabel = followed ? "Перестать отслеживать канал" : "Отслеживать канал: сохранять его эфиры, пока они идут";
  // a way back to the channel of the Twitch tab, which is not in the list unless it is watched
  const pageButton = $("page-channel");
  pageButton.hidden = !pageLogin || pageLogin === login || channels.includes(pageLogin);
  pageButton.textContent = `← ${pageLogin}`;
  $("watched-label").hidden = !channels.length;
  $("watched-row").hidden = pageButton.hidden && !channels.length;
  $("watched").replaceChildren(...channels.map((channel) => {
    const item = document.createElement("li");
    const open = document.createElement("button");
    open.textContent = channel;
    open.addEventListener("click", () => openChannel(channel));
    const remove = document.createElement("button");
    remove.textContent = "✕";
    remove.title = remove.ariaLabel = `Перестать отслеживать ${channel}`;
    remove.addEventListener("click", async () => {
      await unwatchChannel(channel);
      renderWatched();
    });
    item.append(open, remove);
    return item;
  }));
}

// ---- Window: the overlay (in the Twitch page) moves and resizes the iframe on our messages.

function toOverlay(message) {
  // The parent checks our origin; the messages carry nothing private, so any target origin is fine.
  parent.postMessage({ type: "twitch-rewind", ...message }, "*");
}

function dragToOverlay(handle, action) {
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest("button")) return;
    handle.setPointerCapture(event.pointerId);
    // Screen coordinates: the iframe itself moves while dragging, its own coordinates would drift.
    let lastX = event.screenX;
    let lastY = event.screenY;
    const onMove = (move) => {
      toOverlay({ action, dx: move.screenX - lastX, dy: move.screenY - lastY });
      lastX = move.screenX;
      lastY = move.screenY;
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("lostpointercapture", () => handle.removeEventListener("pointermove", onMove), { once: true });
  });
}

dragToOverlay($("titlebar"), "move");
dragToOverlay($("resize"), "resize");
$("close").addEventListener("click", () => toOverlay({ action: "close" }));

// Minimized, only the title bar stays; the overlay shrinks the iframe to the height measured here.
$("minimize").addEventListener("click", () => {
  const minimized = document.body.classList.toggle("minimized");
  $("minimize").textContent = minimized ? "▢" : "—";
  $("minimize").title = $("minimize").ariaLabel = minimized ? "Развернуть" : "Свернуть";
  toOverlay({ action: "minimize", height: minimized ? Math.ceil(document.body.getBoundingClientRect().height) : null });
});

// ---- Broadcast list

async function showList() {
  stop();
  watch.hidden = back.hidden = true;
  browse.hidden = false;
  $("follow").hidden = true; // only a channel that loaded can be followed
  if (!login) {
    status.textContent = "Введите ник канала";
    return;
  }
  const requested = login;
  status.textContent = `${login}: загружаю эфиры…`;
  // sullygnome is the slowest source (and may be down, which only means fewer broadcasts): it is asked at
  // once, but the list does not wait for it.
  const pastStreams = getPastStreams(requested).catch(() => []);
  try {
    const channel = await getBroadcasts(requested);
    if (!emotesRequested) {
      emotesRequested = true; // emote sets are loaded once per channel
      loadEmotes(channel.channelId).then((loaded) => {
        if (login !== requested) return;
        emotes = loaded;
        lastShownId = undefined; // show the chat again with the emotes
        renderChat();
        renderDeleted(true);
      });
    }
    if (!badgesRequested) {
      badgesRequested = true; // badges are loaded once per channel (global sets are cached per session)
      loadBadges(requested).then((loaded) => {
        if (login !== requested) return;
        badges = loaded;
        lastShownId = undefined; // show the chat again with the badges
        renderChat();
        renderDeleted(true);
      });
    }
    const listed = new Set(channel.broadcasts.map((b) => b.streamId));
    const saved = await getSavedBroadcasts(requested, listed);
    if (login !== requested) return; // another channel was typed in meanwhile
    broadcasts = [...channel.broadcasts, ...saved];
    $("follow").hidden = false;
    renderList();

    const past = await pastStreams;
    if (login !== requested) return;
    const have = new Set(broadcasts.map((b) => b.streamId));
    const knownServers = channel.broadcasts.map((b) => b.server).filter(Boolean);
    const withoutRecord = past.filter((s) => !have.has(s.streamId)).map((s) => ({
      // the playlist of these is searched for when one is opened (see open)
      ...s, videoId: null, title: "Эфир без записи", thumbnail: null, live: false, knownServers,
    }));
    if (!withoutRecord.length) return;
    broadcasts = [...broadcasts, ...withoutRecord];
    const scrolled = list.scrollTop;
    renderList();
    list.scrollTop = scrolled; // the list is rebuilt under a reader who may already be scrolling it
  } catch (error) {
    if (login === requested) status.textContent = `${requested}: ${error.message}`;
  }
}

function renderList() {
  const query = search.value.trim().toLowerCase();
  const since = period.value ? Date.now() - Number(period.value) * 86400000 : 0;
  const compare = {
    new: (a, b) => b.startedAt - a.startedAt,
    old: (a, b) => a.startedAt - b.startedAt,
    long: (a, b) => b.duration - a.duration,
  }[sort.value];
  const shown = broadcasts
    .filter((b) => b.startedAt >= since && b.title.toLowerCase().includes(query))
    .sort(compare);
  list.replaceChildren(...shown.map(renderItem));
  status.textContent = shown.length
    ? `${login}: ${shown.length} из ${broadcasts.length} эфиров`
    : `${login}: ничего не найдено`;
}

function renderItem(broadcast) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  const thumb = document.createElement(broadcast.thumbnail ? "img" : "div");
  thumb.className = "thumb";
  if (broadcast.thumbnail) {
    thumb.src = broadcast.thumbnail;
    thumb.loading = "lazy"; // a channel has hundreds of broadcasts, only the visible ones need their picture
    thumb.decoding = "async";
  }
  const title = document.createElement("strong");
  title.textContent = broadcast.title;
  const meta = document.createElement("span");
  const date = new Date(broadcast.startedAt).toLocaleString("ru", { dateStyle: "medium", timeStyle: "short" });
  meta.textContent = broadcast.live
    ? `● В ЭФИРЕ · с ${date}`
    : `${date} · ${formatTime(broadcast.duration)}${broadcast.saved ? " · сохранён расширением" : ""}`;
  meta.classList.toggle("live", broadcast.live);
  button.append(thumb, title, meta);
  button.addEventListener("click", () => open(broadcast));
  item.append(button);
  return item;
}

search.addEventListener("input", renderList);
period.addEventListener("change", renderList);
sort.addEventListener("change", renderList);

$("view").addEventListener("click", (event) => {
  const view = event.target.dataset.view;
  if (!view) return;
  setView(view);
  writeSetting("view", view);
});

function setView(view) {
  list.className = view;
  for (const button of $("view").children) button.setAttribute("aria-pressed", button.dataset.view === view);
}

// localStorage is only a convenience here: it may be unavailable, the default view is fine then.
function readSetting(key) {
  try {
    return localStorage.getItem(`twitch-rewind:${key}`);
  } catch {
    return null;
  }
}

function writeSetting(key, value) {
  try {
    localStorage.setItem(`twitch-rewind:${key}`, value);
  } catch {}
}

// ---- Player and chat

async function open(broadcast) {
  current = broadcast;
  browse.hidden = true;
  watch.hidden = back.hidden = false;
  goLive.hidden = !broadcast.live;
  status.textContent = broadcast.playlistUrl ? broadcast.title : "Ищу запись эфира…";
  try {
    const playlistUrl = broadcast.playlistUrl ?? (await findLivePlaylist(login, broadcast));
    const qualities = await findQualities(playlistUrl);
    if (current !== broadcast) return; // the user went back while the playlist was being found
    status.textContent = broadcast.title;
    play(qualities);
    moments.open(broadcast, playlistUrl);
    if (broadcast.videoId && broadcast.live) chat = createLiveVodChat(broadcast.videoId, login, broadcast.chatStartedAt ?? broadcast.startedAt, onChatUpdate);
    else if (broadcast.videoId) chat = createVodChat(broadcast.videoId, onChatUpdate);
    else if (!broadcast.live) chat = noChat;
    else chat = createLiveChat(login, broadcast.startedAt, onChatUpdate);
    savedDeleted = [];
    lastDeletedKey = "";
    renderDeleted(true);
    if (broadcast.streamId) {
      loadDeletedMessages(broadcast.streamId).then((loaded) => {
        if (current !== broadcast) return;
        savedDeleted = loaded;
        lastShownId = undefined;
        renderChat();
        renderDeleted();
      });
    }
  } catch (error) {
    status.textContent = error.message;
  }
}

function play(qualities) {
  // With several qualities hls.js gets a master playlist built from them (quality switching).
  masterUrl = qualities.length > 1
    ? URL.createObjectURL(new Blob([buildMasterPlaylist(qualities)], { type: "application/vnd.apple.mpegurl" }))
    : null;
  hls = new Hls({
    xhrSetup: (xhr, fragUrl) => xhr.open("GET", storedUrl(fragUrl)),
    maxBufferLength: 60, // more than the default 30 s ahead rides out a slow moment of the network
    backBufferLength: 90, // what was played is not kept forever: a source-quality hour would not fit in memory
    startFragPrefetch: true, // the first segment is loaded while the playlist is still being parsed
  });
  // A live DVR playlist is an EVENT playlist without ENDLIST: hls.js starts at the live edge,
  // keeps reloading it, and the whole broadcast from its start stays seekable.
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (data.fatal) status.textContent = `Ошибка воспроизведения: ${data.details}`;
  });
  hls.on(Hls.Events.MANIFEST_PARSED, setUpQuality);
  hls.on(Hls.Events.LEVEL_SWITCHED, (_, { level }) => {
    activeLevel = level;
    renderQuality();
  });
  sourceUrl = masterUrl ?? qualities[0].url;
  hls.loadSource(sourceUrl);
  hls.attachMedia(video);
  seekPreview.open(qualities.at(-1).url);
  video.play().catch(() => {}); // autoplay may be blocked: then the user presses play
}

function stop() {
  current = null;
  $("clip-dialog").close();
  hls?.destroy();
  hls = null;
  if (masterUrl) URL.revokeObjectURL(masterUrl);
  masterUrl = null;
  sourceHeight = 0;
  qualitySection.hidden = true;
  renderSettingsButton();
  seekPreview.close();
  flushDeletedSave();
  chat?.close();
  chat = null;
  moments.close();
  lastShownId = undefined;
  savedDeleted = [];
  lastDeletedKey = "";
  video.removeAttribute("src");
  chatList.replaceChildren();
  deletedList.replaceChildren();
  deletedCount.textContent = "";
}

back.addEventListener("click", showList);

const seekBy = (seconds) => {
  video.currentTime = Math.max(0, video.currentTime + seconds);
};

$("controls").addEventListener("click", (event) => {
  const seek = event.target.dataset.seek;
  if (seek) seekBy(Number(seek));
});

// ---- Controls (the video has no native ones: they are drawn over it like Twitch's)

const ARROW_SEEK_SECONDS = 10;
const AT_LIVE_SECONDS = 15; // closer to the edge of the recording than this counts as "live"
const HIDE_CONTROLS_MS = 3000;

// a declaration, not a const: stop() runs before this section during the start-up
function setIcon(button, name) {
  button.innerHTML = ICONS[name];
}
const seekableEnd = () => (video.seekable.length ? video.seekable.end(video.seekable.length - 1) : video.duration || 0);
const togglePlay = () => (video.paused ? video.play().catch(() => {}) : video.pause());
const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen());

function toggleMute() {
  if (video.muted || video.volume === 0) {
    video.muted = false;
    if (video.volume === 0) video.volume = 0.5;
  } else {
    video.muted = true;
  }
}

// Capture phase: the keys act on the player wherever the focus is inside it (a focused slider
// would otherwise move by one second).
document.addEventListener("keydown", (event) => {
  const shortcuts = {
    ArrowLeft: () => seekBy(-ARROW_SEEK_SECONDS),
    ArrowRight: () => seekBy(ARROW_SEEK_SECONDS),
    " ": togglePlay,
    k: togglePlay,
    m: toggleMute,
    f: toggleFullscreen,
  };
  const action = shortcuts[event.key];
  const typing = event.target.matches("input:not([type=range]), select, textarea");
  const onButton = event.key === " " && event.target.closest("button"); // the space bar presses the button
  if (!action || typing || onButton || watch.hidden || $("clip-dialog").open || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  event.stopPropagation();
  action();
}, true);

playButton.addEventListener("click", togglePlay);
// No dblclick-to-fullscreen: every second click of a quick series fires one and would flip the
// fullscreen while the user is just toggling the pause (the button and the F key stay).
video.addEventListener("click", togglePlay);
muteButton.addEventListener("click", toggleMute);
fullscreenButton.addEventListener("click", toggleFullscreen);
document.addEventListener("fullscreenchange", () => {
  setIcon(fullscreenButton, document.fullscreenElement ? "exitFullscreen" : "fullscreen");
});

video.addEventListener("play", renderPlayButton);
video.addEventListener("pause", renderPlayButton);
function renderPlayButton() {
  setIcon(playButton, video.paused ? "play" : "pause");
  playButton.setAttribute("aria-label", video.paused ? "Играть" : "Пауза");
  showControls();
}

const savedVolume = parseFloat(readSetting("volume"));
video.volume = savedVolume >= 0 && savedVolume <= 1 ? savedVolume : 1;
volume.addEventListener("input", () => {
  video.volume = Number(volume.value);
  video.muted = video.volume === 0;
});
function renderVolume() {
  const silent = video.muted || video.volume === 0;
  setIcon(muteButton, silent ? "muted" : "volume");
  volume.value = silent ? 0 : video.volume;
}
video.addEventListener("volumechange", () => {
  renderVolume();
  writeSetting("volume", video.volume);
});
setIcon(playButton, "play");
setIcon(fullscreenButton, "fullscreen");
renderVolume();

// Seek bar: while it is dragged the video's own position must not move it back.
let scrubbing = false;
seek.addEventListener("pointerdown", () => (scrubbing = true));
addEventListener("pointerup", () => (scrubbing = false));
// Dragging fires `input` for every pixel; each seek makes the player load another segment. So only one
// seek runs at a time and the newest position waits for it to finish.
let pendingSeek = null;
seek.addEventListener("input", () => {
  pendingSeek = Number(seek.value);
  renderSeekFill();
  if (!video.seeking) applyPendingSeek();
});
video.addEventListener("seeked", applyPendingSeek);
function applyPendingSeek() {
  if (pendingSeek === null) return;
  video.currentTime = pendingSeek;
  pendingSeek = null;
}

// The played part of the bar is painted by the stylesheet from this variable.
function renderSeekFill() {
  seek.style.setProperty("--played", `${seek.max > 0 ? (seek.value / seek.max) * 100 : 0}%`);
}

goLive.addEventListener("click", () => {
  if (hls?.liveSyncPosition) video.currentTime = hls.liveSyncPosition;
});

function renderTime() {
  const end = seekableEnd();
  seek.max = end;
  if (!scrubbing) seek.value = video.currentTime;
  renderSeekFill();

  if (current?.live) {
    // Distance to the newest part of the recording, which itself runs ~30 s behind the real broadcast
    // (hls.latency would count that too and never reach "live").
    const behind = Math.max(0, (hls?.liveSyncPosition ?? 0) - video.currentTime);
    const atLive = behind < AT_LIVE_SECONDS;
    timeLabel.textContent = formatTime(video.currentTime);
    goLive.classList.toggle("at-live", atLive);
    goLive.textContent = atLive ? "В эфире" : `К эфиру (−${formatTime(behind)})`;
  } else {
    timeLabel.textContent = `${formatTime(video.currentTime)} / ${formatTime(end)}`;
  }
  moments.renderMarks(end);
}

video.addEventListener("timeupdate", () => {
  renderTime();
  renderChat();
});
video.addEventListener("durationchange", renderTime);

// Controls fade out after a few seconds without the mouse, while playing.
let hideTimer;
function showControls() {
  stage.classList.remove("idle");
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!video.paused && settingsMenu.hidden) stage.classList.add("idle");
  }, HIDE_CONTROLS_MS);
}
stage.addEventListener("pointermove", showControls);
stage.addEventListener("pointerdown", showControls);

// ---- Settings menu: playback speed and quality, both remembered

const SPEEDS = [0.5, 1, 1.5, 2];
const formatSpeed = (speed) => `${speed}×`;

// Loading a broadcast resets playbackRate to defaultPlaybackRate, so both are set.
function setSpeed(speed) {
  video.defaultPlaybackRate = video.playbackRate = speed;
}

const savedSpeed = Number(readSetting("speed"));
setSpeed(SPEEDS.includes(savedSpeed) ? savedSpeed : 1);
speedMenu.innerHTML = SPEEDS.map((speed) =>
  `<button role="menuitemradio" data-speed="${speed}">${formatSpeed(speed)}</button>`).join("");
renderSpeed();

function renderSpeed() {
  for (const button of speedMenu.children) {
    button.setAttribute("aria-checked", Number(button.dataset.speed) === video.playbackRate);
  }
  renderSettingsButton();
}

speedMenu.addEventListener("click", (event) => {
  const item = event.target.closest("button");
  if (!item) return;
  setSpeed(Number(item.dataset.speed));
  writeSetting("speed", video.playbackRate);
});
video.addEventListener("ratechange", renderSpeed);

// The button names the quality (when there is a choice) and the speed (when it is not the usual one).
function renderSettingsButton() {
  const parts = [];
  if (hls?.levels.length > 1) parts.push(levelName(hls.levels[hls.manualLevel]));
  if (video.playbackRate !== 1) parts.push(formatSpeed(video.playbackRate));
  setIcon(settingsButton, "settings");
  if (parts.length) settingsButton.append(parts.join(" · "));
}

// Quality: the levels of the master playlist, the best one unless another was chosen before

function levelName(level) {
  if (level.name !== SOURCE) return level.name;
  if (!sourceHeight) return "Источник";
  // Nor its frame rate: the best transcode has the same one.
  const transcodes = hls.levels.filter((other) => other !== level);
  const bestTranscode = transcodes.reduce((best, other) => (other.bitrate > best.bitrate ? other : best));
  return `Источник (${sourceHeight}p${parseQuality(bestTranscode.name).fps})`;
}

video.addEventListener("resize", () => {
  // The chosen level (manualLevel), not the playing one: that is still unknown (activeLevel, currentLevel = -1)
  // when the first frame arrives, and its resize would be missed.
  if (hls?.levels[hls.manualLevel]?.name !== SOURCE) return;
  sourceHeight = video.videoHeight;
  renderQuality();
});

function setUpQuality() {
  const saved = readSetting("quality");
  const savedLevel = hls.levels.findIndex((level) => level.name === saved);
  const bestLevel = hls.levels.reduce((best, level, i) => (level.bitrate > hls.levels[best].bitrate ? i : best), 0);
  qualitySection.hidden = hls.levels.length < 2;
  hls.currentLevel = savedLevel >= 0 ? savedLevel : bestLevel;
  renderQuality();
}

function renderQuality() {
  renderSettingsButton();
  if (!hls || hls.levels.length < 2) return;
  const best = hls.levels.map((level, index) => ({ level, index })).sort((a, b) => b.level.bitrate - a.level.bitrate);
  const entry = (label, index) =>
    `<li><button role="menuitemradio" data-level="${index}" aria-checked="${hls.manualLevel === index}">${label}</button></li>`;
  // level names come from the master playlist built here, but are escaped anyway
  qualityMenu.innerHTML = best.map(({ level, index }) => entry(escapeHtml(levelName(level)), index)).join("");
}

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

settingsButton.addEventListener("click", () => {
  settingsMenu.hidden = !settingsMenu.hidden;
  showControls();
});
qualityMenu.addEventListener("click", (event) => {
  const item = event.target.closest("button");
  if (!item || !hls) return;
  const level = Number(item.dataset.level);
  hls.currentLevel = level;
  writeSetting("quality", hls.levels[level].name);
  settingsMenu.hidden = true;
  renderQuality();
});
document.addEventListener("click", (event) => {
  if (!event.target.closest(".menu-wrap")) settingsMenu.hidden = true;
});

// ---- Clip: the editor opens on the last seconds up to the current position (see clip-editor.js)

const clipButton = $("clip");
setIcon(clipButton, "clip");
clipButton.addEventListener("click", () => {
  const fragments = hls?.levels[activeLevel]?.details?.fragments;
  if (!fragments?.length || seekableEnd() < MIN_CLIP_SECONDS) return; // nothing to clip yet
  video.pause();
  openClipEditor({ sourceUrl, fragments, anchor: video.currentTime, end: seekableEnd(), volume: video.volume, muted: video.muted });
});

// ---- Side panel tabs: chat, deleted messages, moments

const sideTabs = {
  chat: { tab: $("tab-chat"), panel: chatList },
  deleted: { tab: $("tab-deleted"), panel: deletedList },
  moments: { tab: $("tab-moments"), panel: $("moments") },
};

function selectSideTab(name) {
  for (const [tabName, { tab, panel }] of Object.entries(sideTabs)) {
    tab.setAttribute("aria-selected", tabName === name);
    panel.hidden = tabName !== name;
  }
  if (name === "chat") chatList.scrollTop = chatList.scrollHeight;
  if (name === "deleted") deletedList.scrollTop = deletedList.scrollHeight;
}
for (const [name, { tab }] of Object.entries(sideTabs)) tab.addEventListener("click", () => selectSideTab(name));
addEventListener("pagehide", flushDeletedSave);

globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local" || !current?.streamId) return;
  const change = changes[deletedStorageKey(current.streamId)];
  if (!change) return;
  savedDeleted = Array.isArray(change.newValue) ? change.newValue : [];
  lastShownId = undefined;
  renderChat();
  renderDeleted();
});

const DELETED_SEEK_PRE_ROLL = 3;
const DELETED_SAVE_DEBOUNCE_MS = 1000;

function flushDeletedSave() {
  clearTimeout(deletedSaveTimer);
  deletedSaveTimer = null;
  if (!current?.streamId || !chat) return;
  const liveDeleted = chat.deletedMessages();
  if (liveDeleted.length) saveDeletedMessages(current.streamId, liveDeleted).catch(() => {});
}

function scheduleDeletedSave() {
  if (deletedSaveTimer) return;
  deletedSaveTimer = setTimeout(flushDeletedSave, DELETED_SAVE_DEBOUNCE_MS);
}

function onChatUpdate() {
  renderChat();
  if (current?.streamId && chat?.deletedMessages().length) scheduleDeletedSave();
  renderDeleted();
}

function renderDeleted(force = false) {
  const allDeleted = mergeDeletedMessages(savedDeleted, chat?.deletedMessages() ?? []);
  const key = `${allDeleted.length}:${allDeleted.at(-1)?.id ?? ""}:${current?.live ? 1 : 0}`;
  if (!force && key === lastDeletedKey) return;
  lastDeletedKey = key;
  deletedCount.textContent = allDeleted.length ? ` (${allDeleted.length})` : "";
  if (allDeleted.length) {
    const atBottom = deletedList.scrollHeight - deletedList.scrollTop - deletedList.clientHeight < 24;
    deletedList.replaceChildren(...allDeleted.map((message) => {
      const item = renderMessage(message, { showDeleted: false });
      item.title = `${formatTime(message.at)} — перейти к этому моменту`;
      item.addEventListener("click", () => {
        video.currentTime = Math.max(0, message.at - DELETED_SEEK_PRE_ROLL);
      });
      return item;
    }));
    if (atBottom) deletedList.scrollTop = deletedList.scrollHeight;
  } else {
    const hint = document.createElement("li");
    hint.className = "hint";
    hint.textContent = current?.live
      ? "Удалённых сообщений пока нет"
      : "Сохранённых удалённых сообщений нет: они собираются, пока открыт прямой эфир";
    deletedList.replaceChildren(hint);
  }
}

function renderChat() {
  if (!chat) return;
  const messages = mergeVisibleWithDeleted(chat.messagesAt(video.currentTime), savedDeleted, video.currentTime);
  const shownId = messages.at(-1)?.id ?? "empty";
  if (shownId === lastShownId) {
    if (messages.length && chatList.children.length === messages.length && chatList.firstElementChild?.dataset.id === messages[0].id) {
      syncDeleted(messages);
      return;
    }
    if (!messages.length) return;
  }
  const previous = lastShownId === undefined || lastShownId === "empty" ? -1 : messages.findLastIndex((m) => m.id === lastShownId);
  const canAppend = previous >= 0 && chatList.lastElementChild?.dataset.id === lastShownId;
  lastShownId = shownId;
  if (canAppend) {
    // playback went on: the window moved forward, so only the new lines are added (and the oldest dropped)
    // instead of rebuilding all of them, emote images included
    chatList.append(...messages.slice(previous + 1).map(renderMessage));
    while (chatList.children.length > messages.length) chatList.firstElementChild.remove();
    if (chatList.children.length === messages.length) syncDeleted(messages);
    else chatList.replaceChildren(...messages.map(renderMessage));
  } else if (messages.length) {
    chatList.replaceChildren(...messages.map(renderMessage));
  } else {
    const hint = document.createElement("li");
    hint.className = "hint";
    hint.textContent = chat.emptyHint;
    chatList.replaceChildren(hint);
  }
  chatList.scrollTop = chatList.scrollHeight;
}

function syncDeleted(messages) {
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].deleted) markDeleted(chatList.children[i]);
  }
}

function markDeleted(item) {
  if (!item || item.classList.contains("deleted")) return;
  item.classList.add("deleted");
  const label = document.createElement("span");
  label.className = "deleted-label";
  label.textContent = " (удалено)";
  item.append(label);
}

function renderMessage(message, { showDeleted = true } = {}) {
  const { id, author, color, sentAt, at, parts, deleted } = message;
  const item = document.createElement("li");
  item.dataset.id = id;
  const time = document.createElement("time");
  time.textContent = new Date(sentAt).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
  time.title = `${formatTime(at)} от начала эфира`;
  const badgeNodes = resolveBadges(badges, message).map(badgeImage);
  const name = document.createElement("b");
  name.textContent = `${author}: `;
  name.style.color = color ?? "#bf94ff";
  item.append(time, ...badgeNodes, name, ...parts.flatMap(renderPart));
  if (showDeleted && deleted) markDeleted(item);
  return item;
}

function badgeImage({ url, title, color }) {
  const image = document.createElement("img");
  image.className = "badge";
  image.src = url;
  image.alt = image.title = title;
  if (color) image.style.backgroundColor = color;
  return image;
}

function emoteImage(url, name) {
  const image = document.createElement("img");
  image.className = "emote";
  image.src = url;
  image.alt = image.title = name;
  return image;
}

// Text is split on spaces: a word equal to a 7TV/BTTV/FFZ emote name is shown as its image.
function renderPart(part) {
  if (part.emote) return [emoteImage(part.emote, part.name)];
  return part.text.split(/(\s+)/).map((word) => (emotes.has(word) ? emoteImage(emotes.get(word), word) : word));
}

function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = String(Math.floor((seconds % 3600) / 60)).padStart(2, "0");
  const s = String(Math.floor(seconds % 60)).padStart(2, "0");
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
}
