// Phase C5 (CAMERA_PLAN.md): the Game Master camera grid.
//
// Lives inside the existing left monitor area. The [Display] tab keeps showing
// the untouched <video id="screen-video">; the [Cameras] tab swaps in a grid of
// live camera tiles, and clicking a tile opens an expanded view.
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
//     * the user leaves the Cameras view (this design DISCONNECTS inactive
//       views - nothing streams while [Display] is selected),
//     * the grid is replaced by the expanded view, and vice versa,
//     * the page goes away (pagehide).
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
    current: "display",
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
  }

  function applyGridColumns(count) {
    const columns = count <= 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : 4;
    const rows = Math.max(1, Math.ceil(count / columns));
    view.els.grid.style.setProperty("--camera-columns", String(columns));
    // C5 follow-up: the monitor area's HEIGHT is derived from its width and the
    // shape of the grid, so the cells land on 16:9 and the picture is not
    // letterboxed inside over-tall cells. The stage needs the shape, and the
    // stage is an ancestor of the grid, so this one goes on <body>.
    // See "full-screen monitoring layout" in styles/cameras.css.
    document.body.style.setProperty(
      "--camera-shape",
      String((rows / columns) * (9 / 16))
    );
  }

  function showEmpty(message) {
    view.els.grid.innerHTML = "";
    applyGridColumns(1);
    const empty = document.createElement("div");
    empty.className = "camera-empty";
    empty.textContent = message;
    view.els.grid.appendChild(empty);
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
    view.els.grid.classList.remove("hidden");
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

  // --- view switching ------------------------------------------------------

  function startCameras() {
    view.signature = "";
    refresh();
    if (view.statusTimer === null) {
      view.statusTimer = window.setInterval(refresh, STATUS_POLL_INTERVAL_MS);
    }
  }

  // Leaving the Cameras view disconnects everything. Nothing streams while the
  // Display tab is selected.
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

  function setView(next) {
    if (view.current === next) return;
    view.current = next;

    // C5 follow-up: the ONE hook the full-screen monitoring layout hangs off.
    // While Cameras is selected the monitor area expands into a real stage
    // (see the "full-screen monitoring layout" block in styles/cameras.css);
    // leaving it puts the console back to its original geometry exactly.
    document.body.classList.toggle("monitor-cameras", next === "cameras");

    view.els.tabs.forEach((tab) => {
      tab.classList.toggle("active", tab.dataset.monitor === next);
    });
    view.els.displayView.classList.toggle("hidden", next !== "display");
    view.els.cameraView.classList.toggle("hidden", next !== "cameras");

    if (next === "cameras") startCameras();
    else stopCameras();
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  function init() {
    const grid = document.getElementById("camera-grid");
    const cameraView = document.getElementById("camera-monitor-view");
    if (!grid || !cameraView) return; // page without the camera monitor

    view.els = {
      tabs: Array.from(document.querySelectorAll(".monitor-tab")),
      displayView: document.getElementById("display-monitor-view"),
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

    view.els.tabs.forEach((tab) => {
      tab.addEventListener("click", () => setView(tab.dataset.monitor));
    });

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
      const tab = view.els.tabs.find((entry) => entry.dataset.monitor === "cameras");
      if (tab) tab.style.display = "none";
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
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
