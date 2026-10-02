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

  // The stream core lives in control_section/cameraStream.js - the command
  // centre needs the same readers, and one copy of the reconnect and
  // last-frame logic is the only way the next camera bug gets fixed once.
  const {
    CameraStream,
    resolveWhepUrl,
    attachFrozenFrame,
    STATE_LABELS,
    activeStreams,
    QUALITY_SUB,
    QUALITY_MAIN,
    FORCE_MAIN_STREAM,
    whepUrlFor,
    createQualityStore,
    hasPlayableStream,
  } = window.ScreenGodCameraKit;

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

  // A presence sighting is a momentary PULSE - the camera fires once when
  // someone appears and stays silent while they simply stand there, and there
  // is no "gone" message at all. So the badge cannot mirror a live state; it
  // can only hold for a while after the latest pulse and restart that hold on
  // the next one.
  const PRESENCE_HOLD_MS = 15000;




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
  // Zoom follows the pointer: EVERY wheel tick anchors on wherever the cursor
  // is at that moment, so whatever is under the cursor stays under it. That
  // matters because looking closely is a hunt - the operator scrolls in a bit,
  // spots the thing they actually wanted off to one side, moves over it and
  // keeps scrolling. Anchoring only on the first tick would keep dragging them
  // back towards wherever they happened to start.
  //
  // The transform is an explicit translate + scale off a fixed 0 0 origin,
  // rather than a transform-origin that moves. transform-origin is measured in
  // the element's UNSCALED box, so shifting it while the picture is already
  // magnified moves what is on screen by (origin delta) x (scale - 1) - a jump
  // on every tick once past 1x. Carrying the offset ourselves keeps the anchor
  // honest at any scale.
  function attachZoom(container, video, onChange) {
    const state = { zoom: 1, x: 0, y: 0, detach: null };

    const apply = () => {
      if (state.zoom <= ZOOM_MIN + 0.001) {
        state.zoom = ZOOM_MIN;
        state.x = 0;
        state.y = 0;
        video.style.transform = "";
        video.style.transformOrigin = "";
      } else {
        video.style.transformOrigin = "0 0";
        video.style.transform =
          `translate(${state.x.toFixed(2)}px, ${state.y.toFixed(2)}px) scale(${state.zoom})`;
      }
      if (typeof onChange === "function") onChange(state.zoom);
    };

    const onWheel = (event) => {
      // The camera panel never scrolls, so the wheel is ours to take.
      event.preventDefault();

      // The zoom maths below assumes an unrotated picture; on a rotated one it
      // would anchor and clamp against the wrong box, so it stays at 1x.
      if (container.dataset.rotation && container.dataset.rotation !== "0") return;

      // Measure the PICTURE, not the frame around it: the video sits inside the
      // tile's 1px border, so the two boxes are NOT the same rectangle. Working
      // off the container would put every anchor out by the border width and
      // let the clamp below overshoot by ~10px at 6x.
      //
      // getBoundingClientRect() reports the box AFTER our own transform, so we
      // undo it to recover the untransformed one. With origin 0 0 that is
      // exact - we placed the box at (left + x) and stretched it by zoom, so
      // this is simply that arithmetic run backwards.
      const box = video.getBoundingClientRect();
      const baseW = box.width / state.zoom;
      const baseH = box.height / state.zoom;
      if (!baseW || !baseH) return;

      const wanted = event.deltaY < 0 ? state.zoom * ZOOM_STEP : state.zoom / ZOOM_STEP;
      const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, wanted));
      // Already hard against 1x or 6x - nothing to re-anchor.
      if (next === state.zoom) return;

      // The cursor, in the picture's own unscaled pixels. (px - x) / zoom is
      // the point of the picture currently under it; holding that point still
      // across the scale change is the whole trick.
      const px = event.clientX - (box.left - state.x);
      const py = event.clientY - (box.top - state.y);
      state.x = px - ((px - state.x) / state.zoom) * next;
      state.y = py - ((py - state.y) / state.zoom) * next;
      state.zoom = next;

      // The picture may never pull away from the frame: it can only travel as
      // far as the overhang the scale itself created, which is zero at 1x.
      state.x = Math.min(0, Math.max(baseW * (1 - next), state.x));
      state.y = Math.min(0, Math.max(baseH * (1 - next), state.y));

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

  // Which cameras the operator has lifted to the main stream, keyed by camera
  // id - this page is one room, so an id is already unique. The store itself,
  // and the reasoning about why the choice is per device, live with the reader
  // in control_section/cameraStream.js; the command centre keeps its own.
  const quality = createQualityStore("screengod.cameras.quality");

  // -------------------------------------------------------------------------
  // View controller
  // -------------------------------------------------------------------------

  const view = {
    // No view switching any more: the wall is up for the life of the page.
    current: "cameras",
    tiles: new Map(), // id -> tile
    sources: new Map(), // id -> "mediamtx" | "homeassistant", from the camera list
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
    // id of the tile whose per-camera settings panel is open, if any - only
    // one is ever open at a time.
    settingsOpenId: null,
    // Presence is a property of the CAMERA, not the tile: id -> { kind, until,
    // timer }, so a hold survives destroyTiles()/rebuild() and just gets
    // re-applied to whatever tile shows up next for that camera.
    presence: new Map(),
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

  // The button shows what the tile is showing NOW; its tooltip says what a
  // click would do. A camera with no main stream configured has nothing to
  // switch to, so it arrives visibly disabled with the reason on it rather
  // than as a button that silently does nothing - the same rule the Phase C11
  // camera controls follow.
  function renderTileRotation(tile) {
    const btn = tile.rotateBtn;
    if (!btn) return;
    btn.textContent = `\u21bb ${rotationOf(tile.camera)}\u00b0`;
    btn.disabled = !!tile.rotating;
    btn.title = "Rotate the picture 90\u00b0 clockwise";
  }

  // One click = a quarter turn, saved to the camera like the Rotation field in
  // Cameras settings. The picture turns at once; a refused save turns it back.
  // Only `rotation` is sent - the store merges it over the saved record.
  async function rotateTile(tile) {
    if (tile.rotating) return;
    const before = Number(rotationOf(tile.camera));
    const next = (before + 90) % 360;

    // Zoom stays at 1x on a rotated picture (attachZoom), so drop any zoom
    // first rather than leave a zoomed frame the wheel can no longer undo.
    if (tile.zoom && tile.zoom.reset) tile.zoom.reset();

    tile.rotating = true;
    tile.camera = { ...tile.camera, rotation: next };
    tile.root.dataset.rotation = rotationOf(tile.camera);
    renderTileRotation(tile);

    let result = null;
    try {
      result = await window.cameraAPI.saveCamera({ id: tile.camera.id, rotation: next });
    } catch (error) {
      console.error("[cameras] Could not save rotation:", error);
    }

    tile.rotating = false;
    if (!result || !result.ok) {
      tile.camera = { ...tile.camera, rotation: before };
      tile.root.dataset.rotation = rotationOf(tile.camera);
      renderTileRotation(tile);
      tile.rotateBtn.title = "The rotation could not be saved";
      return;
    }
    renderTileRotation(tile);
  }

  function renderTileQuality(tile) {
    const btn = tile.qualityBtn;
    if (!btn) return;

    const hasMain = !!(tile.streamInfo && tile.streamInfo.mainWhepUrl);
    const main = tile.quality === QUALITY_MAIN;

    btn.textContent = main ? "HD" : "SD";
    btn.classList.toggle("is-main", main);
    btn.disabled = FORCE_MAIN_STREAM || !hasMain || !tile.camera.enabled;
    btn.title = !tile.camera.enabled
      ? "This camera is disabled"
      : !hasMain
        ? "No main stream is configured for this camera"
        : FORCE_MAIN_STREAM
          ? "Every camera streams its main stream"
          : main
            ? "Showing the main stream - click for the substream"
            : "Showing the substream - click for the full-resolution main stream";
  }

  // Switching quality means a different MediaMTX path, so it means a different
  // reader. CameraStream.close() is terminal by design - it fences every
  // in-flight callback behind its generation counter - so the tile gets a NEW
  // stream rather than having its URL swapped underneath it. That is what keeps
  // the one-reader-per-CameraStream rule this file exists to enforce.
  function setTileQuality(tile, quality) {
    const streamInfo = tile.streamInfo;
    const next =
      quality === QUALITY_MAIN && streamInfo && streamInfo.mainWhepUrl
        ? QUALITY_MAIN
        : QUALITY_SUB;
    if (next === tile.quality) return;

    tile.quality = next;
    quality.set(tile.id, next);

    // Nothing is streaming, so there is nothing to restart - just repaint the
    // button so the stored choice is still visible.
    if (!tile.camera.enabled || !hasPlayableStream(streamInfo)) {
      renderTileQuality(tile);
      return;
    }

    // The held frame belongs to the OLD stream. Keeping it would sit a dimmed
    // "reconnecting - frozen 3s ago" badge over a switch the operator just
    // asked for, which reads as a fault rather than as the thing they did.
    if (tile.frozen) tile.frozen.clear();

    tile.stream.close();
    tile.stream = new CameraStream({
      url: resolveWhepUrl(whepUrlFor(streamInfo, next), streamInfo),
      auth: streamInfo.streamAuth,
      video: tile.video,
      label: `${tile.id}:${next}`,
      onState: () => renderTileState(tile),
      id: tile.id,
      streamKind: streamInfo.streamKind,
    });
    // A tile that was the audible one stays audible across the switch.
    tile.stream.setMuted(view.audibleId !== tile.id);
    tile.stream.start();
    renderTileState(tile);
  }

  function renderTileZoom(tile, level) {
    if (!tile.zoomEl) return;
    const zoomed = level > 1.001;
    tile.zoomEl.classList.toggle("hidden", !zoomed);
    tile.zoomEl.textContent = zoomed ? `${level.toFixed(1)}x` : "";
  }

  // --- presence -------------------------------------------------------------
  //
  // Presence lives on view.presence, keyed by camera id, NOT on the tile - a
  // rebuild destroys and recreates every tile, but a person still standing in
  // front of a camera does not care about that, so the hold has to survive it.
  // Each entry is { kind, until, timer }; the timer is what actually ends the
  // hold, `until` just being kept for anyone who wants to know when.

  function ensurePresenceBadge(tile) {
    if (tile.presenceBadge) return tile.presenceBadge;
    const badge = document.createElement("span");
    badge.className = "camera-tile-presence-badge";
    tile.root.appendChild(badge);
    tile.presenceBadge = badge;
    // The pulse is one-shot: without this it would still be sitting on the
    // tile, finished, the next time a restart tries to replay it.
    tile.root.addEventListener("animationend", (event) => {
      if (event.animationName === "camera-tile-presence-pulse") {
        tile.root.classList.remove("camera-tile-presence-pulse");
      }
    });
    return badge;
  }

  // A running stick figure in place of the word "Person" - read at a glance
  // across the room, in any language. Drawn as inline SVG rather than the 🏃
  // emoji: an emoji is drawn by the OS, differently on each kiosk and in its
  // own colours, where these strokes take the badge's own `color`. Built once
  // per badge; a refresh of the same hold leaves it as it is.
  const SVG_NS = "http://www.w3.org/2000/svg";
  const RUNNER_STROKES = [
    "13 9 9 8 7 10", // back arm
    "13 9 16 11 19 10", // front arm
    "14 7 11 14", // body
    "11 14 14 17 13 21", // front leg
    "11 14 8 17 5 17", // back leg
  ];

  function showRunnerIcon(badge) {
    badge.setAttribute("role", "img");
    badge.setAttribute("aria-label", "Person seen");
    if (badge.classList.contains("is-icon")) return;
    badge.classList.add("is-icon");
    badge.textContent = "";

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");

    const head = document.createElementNS(SVG_NS, "circle");
    head.setAttribute("cx", "15.5");
    head.setAttribute("cy", "4");
    head.setAttribute("r", "2");
    head.setAttribute("fill", "currentColor");
    svg.appendChild(head);

    RUNNER_STROKES.forEach((points) => {
      const line = document.createElementNS(SVG_NS, "polyline");
      line.setAttribute("points", points);
      svg.appendChild(line);
    });

    badge.appendChild(svg);
  }

  // fresh = this is the hold's first arrival, not a refresh/re-application of
  // one already in progress - only a fresh arrival gets the pulse animation.
  function applyPresenceToTile(tile, entry, fresh) {
    const badge = ensurePresenceBadge(tile);
    if (entry.kind === "person") {
      showRunnerIcon(badge);
    } else {
      badge.classList.remove("is-icon");
      badge.removeAttribute("role");
      badge.removeAttribute("aria-label");
      badge.textContent = "Motion";
    }
    tile.root.classList.add("camera-tile-presence");
    tile.root.classList.toggle("is-person", entry.kind === "person");
    tile.root.classList.toggle("is-motion", entry.kind === "motion");
    if (fresh) {
      // Force a reflow between removing and re-adding so the browser sees a
      // real class change even if a previous run of the same animation never
      // reached animationend (a new sighting landing mid-pulse).
      tile.root.classList.remove("camera-tile-presence-pulse");
      void tile.root.offsetWidth;
      tile.root.classList.add("camera-tile-presence-pulse");
    }
  }

  function clearPresenceFromTile(tile) {
    tile.root.classList.remove(
      "camera-tile-presence",
      "is-person",
      "is-motion",
      "camera-tile-presence-pulse"
    );
    if (tile.presenceBadge) {
      // is-icon goes with the icon it marks, or the next sighting would find
      // it set and skip drawing the runner into what is now an empty badge.
      tile.presenceBadge.classList.remove("is-icon");
      tile.presenceBadge.textContent = "";
    }
  }

  // The hold expiring - there is no "gone" message from the camera, so this
  // timer IS the only way a badge ever goes away.
  function endPresenceHold(cameraId) {
    view.presence.delete(cameraId);
    const tile = view.tiles.get(cameraId);
    if (tile) clearPresenceFromTile(tile);
  }

  function markPresence({ cameraId, kind, ageMs }) {
    const remaining = PRESENCE_HOLD_MS - (ageMs || 0);
    if (remaining <= 0) return; // already stale by the time it got here

    const existing = view.presence.get(cameraId);
    // A person sighting outranks motion for the rest of the hold: someone IS
    // there, and their own movement firing a later motion pulse must not
    // demote that back to the vaguer label.
    const kept = existing && existing.kind === "person" ? "person" : kind;
    const fresh = !existing;

    if (existing && existing.timer !== null) window.clearTimeout(existing.timer);

    const entry = {
      kind: kept,
      until: Date.now() + remaining,
      timer: window.setTimeout(() => endPresenceHold(cameraId), remaining),
    };
    view.presence.set(cameraId, entry);

    const tile = view.tiles.get(cameraId);
    if (tile) applyPresenceToTile(tile, entry, fresh);
  }

  // Called once after every rebuild: the new tiles start with no idea any
  // camera has an operator-visible hold in progress, so whatever is still
  // live in view.presence has to be painted onto them by hand.
  function reapplyPresence() {
    view.presence.forEach((entry, cameraId) => {
      const tile = view.tiles.get(cameraId);
      if (tile) applyPresenceToTile(tile, entry, false);
    });
  }

  // Best-effort catch-up for a console that just (re)built its wall - a sighting
  // that happened moments before is still worth a badge. Silent on failure: the
  // badge is an extra, never something the grid depends on. Live holds from
  // BEFORE this rebuild are re-applied by the caller regardless of how this
  // turns out - they do not depend on the camera API replying again.
  async function loadPresenceState(token) {
    if (typeof window.cameraAPI?.presenceState !== "function") return;
    try {
      const sightings = await window.cameraAPI.presenceState();
      // A newer rebuild (or a view switch) happened while we were awaiting.
      if (token !== view.rebuildToken || view.current !== "cameras") return;
      sightings.forEach((sighting) => markPresence(sighting));
    } catch (error) {
      console.warn("[cameras] Could not read presence state:", error);
    }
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
    view.settingsOpenId = null;
  }

  function createTile(camera, streamInfo) {
    const root = document.createElement("div");
    root.className = "camera-tile";
    root.dataset.cameraId = camera.id;
    // CSS rotates the picture layers (video + frozen canvas) off this one
    // attribute, so the two cannot drift apart; overlays are not touched.
    root.dataset.rotation = rotationOf(camera);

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

    // Audio and the stream-quality toggle used to sit in this bar, but both
    // are settings for this one picture, not a status the operator needs at a
    // glance across the whole wall - they now live in the gear panel below,
    // built here so renderTileState()/renderTileQuality() can keep painting
    // them whether or not the panel happens to be open right now.
    const audioBtn = document.createElement("button");
    audioBtn.className = "camera-audio-btn";
    audioBtn.type = "button";
    audioBtn.title = "Audio";
    audioBtn.textContent = "🔇"; // muted speaker
    audioBtn.disabled = true;

    const qualityBtn = document.createElement("button");
    qualityBtn.className = "camera-quality-btn";
    qualityBtn.type = "button";

    // Same look as SD/HD - it lives beside it in the gear panel.
    const rotateBtn = document.createElement("button");
    rotateBtn.className = "camera-quality-btn camera-rotate-btn";
    rotateBtn.type = "button";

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

    // Every tile gets a gear now, whatever its source - audio and quality are
    // properties of any picture, and only a Home Assistant camera additionally
    // has an entity behind it worth adjusting (see ensureSettingsPanel()).
    const settingsBtn = document.createElement("button");
    settingsBtn.className = "camera-tile-settings-btn";
    settingsBtn.type = "button";
    settingsBtn.title = "Camera controls";
    settingsBtn.textContent = "⚙";
    root.appendChild(settingsBtn);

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
      qualityBtn,
      rotateBtn,
      fullscreenBtn,
      settingsBtn,
      zoomEl,
      // Held on the tile so the quality button can answer "is there even a
      // main stream for this camera?" without going back to the API.
      streamInfo,
      quality: QUALITY_MAIN,
      zoom: null,
      dragReorder: null,
      stream: null,
      apiState: camera.enabled ? null : "disabled",
      // The settings panel is built lazily on first open - most tiles never
      // open one, and the ones that do only need it after the operator asks.
      settingsPanel: null,
      settingsBody: null,
      settingsMessage: null,
      settingsOpen: false,
      // Bumped on every listControls() call so a reply that comes back after
      // the panel was closed and reopened (or the tile rebuilt) is ignored.
      settingsToken: 0,
      // Built lazily the first time this tile has presence to show - see
      // ensurePresenceBadge().
      presenceBadge: null,
    };

    const enabled = camera.enabled && hasPlayableStream(streamInfo);

    // The operator's stored choice for this camera, re-applied on every grid
    // rebuild so a configuration change does not quietly drop a tile back to
    // the substream.
    tile.quality = quality.get(camera.id, streamInfo);

    tile.stream = new CameraStream({
      url: enabled ? resolveWhepUrl(whepUrlFor(streamInfo, tile.quality), streamInfo) : null,
      auth: enabled && streamInfo ? streamInfo.streamAuth : null,
      video,
      label: `${camera.id}:${tile.quality}`,
      onState: () => renderTileState(tile),
      id: camera.id,
      streamKind: streamInfo && streamInfo.streamKind,
    });

    audioBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      setAudible(view.audibleId === camera.id ? null : camera.id);
    });

    qualityBtn.addEventListener("click", (event) => {
      // Without this the click also lands on the tile and re-selects it.
      event.stopPropagation();
      setTileQuality(tile, tile.quality === QUALITY_MAIN ? QUALITY_SUB : QUALITY_MAIN);
    });

    rotateBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      rotateTile(tile);
    });
    renderTileRotation(tile);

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

    settingsBtn.addEventListener("click", (event) => {
      // Without this the click also lands on the tile and re-selects it.
      event.stopPropagation();
      toggleCameraSettings(tile);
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

    renderTileQuality(tile);

  }

  // --- per-camera settings panel ---------------------------------------
  //
  // Audio and stream quality are properties of any picture, so every tile's
  // panel opens with those two controls. A Foscam wired straight through
  // MediaMTX is just a stream URL, though - there is no entity behind it to
  // ask "what can this camera do?". A Home Assistant camera has one, and
  // window.cameraAPI.listControls/setControl (built alongside this file) is
  // how a tile finds out and acts on it, so the rest of the panel (the
  // divider, the body, the message line) only exists for that source. The
  // panel is built lazily, on first open, and reused after that.

  function ensureSettingsPanel(tile) {
    if (tile.settingsPanel) return tile.settingsPanel;

    const panel = document.createElement("div");
    panel.className = "camera-tile-settings-panel";
    // A click on the panel is a setting being changed, not the tile being
    // (re-)selected - the same reason every other on-tile control does this.
    panel.addEventListener("click", (event) => {
      event.stopPropagation();
    });

    const controls = document.createElement("div");
    controls.className = "camera-tile-settings-controls";
    controls.appendChild(tile.audioBtn);
    controls.appendChild(tile.qualityBtn);
    controls.appendChild(tile.rotateBtn);
    panel.appendChild(controls);

    // A non-HA camera has nothing behind the divider, so it never gets one -
    // an empty section or a "not available" note would just be clutter for
    // every Foscam on the wall.
    if (tile.camera.source === "homeassistant") {
      const divider = document.createElement("div");
      divider.className = "camera-tile-settings-divider";
      panel.appendChild(divider);

      const body = document.createElement("div");
      body.className = "camera-tile-settings-body";
      panel.appendChild(body);

      const message = document.createElement("div");
      message.className = "camera-tile-settings-message hidden";
      panel.appendChild(message);

      tile.settingsBody = body;
      tile.settingsMessage = message;
    }

    tile.root.appendChild(panel);
    tile.settingsPanel = panel;
    return panel;
  }

  function setSettingsMessage(tile, text) {
    if (!tile.settingsMessage) return;
    tile.settingsMessage.textContent = text || "";
    tile.settingsMessage.classList.toggle("hidden", !text);
  }

  function toggleCameraSettings(tile) {
    if (tile.settingsOpen) {
      closeCameraSettings(tile);
    } else {
      openCameraSettings(tile);
    }
  }

  function closeCameraSettings(tile) {
    tile.settingsOpen = false;
    if (tile.settingsPanel) tile.settingsPanel.classList.remove("is-open");
    if (tile.settingsBtn) tile.settingsBtn.classList.remove("is-open");
    if (view.settingsOpenId === tile.id) view.settingsOpenId = null;
  }

  function openCameraSettings(tile) {
    // Only one panel open at a time - two overlapping panels on a 2x2 wall
    // would just cover each other's pictures.
    if (view.settingsOpenId && view.settingsOpenId !== tile.id) {
      const other = view.tiles.get(view.settingsOpenId);
      if (other) closeCameraSettings(other);
    }

    ensureSettingsPanel(tile);
    tile.settingsOpen = true;
    view.settingsOpenId = tile.id;
    tile.settingsPanel.classList.add("is-open");
    if (tile.settingsBtn) tile.settingsBtn.classList.add("is-open");

    // Only a Home Assistant camera has anything to fetch here - see
    // ensureSettingsPanel(). A Foscam's panel is done as soon as it opens.
    if (tile.camera.source === "homeassistant") {
      loadCameraSettings(tile);
    }
  }

  // Token-guarded, and re-checked against view.tiles, the same two ways
  // rebuild() and loadControlState() already guard their own async replies:
  // the tile can be destroyed (grid rebuild) or the panel closed and reopened
  // while this is in flight, and a stale answer must not paint over either.
  async function loadCameraSettings(tile) {
    renderSettingsLoading(tile);

    if (!window.cameraAPI || typeof window.cameraAPI.listControls !== "function") {
      renderSettingsError(tile, "Camera settings are not available in this build.");
      return;
    }

    const token = (tile.settingsToken += 1);

    let result;
    try {
      result = await window.cameraAPI.listControls(tile.id);
    } catch (error) {
      if (view.tiles.get(tile.id) !== tile || tile.settingsToken !== token) return;
      renderSettingsError(tile, error.message || "Could not read this camera's settings.");
      return;
    }

    if (view.tiles.get(tile.id) !== tile || tile.settingsToken !== token) return;

    if (!result || !result.ok) {
      renderSettingsError(tile, (result && result.error) || "Could not read this camera's settings.");
      return;
    }

    if (!result.controls || !result.controls.length) {
      renderSettingsEmpty(tile);
      return;
    }

    renderSettingsControls(tile, result.controls);
  }

  function renderSettingsLoading(tile) {
    if (!tile.settingsBody) return;
    tile.settingsBody.textContent = "";
    const note = document.createElement("div");
    note.className = "camera-tile-settings-note";
    note.textContent = "Loading…";
    tile.settingsBody.appendChild(note);
    setSettingsMessage(tile, "");
  }

  function renderSettingsError(tile, message) {
    if (!tile.settingsBody) return;
    tile.settingsBody.textContent = "";
    const note = document.createElement("div");
    note.className = "camera-tile-settings-note";
    note.textContent = message;
    tile.settingsBody.appendChild(note);
  }

  function renderSettingsEmpty(tile) {
    if (!tile.settingsBody) return;
    tile.settingsBody.textContent = "";
    const note = document.createElement("div");
    note.className = "camera-tile-settings-note";
    note.textContent = "No adjustable settings for this camera.";
    tile.settingsBody.appendChild(note);
  }

  function renderSettingsControls(tile, controls) {
    if (!tile.settingsBody) return;
    tile.settingsBody.textContent = "";
    setSettingsMessage(tile, "");
    controls.forEach((control) => {
      tile.settingsBody.appendChild(createSettingsRow(tile, control));
    });
  }

  function createSettingsRow(tile, control) {
    const row = document.createElement("div");
    row.className = "camera-tile-settings-row";
    if (control.unavailable) row.classList.add("is-unavailable");

    const label = document.createElement("span");
    label.className = "camera-tile-settings-label";
    label.textContent = control.label || control.key;
    row.appendChild(label);

    const field = document.createElement("div");
    field.className = "camera-tile-settings-field";

    let input = null;
    if (control.kind === "toggle") {
      input = createToggleControl(tile, control);
    } else if (control.kind === "slider") {
      input = createSliderControl(tile, control);
    } else if (control.kind === "toggle+slider") {
      input = createToggleSliderControl(tile, control);
    } else if (control.kind === "toggle+select") {
      input = createToggleSelectControl(tile, control);
    } else if (control.kind === "select") {
      input = createSelectControl(tile, control);
    } else if (control.kind === "button") {
      input = createButtonControl(tile, control);
    }
    if (input) field.appendChild(input);

    if (control.unavailable) {
      field.querySelectorAll("input, select, button").forEach((el) => {
        el.disabled = true;
      });
      const note = document.createElement("span");
      note.className = "camera-tile-settings-unavailable";
      note.textContent = "unavailable";
      field.appendChild(note);
    }

    row.appendChild(field);
    return row;
  }

  // Sends one setControl call and reports what came back, the same shape as
  // applyControl() above for the PTZ panel: disable the control while the
  // request is in flight, revert it on failure, and leave the failure sentence
  // on screen rather than closing anything. Returns whether it succeeded, so
  // the caller knows whether to keep its own optimistic state.
  async function runControlChange(tile, control, value, revert, elements) {
    if (!window.cameraAPI || typeof window.cameraAPI.setControl !== "function") {
      setSettingsMessage(tile, "Camera settings are not available in this build.");
      if (revert) revert();
      return false;
    }

    elements.forEach((el) => {
      el.disabled = true;
    });

    let result;
    try {
      result = await window.cameraAPI.setControl(tile.id, control.key, value);
    } catch (error) {
      // The tile this control belonged to may be gone by now (grid rebuild) -
      // touching its detached DOM would be pointless at best.
      if (view.tiles.get(tile.id) !== tile) return false;
      elements.forEach((el) => {
        el.disabled = false;
      });
      if (revert) revert();
      setSettingsMessage(tile, error.message || "Could not change this setting.");
      return false;
    }

    if (view.tiles.get(tile.id) !== tile) return false;
    elements.forEach((el) => {
      el.disabled = false;
    });

    if (!result || !result.ok) {
      if (revert) revert();
      setSettingsMessage(tile, (result && result.error) || "The camera refused the change.");
      return false;
    }

    setSettingsMessage(tile, "");
    return true;
  }

  function createToggleControl(tile, control) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "camera-tile-settings-switch";
    input.checked = !!control.state;
    input.addEventListener("change", async () => {
      const previous = control.state;
      const next = input.checked;
      const ok = await runControlChange(tile, control, next, () => {
        input.checked = !!previous;
      }, [input]);
      if (ok) control.state = next;
    });
    return input;
  }

  function createSliderControl(tile, control) {
    const wrap = document.createElement("span");
    wrap.className = "camera-tile-settings-slider";

    const range = document.createElement("input");
    range.type = "range";
    range.min = String(control.min != null ? control.min : 0);
    range.max = String(control.max != null ? control.max : 100);
    range.step = String(control.step != null ? control.step : 1);
    range.value = String(control.state);

    const value = document.createElement("span");
    value.className = "camera-tile-settings-value";
    // An unavailable control has no state; its row already says "unavailable".
    value.textContent = control.state == null ? "" : String(control.state);

    // Live while dragging, but only sent to Home Assistant on release - one
    // request per pixel of drag would flood it for no benefit.
    range.addEventListener("input", () => {
      value.textContent = range.value;
    });
    range.addEventListener("change", async () => {
      const previous = control.state;
      const next = Number(range.value);
      const ok = await runControlChange(tile, control, next, () => {
        range.value = String(previous);
        value.textContent = String(previous);
      }, [range]);
      if (ok) control.state = next;
    });

    wrap.appendChild(range);
    wrap.appendChild(value);
    return wrap;
  }

  function createToggleSliderControl(tile, control) {
    const wrap = document.createElement("span");
    wrap.className = "camera-tile-settings-toggle-slider";

    const min = control.min != null ? control.min : 0;
    const max = control.max != null ? control.max : 100;

    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.className = "camera-tile-settings-switch";
    toggle.checked = control.state > 0;

    const range = document.createElement("input");
    range.type = "range";
    range.min = String(min);
    range.max = String(max);
    range.step = String(control.step != null ? control.step : 1);
    // A muted microphone reports state 0 but keeps its volume in `level`;
    // the greyed-out slider shows that kept volume, which unmuting restores.
    const shown = control.state > 0 ? control.state : control.level != null ? control.level : control.state;
    range.value = String(shown);
    range.disabled = !(control.state > 0);

    const value = document.createElement("span");
    value.className = "camera-tile-settings-value";
    value.textContent = shown == null ? "" : String(shown);

    // The level to come back on at when the switch is flicked on again after
    // being turned off at 0, which the camera itself has forgotten by then.
    // The descriptor's own `level` (its last non-zero setting) wins when the
    // camera reports one; only fall back to the current state or max when it
    // does not.
    let lastLevel = control.level != null ? control.level : control.state > 0 ? control.state : max;

    toggle.addEventListener("change", async () => {
      const turningOn = toggle.checked;
      const previous = control.state;
      const next = turningOn ? lastLevel : 0;
      const ok = await runControlChange(tile, control, next, () => {
        toggle.checked = previous > 0;
        range.disabled = !(previous > 0);
      }, [toggle, range]);
      if (ok) {
        control.state = next;
        range.value = String(next);
        value.textContent = String(next);
        range.disabled = !turningOn;
      }
    });

    range.addEventListener("input", () => {
      value.textContent = range.value;
    });
    range.addEventListener("change", async () => {
      const previous = control.state;
      const next = Number(range.value);
      const ok = await runControlChange(tile, control, next, () => {
        range.value = String(previous);
        value.textContent = String(previous);
      }, [range]);
      if (ok) {
        control.state = next;
        if (next > 0) lastLevel = next;
        toggle.checked = next > 0;
      }
    });

    wrap.appendChild(toggle);
    wrap.appendChild(range);
    wrap.appendChild(value);
    return wrap;
  }

  // Detection controls (motion, person, baby cry, tamper...) come back from
  // Home Assistant as a select with an "off" option rather than as a number,
  // but they are still logically a switch plus a level - "off" is the switch,
  // and whichever sensitivity word is left is the select.
  function createToggleSelectControl(tile, control) {
    const wrap = document.createElement("span");
    wrap.className = "camera-tile-settings-toggle-select";

    const levels = (control.options || []).filter((option) => option !== "off");

    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.className = "camera-tile-settings-switch";
    toggle.checked = control.state !== "off";

    const select = document.createElement("select");
    select.className = "camera-tile-settings-select";
    levels.forEach((option) => {
      const opt = document.createElement("option");
      opt.value = option;
      opt.textContent = option;
      select.appendChild(opt);
    });
    if (control.state !== "off") select.value = control.state;
    select.disabled = control.state === "off";

    // The level to come back ON at - the descriptor's own `level` (its last
    // non-off setting) when the camera reports one, "normal" when that is one
    // of the options (the least surprising middle choice), otherwise whatever
    // non-off option is first.
    let lastLevel =
      control.level != null
        ? control.level
        : levels.includes("normal")
        ? "normal"
        : levels[0];
    if (control.state !== "off") lastLevel = control.state;
    // While off, the greyed-out picker shows the level switching on will
    // restore, not merely the first option in the list.
    if (control.state === "off" && lastLevel) select.value = lastLevel;

    toggle.addEventListener("change", async () => {
      const turningOn = toggle.checked;
      const previous = control.state;
      const next = turningOn ? lastLevel : "off";
      const ok = await runControlChange(tile, control, next, () => {
        toggle.checked = previous !== "off";
        select.disabled = previous === "off";
      }, [toggle, select]);
      if (ok) {
        control.state = next;
        if (next !== "off") select.value = next;
        select.disabled = !turningOn;
      }
    });

    select.addEventListener("change", async () => {
      const previous = control.state;
      const next = select.value;
      const ok = await runControlChange(tile, control, next, () => {
        select.value = previous;
      }, [select]);
      if (ok) {
        control.state = next;
        lastLevel = next;
      }
    });

    wrap.appendChild(toggle);
    wrap.appendChild(select);
    return wrap;
  }

  function createSelectControl(tile, control) {
    const select = document.createElement("select");
    select.className = "camera-tile-settings-select";
    (control.options || []).forEach((option) => {
      const opt = document.createElement("option");
      opt.value = option;
      opt.textContent = option;
      select.appendChild(opt);
    });
    select.value = control.state;
    select.addEventListener("change", async () => {
      const previous = control.state;
      const next = select.value;
      const ok = await runControlChange(tile, control, next, () => {
        select.value = previous;
      }, [select]);
      if (ok) control.state = next;
    });
    return select;
  }

  function createButtonControl(tile, control) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "camera-tile-settings-button";
    button.textContent = "Run";
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      runControlChange(tile, control, true, null, [button]);
    });
    return button;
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
      id: camera.id,
      streamKind: streamInfo.streamKind,
    });

    const zoom = attachZoom(view.els.expandedStage, view.els.expandedVideo, () => {});
    // The expanded picture steers too - and it is the surface where dragging is
    // most precise, since the camera fills the panel.
    const dragSteer = attachDragSteer(view.els.expandedStage, view.els.expandedVideo, id);

    view.els.expandedStage.dataset.rotation = rotationOf(camera);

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
    view.els.expandedStage.dataset.rotation = "0";
    view.expanded = null;
    view.audibleId = null;
    view.els.expanded.classList.add("hidden");
    view.els.expandedBar.classList.add("hidden");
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
    // Every arrow here - the pad and a drag on the picture alike - is a SCREEN
    // direction. On a rotated picture that is not the way the camera has to
    // move, so it is turned back first (control_section/ptzRotation.js).
    // Done here rather than in each caller so neither route can miss it; the
    // centre button and stops are not arrows and pass through unchanged.
    const tile = view.tiles.get(id);
    const command =
      tile && window.ptzRotation
        ? window.ptzRotation.cameraDirection(action, rotationOf(tile.camera))
        : action;
    let result;
    try {
      result = await window.cameraAPI.ptz(id, command);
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

  // A Home Assistant camera has no CGI controls to probe - cameraControlState
  // answers every one of them with "Not available for Home Assistant
  // cameras" (ipc/cameraHandlers.js resolveDevice). Its pad works (Home
  // Assistant moves it), so that orange line only ever read as the camera
  // being broken.
  //
  // Read from the camera list rather than the tile: entering a room selects
  // the first camera in renderPtzTargets, BEFORE rebuild has made any tiles,
  // so a tile-based check said "not Home Assistant" and the message came back
  // on every room entry.
  function isHomeAssistantTarget(id) {
    if (view.sources.get(id) === "homeassistant") return true;
    const tile = view.tiles && view.tiles.get(id);
    return !!(tile && tile.streamInfo && tile.streamInfo.source === "homeassistant");
  }

  // Every route to loadControlState that is not a reaction to a control the
  // operator just used - selection, room entry, opening the ⚙ panel - comes
  // through here, so a Home Assistant camera never asks and never shows the
  // message. Its controls stay disabled, which already says they do nothing.
  function loadControlStateForTarget(id) {
    if (!id || isHomeAssistantTarget(id)) {
      setControlsEnabled(false);
      return;
    }
    loadControlState(id);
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
      loadControlStateForTarget(id);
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
    view.sources = new Map(cameras.map((camera) => [camera.id, camera.source]));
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
        loadControlStateForTarget(view.ptz.target);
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
  //
  // Where a tile's picture COMES FROM is in the signature too. A MediaMTX
  // tile always reads the same path (cam-<room>-<id>-sub) and MediaMTX swaps
  // the source behind it on a hot reload, so a changed host reaches the tile
  // on its own. A Home Assistant tile's WebRTC session is bound to one entity
  // when it is negotiated, so picking another camera for it changed nothing
  // on screen until the page was reloaded. Switching a camera between "This
  // computer" and "Home Assistant" had the same hole.
  // The data-rotation value the CSS keys off; anything unexpected is upright.
  function rotationOf(camera) {
    const degrees = Number(camera && camera.rotation);
    return String([90, 180, 270].includes(degrees) ? degrees : 0);
  }

  function signatureOf(cameras) {
    return cameras
      .map((c) => `${c.id}:${c.name}:${c.enabled ? 1 : 0}:${c.source || "mediamtx"}:${c.haEntityId || ""}`)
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
      if (camera) {
        view.expanded.camera = camera;
        view.els.expandedStage.dataset.rotation = rotationOf(camera);
      }
      renderExpandedState();
      return;
    }

    cameras.forEach((camera) => {
      const tile = view.tiles.get(camera.id);
      if (!tile) return;
      // A poll that lands mid-save still carries the old angle; keep the new one.
      tile.camera = tile.rotating ? { ...camera, rotation: tile.camera.rotation } : camera;
      // Rotation is display-only, so it is applied in place: putting it in
      // signatureOf() would tear the stream down for a CSS change.
      tile.root.dataset.rotation = rotationOf(tile.camera);
      if (!tile.rotating) renderTileRotation(tile);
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

    // Same idea for presence: any hold already in progress belongs on these
    // new tiles immediately, not just once the network round trip below
    // returns.
    reapplyPresence();
    loadPresenceState(token);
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
    if (view.ptz.target) loadControlStateForTarget(view.ptz.target);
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
      // and fullscreen buttons are inside this element, and so is the settings
      // panel, whose volume sliders are dragged sideways by design.
      if (event.button !== 0) return;
      if (event.target.closest("button, .camera-tile-settings-panel")) return;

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
      // The drag is in screen space; the camera moves in its own. Undo the
      // display rotation (clockwise, y down) to get the camera-space vector.
      const turns = ((Number(container.dataset.rotation) || 0) / 90) % 4;
      let cx = dx;
      let cy = dy;
      for (let i = 0; i < turns; i += 1) {
        const nx = cy;
        cy = -cx;
        cx = nx;
      }
      steerDirection(directionFor(cx, cy));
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

    // Presence sightings, subscribed ONCE for the life of the page - a rebuild
    // recreates tiles but must not re-subscribe, or every past rebuild's
    // listener would still be firing into the void.
    if (typeof window.cameraAPI.onPresence === "function") {
      window.cameraAPI.onPresence(markPresence);
    }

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
