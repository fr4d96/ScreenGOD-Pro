// Phase C5 (CAMERA_PLAN.md): the Game Master camera grid.
//
// Owns the left panel of the console. The 2x2 wall of live camera tiles is
// permanently on screen - the Display/Cameras tab strip was removed in the
// 2026-08-29 redesign, and the player display now lives in the right panel
// instead of sharing this box. Clicking a tile still opens an expanded view.
//
// TRANSPORT
//   Configuration comes from window.cameraAPI, which is identical whether it
//   was installed by preload.js (Electron) or by webShim.js (served browser
//   page), so nothing here knows or cares which one is in use.
//
//   Camera VIDEO does not come through that API. getStreamInfo() returns WHEP
//   URLs and every <video> connects straight to MediaMTX on 127.0.0.1:8889 via
//   vendor/mediamtx/reader.js - the reader shipped inside the pinned MediaMTX
//   binary, vendored locally so ScreenGod still works offline.
//
// READER LIFETIME - the rule this file exists to enforce
//   Every MediaMTXWebRTCReader is owned by exactly one CameraStream, and a
//   CameraStream is closed when:
//     * its tile is destroyed (grid rebuild after a configuration change),
//     * the grid is replaced by the expanded view, and vice versa,
//     * the page goes away (pagehide) - see stopCameras().
//   close() also cancels any pending reconnect timer, and every reader/timer
//   callback is fenced behind a generation counter, so a callback belonging to
//   a superseded attempt can never touch a destroyed tile.
//
// RECONNECTION
//   reader.js has its own fixed 2s retry loop. We do not use it: on the first
//   error the reader is closed outright (which clears its internal timer) and
//   this file re-creates it on its own 1s / 2s / 5s / 10s / 10s... schedule,
//   so there is exactly one retry mechanism and exactly one live reader.

(function () {
  "use strict";

  const RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 10000];
  // How long a reader may sit connected without the <video> ever producing a
  // frame before we give up and restart it.
  const FIRST_FRAME_TIMEOUT_MS = 12000;
  // Watchdog for a stream that goes silent without the peer connection
  // noticing (camera pulled, network dropped mid-frame).
  const STALL_CHECK_INTERVAL_MS = 5000;
  const STALL_STRIKES = 2;
  // How often the Cameras view re-asks the main process for camera status.
  const STATUS_POLL_INTERVAL_MS = 4000;

  const STATE_LABELS = {
    live: "● Live",
    connecting: "○ Connecting",
    offline: "● Offline",
    error: "! Error",
    disabled: "○ Disabled",
  };

  // Every CameraStream that has been created and not yet closed. Used by the
  // UI to tear everything down, and exposed read-only for leak checking.
  const activeStreams = new Set();

  // -------------------------------------------------------------------------
  // CameraStream: one WHEP reader bound to one <video>, with reconnection.
  // -------------------------------------------------------------------------

  class CameraStream {
    constructor({ url, video, label, onState }) {
      this.url = url;
      this.video = video;
      this.label = label || "camera";
      this.onState = typeof onState === "function" ? onState : function () {};

      this.reader = null;
      this.state = "connecting";
      this.destroyed = false;
      this.generation = 0;
      this.attempt = 0;
      this.reconnectTimer = null;
      this.firstFrameTimer = null;
      this.stallTimer = null;
      this.lastTime = -1;
      this.stallStrikes = 0;
      this.lastDelayMs = null;
      this.hasAudio = false;
      this.muted = true;
      this.lastError = null;

      this.onPlaying = () => {
        if (this.destroyed || !this.reader) return;
        this.clearFirstFrameTimer();
        this.attempt = 0;
        this.lastError = null;
        this.setState("live");
        this.startStallWatchdog();
      };
      this.video.addEventListener("playing", this.onPlaying);

      activeStreams.add(this);
    }

    // -- public ------------------------------------------------------------

    start() {
      if (this.destroyed) return;
      this.clearReconnectTimer();
      this.closeReader();
      this.setState("connecting");

      this.generation += 1;
      const generation = this.generation;
      const fenced = (fn) => (arg) => {
        if (this.destroyed || generation !== this.generation) return;
        fn(arg);
      };

      if (typeof window.MediaMTXWebRTCReader !== "function") {
        this.fail("The MediaMTX WebRTC reader is not loaded.");
        return;
      }

      try {
        this.reader = new window.MediaMTXWebRTCReader({
          url: this.url,
          onTrack: fenced((event) => this.handleTrack(event)),
          onError: fenced((error) => this.fail(error)),
        });
      } catch (error) {
        this.fail(error && error.message ? error.message : String(error));
        return;
      }

      // Connected-but-silent is indistinguishable from working until a frame
      // actually arrives, so put a deadline on it.
      this.firstFrameTimer = window.setTimeout(() => {
        if (this.destroyed || generation !== this.generation) return;
        this.firstFrameTimer = null;
        if (this.state !== "live") this.fail("no video received");
      }, FIRST_FRAME_TIMEOUT_MS);
    }

    setMuted(muted) {
      this.muted = !!muted;
      this.video.muted = this.muted;
      if (!this.muted) {
        const played = this.video.play();
        if (played && typeof played.catch === "function") played.catch(() => {});
      }
    }

    // Closes the reader, cancels every pending timer and releases the media
    // element. Safe to call twice.
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.generation += 1; // fences any callback already in flight
      this.clearReconnectTimer();
      this.clearFirstFrameTimer();
      this.clearStallWatchdog();
      this.closeReader();
      this.video.removeEventListener("playing", this.onPlaying);
      try {
        this.video.pause();
      } catch (error) {
        /* the element may already be detached */
      }
      this.video.srcObject = null;
      activeStreams.delete(this);
    }

    // -- internals ---------------------------------------------------------

    handleTrack(event) {
      const stream = event && event.streams ? event.streams[0] : null;
      if (!stream) return;
      if (this.video.srcObject !== stream) this.video.srcObject = stream;
      this.hasAudio = stream.getAudioTracks().length > 0;
      this.video.muted = this.muted;
      const played = this.video.play();
      if (played && typeof played.catch === "function") played.catch(() => {});
      this.onState(this.state, this);
    }

    fail(error) {
      if (this.destroyed) return;
      this.lastError = typeof error === "string" ? error : String(error);
      this.clearFirstFrameTimer();
      this.clearStallWatchdog();
      // Closing the reader here is what stops reader.js from running its own
      // 2s retry loop alongside ours.
      this.closeReader();
      this.video.srcObject = null;
      this.setState("offline");
      this.scheduleReconnect();
    }

    scheduleReconnect() {
      if (this.destroyed || this.reconnectTimer !== null) return;
      const index = Math.min(this.attempt, RECONNECT_BACKOFF_MS.length - 1);
      const delay = RECONNECT_BACKOFF_MS[index];
      this.attempt += 1;
      this.lastDelayMs = delay;
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        if (this.destroyed) return;
        this.start();
      }, delay);
    }

    startStallWatchdog() {
      this.clearStallWatchdog();
      this.lastTime = this.video.currentTime;
      this.stallStrikes = 0;
      this.stallTimer = window.setInterval(() => {
        if (this.destroyed) return;
        if (this.state !== "live") return;
        if (this.video.currentTime > this.lastTime) {
          this.lastTime = this.video.currentTime;
          this.stallStrikes = 0;
          return;
        }
        this.stallStrikes += 1;
        if (this.stallStrikes >= STALL_STRIKES) this.fail("stream stalled");
      }, STALL_CHECK_INTERVAL_MS);
    }

    closeReader() {
      if (!this.reader) return;
      try {
        this.reader.close();
      } catch (error) {
        console.warn(`[cameras] Could not close reader for ${this.label}:`, error);
      }
      this.reader = null;
    }

    clearReconnectTimer() {
      if (this.reconnectTimer === null) return;
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    clearFirstFrameTimer() {
      if (this.firstFrameTimer === null) return;
      window.clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }

    clearStallWatchdog() {
      if (this.stallTimer === null) return;
      window.clearInterval(this.stallTimer);
      this.stallTimer = null;
    }

    setState(state) {
      if (this.state === state) return;
      this.state = state;
      this.onState(state, this);
    }
  }

  // -------------------------------------------------------------------------
  // View controller
  // -------------------------------------------------------------------------

  const view = {
    // No view switching any more: the wall is up for the life of the page.
    current: "cameras",
    tiles: new Map(), // id -> tile
    expanded: null,
    audibleId: null,
    statusTimer: null,
    signature: "",
    rebuildToken: 0,
    els: null,
  };

  function labelFor(state) {
    return STATE_LABELS[state] || STATE_LABELS.connecting;
  }

  function paintState(stateEl, state, title) {
    stateEl.className = `camera-state state-${state}`;
    stateEl.textContent = labelFor(state);
    stateEl.title = title || "";
  }

  // --- grid ---------------------------------------------------------------

  function destroyTiles() {
    view.tiles.forEach((tile) => {
      tile.stream.close();
      if (tile.root.parentNode) tile.root.parentNode.removeChild(tile.root);
    });
    view.tiles.clear();
    if (view.audibleId !== null && !view.expanded) view.audibleId = null;
  }

  function createTile(camera, streamInfo) {
    const root = document.createElement("div");
    root.className = "camera-tile";
    root.dataset.cameraId = camera.id;

    const video = document.createElement("video");
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    root.appendChild(video);

    const bar = document.createElement("div");
    bar.className = "camera-tile-bar";

    const name = document.createElement("span");
    name.className = "camera-tile-name";
    name.textContent = camera.name || camera.id;
    bar.appendChild(name);

    const audioBtn = document.createElement("button");
    audioBtn.className = "camera-audio-btn";
    audioBtn.type = "button";
    audioBtn.title = "Audio";
    audioBtn.textContent = "🔇"; // muted speaker
    audioBtn.disabled = true;
    bar.appendChild(audioBtn);

    const stateEl = document.createElement("span");
    stateEl.className = "camera-state state-connecting";
    stateEl.textContent = labelFor("connecting");
    bar.appendChild(stateEl);

    root.appendChild(bar);

    const tile = {
      id: camera.id,
      camera,
      root,
      video,
      stateEl,
      audioBtn,
      stream: null,
      apiState: camera.enabled ? null : "disabled",
    };

    const enabled = camera.enabled && streamInfo && streamInfo.subWhepUrl;

    tile.stream = new CameraStream({
      url: enabled ? streamInfo.subWhepUrl : null,
      video,
      label: camera.id,
      onState: () => renderTileState(tile),
    });

    audioBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      setAudible(view.audibleId === camera.id ? null : camera.id);
    });

    root.addEventListener("click", () => openExpanded(camera.id));

    if (enabled) {
      tile.stream.start();
    } else {
      tile.stream.setState(camera.enabled ? "error" : "disabled");
    }

    return tile;
  }

  function renderTileState(tile) {
    // The API's own view wins when it reports something the WHEP connection
    // cannot know about (camera disabled, MediaMTX not running).
    const state = tile.apiState || tile.stream.state;
    paintState(tile.stateEl, state, tile.camera.lastError || tile.stream.lastError || "");

    const audible = view.audibleId === tile.id;
    tile.audioBtn.disabled = !tile.stream.hasAudio || tile.stream.state !== "live";
    tile.audioBtn.textContent = audible ? "🔊" : "🔇";
    tile.audioBtn.title = audible ? "Mute" : "Unmute";

    renderControlsSummary();
  }

  // The grid fills whatever box the layout gives it (see "full-screen
  // monitoring layout" in styles/cameras.css), so the only thing the shape
  // decides here is how many columns the tiles wrap into.
  function applyGridColumns(count) {
    const columns = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : 4;
    view.els.grid.style.setProperty("--camera-columns", String(columns));
  }

  function showEmpty(message) {
    view.els.grid.innerHTML = "";
    applyGridColumns(1);
    const empty = document.createElement("div");
    empty.className = "camera-empty";
    empty.textContent = message;
    view.els.grid.appendChild(empty);
    renderControlsSummary();
  }

  // With the wall showing there is no single camera for the bottom control
  // strip to describe, so it reports the state of the wall as a whole. The
  // strip is shared with the expanded view, which overwrites all of this.
  function renderControlsSummary() {
    if (view.expanded || !view.els) return;
    const tiles = Array.from(view.tiles.values());
    const live = tiles.filter((tile) => (tile.apiState || tile.stream.state) === "live").length;
    const state = !tiles.length ? "offline" : live === tiles.length ? "live" : live > 0 ? "connecting" : "offline";

    view.els.expandedName.textContent = "All Cameras";
    view.els.expandedSource.textContent = "";
    view.els.expandedMute.disabled = true;
    view.els.expandedMute.textContent = "Unmute";
    view.els.expandedState.className = `camera-state state-${state}`;
    view.els.expandedState.title = "";
    view.els.expandedState.textContent = tiles.length ? `${live}/${tiles.length} live` : "No cameras";
  }

  // --- audio (only one camera audible at a time) ---------------------------

  function setAudible(id) {
    view.audibleId = id;
    view.tiles.forEach((tile) => {
      tile.stream.setMuted(tile.id !== id);
      renderTileState(tile);
    });
    if (view.expanded) {
      view.expanded.stream.setMuted(view.expanded.id !== id);
      renderExpandedState();
    }
  }

  // --- expanded view -------------------------------------------------------

  function openExpanded(id) {
    const tile = view.tiles.get(id);
    if (!tile) return;
    const camera = tile.camera;
    const streamInfo = tile.streamInfo;
    if (!camera.enabled || !streamInfo) return;

    // Free the grid's readers before opening another one: the expanded view
    // replaces the grid, it does not run alongside it.
    destroyTiles();
    view.els.grid.classList.add("hidden");
    view.els.expanded.classList.remove("hidden");
    view.els.expandedBack.classList.remove("hidden");

    // Prefer cam-<id>-main; fall back to the substream when no main stream is
    // configured for this camera.
    const url = streamInfo.mainWhepUrl || streamInfo.subWhepUrl;
    view.els.expandedName.textContent = camera.name || camera.id;
    view.els.expandedSource.textContent = streamInfo.mainWhepUrl
      ? streamInfo.mainPathName
      : `${streamInfo.subPathName} (no main stream)`;

    const stream = new CameraStream({
      url,
      video: view.els.expandedVideo,
      label: `${camera.id}:expanded`,
      onState: () => renderExpandedState(),
    });

    view.expanded = { id, camera, stream };
    view.audibleId = null;
    stream.start();
    renderExpandedState();
  }

  function closeExpanded() {
    if (!view.expanded) return;
    view.expanded.stream.close();
    view.expanded = null;
    view.audibleId = null;
    view.els.expanded.classList.add("hidden");
    view.els.expandedBack.classList.add("hidden");
    view.els.grid.classList.remove("hidden");
    renderControlsSummary();
  }

  function renderExpandedState() {
    if (!view.expanded) return;
    const stream = view.expanded.stream;
    paintState(view.els.expandedState, stream.state, stream.lastError || "");
    const audible = view.audibleId === view.expanded.id;
    view.els.expandedMute.disabled = !stream.hasAudio || stream.state !== "live";
    view.els.expandedMute.textContent = audible ? "Mute" : "Unmute";
  }

  // --- refresh / rebuild ---------------------------------------------------

  function signatureOf(cameras) {
    return cameras.map((c) => `${c.id}:${c.name}:${c.enabled ? 1 : 0}`).join("|");
  }

  async function refresh() {
    if (view.current !== "cameras") return;

    let status;
    try {
      status = await window.cameraAPI.getCameraStatus();
    } catch (error) {
      console.error("[cameras] Could not read camera status:", error);
      return;
    }
    if (view.current !== "cameras") return;

    const cameras = (status && status.cameras) || [];
    const signature = signatureOf(cameras);

    if (signature !== view.signature) {
      view.signature = signature;
      await rebuild(cameras);
      return;
    }

    // No configuration change - just refresh what the API knows and repaint.
    if (view.expanded) {
      const camera = cameras.find((entry) => entry.id === view.expanded.id);
      if (camera) view.expanded.camera = camera;
      renderExpandedState();
      return;
    }

    cameras.forEach((camera) => {
      const tile = view.tiles.get(camera.id);
      if (!tile) return;
      tile.camera = camera;
      tile.apiState = !camera.enabled ? "disabled" : camera.state === "error" ? "error" : null;
      renderTileState(tile);
    });
  }

  // A configuration change tears every reader down and starts again - this is
  // the "camera configuration changes" case from CAMERA_PLAN.md.
  async function rebuild(cameras) {
    const token = ++view.rebuildToken;

    closeExpanded();
    destroyTiles();

    if (!cameras.length) {
      showEmpty("No cameras configured.");
      return;
    }

    let infos;
    try {
      infos = await Promise.all(cameras.map((camera) => window.cameraAPI.getStreamInfo(camera.id)));
    } catch (error) {
      console.error("[cameras] Could not read stream info:", error);
      return;
    }
    // A newer rebuild (or a view switch) happened while we were awaiting.
    if (token !== view.rebuildToken || view.current !== "cameras") return;

    view.els.grid.innerHTML = "";
    applyGridColumns(cameras.length);

    cameras.forEach((camera, index) => {
      const tile = createTile(camera, infos[index]);
      tile.streamInfo = infos[index];
      tile.apiState = !camera.enabled ? "disabled" : camera.state === "error" ? "error" : null;
      view.tiles.set(camera.id, tile);
      view.els.grid.appendChild(tile.root);
      renderTileState(tile);
    });
  }

  // --- lifecycle -----------------------------------------------------------

  function startCameras() {
    view.signature = "";
    refresh();
    if (view.statusTimer === null) {
      view.statusTimer = window.setInterval(refresh, STATUS_POLL_INTERVAL_MS);
    }
  }

  // Tears every reader down. The only caller left is pagehide - with the tab
  // strip gone there is no way to leave the camera view while the page lives.
  function stopCameras() {
    if (view.statusTimer !== null) {
      window.clearInterval(view.statusTimer);
      view.statusTimer = null;
    }
    view.rebuildToken += 1;
    closeExpanded();
    destroyTiles();
    view.signature = "";
    view.audibleId = null;
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  function init() {
    const grid = document.getElementById("camera-grid");
    const cameraView = document.getElementById("camera-monitor-view");
    if (!grid || !cameraView) return; // page without the camera monitor

    view.els = {
      cameraView,
      grid,
      expanded: document.getElementById("camera-expanded"),
      expandedVideo: document.getElementById("camera-expanded-video"),
      expandedName: document.getElementById("camera-expanded-name"),
      expandedSource: document.getElementById("camera-expanded-source"),
      expandedState: document.getElementById("camera-expanded-state"),
      expandedMute: document.getElementById("camera-expanded-mute"),
      expandedBack: document.getElementById("camera-expanded-back"),
    };

    view.els.expandedBack.addEventListener("click", () => {
      closeExpanded();
      view.signature = ""; // force the grid to be rebuilt from scratch
      refresh();
    });

    view.els.expandedMute.addEventListener("click", () => {
      if (!view.expanded) return;
      setAudible(view.audibleId === view.expanded.id ? null : view.expanded.id);
    });

    if (!window.cameraAPI) {
      showEmpty("Camera support is not available.");
      console.warn("[cameras] window.cameraAPI is not available - camera view disabled.");
      return;
    }

    // Application close / navigation: nothing survives the page.
    window.addEventListener("pagehide", stopCameras);

    // Read-only introspection, used to prove readers are not leaked.
    window.__screengodCameras = {
      activeStreamCount: () => activeStreams.size,
      activeStreamLabels: () => Array.from(activeStreams, (stream) => stream.label),
      streams: () =>
        Array.from(activeStreams, (stream) => ({
          label: stream.label,
          state: stream.state,
          attempt: stream.attempt,
          lastDelayMs: stream.lastDelayMs,
          reconnectPending: stream.reconnectTimer !== null,
          hasReader: stream.reader !== null,
          hasAudio: stream.hasAudio,
          muted: stream.muted,
        })),
      currentView: () => view.current,
      tileCount: () => view.tiles.size,
      isExpanded: () => view.expanded !== null,
      audibleId: () => view.audibleId,
      pendingTimers: () =>
        Array.from(activeStreams).filter(
          (stream) =>
            stream.reconnectTimer !== null ||
            stream.firstFrameTimer !== null ||
            stream.stallTimer !== null
        ).length,
    };

    // The wall is the left panel now, so it comes up with the page.
    renderControlsSummary();
    startCameras();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
