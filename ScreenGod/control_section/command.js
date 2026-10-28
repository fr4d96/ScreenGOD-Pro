// Command centre. See command.html for why this page exists and how it is put
// together; this file is the wiring.

(function () {
  "use strict";

  const {
    CameraStream,
    resolveWhepUrl,
    attachFrozenFrame,
    tileView,
    applyFrozen,
    STATE_LABELS,
    QUALITY_SUB,
    QUALITY_MAIN,
    FORCE_MAIN_STREAM,
    whepUrlFor,
    hasPlayableStream,
    streamInfoRetryDelay,
    createQualityStore,
  } = window.ScreenGodCameraKit;

  // Four slots per room, always. A room with three cameras shows three and a
  // grey block - Flo's sketch, and the right call: a missing camera should look
  // missing rather than silently reflowing the grid into a different shape.
  const CAMERA_SLOTS = 4;
  const POLL_MS = 1000;

  // The display page draws at a fixed logical size and is scaled to fit,
  // exactly as control_section/virtualscreen.js does for the console's preview.
  const DISPLAY_W = 1920;
  const DISPLAY_H = 1080;

  const OFFLINE_MESSAGE = "Not connected to ScreenGod.";

  // --- transport ------------------------------------------------------------
  //
  // A small client rather than webShim.js: webShim binds one page to one room,
  // and the whole point of this page is to be several rooms at once.

  const params = new URLSearchParams(location.search);
  const wsUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?role=control${
    params.get("room") ? `&room=${encodeURIComponent(params.get("room"))}` : ""
  }`;

  let ws = null;
  let nextId = 1;
  const pendingCalls = new Map();
  let ready = null;

  function connect() {
    ws = new WebSocket(wsUrl);
    ready = new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", () => reject(new Error(OFFLINE_MESSAGE)));
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type !== "invoke-reply") return;
      const call = pendingCalls.get(msg.id);
      if (!call) return;
      pendingCalls.delete(msg.id);
      msg.ok ? call.resolve(msg.result) : call.reject(new Error(msg.error || "failed"));
    });

    ws.addEventListener("close", (event) => {
      // 4401 is the server's "authenticate and try again" - same code webShim
      // acts on. Anything else is a dropped connection, and the poll below will
      // notice; reloading on every blip would fight a flaky link.
      if (event.code === 4401) location.href = `/login.html?next=${encodeURIComponent(location.pathname)}`;
      else showOffline(true);
    });
  }

  // `room` is sent explicitly: this page reads several rooms over one socket.
  // The server honours the override for everything that is not a live-game
  // channel (ROOM_LOCKED_CHANNELS), which covers every call made here.
  function invoke(channel, roomId, ...args) {
    if (!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)) {
      return Promise.reject(new Error(OFFLINE_MESSAGE));
    }
    return ready.then(
      () =>
        new Promise((resolve, reject) => {
          const id = `k${nextId++}`;
          pendingCalls.set(id, { resolve, reject });
          ws.send(JSON.stringify({ type: "invoke", id, channel, args, room: roomId }));
        })
    );
  }

  function showOffline(on) {
    const el = document.getElementById("offline");
    if (el) el.hidden = !on;
  }

  // --- per-room control sockets ---------------------------------------------
  //
  // The read-only socket above carries an explicit `room`, which the server
  // honours for administrative channels. It deliberately does NOT honour it for
  // the ones that change what players are seeing - `clue-state` among them -
  // because that lock is what stops a console for one room reaching into
  // another (ROOM_LOCKED_CHANNELS in server/localServer.js).
  //
  // Clearing a hint is exactly such a channel, so this page does not ask for an
  // exception: it opens a control connection PER WATCHED ROOM and sends each
  // room's command down its own socket. Nothing is bypassed, and it comes with
  // a second benefit - the server pushes `clue-state` to control clients, so
  // the button below appears and disappears on its own rather than being
  // polled.
  //
  // One socket per room on screen, closed with the panel it belongs to.
  const roomSockets = new Map();

  function openRoomSocket(roomId, onClueState, onTranslation) {
    const socket = new WebSocket(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}` +
        `/ws?role=control&room=${encodeURIComponent(roomId)}`
    );

    socket.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type !== "event") return;
      if (msg.channel === "clue-state") onClueState(msg.data);
      // Pushed to a control client on connect, and whenever the language
      // changes. Hints sent from here need it for the same reason the
      // console's do: see substituteTranslation.
      else if (msg.channel === "translation-loaded" && onTranslation) onTranslation(msg.data);
    });

    const handle = {
      socket,
      // Says whether it went. A hint that was not sent must not be recorded
      // as one - see sendHint.
      send(channel, data) {
        if (socket.readyState !== WebSocket.OPEN) return false;
        socket.send(JSON.stringify({ type: "event", channel, data }));
        return true;
      },
      close() {
        try {
          socket.close();
        } catch {
          /* already gone */
        }
      },
    };
    roomSockets.set(roomId, handle);
    return handle;
  }

  function closeRoomSockets() {
    for (const handle of roomSockets.values()) handle.close();
    roomSockets.clear();
  }

  // --- state ----------------------------------------------------------------

  // Which rooms this screen is watching.
  //
  // Per DEVICE, not per venue: two operators covering from different places
  // want different rooms up, and the server has no business holding one
  // person's view preference. localStorage is exactly the "lightweight
  // per-viewer convenience" case - and it can throw or come back empty (private
  // window, cleared data), so every read and write is guarded and the page
  // works with no stored value at all.
  const SELECTION_KEY = "screengod.command.rooms";

  function loadSelection() {
    try {
      const raw = window.localStorage.getItem(SELECTION_KEY);
      if (!raw) return null;
      const ids = JSON.parse(raw);
      return Array.isArray(ids) ? new Set(ids) : null;
    } catch {
      return null;
    }
  }

  function saveSelection(selected) {
    try {
      window.localStorage.setItem(SELECTION_KEY, JSON.stringify([...selected]));
    } catch {
      /* a screen that cannot remember still works for this session */
    }
  }

  // Which cameras are lifted to the main stream. Keyed "<roomId>/<cameraId>",
  // because this page is several rooms at once and a camera id is only unique
  // inside its own room - and under its own storage key, separate from the
  // console's: a wall of four rooms and a single-room console do not want the
  // same answer about what is worth the bandwidth.
  const quality = createQualityStore("screengod.command.quality");

  // Which camera is the big one in each room's panel. Remembered per device and
  // keyed by room, for the same reasons as the selection above: a view
  // preference, not venue state, and a screen that cannot store it still works
  // (the first camera is the default). Survives buildGrid re-runs, which would
  // otherwise put every room back to its first camera on each Refresh or
  // picker change.
  const MAIN_CAMERA_KEY = "screengod.command.mainCamera";

  function loadMainCameras() {
    try {
      const raw = window.localStorage.getItem(MAIN_CAMERA_KEY);
      const stored = raw ? JSON.parse(raw) : null;
      return new Map(
        stored && typeof stored === "object" && !Array.isArray(stored) ? Object.entries(stored) : []
      );
    } catch {
      return new Map();
    }
  }

  const mainCameras = loadMainCameras();

  function rememberMainCamera(roomId, cameraId) {
    mainCameras.set(roomId, cameraId);
    try {
      window.localStorage.setItem(MAIN_CAMERA_KEY, JSON.stringify(Object.fromEntries(mainCameras)));
    } catch {
      /* remembered for this session only */
    }
  }

  const state = {
    rooms: [],          // latest list-rooms payload
    panels: new Map(),  // roomId -> { root, timer, stateEl, streams }
    focusRoomId: null,
    stripPanels: new Map(),
    selected: loadSelection(),   // null until the first list-rooms decides
    cameraCounts: new Map(),     // roomId -> how many cameras it has
    // roomId -> the hint section chosen in that room's dropdown. Kept here, not
    // on the panel, because a panel is rebuilt on Refresh and when a room is
    // opened and closed; the operator's place should survive that.
    hintChoice: new Map(),
  };

  // The rooms actually drawn, in the server's order so the columns do not
  // reshuffle when a room's clock changes.
  function visibleRooms() {
    if (!state.selected) return state.rooms;
    return state.rooms.filter((room) => state.selected.has(room.id));
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // --- cameras --------------------------------------------------------------

  // One tile. Returns a handle so the caller can stop the stream when the tile
  // goes away - a page that swaps views without doing this leaks a WebRTC
  // reader per swap, which is the failure the introspection hooks in
  // cameraStream.js exist to catch.
  //
  // No click handler of its own: in the grid the small tiles get theirs from
  // arrangeCameras, and in the focus strip the whole room block switches rooms,
  // so a tile that also handled clicks would act twice for one click.
  function makeCameraTile(roomId, camera, streamInfo, { showQuality = false } = {}) {
    const root = el("div", "cc-cam");
    // Same per-camera rotation as the room's camera tiles (cameras.js): CSS
    // turns the video and frozen canvas off this one attribute.
    root.dataset.rotation = String([90, 180, 270].includes(Number(camera.rotation)) ? Number(camera.rotation) : 0);
    const video = document.createElement("video");
    video.autoplay = true;
    video.muted = true;          // a wall of rooms must not all talk at once
    video.playsInline = true;
    root.append(video);

    root.append(el("span", "cc-cam-label", camera.name || camera.id));
    const stateEl = el("span", "cc-cam-state connecting", STATE_LABELS.connecting);
    root.append(stateEl);

    const frozen = attachFrozenFrame(root, video);

    const key = `${roomId}/${camera.id}`;
    let current = quality.get(key, streamInfo);
    let stream = null;

    // Takes the stream as an argument rather than reading the `stream`
    // variable, because switching quality replaces it: a callback that closed
    // over the variable would paint the tile from whichever stream happens to
    // be there now, not the one that reported.
    function paint(self) {
      // The GM-facing view, so a blip of a few seconds paints as live - see
      // QUIET_DROP_MS in cameraStream.js.
      const view = tileView(self);
      stateEl.className = `cc-cam-state ${view.state}`;
      stateEl.textContent = STATE_LABELS[view.state] || view.state;
      // Hold the last picture across a drop, and only across a drop. The
      // B-frame closures these cameras produce make this the difference
      // between a usable wall and one that blinks to black every couple of
      // minutes - but a stale frame under a "disabled" label would be
      // actively misleading, so those are cleared instead. Same three-way
      // choice as the console's wall; see cameras.js.
      applyFrozen(frozen, view.frozen);
    }

    // A Home Assistant camera has no MediaMTX path, so no WHEP URL to open:
    // its picture comes from an offer/answer handshake instead. Passing the
    // kind through is what picks the right reader - without it every tile got
    // the WHEP one, and a Home Assistant camera sat on a null URL forever.
    //
    // The handshake is scoped to THIS tile's room: cameraStream.js otherwise
    // reaches for window.cameraAPI, which this page deliberately does not
    // have (see the transport note at the top - one socket, several rooms).
    const webrtcSignal = {
      offer: (cameraId, offerSdp) => invoke("camera-webrtc-offer", roomId, cameraId, offerSdp),
      close: (sessionId) => invoke("camera-webrtc-close", roomId, sessionId),
      // Same reason: the disconnect log would otherwise fall back to
      // window.cameraAPI, which is not here, and only reach console.warn.
      logDisconnect: (record) => invoke("log-camera-disconnect", roomId, record),
    };

    function openStream() {
      stream = new CameraStream({
        url: resolveWhepUrl(whepUrlFor(streamInfo, current), streamInfo),
        auth: streamInfo.streamAuth,
        video,
        label: `${key}:${current}`,
        onState: (_state, self) => paint(self),
        id: camera.id,
        streamKind: streamInfo && streamInfo.streamKind,
        signal: webrtcSignal,
        roomId,
      });
      stream.start();
    }

    // The button reports what this tile is showing NOW, and its tooltip says
    // what a click would do. A camera with no main stream configured has
    // nothing to switch to and is visibly disabled with the reason on it.
    let qualityBtn = null;
    function paintQuality() {
      if (!qualityBtn) return;
      const hasMain = !!(streamInfo && streamInfo.mainWhepUrl);
      // A Home Assistant camera sends one picture and has no second path to
      // switch to, so the button is disabled for a reason of its own rather
      // than the MediaMTX one, which would send an operator looking for a
      // main stream setting that does not exist for this kind of camera.
      const homeAssistant = !!(streamInfo && streamInfo.source === "homeassistant");
      const main = current === QUALITY_MAIN;
      qualityBtn.textContent = main ? "HD" : "SD";
      qualityBtn.classList.toggle("is-main", main);
      qualityBtn.disabled = FORCE_MAIN_STREAM || !hasMain || !camera.enabled;
      qualityBtn.title = !camera.enabled
        ? "This camera is disabled"
        : homeAssistant
          ? "Home Assistant sends this camera at one quality"
          : !hasMain
            ? "No main stream is configured for this camera"
            : FORCE_MAIN_STREAM
              ? "Every camera streams its main stream"
              : main
                ? "Showing the main stream - click for the substream"
                : "Showing the substream - click for the full-resolution main stream";
    }

    // Switching means a different MediaMTX path, so a different reader:
    // CameraStream.close() is terminal by design, so the tile gets a new one
    // rather than having its URL swapped underneath it. See cameras.js.
    function setQuality(next) {
      const wanted =
        next === QUALITY_MAIN && streamInfo && streamInfo.mainWhepUrl
          ? QUALITY_MAIN
          : QUALITY_SUB;
      if (wanted === current) return;

      current = quality.set(key, wanted);
      paintQuality();
      // Nothing is streaming, so there is nothing to restart - the stored
      // choice is enough, and applies the moment this camera comes back.
      if (!stream) return;

      // The held frame belongs to the OLD stream: a dimmed "frozen 3s ago"
      // badge over a switch the operator just asked for reads as a fault.
      frozen.clear();
      stream.close();
      openStream();
    }

    // A tile built with nothing playable asks for its stream info again on
    // its own, backing off, and opens the stream the moment the answer is
    // playable - the same fix as the console's wall (retryStuckTiles in
    // cameras.js). Without it a Home Assistant camera that HA did not answer
    // for at build time sat on "Error" until the page was reloaded.
    let destroyed = false;
    let retryTimer = null;
    let retryAttempt = 0;

    function showError() {
      stateEl.className = "cc-cam-state error";
      stateEl.textContent = STATE_LABELS.error;
      // For a Home Assistant camera, what HA said - or that it never answered.
      stateEl.title = (streamInfo && streamInfo.lastError) || "";
    }

    function scheduleInfoRetry() {
      retryTimer = window.setTimeout(retryStreamInfo, streamInfoRetryDelay(retryAttempt));
    }

    async function retryStreamInfo() {
      retryTimer = null;
      let info = null;
      try {
        info = await invoke("get-camera-stream-info", roomId, camera.id);
      } catch {
        info = null;
      }
      if (destroyed) return;
      if (info) streamInfo = info;
      if (!hasPlayableStream(streamInfo)) {
        retryAttempt += 1;
        showError();
        scheduleInfoRetry();
        return;
      }
      stateEl.title = "";
      current = quality.get(key, streamInfo);
      paintQuality();
      openStream();
      // A new stream is already "connecting", so it reports no change of state
      // to repaint from - and the tile is still showing "Error".
      paint(stream);
    }

    if (!camera.enabled) {
      stateEl.className = "cc-cam-state disabled";
      stateEl.textContent = STATE_LABELS.disabled;
    } else if (hasPlayableStream(streamInfo)) {
      openStream();
    } else {
      showError();
      scheduleInfoRetry();
    }

    // Only the grid gets the button. The focus strip draws these same tiles at
    // thumbnail size, where main-stream detail is invisible anyway and the
    // block exists to be clicked as a whole to switch rooms - a second click
    // target inside it would be a hazard rather than a feature.
    if (showQuality) {
      qualityBtn = el("button", "cc-cam-quality");
      qualityBtn.type = "button";
      qualityBtn.addEventListener("click", (event) => {
        // The tile owns clicks too - a small tile becomes the big one, a strip
        // tile switches rooms - and lifting a camera to HD should do neither.
        event.stopPropagation();
        setQuality(current === QUALITY_MAIN ? QUALITY_SUB : QUALITY_MAIN);
      });
      root.append(qualityBtn);
      paintQuality();
    }

    return {
      root,
      cameraId: camera.id,
      name: camera.name || camera.id,
      destroy() {
        destroyed = true;
        if (retryTimer !== null) window.clearTimeout(retryTimer);
        if (stream) stream.close();
        frozen.destroy();
      },
    };
  }

  function emptySlot() {
    return { root: el("div", "cc-cam is-empty"), cameraId: null, name: "", destroy() {} };
  }

  // Builds a room's tiles, padded to CAMERA_SLOTS. `slots` is how many to draw;
  // the strip in focus mode uses the same builder with a smaller number.
  async function buildCameraTiles(roomId, container, slots, options) {
    const tiles = [];
    let cameras = [];
    try {
      cameras = (await invoke("get-cameras", roomId)) || [];
    } catch {
      cameras = [];
    }

    const wanted = cameras.slice(0, slots);
    const infos = await Promise.all(
      wanted.map((camera) =>
        invoke("get-camera-stream-info", roomId, camera.id).catch(() => null)
      )
    );

    wanted.forEach((camera, index) => {
      const tile = makeCameraTile(roomId, camera, infos[index], options);
      tiles.push(tile);
      container.append(tile.root);
    });

    for (let i = wanted.length; i < slots; i += 1) {
      const slot = emptySlot();
      tiles.push(slot);
      container.append(slot.root);
    }
    return tiles;
  }

  // One big camera with the rest beside it. Clicking a small one swaps the two.
  //
  // The swap changes CLASSES and CSS `order` only - the tiles are never moved
  // in the DOM and never rebuilt. Both would cost a reconnect: CameraStream
  // readers are bound to their <video>, and a <video> that is removed from the
  // document is paused by the browser, so re-parenting it would freeze the
  // picture until something restarted it. The stream a tile is showing (SD or
  // HD) is deliberately NOT tied to its size either: switching on a swap would
  // reconnect the very streams this avoids, so quality stays the operator's own
  // per-camera choice (the SD/HD button, which every tile keeps).
  //
  // `order[0]` is the big one. The layout itself is in command.css.
  function arrangeCameras(roomId, tiles) {
    const real = tiles.filter((tile) => tile.cameraId);
    const empty = tiles.filter((tile) => !tile.cameraId);
    const wanted = mainCameras.get(roomId);
    const main = real.find((tile) => tile.cameraId === wanted) || real[0] || empty[0];
    if (!main) return;

    const order = [main, ...real.filter((tile) => tile !== main), ...empty.filter((tile) => tile !== main)];

    function apply() {
      order.forEach((tile, index) => {
        const small = index > 0;
        tile.root.classList.toggle("is-main", !small);
        tile.root.classList.toggle("is-small", small);
        tile.root.style.order = String(index);
        // A small camera is a button; the big one is not - it does nothing.
        if (small && tile.cameraId) {
          tile.root.tabIndex = 0;
          tile.root.setAttribute("role", "button");
          tile.root.title = `Make ${tile.name} the main camera`;
        } else {
          tile.root.removeAttribute("tabindex");
          tile.root.removeAttribute("role");
          tile.root.removeAttribute("title");
        }
      });
    }

    function promote(tile) {
      const index = order.indexOf(tile);
      if (index < 1 || !tile.cameraId) return;
      // The old main takes the clicked tile's place in the small stack, so the
      // thing that moved is the thing that was clicked.
      [order[0], order[index]] = [order[index], order[0]];
      rememberMainCamera(roomId, tile.cameraId);
      apply();
    }

    for (const tile of tiles) {
      tile.root.addEventListener("click", (event) => {
        if (order[0] === tile) return; // already the big one
        event.stopPropagation();
        promote(tile);
      });
      tile.root.addEventListener("keydown", (event) => {
        if (order[0] === tile || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        event.stopPropagation();
        promote(tile);
      });
    }
    apply();
  }

  // --- the room's guest display --------------------------------------------

  function buildDisplay(roomId) {
    const wrap = el("div", "cc-display");
    // A click inside an iframe does not reach this document, so the display
    // would be the one dead patch on an otherwise clickable block. A
    // transparent catcher over it puts the click back where the operator
    // expects it. Safe to swallow: the preview is a mirror, not a control.
    wrap.append(el("div", "cc-display-catch"));
    const iframe = document.createElement("iframe");
    iframe.title = "Guest display";
    iframe.scrolling = "no";
    // `preview=1`: receives everything a display does, plays no audio, and is
    // not counted as a real display on the admin page.
    iframe.src = `${location.origin}/secondWindow.html?preview=1&room=${encodeURIComponent(roomId)}`;
    iframe.width = DISPLAY_W;
    iframe.height = DISPLAY_H;
    wrap.append(iframe);

    function fit() {
      const scale = Math.min(wrap.clientWidth / DISPLAY_W, wrap.clientHeight / DISPLAY_H);
      iframe.style.transform = `scale(${scale})`;
    }
    // The box is sized by the grid, so it changes with the window rather than
    // only on load.
    new ResizeObserver(fit).observe(wrap);
    fit();
    return wrap;
  }

  // --- hints from here ------------------------------------------------------
  //
  // The room's clue board, in the console's own sections, so a hint can be given
  // without leaving the overview. The data is the console's: get-clues, a
  // room-scoped read the server honours with an explicit `room` (it is not in
  // ROOM_LOCKED_CHANNELS). The SENDING is not a read, so it goes down the
  // room's own control socket as the console's clue-state - the same message
  // shape, no new channel.

  // Same URL the console builds for an image clue (webShim.js mediaUrl); this
  // page does not load webShim, so the rule is repeated here. Each path segment
  // is encoded separately so "clue #3.png" survives.
  function mediaUrlFor(base, relativePath) {
    if (!relativePath) return "";
    const encoded = String(relativePath)
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean)
      .map(encodeURIComponent)
      .join("/");
    return `${base}/${encoded}`;
  }

  // A text hint goes out in the room's active language when the translation
  // covers it - the console does exactly this in sendCurrentClue, and a hint
  // that arrived in the wrong language from here would be worse than none.
  // `controlClue` stays the original either way. Images are not translated.
  function substituteTranslation(clue, translated) {
    if (!clue || clue.type !== "text" || !Array.isArray(translated)) return clue;
    for (const container of translated) {
      const match = container && container.clues && container.clues.find((c) => c.uniqueID === clue.uniqueID);
      if (match) return match;
    }
    return clue;
  }

  // What the console sends when a clue box is clicked (clueBoxClicked ->
  // sendCurrentClue): clicking the clue that is already up takes it down, and
  // anything else shows it and appends its id to shownClueIds. Ids are strings
  // there (they come from the DOM), so they are here.
  function sendHint(roomId, panel, clue, containerName) {
    const socket = roomSockets.get(roomId);
    if (!socket) return;

    const id = String(clue.uniqueID);
    const clearing = panel.clickedClueId === id;
    const shownClueIds = [...panel.shownClueIds];
    if (!clearing && !shownClueIds.includes(id)) shownClueIds.push(id);

    const sentClue = clearing ? null : substituteTranslation(clue, panel.translated);
    const sent = socket.send("clue-state", {
      clue: sentClue,
      controlClue: clearing ? null : clue,
      clickedClueId: clearing ? null : id,
      shownClueIds,
    });

    // The console reports every hint that reaches the players (hint-sent,
    // recorded by the session for the leaderboard and exports), and a clear is
    // not a hint. Skipping this would give the room a hint the analytics never
    // saw. Fire-and-forget and after the send, as there.
    if (sent && !clearing && window.hintDetails) {
      try {
        const payload = window.hintDetails.describeSend({ clue, sentClue, containerName });
        if (payload) socket.send("hint-sent", payload);
      } catch (error) {
        console.error("[command] Could not record the hint that was sent:", error);
      }
    }
  }

  function sendCustomHint(roomId, text) {
    const socket = roomSockets.get(roomId);
    const panel = state.panels.get(roomId);
    if (!socket || !panel) return false;
    const clue = { type: "text", text };
    const sent = socket.send("clue-state", {
      clue,
      controlClue: clue,
      clickedClueId: null,
      shownClueIds: [...panel.shownClueIds],
    });
    // Recorded like any hint, as a custom one (hintDetails: no preset id).
    if (sent && window.hintDetails) {
      try {
        const payload = window.hintDetails.describeSend({ clue, sentClue: clue, containerName: null });
        if (payload) socket.send("hint-sent", payload);
      } catch (error) {
        console.error("[command] Could not record the hint that was sent:", error);
      }
    }
    return Boolean(sent);
  }

  function buildHintsShell() {
    const root = el("div", "cc-hints");
    root.append(el("div", "cc-hints-title", "Hints"));
    // The select and the clue buttons are separate children so a section
    // change only swaps the buttons and never rebuilds the select under the
    // operator's cursor.
    const pick = el("div", "cc-hints-pick");
    const body = el("div", "cc-hints-body");
    body.append(el("div", "cc-hints-note", "Loading"));
    root.append(pick, body);
    return { root, pick, body };
  }

  function clueLabelText(clue) {
    if (clue.type === "image") return String(clue.path || "Image").split(/[\\/]/).pop();
    return String(clue.text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  }

  function makeClueButton(roomId, panel, clue, containerName) {
    const button = el("button", "cc-hint-clue");
    button.type = "button";
    if (clue.type === "image" && clue.fullPath) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = clueLabelText(clue);
      img.src = clue.fullPath;
      button.append(img);
    } else {
      button.append(el("span", "cc-hint-clue-text", clueLabelText(clue)));
    }
    button.title = clueLabelText(clue);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      sendHint(roomId, panel, clue, containerName);
    });
    return button;
  }

  // Marks follow the room's clue-state rather than being set on click, so a
  // hint given from the console (or another operator) shows up here too.
  function paintHintMarks(panel) {
    if (!panel.clueButtons) return;
    const shown = new Set(panel.shownClueIds);
    for (const [id, button] of panel.clueButtons) {
      button.classList.toggle("is-shown", shown.has(id));
      button.classList.toggle("is-current", id === panel.clickedClueId);
    }
    // Every section's count is repainted, not just the one on show, so a hint
    // given from the console updates the menu too.
    for (const section of panel.hintSections) {
      const used = section.ids.filter((id) => shown.has(id)).length;
      section.count = `${used}/${section.ids.length}`;
      section.countEl.textContent = section.count;
      section.countEl.classList.toggle("is-used", used > 0);
    }
    if (panel.hintPicker) panel.hintPicker.paint();
  }

  // Only the chosen section's buttons exist. A room can hold hundreds of clues
  // and image hints each fetch a picture, so nothing is built until asked for.
  // `index` is a section index or null for "none". Not a string: Number("")
  // is 0, which is how choosing "Choose a section" used to show the first one.
  function showHintSection(roomId, panel, index) {
    const body = panel.hints.body;
    body.textContent = "";
    panel.clueButtons = new Map();
    state.hintChoice.set(roomId, index);
    if (panel.hintPicker) panel.hintPicker.paint();

    const section = index === null ? null : panel.hintSections[index];
    if (!section) return;
    for (const clue of section.clues) {
      const button = makeClueButton(roomId, panel, clue, section.name);
      panel.clueButtons.set(String(clue.uniqueID), button);
      body.append(button);
    }
    paintHintMarks(panel);
  }

  function renderHints(roomId, panel, sections, dataFolder) {
    const { pick, body } = panel.hints;
    if (panel.hintPicker) panel.hintPicker.close();
    pick.textContent = "";
    body.textContent = "";
    panel.clueButtons = new Map();
    panel.hintSections = [];

    if (!sections.length) {
      body.append(el("div", "cc-hints-note", "This room has no hints"));
      return;
    }

    sections.forEach((container) => {
      const clues = ((container && container.clues) || [])
        .filter((clue) => clue && clue.uniqueID !== undefined && clue.uniqueID !== null)
        // The console gives an image clue its URL at load; the room's data
        // folder is what that URL is made from.
        .map((clue) => (clue.type === "image" ? { ...clue, fullPath: mediaUrlFor(dataFolder, clue.path) } : clue));
      panel.hintSections.push({
        name: (container && container.name) || "Hints",
        clues,
        ids: clues.map((clue) => String(clue.uniqueID)),
        count: "",
        countEl: el("span", "cc-hint-count"),
      });
    });

    panel.hintPicker = buildHintPicker(roomId, panel);
    pick.append(panel.hintPicker.root);
    paintHintMarks(panel);

    // Starts on nothing, so a room opens with no hints on screen and nothing
    // can be sent by a stray tap before the operator has chosen where to look.
    const remembered = state.hintChoice.get(roomId);
    if (Number.isInteger(remembered) && panel.hintSections[remembered]) {
      showHintSection(roomId, panel, remembered);
    }
  }

  // A drawn dropdown, not a <select>: the list a native select opens is drawn
  // by the operating system and ignores the page's styles, and it cannot show
  // the used/total count as a badge. The menu is position: fixed because the
  // hints box scrolls, and anything absolutely positioned inside it would be
  // clipped by its edges.
  function buildHintPicker(roomId, panel) {
    const root = el("div", "cc-hint-picker");
    const trigger = el("button", "cc-hint-trigger");
    trigger.type = "button";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const triggerLabel = el("span", "cc-hint-trigger-label");
    const triggerCount = el("span", "cc-hint-count");
    const chevron = el("span", "cc-hint-chevron");
    chevron.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
    trigger.append(triggerLabel, triggerCount, chevron);
    root.append(trigger);

    const menu = el("div", "cc-hint-menu");
    menu.setAttribute("role", "listbox");
    menu.hidden = true;

    const items = [];
    const addItem = (index, label, countEl) => {
      const item = el("button", "cc-hint-item");
      item.type = "button";
      item.setAttribute("role", "option");
      item.append(el("span", "cc-hint-item-label", label));
      if (countEl) item.append(countEl);
      item.addEventListener("click", () => {
        close();
        showHintSection(roomId, panel, index);
        trigger.focus();
      });
      items.push({ index, item });
      menu.append(item);
    };
    addItem(null, "None");
    panel.hintSections.forEach((section, index) => addItem(index, section.name, section.countEl));

    function place() {
      const box = trigger.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - 8;
      const above = box.top - 8;
      // Open upwards when the panel's bottom edge leaves no room below.
      const up = below < 200 && above > below;
      menu.style.left = `${box.left}px`;
      menu.style.width = `${box.width}px`;
      menu.style.maxHeight = `${Math.max(120, Math.min(320, up ? above : below))}px`;
      menu.style.top = up ? "" : `${box.bottom + 4}px`;
      menu.style.bottom = up ? `${window.innerHeight - box.top + 4}px` : "";
    }
    function onOutside(event) {
      if (!root.contains(event.target) && !menu.contains(event.target)) close();
    }
    function onKey(event) {
      if (event.key === "Escape") {
        close();
        trigger.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const buttons = items.map((entry) => entry.item);
      const at = buttons.indexOf(document.activeElement);
      const next = event.key === "ArrowDown" ? Math.min(buttons.length - 1, at + 1) : Math.max(0, at - 1);
      buttons[next].focus();
    }
    function open() {
      document.body.append(menu);
      menu.hidden = false;
      place();
      trigger.setAttribute("aria-expanded", "true");
      root.classList.add("is-open");
      document.addEventListener("pointerdown", onOutside, true);
      document.addEventListener("keydown", onKey, true);
      // Scrolling the panel would leave a fixed menu floating away from it.
      window.addEventListener("scroll", close, true);
      window.addEventListener("resize", close);
      const chosen = items.find((entry) => entry.index === state.hintChoice.get(roomId));
      (chosen || items[0]).item.focus();
    }
    function close() {
      if (menu.hidden) return;
      menu.hidden = true;
      menu.remove();
      trigger.setAttribute("aria-expanded", "false");
      root.classList.remove("is-open");
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    }
    trigger.addEventListener("click", () => (menu.hidden ? open() : close()));

    function paint() {
      const index = state.hintChoice.get(roomId);
      const section = Number.isInteger(index) ? panel.hintSections[index] : null;
      triggerLabel.textContent = section ? section.name : "Choose a section";
      trigger.classList.toggle("is-empty", !section);
      triggerCount.hidden = !section;
      if (section) {
        triggerCount.textContent = section.count;
        triggerCount.classList.toggle("is-used", section.countEl.classList.contains("is-used"));
      }
      for (const entry of items) {
        const selected = entry.index === (section ? index : null);
        entry.item.classList.toggle("is-selected", selected);
        entry.item.setAttribute("aria-selected", String(selected));
      }
    }

    return { root, paint, close };
  }

  async function loadHints(roomId, panel) {
    let sections = [];
    let dataFolder = `/media/${encodeURIComponent(roomId)}`;
    try {
      sections = (await invoke("get-clues", roomId)) || [];
      dataFolder = (await invoke("get-data-folder-path", roomId)) || dataFolder;
    } catch {
      // Offline is already announced by the banner; say what is missing here.
      if (state.panels.get(roomId) === panel) {
        panel.hints.body.textContent = "";
        panel.hints.body.append(el("div", "cc-hints-note", "Hints are not available"));
      }
      return;
    }
    // The grid may have been rebuilt or left while this was in flight.
    if (state.panels.get(roomId) !== panel) return;
    renderHints(roomId, panel, Array.isArray(sections) ? sections : [], dataFolder);
  }

  // --- command centre -------------------------------------------------------

  // A room is "in play" while its intro is running, even though the clock has
  // not started - so the greyed-out idle treatment would be wrong there.
  function timerClass(timer, base, inPlay) {
    if (!timer) return base;
    if (timer.isRed) return `${base} is-red`;
    return timer.isRunning || inPlay ? base : `${base} is-idle`;
  }

  function applyTimer(node, timer, base, inPlay) {
    node.className = timerClass(timer, base, inPlay);
    node.textContent = timer ? timer.timeString : "--:--";
  }

  // Three states, not two. "idle" and "running" left nowhere to put the minute
  // or two a team spends watching their intro, which is when an operator most
  // wants to know something is happening.
  function roomActivity(room) {
    if (room.timer && room.timer.isRunning) return { label: "running", inPlay: true };
    if (room.introPlaying) return { label: "intro", inPlay: true };
    if (room.videoPlaying) return { label: "video", inPlay: false };
    return { label: "idle", inPlay: false };
  }

  // --- which rooms are shown ------------------------------------------------

  // Learn how many cameras each room has, once. Used to pick a sensible default
  // and to tell an operator what they are turning on.
  async function loadCameraCounts() {
    await Promise.all(
      state.rooms.map(async (room) => {
        if (state.cameraCounts.has(room.id)) return;
        try {
          const cameras = (await invoke("get-cameras", room.id)) || [];
          state.cameraCounts.set(room.id, cameras.length);
        } catch {
          state.cameraCounts.set(room.id, 0);
        }
      })
    );
  }

  // First visit: show the rooms that have cameras. A room with none - the
  // leftover "default" from the pre-multi-room migration, say - is not a room
  // anyone is watching, and starting with it selected would mean every operator
  // begins by turning something off.
  function defaultSelection() {
    const withCameras = state.rooms.filter((room) => (state.cameraCounts.get(room.id) || 0) > 0);
    const chosen = withCameras.length ? withCameras : state.rooms;
    return new Set(chosen.map((room) => room.id));
  }

  function renderPicker() {
    const panel = document.getElementById("picker-panel");
    panel.textContent = "";

    for (const room of state.rooms) {
      const row = el("label", "cc-picker-row");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = state.selected.has(room.id);
      box.addEventListener("change", async () => {
        if (box.checked) state.selected.add(room.id);
        else state.selected.delete(room.id);
        saveSelection(state.selected);
        renderPicker();
        // Rebuilding tears down the readers for rooms just switched off, which
        // is the point: an unwatched room should cost nothing.
        if (state.focusRoomId) await openRoom(state.focusRoomId);
        else await buildGrid();
      });

      const count = state.cameraCounts.get(room.id);
      row.append(box, el("span", "cc-picker-name", room.name));
      row.append(
        el(
          "span",
          "cc-picker-meta",
          count === undefined ? "" : `${count} camera${count === 1 ? "" : "s"}`
        )
      );
      panel.append(row);
    }

    const actions = el("div", "cc-picker-actions");
    const all = el("button", null, "All");
    all.type = "button";
    all.onclick = async () => {
      state.selected = new Set(state.rooms.map((room) => room.id));
      saveSelection(state.selected);
      renderPicker();
      state.focusRoomId ? await openRoom(state.focusRoomId) : await buildGrid();
    };
    const running = el("button", null, "In play only");
    running.type = "button";
    running.onclick = async () => {
      // "In play", not "clock ticking". A room watching its intro has a team in
      // it and is about to need watching - dropping it off the screen for the
      // minute the video lasts is the opposite of useful, and it would
      // reappear on its own moments later.
      const live = state.rooms.filter((room) => roomActivity(room).inPlay);
      // Turning everything off would leave a blank screen and no way to read
      // why, so an empty result is left alone.
      if (!live.length) return;
      state.selected = new Set(live.map((room) => room.id));
      saveSelection(state.selected);
      renderPicker();
      state.focusRoomId ? await openRoom(state.focusRoomId) : await buildGrid();
    };
    actions.append(all, running);
    panel.append(actions);
  }

  function togglePicker(open) {
    const panel = document.getElementById("picker-panel");
    const toggle = document.getElementById("picker-toggle");
    const show = open === undefined ? panel.hidden : open;
    panel.hidden = !show;
    toggle.setAttribute("aria-expanded", String(show));
  }

  // --- per-room game controls ----------------------------------------------

  // Start and Stop are not messages. In the console they run client-side logic
  // (clues.js startGame/stopGame: wait for a guest display, send game-started,
  // open the Start Game dialog / Finish dialog, write history), so there is no
  // channel to send from here and re-implementing it would be a second console.
  // They open the room's real console and press ITS button once it has loaded,
  // which puts the real dialog in front of the operator.
  function pressInConsole(roomId, selector) {
    openRoom(roomId);
    const frame = document.getElementById("focus-frame");
    const press = () => {
      let doc = null;
      try {
        doc = frame.contentDocument;
      } catch {
        return;
      }
      const button = doc && doc.querySelector(selector);
      if (button) button.click();
    };
    // The console wires its buttons in scripts that finish after load.
    frame.addEventListener("load", () => setTimeout(press, 600), { once: true });
  }

  // Everything else is the console's own message, sent over the room's socket.
  // The server pins timer-command and to-second-window to the connection's own
  // room, which these per-room sockets are, so nothing is refused.
  // Line icons rather than emoji: emoji render as colour pictures at a size
  // the button does not control, which is what made the first row look like a
  // toolbar of stickers. These take the button's text colour.
  const ICONS = {
    play: '<path d="M7 5l12 7-12 7z" fill="currentColor" stroke="none"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
    minus: '<path d="M6 12h12"/>',
    plus: '<path d="M12 6v12M6 12h12"/>',
    ping: '<path d="M4 10v4h3l5 4V6L7 10z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
    send: '<path d="M4 12l16-8-6 16-2.5-6.5z"/>',
  };
  function icon(name) {
    const span = el("span", "cc-ctl-icon");
    span.innerHTML =
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ` +
      `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
    return span;
  }

  function buildRoomControls(room) {
    const bar = el("div", "cc-controls");
    const make = (parent, iconName, label, title, onClick, extra) => {
      const button = el("button", `cc-ctl${extra ? ` ${extra}` : ""}`);
      button.type = "button";
      button.title = title;
      button.append(icon(iconName));
      if (label) button.append(el("span", "cc-ctl-label", label));
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        onClick();
      });
      parent.append(button);
      return button;
    };
    const send = (channel, data) => {
      const socket = roomSockets.get(room.id);
      if (socket) socket.send(channel, data);
    };
    const timerCommand = (action, extra) => send("timer-command", { action, ...(extra || {}) });

    // The game, then ping and the clock, then a typed hint - the order they
    // are reached for during a shift.
    const game = el("div", "cc-ctl-row");
    const clock = el("div", "cc-ctl-row");
    const minutes = el("div", "cc-ctl-joined");
    const custom = el("form", "cc-ctl-row cc-custom-hint");
    bar.append(game, clock, custom);

    const start = make(game, "play", "Start", "Open the room and start the game", () =>
      pressInConsole(room.id, "#btns-start-stop-id .btn-start"), "is-start"
    );
    const stop = make(game, "stop", "Stop", "End game", () => {
      if (window.confirm(`Stop the game in ${room.name}?`)) {
        pressInConsole(room.id, "#btns-start-stop-id .btn-stop");
      }
    }, "is-stop");

    const subtract = make(minutes, "minus", "1", "Take a minute off", () =>
      timerCommand("subtract", { seconds: 60 })
    );
    const add = make(minutes, "plus", "1", "Add a minute", () => timerCommand("add", { seconds: 60 }));

    // control_section/media.js: the console's ping sends audio-control via
    // sendToSecondWindow, which webShim wraps as to-second-window.
    const ping = make(clock, "ping", "Ping", "Play the ping sound in the room", () =>
      send("to-second-window", { channel: "audio-control", data: { track: "sound", action: "play", value: undefined } })
    );
    // Ping first, the minutes after it.
    clock.append(minutes);

    // A typed hint, as the console's custom-clue box sends it (clues.js
    // "send-hint"): a bare text clue, no preset id, the shown list untouched -
    // a custom hint is not one of the board's hints, so it marks none of them.
    const input = document.createElement("input");
    input.className = "cc-custom-input";
    input.type = "text";
    input.placeholder = "Type a hint";
    input.setAttribute("aria-label", `Custom hint for ${room.name}`);
    const sendBtn = el("button", "cc-ctl cc-custom-send");
    sendBtn.type = "submit";
    sendBtn.title = "Send this hint to the room's screen";
    sendBtn.append(icon("send"));
    sendBtn.disabled = true;
    custom.append(input, sendBtn);
    input.addEventListener("input", () => {
      sendBtn.disabled = !input.value.trim();
    });
    custom.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      if (sendCustomHint(room.id, text)) {
        input.value = "";
        sendBtn.disabled = true;
      }
    });

    return { bar, ping, start, stop, add, subtract };
  }

  async function buildGrid() {
    const grid = document.getElementById("grid");
    destroyPanels();
    grid.textContent = "";

    const rooms = visibleRooms();
    if (!rooms.length) {
      grid.append(
        el("div", "cc-empty", "No rooms selected. Choose some under \u201cRooms shown\u201d.")
      );
      return;
    }

    for (const room of rooms) {
      const root = el("div", "cc-room");

      const head = el("div", "cc-room-head");
      head.append(el("span", "cc-room-name", room.name));
      const timer = el("span", "cc-room-timer");
      head.append(timer);
      const stateEl = el("span", "cc-room-state");
      head.append(stateEl);
      // Opening the room is this button and nothing else. The panel is full of
      // things to click - cameras to swap, hints to send - and a stray click
      // anywhere on it used to swap the overview for the console mid-hint.
      const openBtn = el("button", "cc-room-open", "Open room");
      openBtn.type = "button";
      openBtn.title = `Open ${room.name}`;
      openBtn.addEventListener("click", () => openRoom(room.id));
      head.append(openBtn);
      root.append(head);

      const cams = el("div", "cc-cams");
      root.append(cams);

      // The guest display and the game controls share a row: what the team is
      // looking at sits right beside the buttons that change it.
      const controls = buildRoomControls(room);
      const stage = el("div", "cc-stage");
      stage.append(buildDisplay(room.id), controls.bar);
      root.append(stage);

      // Clearing a hint is the one thing an operator wants to do without
      // leaving the overview: the team has read it, and leaving it up covers
      // the screen for the rest of the game. Hidden until there is actually
      // something on screen to remove, so it is never a button that does
      // nothing.
      const hintBar = el("div", "cc-hint-bar");
      hintBar.hidden = true;
      const hintText = el("span", "cc-hint-text");
      const hintBtn = el("button", "cc-hint-remove", "Remove hint");
      hintBtn.type = "button";
      hintBtn.addEventListener("click", () => {
        const panel = state.panels.get(room.id);
        const socket = roomSockets.get(room.id);
        if (!socket) return;

        // Exactly what the console's Remove Hint sends: the clue and the
        // selection cleared, but shownClueIds kept - which hints a team has
        // already had is part of the game, not part of what is on screen.
        socket.send("clue-state", {
          clue: null,
          controlClue: null,
          clickedClueId: null,
          shownClueIds: (panel && panel.shownClueIds) || [],
        });
      });
      hintBar.append(hintText, hintBtn);
      root.append(hintBar);

      const hints = buildHintsShell();
      root.append(hints.root);

      grid.append(root);

      const streams = await buildCameraTiles(room.id, cams, CAMERA_SLOTS, {
        showQuality: true,
      });
      arrangeCameras(room.id, streams);
      const panel = {
        root, timer, stateEl, streams, hintBar, hintText, hints, controls,
        shownClueIds: [],
        clickedClueId: null,
        translated: null,
        clueButtons: null,
        hintSections: [],
      };
      state.panels.set(room.id, panel);

      // The server sends clue-state to a control client on connect and after
      // every change, so this follows the room without polling.
      openRoomSocket(
        room.id,
        (clueState) => applyClueState(room.id, clueState),
        (translation) => {
          panel.translated = translation || null;
        }
      );
      loadHints(room.id, panel);
    }
    paintRooms();
  }

  // What is on the guest screen right now, in a few words. A hint can be a
  // paragraph or a picture, so this says enough to recognise it rather than
  // reproducing it - the display beside it already shows the thing itself.
  function describeClue(clue) {
    if (!clue) return "";
    if (clue.type === "image") return "Image hint on screen";
    const text = String(clue.text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (!text) return "Hint on screen";
    return text.length > 60 ? `${text.slice(0, 59)}\u2026` : text;
  }

  function applyClueState(roomId, clueState) {
    const panel = state.panels.get(roomId);
    if (!panel) return;

    panel.shownClueIds = Array.isArray(clueState && clueState.shownClueIds)
      ? [...clueState.shownClueIds]
      : [];

    panel.clickedClueId = clueState && clueState.clickedClueId ? String(clueState.clickedClueId) : null;
    paintHintMarks(panel);

    const clue = clueState && clueState.clue;
    panel.hintBar.hidden = !clue;
    panel.hintText.textContent = describeClue(clue);
  }

  function destroyPanels() {
    for (const panel of state.panels.values()) {
      for (const tile of panel.streams) tile.destroy();
      // An open hint menu lives on <body>, outside the panel being removed.
      if (panel.hintPicker) panel.hintPicker.close();
    }
    state.panels.clear();
    // These belong to the panels; a page that swapped views without closing
    // them would accumulate a control client per room per swap.
    closeRoomSockets();
  }

  function destroyStrip() {
    for (const panel of state.stripPanels.values()) {
      for (const tile of panel.streams) tile.destroy();
    }
    state.stripPanels.clear();
  }

  // Only the numbers change on a tick; the tiles and iframes are left alone.
  // Rebuilding them every second would restart every WebRTC reader on the page.
  function paintRooms() {
    // Counts every room, including hidden ones: "3 running" when you are
    // watching two is exactly the thing an operator needs to notice. A room in
    // its intro counts - it has a team in it.
    let running = 0;
    for (const room of state.rooms) {
      const activity = roomActivity(room);
      if (activity.inPlay) running += 1;

      const panel = state.panels.get(room.id);
      if (panel) {
        applyTimer(panel.timer, room.timer, "cc-room-timer", activity.inPlay);
        panel.stateEl.textContent = activity.label;
        panel.stateEl.className = `cc-room-state is-${activity.label}`;
        panel.root.classList.toggle("is-running", activity.inPlay);

        // A game is on while the clock runs or the intro plays, and also while
        // a paused clock still shows time off the full duration - minutes can
        // still be given or taken then. A reset clock (the full duration back)
        // is what turns these off.
        const c = panel.controls;
        const timer = room.timer;
        const inGame =
          activity.inPlay || Boolean(timer && timer.totalSeconds < (room.durationSeconds || Infinity));
        for (const button of [c.stop, c.add, c.subtract]) button.disabled = !inGame;
      }

      const strip = state.stripPanels.get(room.id);
      if (strip) applyTimer(strip.timer, room.timer, "cc-strip-timer", activity.inPlay);

      if (room.id === state.focusRoomId) {
        applyTimer(
          document.getElementById("focus-timer"),
          room.timer,
          "cc-focus-timer",
          activity.inPlay
        );
      }
    }

    const shown = visibleRooms().length;
    const total = state.rooms.length;
    document.getElementById("summary").textContent =
      shown === total
        ? `${total} room${total === 1 ? "" : "s"}, ${running} running`
        : `showing ${shown} of ${total} rooms, ${running} running`;
  }

  // --- focus ----------------------------------------------------------------

  async function openRoom(roomId) {
    const room = state.rooms.find((entry) => entry.id === roomId);
    if (!room) return;

    state.focusRoomId = roomId;

    // Stop the grid's readers before starting the console's. Leaving them
    // running would double every room's stream count for as long as the
    // operator stayed in one room - on a tailnet that is the difference
    // between watchable and not.
    destroyPanels();
    document.getElementById("grid").textContent = "";
    document.getElementById("grid").hidden = true;
    document.getElementById("focus").hidden = false;

    document.getElementById("focus-title").textContent = room.name;
    document.getElementById("focus-frame").src =
      `${location.origin}/index.html?room=${encodeURIComponent(roomId)}`;

    const strip = document.getElementById("focus-strip");
    strip.textContent = "";
    destroyStrip();

    // Only the rooms this screen is watching - the strip is peripheral vision
    // for the selection, not a back door to every room on the server.
    for (const other of visibleRooms()) {
      if (other.id === roomId) continue;

      const block = el("div", "cc-strip-room");
      const name = el("div", "cc-strip-name");
      name.append(el("span", null, other.name));
      const timer = el("span", "cc-strip-timer");
      name.append(timer);
      block.append(name);

      const cams = el("div", "cc-strip-cams");
      block.append(cams);

      block.title = `Switch to ${other.name}`;
      block.addEventListener("click", () => openRoom(other.id));
      strip.append(block);

      // Clicking a room in the strip switches focus to it, which is the
      // fastest path when two rooms need attention in turn.
      const streams = await buildCameraTiles(other.id, cams, CAMERA_SLOTS);
      state.stripPanels.set(other.id, { timer, streams });
    }
    paintRooms();
  }

  async function closeRoom() {
    state.focusRoomId = null;
    destroyStrip();
    document.getElementById("focus-strip").textContent = "";
    document.getElementById("focus-frame").src = "about:blank";
    document.getElementById("focus").hidden = true;
    document.getElementById("grid").hidden = false;
    await buildGrid();
  }

  // --- poll -----------------------------------------------------------------

  async function tick() {
    try {
      const result = await invoke("list-rooms", undefined);
      showOffline(false);

      const ids = result.rooms.map((room) => room.id).join(",");
      const known = state.rooms.map((room) => room.id).join(",");
      state.rooms = result.rooms;

      if (ids !== known) {
        await loadCameraCounts();

        if (!state.selected) {
          state.selected = defaultSelection();
          saveSelection(state.selected);
        } else {
          // Drop ids for rooms that no longer exist, so a deleted room cannot
          // keep a slot reserved forever.
          const live = new Set(state.rooms.map((room) => room.id));
          for (const id of [...state.selected]) if (!live.has(id)) state.selected.delete(id);
        }

        renderPicker();
        if (!state.focusRoomId) await buildGrid();
        else paintRooms();
      } else {
        paintRooms();
      }
    } catch {
      showOffline(true);
    }
  }

  // --- boot -----------------------------------------------------------------

  document.getElementById("picker-toggle").onclick = () => togglePicker();
  // Click anywhere else to dismiss - a panel that only closes by its own button
  // is one an operator leaves open over the thing they wanted to see.
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".cc-picker")) togglePicker(false);
  });

  document.getElementById("focus-back").onclick = () => closeRoom();
  document.getElementById("retry").onclick = () => location.reload();
  document.getElementById("refresh").onclick = () =>
    state.focusRoomId ? closeRoom() : buildGrid();

  window.addEventListener("pagehide", () => {
    destroyPanels();
    destroyStrip();
    closeRoomSockets();
  });

  // Read-only introspection, mirroring cameras.js - so "did this page leak a
  // reader when you left a room?" can be answered without a packet capture.
  window.__screengodCommand = {
    roomCount: () => state.rooms.length,
    panelCount: () => state.panels.size,
    stripCount: () => state.stripPanels.size,
    focusRoomId: () => state.focusRoomId,
    activeStreamCount: () => window.ScreenGodCameraKit.activeStreams.size,
    selected: () => (state.selected ? [...state.selected] : null),
    visibleCount: () => visibleRooms().length,
    roomSocketCount: () => roomSockets.size,
    hintVisible: (roomId) => {
      const panel = state.panels.get(roomId);
      return panel ? !panel.hintBar.hidden : null;
    },
  };

  connect();
  ready
    .then(() => tick())
    .then(() => setInterval(tick, POLL_MS))
    .catch(() => showOffline(true));
})();
