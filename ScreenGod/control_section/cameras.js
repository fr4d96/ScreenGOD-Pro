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

  // Pan/tilt. A Foscam ptzMove* runs the motor until ptzStopRun arrives, so a
  // lost mouseup (pointer leaves the window, the app loses focus, a dropped
  // request) would otherwise leave a camera panning forever. Every press is
  // paired with a stop AND fenced by this deadline.
  const PTZ_MAX_MOVE_MS = 4000;
  // A Foscam moves only while the motor is running, so a gesture that starts
  // and stops in 150ms turns the camera by an amount nobody can see. That is
  // fine for the pad, which is press-and-hold and where the operator controls
  // the duration - but a DRAG is naturally quick, and "I dragged and nothing
  // happened" is the result. So a movement always runs for at least this long,
  // even if the gesture that asked for it is already over.
  //
  // Well under PTZ_MAX_MOVE_MS, so the safety timer still governs the ceiling.
  const PTZ_MIN_MOVE_MS = 450;
  // How long a PTZ error stays on screen before the strip goes quiet again.
  const PTZ_MESSAGE_MS = 6000;

  // Scroll-to-zoom. Digital, in the renderer - see attachZoom().
  const ZOOM_MIN = 1;
  const ZOOM_MAX = 6;
  const ZOOM_STEP = 1.25;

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
  // The server hands back WHEP URLs built against ITS OWN loopback, which is
  // only correct for the Electron windows running on the server PC. A room PC
  // or a remote operator must reach MediaMTX on the machine serving ScreenGod,
  // so rebuild the URL against the host this page was actually loaded from.
  // Same payload works on the server, across the LAN and over Tailscale.
  function resolveWhepUrl(url, streamInfo) {
    if (!url) return null;
    // file:// (pre-Phase-3 Electron) has no usable hostname; leave it alone.
    if (!location.hostname || location.protocol === "file:") return url;

    try {
      const parsed = new URL(url);
      // Only rewrite the loopback the server assumed - never a host someone
      // deliberately configured.
      if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return url;

      parsed.protocol = location.protocol;
      parsed.hostname = location.hostname;
      if (streamInfo && streamInfo.webrtcPort) parsed.port = String(streamInfo.webrtcPort);
      return parsed.toString();
    } catch {
      return url;
    }
  }

  // CameraStream: one WHEP reader bound to one <video>, with reconnection.
  // -------------------------------------------------------------------------

  class CameraStream {
    constructor({ url, auth, video, label, onState }) {
      this.url = url;
      // MediaMTX credentials, when camera streams are network-exposed.
      this.auth = auth || null;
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
          // Present only when camera streams are exposed to the network, in
          // which case MediaMTX requires HTTP Basic and every session is
          // otherwise rejected with "failed to authenticate". The reader turns
          // these into the Authorization header itself.
          ...(this.auth ? { user: this.auth.user, pass: this.auth.pass } : {}),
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
  // Digital zoom (mouse wheel over a picture)
  // -------------------------------------------------------------------------
  //
  // Deliberately a RENDERER-SIDE zoom: it scales the decoded picture with a CSS
  // transform and never touches the camera. That means it works on every camera
  // regardless of whether the hardware has an optical zoom, it is instant
  // (no HTTP round trip per wheel tick), it cannot be seen by anyone else
  // watching the same stream, and it costs the camera nothing.
  //
  // The trade is real and worth stating: this magnifies the substream's own
  // pixels, so past ~2x it gets soft. Expanding a tile switches to the main
  // stream, which is the sharp way to look closely.
  //
  // Zoom follows the pointer by moving transform-origin to wherever the cursor
  // is before scaling, so the thing under the cursor stays under the cursor.
  function attachZoom(container, video, onChange) {
    const state = { zoom: 1, detach: null };

    const apply = () => {
      if (state.zoom <= ZOOM_MIN + 0.001) {
        state.zoom = ZOOM_MIN;
        video.style.transform = "";
        video.style.transformOrigin = "";
      } else {
        video.style.transform = `scale(${state.zoom})`;
      }
      if (typeof onChange === "function") onChange(state.zoom);
    };

    const onWheel = (event) => {
      // The camera panel never scrolls, so the wheel is ours to take.
      event.preventDefault();

      const rect = container.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      // Anchor on the cursor BEFORE changing scale.
      if (state.zoom === ZOOM_MIN) {
        const originX = ((event.clientX - rect.left) / rect.width) * 100;
        const originY = ((event.clientY - rect.top) / rect.height) * 100;
        video.style.transformOrigin = `${originX.toFixed(2)}% ${originY.toFixed(2)}%`;
      }

      const next = event.deltaY < 0 ? state.zoom * ZOOM_STEP : state.zoom / ZOOM_STEP;
      state.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
      apply();
    };

    container.addEventListener("wheel", onWheel, { passive: false });

    state.reset = () => {
      state.zoom = ZOOM_MIN;
      apply();
    };
    state.detach = () => {
      container.removeEventListener("wheel", onWheel);
      state.reset();
    };

    return state;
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
    ptz: {
      target: null, // camera id the pad drives
      moving: false,
      movingSince: 0, // so a short gesture can still run out PTZ_MIN_MOVE_MS
      stopTimer: null, // the deferred stop, while that minimum plays out
      direction: null, // the direction currently commanded, so a drag that
      // sweeps sectors only sends a request when it actually changes
      safetyTimer: null,
      messageTimer: null,
    },
controlsOpen: false,
    knownOrder: [],
    controlState: null,
    controlToken: 0,
  };

  function labelFor(state) {
    return STATE_LABELS[state] || STATE_LABELS.connecting;
  }

  function paintState(stateEl, state, title) {
    stateEl.className = `camera-state state-${state}`;
    stateEl.textContent = labelFor(state);
    stateEl.title = title || "";
  }

  // --- last-frame retention ------------------------------------------------
  //
  // A WebRTC track that drops leaves the <video> black, which throws away what
  // was on screen at the moment the room mattered most. Instead the last
  // decoded frame is copied to a canvas and held while the stream reconnects.
  //
  // The staleness marker is not decoration. A held frame looks exactly like a
  // live one, and a GM who mistakes a 30-second-old picture for the room right
  // now will act on it - worse than showing them nothing. So a held tile is
  // visibly dimmed and says how old it is, counting up.

  function attachFrozenFrame(root, video) {
    const canvas = document.createElement("canvas");
    canvas.className = "camera-frozen hidden";

    const badge = document.createElement("div");
    badge.className = "camera-frozen-age hidden";

    root.appendChild(canvas);
    root.appendChild(badge);

    let capturedAt = 0;   // when the held frame was grabbed
    let frozenAt = 0;     // when the tile started showing it
    let grabTimer = null;
    let ageTimer = null;

    // Capture WHILE LIVE, not at failure time.
    //
    // The first version grabbed the frame when the state flipped to offline,
    // and got nothing: by then the track has ended and the <video> reports
    // videoWidth 0, so there is no frame left to copy. Keeping a recent one
    // costs one drawImage per second per tile and is always available.
    function grab() {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) return;

      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;

      try {
        canvas.getContext("2d").drawImage(video, 0, 0, w, h);
        capturedAt = Date.now();
      } catch {
        /* not decodable yet - the next tick will do */
      }
    }

    function tickAge() {
      if (!frozenAt) return;
      const seconds = Math.max(0, Math.round((Date.now() - capturedAt) / 1000));
      badge.textContent =
        seconds < 60
          ? `reconnecting - frozen ${seconds}s ago`
          : `reconnecting - frozen ${Math.floor(seconds / 60)}m ${seconds % 60}s ago`;
    }

    return {
      // Called while the stream is healthy.
      live() {
        frozenAt = 0;
        canvas.classList.add("hidden");
        badge.classList.add("hidden");
        if (ageTimer) window.clearInterval(ageTimer);
        ageTimer = null;

        if (!grabTimer) {
          grab();
          grabTimer = window.setInterval(grab, 1000);
        }
      },

      // Called when the stream drops. Shows the most recent captured frame,
      // if there is one - a camera that never connected stays blank.
      hold() {
        if (grabTimer) window.clearInterval(grabTimer);
        grabTimer = null;

        if (!capturedAt) return false; // nothing was ever captured
        if (frozenAt) return true;     // already holding - keep the FIRST frame

        frozenAt = Date.now();
        canvas.classList.remove("hidden");
        badge.classList.remove("hidden");
        tickAge();
        ageTimer = window.setInterval(tickAge, 1000);
        return true;
      },

      // Nothing worth holding (disabled camera, never connected).
      clear() {
        if (grabTimer) window.clearInterval(grabTimer);
        if (ageTimer) window.clearInterval(ageTimer);
        grabTimer = null;
        ageTimer = null;
        frozenAt = 0;
        capturedAt = 0;
        canvas.classList.add("hidden");
        badge.classList.add("hidden");
      },

      destroy() {
        if (grabTimer) window.clearInterval(grabTimer);
        if (ageTimer) window.clearInterval(ageTimer);
        grabTimer = null;
        ageTimer = null;
      },
    };
  }

  // --- grid ---------------------------------------------------------------

  function renderTileZoom(tile, level) {
    if (!tile.zoomEl) return;
    const zoomed = level > 1.001;
    tile.zoomEl.classList.toggle("hidden", !zoomed);
    tile.zoomEl.textContent = zoomed ? `${level.toFixed(1)}x` : "";
  }

  function destroyTiles() {
    view.tiles.forEach((tile) => {
      if (tile.zoom) tile.zoom.detach();
      if (tile.dragReorder) tile.dragReorder.detach();
      if (tile.frozen) tile.frozen.destroy();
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

    const frozen = attachFrozenFrame(root, video);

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

    // Top-right corner, deliberately OUTSIDE the bottom bar: expanding is the
    // only thing on a tile that replaces the whole wall, so it gets its own
    // affordance rather than hiding behind a click on the picture.
    const fullscreenBtn = document.createElement("button");
    fullscreenBtn.className = "camera-fullscreen-btn";
    fullscreenBtn.type = "button";
    fullscreenBtn.title = "Show this camera full screen";
    fullscreenBtn.textContent = "⛶";
    root.appendChild(fullscreenBtn);

    const zoomEl = document.createElement("span");
    zoomEl.className = "camera-zoom hidden";
    bar.appendChild(zoomEl);

    const tile = {
      frozen,
      id: camera.id,
      camera,
      root,
      video,
      stateEl,
      audioBtn,
      fullscreenBtn,
      zoomEl,
      zoom: null,
      dragReorder: null,
      stream: null,
      apiState: camera.enabled ? null : "disabled",
    };

    const enabled = camera.enabled && streamInfo && streamInfo.subWhepUrl;

    tile.stream = new CameraStream({
      url: enabled ? resolveWhepUrl(streamInfo.subWhepUrl, streamInfo) : null,
      auth: enabled && streamInfo ? streamInfo.streamAuth : null,
      video,
      label: camera.id,
      onState: () => renderTileState(tile),
    });

    audioBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      setAudible(view.audibleId === camera.id ? null : camera.id);
    });

    tile.zoom = attachZoom(root, video, (level) => renderTileZoom(tile, level));

    // Drag a tile onto another to swap their places on the wall. Every tile
    // can be moved, including a disabled one - where a camera sits on the wall
    // has nothing to do with whether it is streaming.
    tile.dragReorder = attachDragReorder(tile);

    // Clicking the picture SELECTS the camera - it does not expand it. The
    // selection is the same thing the pan/tilt pad drives, so "click the camera
    // you want to move, then move it" is one gesture instead of two.
    root.addEventListener("click", () => selectCamera(camera.id));

    fullscreenBtn.addEventListener("click", (event) => {
      // Without this the click also lands on the tile and re-selects it.
      event.stopPropagation();
      openExpanded(camera.id);
    });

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

    // Hold the last picture across a drop, and only across a drop: a camera
    // that is disabled or has never connected has nothing worth holding, and a
    // stale frame under a "disabled" label would be actively misleading.
    if (tile.frozen) {
      if (state === "live") {
        tile.frozen.live();
      } else if (state === "connecting" || state === "offline" || state === "error") {
        tile.frozen.hold();
      } else {
        // disabled, or anything with nothing worth showing
        tile.frozen.clear();
      }
    }

    const audible = view.audibleId === tile.id;
    tile.audioBtn.disabled = !tile.stream.hasAudio || tile.stream.state !== "live";
    tile.audioBtn.textContent = audible ? "🔊" : "🔇";
    tile.audioBtn.title = audible ? "Mute" : "Unmute";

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
    view.els.expandedBar.classList.remove("hidden");
    view.els.steerTitle.classList.add("hidden");

    // Prefer cam-<id>-main; fall back to the substream when no main stream is
    // configured for this camera.
    const url = resolveWhepUrl(
      streamInfo.mainWhepUrl || streamInfo.subWhepUrl,
      streamInfo
    );
    view.els.expandedName.textContent = camera.name || camera.id;
    view.els.expandedSource.textContent = streamInfo.mainWhepUrl
      ? streamInfo.mainPathName
      : `${streamInfo.subPathName} (no main stream)`;

    const stream = new CameraStream({
      url,
      auth: streamInfo.streamAuth,
      video: view.els.expandedVideo,
      label: `${camera.id}:expanded`,
      onState: () => renderExpandedState(),
    });

    const zoom = attachZoom(view.els.expandedStage, view.els.expandedVideo, () => {});
    // The expanded picture steers too - and it is the surface where dragging is
    // most precise, since the camera fills the panel.
    const dragSteer = attachDragSteer(view.els.expandedStage, view.els.expandedVideo, id);

    view.expanded = { id, camera, stream, zoom, dragSteer };
    view.audibleId = null;
    setPtzTarget(id);
    stream.start();
    renderExpandedState();
  }

  function closeExpanded() {
    if (!view.expanded) return;
    view.expanded.stream.close();
    if (view.expanded.zoom) view.expanded.zoom.detach();
    if (view.expanded.dragSteer) view.expanded.dragSteer.detach();
    view.expanded = null;
    view.audibleId = null;
    view.els.expanded.classList.add("hidden");
    view.els.expandedBar.classList.add("hidden");
    view.els.steerTitle.classList.remove("hidden");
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

  // --- pan / tilt ----------------------------------------------------------
  //
  // The renderer knows a camera id and an action key. It does NOT know the
  // camera's address, it does not know the CGI command that key maps to and it
  // can never see the password - main resolves all three (ipc/cameraHandlers.js
  // -> camera/foscamPtz.js).

  function ptzMessage(text, isError) {
    if (!view.els || !view.els.ptzMessage) return;
    window.clearTimeout(view.ptz.messageTimer);
    view.els.ptzMessage.textContent = text || "";
    view.els.ptzMessage.classList.toggle("is-error", !!isError);
    if (text) {
      view.ptz.messageTimer = window.setTimeout(() => {
        view.els.ptzMessage.textContent = "";
        view.els.ptzMessage.classList.remove("is-error");
      }, PTZ_MESSAGE_MS);
    }
  }

  async function sendPtz(action) {
    const id = view.ptz.target;
    if (!id) {
      ptzMessage("No camera selected.", true);
      return false;
    }
    let result;
    try {
      result = await window.cameraAPI.ptz(id, action);
    } catch (error) {
      ptzMessage(`Camera control failed: ${error.message}`, true);
      return false;
    }
    if (!result || !result.ok) {
      ptzMessage((result && result.error) || "The camera refused the command.", true);
      return false;
    }
    return true;
  }

  // A stop that is waiting for PTZ_MIN_MOVE_MS to elapse. Cancelled whenever a
  // new movement starts, so a second drag during the run-out is not cut short
  // by the first drag's pending stop.
  function clearPendingStop() {
    if (view.ptz.stopTimer === null) return;
    window.clearTimeout(view.ptz.stopTimer);
    view.ptz.stopTimer = null;
  }

  function clearPtzSafetyTimer() {
    if (view.ptz.safetyTimer === null) return;
    window.clearTimeout(view.ptz.safetyTimer);
    view.ptz.safetyTimer = null;
  }

  // Press: start moving and arm the deadline. Every exit path goes through
  // stopPtzMove(), including the deadline itself.
  function startPtzMove(action) {
    clearPendingStop();
    if (view.ptz.moving) return;
    view.ptz.moving = true;
    view.ptz.movingSince = Date.now();
    view.ptz.direction = action;
    ptzMessage("");
    sendPtz(action).then((ok) => {
      if (!ok) stopPtzMove();
    });
    clearPtzSafetyTimer();
    view.ptz.safetyTimer = window.setTimeout(() => {
      view.ptz.safetyTimer = null;
      stopPtzMove();
    }, PTZ_MAX_MOVE_MS);
  }

  function stopPtzMove() {
    clearPtzSafetyTimer();
    view.ptz.direction = null;
    if (!view.ptz.moving) return;

    // Let a very short gesture finish moving before stopping it, so a flick of
    // the mouse produces a movement that can actually be seen.
    const elapsed = Date.now() - view.ptz.movingSince;
    if (elapsed < PTZ_MIN_MOVE_MS) {
      if (view.ptz.stopTimer !== null) return; // already running out
      view.ptz.stopTimer = window.setTimeout(() => {
        view.ptz.stopTimer = null;
        view.ptz.moving = false;
        sendPtz("stop");
      }, PTZ_MIN_MOVE_MS - elapsed);
      return;
    }

    view.ptz.moving = false;
    sendPtz("stop");
  }

  // The selected camera and the camera the pad drives are ONE thing, reachable
  // three ways: clicking a tile, the Move dropdown, or expanding a camera.
  // Whichever route is taken, everything else follows from here.
  function setPtzTarget(id) {
    const changed = view.ptz.target !== id;
    if (changed) {
      // Never leave the previous camera moving because the operator switched
      // which one the pad points at.
      stopPtzMove();
      view.ptz.target = id;
    }
    renderTileSelection();

    // The control pages follow the selection, exactly as the pad does. Asking
    // the camera happens on every change of target, because two cameras on one
    // wall are routinely different models with different capabilities.
    if (changed) {
      hidePresetInput();
      view.controlState = null;
      if (id) loadControlState(id);
      else setControlsEnabled(false);
    }
  }

  // Clicking a tile. Kept separate from setPtzTarget so the intent reads at the
  // call site, and so a click on the already-selected camera is a no-op rather
  // than something that would interrupt a pan the operator just started.
  function selectCamera(id) {
    if (view.ptz.target === id) return;
    setPtzTarget(id);
  }

  function renderTileSelection() {
    if (!view.tiles) return;
    view.tiles.forEach((tile) => {
      tile.root.classList.toggle("is-selected", tile.id === view.ptz.target);
    });
  }

  // The pad drives one camera at a time: the selected tile. Called on every
  // rebuild so a camera that was deleted or disabled cannot stay the target.
  function renderPtzTargets(cameras) {
    if (!view.els) return;
    const usable = cameras.filter((camera) => camera.enabled);

    const stillThere = usable.some((camera) => camera.id === view.ptz.target);
    if (!stillThere) {
      stopPtzMove();
      const previous = view.ptz.target;
      view.ptz.target = usable.length ? usable[0].id : null;

      // This is where the FIRST camera is selected, before any operator has
      // clicked anything, so the control pages have to be loaded from here as
      // well as from setPtzTarget - otherwise the pages sit disabled until the
      // wall is clicked, which reads as them being broken.
      if (view.ptz.target !== previous) {
        hidePresetInput();
        view.controlState = null;
        if (view.ptz.target) loadControlState(view.ptz.target);
        else setControlsEnabled(false);
      }
    }
    setPtzEnabled(usable.length > 0);
  }

  function setPtzEnabled(enabled) {
    if (!view.els || !view.els.ptzButtons) return;
    view.els.ptzButtons.forEach((button) => {
      button.disabled = !enabled;
    });
  }

  // --- refresh / rebuild ---------------------------------------------------

  // Deliberately ORDER-INDEPENDENT: the ids are sorted before joining.
  //
  // The signature decides whether the whole grid is torn down and rebuilt, and
  // rebuilding restarts every WHEP reader. Camera order is now something an
  // operator changes by dragging a tile, so leaving order in the signature
  // meant every reorder blacked out the wall. Which cameras exist, what they
  // are called and whether they are enabled still force a rebuild; where they
  // sit does not - applyCameraOrder() handles that by moving nodes.
  function signatureOf(cameras) {
    return cameras
      .map((c) => `${c.id}:${c.name}:${c.enabled ? 1 : 0}`)
      .sort()
      .join("|");
  }

  // Brings the grid into the order the server reports, by moving existing nodes
  // rather than rebuilding them. Also how a reorder made on ANOTHER console
  // reaches this one, without either wall flickering.
  function applyCameraOrder(cameras) {
    if (!view.els || view.expanded) return;

    const wanted = cameras.map((camera) => camera.id);
    const current = currentTileOrder();
    if (wanted.length !== current.length) return;
    if (wanted.every((id, index) => id === current[index])) return;

    for (const id of wanted) {
      const tile = view.tiles.get(id);
      if (tile) view.els.grid.appendChild(tile.root);
    }
    view.knownOrder = wanted.slice();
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

    // The set of cameras is unchanged, but their ORDER may not be - it is not
    // part of the signature any more.
    applyCameraOrder(cameras);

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

    renderPtzTargets(cameras);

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

    // renderPtzTargets() ran before these tiles existed, so paint the selection
    // now that there is something to paint it on.
    renderTileSelection();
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
    stopPtzMove();
    closeExpanded();
    destroyTiles();
    view.signature = "";
    view.audibleId = null;
  }

  // -------------------------------------------------------------------------
  // Camera controls (Phase C11)
  //
  // Two pages beside the pad: page 1 moves the camera, page 2 changes how it
  // sees. Every control here is per-camera and follows the selection, exactly
  // as the pad does.
  //
  // NOTHING ON THESE PAGES IS RENDERED FROM A GUESS. The console asks the
  // camera what it supports and how it is set (camera-control-state), then
  // draws that. CAMERA_PLAN.md is explicit that Foscam models differ, and these
  // controls vary far more between models than pan/tilt does - so a control
  // this camera does not have arrives visibly switched off, with the camera's
  // own reason on it, rather than as a button that silently does nothing.
  // -------------------------------------------------------------------------

  // Which capability each control belongs to, so one probe result can enable or
  // disable the whole group without repeating the mapping in three places.
  const CONTROL_CAPABILITY = {
    "display-wdr": "wdr",
    "display-mirror": "mirrorFlip",
    "display-flip": "mirrorFlip",
    "prompt-volume": "promptVolume",
  };

  function setControlsEnabled(enabled) {
    if (!view.els) return;
    const controls = [
      view.els.cruiseMode,
      view.els.cruiseStart,
      view.els.cruiseStop,
      view.els.presetSelect,
      view.els.presetAdd,
      view.els.presetDelete,
      view.els.presetGoto,
      view.els.displayWdr,
      view.els.displayMirror,
      view.els.displayFlip,
      view.els.promptVolume,
      ...view.els.nightRadios,
    ];
    controls.forEach((el) => {
      if (el) el.disabled = !enabled;
    });
    if (!enabled) hidePresetInput();
  }

  // Paints the pages from what the camera just told us about itself.
  function renderControlState(state) {
    if (!view.els) return;

    const supported = (state && state.supported) || {};
    const values = (state && state.values) || {};
    const errors = (state && state.errors) || {};

    // A group the camera does not have is dimmed and disabled in place. Its
    // title carries the reason, which is the camera's own words when it gave
    // any and "not supported" when it simply said so.
    const applySupport = (el, capability) => {
      if (!el) return;
      const ok = supported[capability] === true;
      el.disabled = !ok;
      const holder = el.closest(".camera-ctl-check, .camera-ctl-group");
      if (holder) holder.classList.toggle("is-unsupported", !ok);
      el.title = ok
        ? ""
        : errors[capability] || "This camera does not offer this control.";
    };

    applySupport(view.els.displayWdr, "wdr");
    applySupport(view.els.displayMirror, "mirrorFlip");
    applySupport(view.els.displayFlip, "mirrorFlip");
    applySupport(view.els.promptVolume, "promptVolume");
    view.els.nightRadios.forEach((radio) => applySupport(radio, "infraLed"));
    applySupport(view.els.cruiseMode, "cruise");
    [view.els.cruiseStart, view.els.cruiseStop].forEach((button) => {
      if (button) button.disabled = supported.cruise !== true;
    });

    // Say so when the pattern names are ours rather than the camera's - this
    // camera runs cruises but will not list them over CGI, so an unrecognised
    // name is a real possibility and the operator should know why.
    if (state && state.cruiseFallback && view.els.cruiseMode) {
      view.els.cruiseMode.title =
        "This camera does not list its cruise patterns, so these are Foscam's " +
        "standard two. If the camera does not have one, it will say so.";
    }

    applySupport(view.els.presetSelect, "presets");
    [view.els.presetAdd, view.els.presetDelete, view.els.presetGoto].forEach((button) => {
      if (button) button.disabled = supported.presets !== true;
    });

    // --- positions ---
    //
    // Values are keyed by capability because getWdrMode and getInfraLedConfig
    // both answer with a field called `mode` - see readControlState().
    const mirrorFlip = values.mirrorFlip || {};
    const wdr = values.wdr || {};
    const promptVolume = values.promptVolume || {};

    if (view.els.displayMirror) view.els.displayMirror.checked = mirrorFlip.isMirror === "1";
    if (view.els.displayFlip) view.els.displayFlip.checked = mirrorFlip.isFlip === "1";
    if (view.els.displayWdr) view.els.displayWdr.checked = wdr.mode === "1" && !!supported.wdr;

    if (view.els.promptVolume && promptVolume.volume != null) {
      const volume = Number.parseInt(promptVolume.volume, 10);
      if (Number.isInteger(volume)) {
        view.els.promptVolume.value = String(volume);
        if (view.els.promptVolumeValue) {
          view.els.promptVolumeValue.textContent = String(volume);
        }
      }
    }

    renderPresets((state && state.presets) || []);
    renderCruiseMaps((state && state.cruiseMaps) || []);
  }

  // The cruise patterns are the camera's own, fetched with the rest of its
  // state. Hard-coding "Vertical"/"Horizontal" would have been a guess about
  // both the names AND the command - the venue's cameras take
  // ptzStartCruise&mapName=<one of these>, not a patrol command.
  function renderCruiseMaps(names) {
    const select = view.els && view.els.cruiseMode;
    if (!select) return;

    const previous = select.value;
    select.textContent = "";

    if (!names.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No patterns";
      select.appendChild(option);
      select.disabled = true;
      if (view.els.cruiseStart) view.els.cruiseStart.disabled = true;
      if (view.els.cruiseStop) view.els.cruiseStop.disabled = true;
      return;
    }

    names.forEach((name) => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    });
    if (names.includes(previous)) select.value = previous;
  }

  // getInfraLedConfig reports the MODE (auto / manual / schedule), not whether
  // the lamp is lit. So "On" and "Off" both read back as manual and cannot be
  // told apart from the mode alone - the radio is left unselected in that case
  // rather than guessing which of the two it was.
  function renderNightVision(state) {
    if (!view.els) return;
    const infraLed = (state && state.values && state.values.infraLed) || {};
    const infraMode =
      state && state.supported && state.supported.infraLed ? infraLed.mode : null;

    view.els.nightRadios.forEach((radio) => {
      radio.checked = false;
    });
    if (infraMode === "0") {
      const auto = view.els.nightRadios.find((radio) => radio.value === "night-auto");
      if (auto) auto.checked = true;
    } else if (infraMode === "2") {
      const scheduled = view.els.nightRadios.find((radio) => radio.value === "night-schedule");
      if (scheduled) scheduled.checked = true;
    }
  }

  function renderPresets(names) {
    const select = view.els && view.els.presetSelect;
    if (!select) return;

    const previous = select.value;
    select.textContent = "";

    if (!names.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No presets";
      select.appendChild(option);
      select.disabled = true;
      if (view.els.presetDelete) view.els.presetDelete.disabled = true;
      if (view.els.presetGoto) view.els.presetGoto.disabled = true;
      return;
    }

    names.forEach((name) => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    });
    if (names.includes(previous)) select.value = previous;
  }

  // Asks the selected camera about itself. Token-guarded the same way rebuild()
  // is: selecting a second camera while the first is still answering must not
  // let the first camera's reply paint the second camera's controls.
  async function loadControlState(id) {
    if (!window.cameraAPI || !window.cameraAPI.controlState) return;

    const token = (view.controlToken += 1);
    setControlsEnabled(false);

    let state;
    try {
      state = await window.cameraAPI.controlState(id);
    } catch (error) {
      if (token !== view.controlToken) return;
      ptzMessage(`Could not read this camera's settings: ${error.message}`, true);
      return;
    }

    if (token !== view.controlToken || view.ptz.target !== id) return;

    if (!state || !state.ok) {
      // Not fatal, and not worth shouting about on the wall: the pad still
      // works, and the reason is on the message line.
      ptzMessage((state && state.error) || "Could not read this camera's settings.", true);
      return;
    }

    view.controlState = state;
    renderControlState(state);
    renderNightVision(state);
  }

  // Sends one control change and reports what the camera said. `reload` re-reads
  // the camera afterwards, for the changes whose result we cannot predict -
  // adding a preset, for instance, is only confirmed by the new list.
  async function applyControl(action, value, { reload = false } = {}) {
    const id = view.ptz.target;
    if (!id) {
      ptzMessage("No camera selected.", true);
      return false;
    }
    if (!window.cameraAPI || !window.cameraAPI.control) return false;

    let result;
    try {
      result = await window.cameraAPI.control(id, action, value);
    } catch (error) {
      ptzMessage(`Camera control failed: ${error.message}`, true);
      return false;
    }

    if (!result || !result.ok) {
      ptzMessage((result && result.error) || "The camera refused the command.", true);
      // A camera that has just told us it does not support this is worth
      // re-reading: the control should end up switched off, not merely failed.
      if (result && result.unsupported) loadControlState(id);
      return false;
    }

    ptzMessage("");
    if (reload) loadControlState(id);
    return true;
  }

  // --- the controls panel --------------------------------------------------

  function setControlsOpen(open) {
    if (!view.els || !view.els.ctlPanel) return;
    view.controlsOpen = !!open;
    view.els.ctlPanel.classList.toggle("hidden", !view.controlsOpen);
    view.els.ctlToggle.classList.toggle("is-open", view.controlsOpen);
    view.els.ctlToggle.setAttribute("aria-expanded", view.controlsOpen ? "true" : "false");

    if (!view.controlsOpen) {
      hidePresetInput();
      return;
    }

    // Re-read on open rather than only on selection: the panel is shut most of
    // the time, and a camera can be changed from another console in between.
    if (view.ptz.target) loadControlState(view.ptz.target);
  }

  function toggleControls() {
    setControlsOpen(!view.controlsOpen);
  }

  // --- preset naming -------------------------------------------------------

  function hidePresetInput() {
    if (!view.els || !view.els.presetInput) return;
    view.els.presetInput.classList.add("hidden");
    view.els.presetInput.value = "";
    if (view.els.presetSelect) view.els.presetSelect.classList.remove("hidden");
    if (view.els.presetAdd) view.els.presetAdd.title = "Save where this camera is pointing now";
  }

  function showPresetInput() {
    if (!view.els || !view.els.presetInput) return;
    view.els.presetInput.classList.remove("hidden");
    if (view.els.presetSelect) view.els.presetSelect.classList.add("hidden");
    if (view.els.presetAdd) view.els.presetAdd.title = "Save this preset";
    view.els.presetInput.focus();
  }

  async function commitPreset() {
    const input = view.els && view.els.presetInput;
    if (!input) return;

    const name = input.value.trim();
    if (!name) {
      hidePresetInput();
      return;
    }
    const saved = await applyControl("preset-add", name, { reload: true });
    if (saved) hidePresetInput();
  }

  // -------------------------------------------------------------------------
  // Drag to steer
  //
  // Dragging on the picture points the camera the way the drag went - the
  // gesture the Foscam client uses, and the one an operator reaches for before
  // finding the pad. It shares the pad's machinery, including the safety timer,
  // so a drag that loses its pointerup cannot leave a camera panning forever.
  //
  // A drag is distinguished from a click by distance, not by timing: under the
  // threshold the gesture is still a click and still selects the camera, which
  // is what makes "click to select" and "drag to steer" coexist on one surface.
  // -------------------------------------------------------------------------

  const DRAG_THRESHOLD_PX = 8;

  // Eight sectors, matching the eight directions the pad offers. Atan2 gives
  // the angle; the +22.5 rotation puts each sector's CENTRE on a direction
  // rather than its edge, so a straight-up drag is unambiguously "up".
  //
  // Screen Y grows downward, so a drag DOWN is a positive dy and must command
  // "down" - no inversion anywhere, and none wanted: this is drag-to-point, not
  // drag-the-image.
  const DRAG_DIRECTIONS = [
    "right",
    "bottom-right",
    "down",
    "bottom-left",
    "left",
    "top-left",
    "up",
    "top-right",
  ];

  function directionFor(dx, dy) {
    const degrees = (Math.atan2(dy, dx) * 180) / Math.PI;
    const rotated = (degrees + 22.5 + 360) % 360;
    return DRAG_DIRECTIONS[Math.floor(rotated / 45) % 8];
  }

  // Commands a new direction mid-drag. Foscam accepts a fresh ptzMove* while
  // already moving, so a direction change is one request rather than a stop and
  // a start - which matters when a drag sweeps through several sectors.
  function steerDirection(action) {
    clearPendingStop();
    if (view.ptz.direction === action) return;
    view.ptz.direction = action;
    if (!view.ptz.moving) view.ptz.movingSince = Date.now();
    view.ptz.moving = true;
    sendPtz(action);
    clearPtzSafetyTimer();
    view.ptz.safetyTimer = window.setTimeout(() => {
      view.ptz.safetyTimer = null;
      stopPtzMove();
    }, PTZ_MAX_MOVE_MS);
  }

  // -------------------------------------------------------------------------
  // Drag a tile to move it on the wall
  //
  // Swaps two tiles rather than inserting between them: on a 2x2 wall "put this
  // one where that one is" is what an operator means, and a swap is reversible
  // by repeating it.
  //
  // The DOM nodes are moved, NOT rebuilt. Rebuilding the grid would tear down
  // and restart every WHEP reader (see rebuild()), so the whole wall would go
  // black to reorder it. Moving a node inside its own parent leaves the <video>
  // elements playing untouched.
  // -------------------------------------------------------------------------

  function swapTileNodes(a, b) {
    const grid = view.els.grid;
    const marker = document.createComment("");
    grid.insertBefore(marker, a);
    grid.insertBefore(a, b);
    grid.insertBefore(b, marker);
    grid.removeChild(marker);
  }

  function currentTileOrder() {
    return Array.from(view.els.grid.querySelectorAll(".camera-tile")).map(
      (node) => node.dataset.cameraId
    );
  }

  // The wall order lives with the room's cameras, so it survives a restart and
  // is the same on every console driving that room.
  async function persistTileOrder(revert) {
    if (!window.cameraAPI || !window.cameraAPI.reorderCameras) return;

    const order = currentTileOrder();
    let result;
    try {
      result = await window.cameraAPI.reorderCameras(order);
    } catch (error) {
      ptzMessage(`Could not save the camera order: ${error.message}`, true);
      if (revert) revert();
      return;
    }
    if (!result || !result.ok) {
      ptzMessage(
        (result && result.errors && result.errors.join(" ")) ||
          "Could not save the camera order.",
        true
      );
      if (revert) revert();
      return;
    }

    // Nothing to do to the signature: it is order-independent (see
    // signatureOf), so a reorder cannot make the next refresh rebuild the wall
    // it just moved. Clearing it here would FORCE that rebuild - every WHEP
    // reader torn down and restarted - which is exactly what moving nodes
    // instead of rebuilding them was for.
    view.knownOrder = order.slice();
    ptzMessage("");
  }

  function attachDragReorder(tile) {
    const drag = { active: false, id: null, startX: 0, startY: 0, moved: false, target: null };

    const clearTarget = () => {
      if (drag.target) drag.target.classList.remove("is-drop-target");
      drag.target = null;
    };

    const end = (cancelled) => {
      if (!drag.active) return;
      drag.active = false;
      tile.root.classList.remove("is-dragging");

      const target = drag.target;
      clearTarget();
      if (cancelled || !drag.moved || !target || target === tile.root) return;

      const source = tile.root;
      swapTileNodes(source, target);
      persistTileOrder(() => swapTileNodes(target, source));
    };

    const onPointerDown = (event) => {
      // Left button only, and never from the tile's own controls - the audio
      // and fullscreen buttons are inside this element.
      if (event.button !== 0) return;
      if (event.target.closest("button")) return;

      drag.active = true;
      drag.moved = false;
      drag.id = event.pointerId;
      drag.startX = event.clientX;
      drag.startY = event.clientY;
    };

    const onPointerMove = (event) => {
      if (!drag.active || event.pointerId !== drag.id) return;

      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;

      if (!drag.moved) {
        drag.moved = true;
        tile.root.classList.add("is-dragging");
        // Only capture once the gesture is definitely a drag: capturing on
        // pointerdown would swallow the click that selects a camera.
        try {
          tile.root.setPointerCapture(event.pointerId);
        } catch {
          /* capture is an optimisation; the window handlers still end it */
        }
      }
      event.preventDefault();

      // Which tile is under the cursor? Capture retargets the events to the
      // dragged tile, so the pointer position is asked directly instead.
      const under = document.elementFromPoint(event.clientX, event.clientY);
      const overTile = under && under.closest ? under.closest(".camera-tile") : null;
      const next = overTile && overTile !== tile.root ? overTile : null;
      if (next !== drag.target) {
        clearTarget();
        drag.target = next;
        if (next) next.classList.add("is-drop-target");
      }
    };

    const onPointerUp = (event) => {
      if (event.pointerId !== drag.id) return;
      try {
        tile.root.releasePointerCapture(event.pointerId);
      } catch {
        /* already released */
      }
      end(false);
    };

    const onPointerCancel = () => end(true);

    const onKeyDown = (event) => {
      if (event.key === "Escape" && drag.active) end(true);
    };

    // A drag that ended on this tile would otherwise also fire a click, which
    // selects the camera. Swallowed at the source so a move is only a move.
    const onClick = (event) => {
      if (!drag.moved) return;
      drag.moved = false;
      event.stopPropagation();
      event.preventDefault();
    };

    tile.root.addEventListener("pointerdown", onPointerDown);
    tile.root.addEventListener("pointermove", onPointerMove);
    tile.root.addEventListener("pointerup", onPointerUp);
    tile.root.addEventListener("pointercancel", onPointerCancel);
    tile.root.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown);

    return {
      detach() {
        tile.root.removeEventListener("pointerdown", onPointerDown);
        tile.root.removeEventListener("pointermove", onPointerMove);
        tile.root.removeEventListener("pointerup", onPointerUp);
        tile.root.removeEventListener("pointercancel", onPointerCancel);
        tile.root.removeEventListener("click", onClick, true);
        window.removeEventListener("keydown", onKeyDown);
        end(true);
      },
    };
  }

  function attachDragSteer(container, video, cameraId) {
    const drag = { active: false, id: null, startX: 0, startY: 0, moved: false };

    const onPointerDown = (event) => {
      // Left button only: right-click is the browser's, and a middle-click
      // drag steering a camera would be a surprise.
      if (event.button !== 0) return;

      drag.active = true;
      drag.moved = false;
      drag.id = event.pointerId;
      drag.startX = event.clientX;
      drag.startY = event.clientY;

      // Steering acts on the camera under the cursor, not on whatever was
      // selected before - otherwise dragging camera 3 would move camera 1.
      if (view.ptz.target !== cameraId) selectCamera(cameraId);

      try {
        video.setPointerCapture(event.pointerId);
      } catch {
        /* capture is an optimisation; the window handlers below still stop it */
      }
    };

    const onPointerMove = (event) => {
      if (!drag.active || event.pointerId !== drag.id) return;

      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;

      if (!drag.moved) {
        drag.moved = true;
        container.classList.add("is-steering");
      }
      event.preventDefault();
      steerDirection(directionFor(dx, dy));
    };

    const end = () => {
      if (!drag.active) return;
      drag.active = false;
      container.classList.remove("is-steering");
      if (drag.moved) stopPtzMove();
    };

    const onPointerUp = (event) => {
      if (event.pointerId !== drag.id) return;
      try {
        video.releasePointerCapture(event.pointerId);
      } catch {
        /* already released */
      }
      end();
    };

    // A drag that ended on the picture would otherwise also fire a click, which
    // re-selects the camera. Harmless, but it means a drag reads as a click in
    // every future handler on this element, so it is swallowed at the source.
    const onClick = (event) => {
      if (!drag.moved) return;
      drag.moved = false;
      event.stopPropagation();
      event.preventDefault();
    };

    video.addEventListener("pointerdown", onPointerDown);
    video.addEventListener("pointermove", onPointerMove);
    video.addEventListener("pointerup", onPointerUp);
    video.addEventListener("pointercancel", onPointerUp);
    video.addEventListener("click", onClick, true);

    return {
      detach() {
        video.removeEventListener("pointerdown", onPointerDown);
        video.removeEventListener("pointermove", onPointerMove);
        video.removeEventListener("pointerup", onPointerUp);
        video.removeEventListener("pointercancel", onPointerUp);
        video.removeEventListener("click", onClick, true);
        end();
      },
    };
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
      expandedBar: document.getElementById("camera-expanded-bar"),
      steerTitle: document.getElementById("camera-steer-title"),
      expandedStage: cameraView.querySelector(".camera-expanded-stage"),
      ptzButtons: Array.from(document.querySelectorAll("#ptz-pad .ptz-btn")),
      ptzMessage: document.getElementById("ptz-message"),

      // --- camera controls (Phase C11) ---
      ctlToggle: document.getElementById("camera-ctl-toggle"),
      ctlPanel: document.getElementById("camera-ctl-panel"),
      ctlClose: document.getElementById("camera-ctl-close"),

      cruiseMode: document.getElementById("cruise-mode"),
      cruiseStart: document.getElementById("cruise-start"),
      cruiseStop: document.getElementById("cruise-stop"),

      presetSelect: document.getElementById("preset-name"),
      presetInput: document.getElementById("preset-new-name"),
      presetAdd: document.getElementById("preset-add"),
      presetDelete: document.getElementById("preset-delete"),
      presetGoto: document.getElementById("preset-goto"),

      displayWdr: document.getElementById("display-wdr"),
      displayMirror: document.getElementById("display-mirror"),
      displayFlip: document.getElementById("display-flip"),
      nightRadios: Array.from(
        document.querySelectorAll('input[name="night-vision"]')
      ),
      promptVolume: document.getElementById("prompt-volume"),
      promptVolumeValue: document.getElementById("prompt-volume-value"),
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

    // --- pan/tilt pad ---
    //
    // Press-and-hold on the eight directions; the centre is a single tap.
    // pointerup is bound on the WINDOW, not the button, so releasing the mouse
    // anywhere - off the button, off the window - still sends the stop.
    view.els.ptzButtons.forEach((button) => {
      const action = button.dataset.ptz;
      if (button.dataset.ptzTap === "1") {
        button.addEventListener("click", () => {
          ptzMessage("");
          sendPtz(action);
        });
        return;
      }
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        startPtzMove(action);
      });
    });

    window.addEventListener("pointerup", stopPtzMove);
    window.addEventListener("pointercancel", stopPtzMove);
    window.addEventListener("blur", stopPtzMove);

    // --- control pages ---

    view.els.ctlToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleControls();
    });
    view.els.ctlClose.addEventListener("click", () => setControlsOpen(false));

    // Clicks inside the panel are the panel's own; anything else shuts it.
    // Bound on the document so a click on the camera wall closes it too, which
    // is what an operator reaching for a tile expects.
    view.els.ctlPanel.addEventListener("click", (event) => event.stopPropagation());
    document.addEventListener("click", () => {
      if (view.controlsOpen) setControlsOpen(false);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && view.controlsOpen) setControlsOpen(false);
    });

    // Cruise. The pattern lives in the dropdown, so starting is "start the one
    // that is showing" - one decision, not two.
    view.els.cruiseStart.addEventListener("click", () => {
      const mapName = view.els.cruiseMode.value;
      if (mapName) applyControl("cruise-start", mapName);
    });
    view.els.cruiseStop.addEventListener("click", () => {
      applyControl("cruise-stop", null);
    });

    // Presets. "+" reveals the name field, then saves.
    view.els.presetAdd.addEventListener("click", () => {
      if (view.els.presetInput.classList.contains("hidden")) showPresetInput();
      else commitPreset();
    });
    view.els.presetInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitPreset();
      } else if (event.key === "Escape") {
        event.preventDefault();
        hidePresetInput();
      }
    });
    view.els.presetGoto.addEventListener("click", () => {
      const name = view.els.presetSelect.value;
      if (name) applyControl("preset-goto", name);
    });
    view.els.presetDelete.addEventListener("click", () => {
      const name = view.els.presetSelect.value;
      if (name) applyControl("preset-delete", name, { reload: true });
    });

    // Display. Each checkbox is its own command; a failure puts the box back
    // where it was, so the UI never shows a setting the camera did not take.
    const bindCheckbox = (el, action) => {
      el.addEventListener("change", async () => {
        const wanted = el.checked;
        const ok = await applyControl(action, wanted);
        if (!ok) el.checked = !wanted;
      });
    };
    bindCheckbox(view.els.displayWdr, "wdr");
    bindCheckbox(view.els.displayMirror, "mirror");
    bindCheckbox(view.els.displayFlip, "flip");

    // Night vision. Mutually exclusive, so a refusal is repaired by re-reading
    // the camera rather than by guessing which radio to put back.
    view.els.nightRadios.forEach((radio) => {
      radio.addEventListener("change", async () => {
        if (!radio.checked) return;
        const ok = await applyControl(radio.value, null);
        if (!ok && view.ptz.target) loadControlState(view.ptz.target);
      });
    });

    // Volume. `input` paints the number as it moves; the camera is only told on
    // `change` (pointer released), so dragging the slider is one request rather
    // than one per pixel.
    view.els.promptVolume.addEventListener("input", () => {
      view.els.promptVolumeValue.textContent = view.els.promptVolume.value;
    });
    view.els.promptVolume.addEventListener("change", () => {
      applyControl("prompt-volume", Number.parseInt(view.els.promptVolume.value, 10));
    });

    setControlsOpen(false);
    setControlsEnabled(false);
    setPtzEnabled(false);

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
      // Drag-to-steer, exposed for the same reason the stream fields above are:
      // so the behaviour can be checked without physically swinging a camera in
      // a room that may have players in it.
      dragDirectionFor: (dx, dy) => directionFor(dx, dy),
      dragThresholdPx: () => DRAG_THRESHOLD_PX,
      ptzMinMoveMs: () => PTZ_MIN_MOVE_MS,
      ptzMoving: () => view.ptz.moving,
      tileOrder: () => currentTileOrder(),
      reorderableTiles: () =>
        Array.from(view.tiles.values()).map((tile) => ({
          id: tile.id,
          hasDragReorder: tile.dragReorder !== null,
        })),
      controlsOpen: () => view.controlsOpen,
      controlState: () => view.controlState,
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
    startCameras();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
