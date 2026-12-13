// Frame preview over the seek bar, like Twitch's: hovering the bar shows the frame at that moment.
// Twitch's storyboard images exist only for some VODs, so the frame comes from a second, muted video
// pointed directly at the lowest quality playlist. The playlist is fetched when the broadcast opens
// (the long one of a many-hours stream is the slowest part of the first hover); segments only while
// the bar is hovered. Every frame shown is kept as an ImageBitmap, so hovering the same place again
// is instant.
import { storedUrl } from "../core/clip.js";

const PREVIEW_BUFFER_SECONDS = 0.1; // a single frame is needed, never prefetch a second segment
const PREVIEW_MAX_BUFFER_SECONDS = 1;
const PREVIEW_BACK_BUFFER_SECONDS = 30; // keep recently fetched segments so scrubbing back stays instant
const SEEK_DEBOUNCE_MS = 45; // brief pause before cancelling an in-flight seek for a newer hover
const SEEK_TIMEOUT_MS = 4000; // a seek that takes longer is stuck (a failed segment): the preview is started anew
const FRAME_WIDTH = 192;
const FRAME_HEIGHT = 108;
const CACHE_STEP_SECONDS = 2; // frames closer than this look the same on a bar this small
const CACHE_LIMIT = 300; // ~80 KB each

function isBuffered(video, time) {
  const { buffered } = video;
  for (let i = 0; i < buffered.length; i++) {
    if (time >= buffered.start(i) && time <= buffered.end(i)) return true;
  }
  return false;
}

export function createSeekPreview({ seek, formatTime }) {
  const box = document.getElementById("seek-preview");
  const frame = box.querySelector("video");
  const picture = box.querySelector("canvas");
  const timeLabel = box.querySelector("span");
  const wrap = seek.parentElement;
  const context = picture.getContext("2d");

  let sourceUrl = null;
  let hls = null;
  let manifestReady = false;
  let loadingFrag = null; // { start, end } of the fragment currently being fetched
  let target = null; // moment to show; while a seek is running the newest hover waits here
  let seekTarget = null; // moment the running seek was started for
  let seeking = false;
  let seekTimer;
  let debounceTimer;
  let session = 0; // bumped on close() so late createImageBitmap calls are discarded
  const cache = new Map(); // step number -> ImageBitmap

  const stepOf = (seconds) => Math.floor(seconds / CACHE_STEP_SECONDS);
  const inLoadingFrag = (time) => loadingFrag !== null && time >= loadingFrag.start && time <= loadingFrag.end;

  function clearCache() {
    for (const bitmap of cache.values()) bitmap.close();
    cache.clear();
  }

  function open(url) {
    sourceUrl = url;
    start();
  }

  function close() {
    session++;
    hls?.destroy();
    hls = null;
    manifestReady = false;
    loadingFrag = null;
    sourceUrl = target = seekTarget = null;
    seeking = false;
    clearTimeout(seekTimer);
    clearTimeout(debounceTimer);
    clearCache();
    frame.removeAttribute("src");
    box.hidden = true;
  }

  function start() {
    manifestReady = false;
    loadingFrag = null;
    hls = new Hls({
      autoStartLoad: false, // fetch the playlist on open, but wait for a hover before downloading segments
      maxBufferLength: PREVIEW_BUFFER_SECONDS,
      maxMaxBufferLength: PREVIEW_MAX_BUFFER_SECONDS,
      backBufferLength: PREVIEW_BACK_BUFFER_SECONDS,
      startFragPrefetch: true,
      xhrSetup: (xhr, url) => xhr.open("GET", storedUrl(url)),
    });
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      manifestReady = true;
      if (!box.hidden && target !== null && !cache.has(stepOf(target))) {
        hls.startLoad(target);
      }
    });
    hls.on(Hls.Events.FRAG_LOADING, (_, { frag }) => {
      loadingFrag = { start: frag.start, end: frag.start + frag.duration };
    });
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      loadingFrag = null;
    });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR || data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT) {
        loadingFrag = null;
      }
      if (data.fatal) restart();
    });
    hls.loadSource(sourceUrl);
    hls.attachMedia(frame);
  }

  // Without this a single seek that never finishes would keep `seeking` set, and the frame would stay
  // the same for the whole bar.
  function restart() {
    hls?.destroy();
    hls = null;
    manifestReady = false;
    loadingFrag = null;
    seeking = false;
    seekTarget = null;
    clearTimeout(seekTimer);
    clearTimeout(debounceTimer);
    if (sourceUrl && !box.hidden) start();
  }

  // Draws the video's current frame as the picture for `at` and keeps it. A frame that arrives late
  // (the mouse has moved on) is kept under its own step without overwriting a cached frame on screen.
  function paint(at) {
    const step = stepOf(at);
    if (target === null || stepOf(target) === step || !cache.has(stepOf(target))) {
      context.drawImage(frame, 0, 0, FRAME_WIDTH, FRAME_HEIGHT);
    }
    if (cache.has(step)) return;
    const currentSession = session;
    createImageBitmap(frame, { resizeWidth: FRAME_WIDTH, resizeHeight: FRAME_HEIGHT })
      .then((bitmap) => {
        if (currentSession !== session || cache.has(step)) {
          bitmap.close();
          return;
        }
        if (cache.size >= CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          cache.get(oldest).close();
          cache.delete(oldest);
        }
        cache.set(step, bitmap);
      })
      .catch(() => {});
  }

  function seekTo(at) {
    // Already at the right frame (e.g. first hovered moment or pointer returned here): no seek needed.
    if (Math.abs(frame.currentTime - at) < 0.5 && isBuffered(frame, at)) {
      seeking = false;
      seekTarget = null;
      clearTimeout(seekTimer);
      paint(at);
      loadingFrag = null;
      hls?.stopLoad();
      return;
    }
    seeking = true;
    seekTarget = at;
    // Start/abort network fetch only when the target is neither buffered nor in the segment already downloading.
    if (!isBuffered(frame, at) && !inLoadingFrag(at)) {
      loadingFrag = null;
      if (manifestReady) hls?.startLoad(at);
    }
    frame.currentTime = at;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(restart, SEEK_TIMEOUT_MS);
  }

  function showFrame() {
    if (target === null || cache.has(stepOf(target))) return;
    // before its first frame the video has nothing to show or seek in (and would never report "seeked")
    if (seeking || frame.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    seekTo(target);
  }

  // If the pointer moves away while a segment is loading, wait briefly so fast sweeping doesn't
  // thrash requests, then cancel the stale fetch and jump straight to the latest target.
  function scheduleCancel() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (box.hidden || target === null || cache.has(stepOf(target))) return;
      if (frame.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        if (manifestReady && !inLoadingFrag(target)) {
          loadingFrag = null;
          hls?.startLoad(target);
        }
        return;
      }
      if (!seeking || stepOf(target) !== stepOf(seekTarget)) seekTo(target);
    }, SEEK_DEBOUNCE_MS);
  }

  frame.addEventListener("loadeddata", showFrame);
  frame.addEventListener("seeked", () => {
    const finishedAt = seekTarget;
    seeking = false;
    seekTarget = null;
    clearTimeout(seekTimer);
    if (finishedAt !== null) paint(finishedAt);
    if (!box.hidden && target !== null && !cache.has(stepOf(target)) && stepOf(target) !== stepOf(finishedAt)) {
      showFrame();
    } else {
      loadingFrag = null;
      hls?.stopLoad();
    }
  });

  wrap.addEventListener("pointermove", (event) => {
    const length = Number(seek.max);
    if (!sourceUrl || !(length > 0)) return;
    const bar = seek.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (event.clientX - bar.left) / bar.width));
    target = share * length;

    const wasHidden = box.hidden;
    if (!hls) start();
    const cached = cache.get(stepOf(target));
    if (cached) context.drawImage(cached, 0, 0, FRAME_WIDTH, FRAME_HEIGHT);
    box.hidden = false;
    timeLabel.textContent = formatTime(target);
    // centred on the pointer, but kept inside the bar
    const half = box.offsetWidth / 2;
    const x = Math.min(bar.width - half, Math.max(half, event.clientX - bar.left));
    box.style.left = `${x}px`;

    if (cached) {
      clearTimeout(debounceTimer);
      return;
    }
    if (frame.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      if (wasHidden && manifestReady && !inLoadingFrag(target)) {
        hls.startLoad(target);
      } else if (manifestReady && !inLoadingFrag(target)) {
        scheduleCancel();
      }
      return;
    }
    if (!seeking) showFrame();
    else if (stepOf(target) !== stepOf(seekTarget)) scheduleCancel();
  });

  wrap.addEventListener("pointerleave", () => {
    box.hidden = true;
    clearTimeout(seekTimer);
    clearTimeout(debounceTimer);
    seeking = false;
    seekTarget = null;
    loadingFrag = null;
    hls?.stopLoad(); // a live playlist would otherwise keep being reloaded
  });

  return { open, close };
}
