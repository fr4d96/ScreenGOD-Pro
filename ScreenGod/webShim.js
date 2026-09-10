// Loaded as the FIRST <script> in index.html and secondWindow.html.
//
// Defines window.mediaUrl(), then builds window.clueAPI / window.electronAPI /
// window.mediaAPI on top of a WebSocket to server/localServer.js, so every
// other renderer script (clues.js, media.js, timer.js, secondWindow.js,
// popup.js) works unchanged.
//
// PLAN.md Phase 3: this is now the ONLY transport. preload.js is gone and
// Electron's own windows load these pages over HTTP like any other client, so
// the API objects below are what every renderer gets, everywhere.
//
// See PLAN.md for the WS envelope shape and channel inventory.

// Builds a URL for a room-folder-relative path. `dataFolderBase` is whatever
// getDataFolderPath() resolved to - now always "/media/<roomId>". The file://
// branch is a leftover from the Electron-IPC era and no longer reachable.
window.mediaUrl = function (dataFolderBase, relativePath) {
  if (!relativePath) return "";
  const normalizedRel = String(relativePath).replace(/\\/g, "/");
  if (dataFolderBase && String(dataFolderBase).startsWith("/")) {
    return `${dataFolderBase}/${normalizedRel}`;
  }
  return `file://${String(dataFolderBase).replace(/\\/g, "/")}/${normalizedRel}`;
};

(function () {
  if (window.clueAPI) {
    // Nothing should define these before us now that preload.js is retired.
    // Kept as a cheap guard against double-loading this script.
    return;
  }

  // A display page embedded as the control panel's preview connects as
  // "preview": it receives everything a display does, but is not counted as a
  // real display and never plays audio (control_section/virtualscreen.js).
  const isPreview = new URLSearchParams(location.search).get("preview") === "1";
  const role = location.pathname.endsWith("secondWindow.html")
    ? (isPreview ? "preview" : "display")
    : "control";

  // PLAN.md Phase 2: a page declares which room it belongs to via ?room=<id>
  // (e.g. secondWindow.html?room=heist for a LAN display PC). Omitting it
  // falls back to the server's active room, which keeps Phase 1 URLs working.
  const roomId = new URLSearchParams(location.search).get("room");
  const roomParam = roomId ? `&room=${encodeURIComponent(roomId)}` : "";

  // The Electron windows load with local=1: they run on the server PC, which is
  // the machine wired to the venue's speakers.
  const isLocalClient = new URLSearchParams(location.search).get("local") === "1";
  const localParam = isLocalClient ? "&local=1" : "";

  window.currentRoomId = roomId || null;

  const ws = new WebSocket(`ws://${location.host}/ws?role=${role}${roomParam}${localParam}`);

  let nextId = 0;
  const pending = new Map();
  const listeners = new Map(); // channel -> Set<callback>

  const ready = new Promise((resolve) => ws.addEventListener("open", resolve));

  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (err) {
      console.error("[webShim] Malformed message from server:", err);
      return;
    }

    if (msg.type === "invoke-reply") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "Unknown error"));
    } else if (msg.type === "event") {
      const set = listeners.get(msg.channel);
      if (set) set.forEach((cb) => cb(msg.data));
    }
  });

  ws.addEventListener("close", (event) => {
    // 4401 is the server saying "authenticate first" (PLAN.md Phase 4). Send
    // the operator to the login page rather than leaving a dead page that
    // silently ignores every click.
    if (event.code === 4401) {
      const next = encodeURIComponent(location.pathname + location.search);
      location.replace(`/login.html?next=${next}`);
      return;
    }

    console.warn("[webShim] WebSocket connection closed.");
    beginReconnect();
  });

  // --- reconnection --------------------------------------------------------
  //
  // A dropped socket used to leave the page permanently dead: it kept showing
  // whatever it last received, and every click did nothing, until somebody
  // noticed and pressed refresh. On an unattended room PC nobody notices.
  //
  // The page RELOADS rather than resuming on the reconnected socket. The
  // server hands a fresh client the room's live clock and clue state on
  // connect, but a page also loads clue lists and media config once at startup,
  // and those can have changed while it was away. Reloading is the only way to
  // be certain everything on screen is current, and it costs a fraction of a
  // second.
  let reconnectAttempt = 0;
  let reconnecting = false;

  function beginReconnect() {
    if (reconnecting) return;
    reconnecting = true;
    showDisconnected();
    scheduleProbe();
  }

  function scheduleProbe() {
    // Back off quickly at first - most outages are a switch blip or a server
    // restart and are over in seconds - then settle at 10s so a long outage
    // does not hammer the network.
    const delay = Math.min(10000, 500 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    window.setTimeout(probe, delay);
  }

  function probe() {
    // A real WebSocket, not a fetch: the socket is what actually has to work,
    // and the server may serve HTTP while refusing upgrades.
    let socket;
    try {
      socket = new WebSocket(`ws://${location.host}/ws?role=${role}${roomParam}${localParam}`);
    } catch {
      return scheduleProbe();
    }

    const giveUp = window.setTimeout(() => {
      try { socket.close(); } catch {}
      scheduleProbe();
    }, 4000);

    socket.addEventListener("open", () => {
      window.clearTimeout(giveUp);
      try { socket.close(); } catch {}
      // Back, and with certainly-current state.
      location.reload();
    });

    socket.addEventListener("error", () => {
      window.clearTimeout(giveUp);
    });

    socket.addEventListener("close", (event) => {
      window.clearTimeout(giveUp);
      // The server is up but wants credentials - reloading would bounce us to
      // the login page, which is the right destination anyway.
      if (event.code === 4401) return location.reload();
      scheduleProbe();
    });
  }

  // The operator has to know the panel is stale rather than the game being
  // quiet. Deliberately NOT shown on a guest display: players must never see
  // our plumbing, and that screen recovers on its own.
  function showDisconnected() {
    if (role === "display") return;

    let banner = document.getElementById("webshim-disconnected");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "webshim-disconnected";
      banner.style.cssText =
        "position:fixed;top:0;left:0;right:0;z-index:2147483647;" +
        "padding:8px 14px;text-align:center;" +
        "background:#7a3b34;color:#ffe6e1;" +
        "font:13px Arial,Helvetica,sans-serif;letter-spacing:.02em;";
      banner.textContent =
        "Connection to ScreenGod lost - this page is not live. Reconnecting...";
      document.body.appendChild(banner);
    }
    banner.style.display = "block";
  }

  function invoke(channel, ...args) {
    return ready.then(
      () =>
        new Promise((resolve, reject) => {
          const id = `c${nextId++}`;
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ type: "invoke", id, channel, args }));
        })
    );
  }

  function send(channel, data) {
    ready.then(() => ws.send(JSON.stringify({ type: "event", channel, data })));
  }

  function on(channel, callback) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(callback);
  }

  // Minimal in-page notice. Deliberately NOT alert(): native dialogs are
  // suppressed in embedded/kiosk contexts, which is exactly where these pages
  // run, and a silently swallowed alert means the operator gets no feedback.
  function showToast(message, kind) {
    let toast = document.getElementById("webshim-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "webshim-toast";
      toast.style.cssText =
        "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);" +
        "z-index:2147483647;max-width:min(560px,90vw);padding:10px 16px;" +
        "border-radius:6px;font:14px Arial,Helvetica,sans-serif;" +
        "box-shadow:0 2px 12px rgba(0,0,0,.5);white-space:pre-wrap;";
      document.body.appendChild(toast);
    }

    toast.style.background = kind === "error" ? "#5c211a" : "#1e3a2a";
    toast.style.color = kind === "error" ? "#ffb3a8" : "#b7e7c8";
    toast.style.border = `1px solid ${kind === "error" ? "#7a3b34" : "#2f6b48"}`;
    toast.textContent = message;
    toast.style.display = "block";

    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => { toast.style.display = "none"; }, 6000);
  }

  window.showRoomToast = showToast;

  // The web transport has no native file dialog, so "Browse Image" opens a
  // browser file picker and uploads the file into the room's folder. The
  // resolved value is a path RELATIVE to the room folder - exactly what
  // Electron's dialog:openImage returns - so popup.js is unchanged.
  async function uploadFile(file, { onExists = "rename", category = null } = {}) {
    const roomId = window.currentRoomId || (await invoke("get-room-id"));
    const query = new URLSearchParams({ name: file.name, onExists });
    // Present only for staff documents, which land in documents/<category>/
    // instead of the room folder proper. See handleUpload in localServer.js.
    if (category) query.set("category", category);

    const response = await fetch(
      `/upload/${encodeURIComponent(roomId)}?${query.toString()}`,
      { method: "POST", body: file }
    );

    const result = await response.json().catch(() => ({
      success: false,
      error: `Upload failed (HTTP ${response.status})`,
    }));

    if (!result.success) throw new Error(result.error || "Upload failed");
    return result;
  }

  function pickAndUploadImage() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "image/png,image/jpeg,image/gif,image/webp";
      input.style.display = "none";
      document.body.appendChild(input);

      // "change" never fires if the picker is dismissed, so the promise would
      // hang forever; window focus returning with no file selected is the
      // signal that the operator cancelled.
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(value);
      };

      input.addEventListener("change", async () => {
        const file = input.files && input.files[0];
        if (!file) return finish(null);

        try {
          showToast(`Uploading ${file.name}...`);
          const result = await uploadFile(file);
          showToast(`Uploaded ${result.fileName}`);
          finish(result.fileName);
        } catch (error) {
          console.error("[webShim] Image upload failed:", error.message);
          showToast(`Could not upload the image: ${error.message}`, "error");
          finish(null);
        }
      });

      window.addEventListener(
        "focus",
        () => setTimeout(() => { if (!input.files || !input.files.length) finish(null); }, 500),
        { once: true }
      );

      input.click();
    });
  }

  // Exposed so other pages (e.g. the control panel) can upload without
  // going through the image picker.
  window.uploadRoomMedia = uploadFile;

  window.clueAPI = {
    saveClues: (collection) => send("save-clues", collection),
    readClues: () => invoke("get-clues"),
    onSaveClues: (callback) => on("save-clues-request", callback),
    onClueSaved: (callback) => on("clues-saved", callback),
    getDataFolderPath: () => invoke("get-data-folder-path"),
    getThumbnailPath: (fullImagePath) => invoke("get-thumbnail-path", fullImagePath),
  };

  window.electronAPI = {
    openImageDialog: () => pickAndUploadImage(),
    sendToMain: (channel, data) => send(channel, data),
    onFromMain: (channel, callback) => on(channel, callback),
    sendToSecondWindow: (channel, data) => send("to-second-window", { channel, data }),
    onFromSecondWindow: (channel, callback) => on(channel, callback),
    onLoadFileAfterReload: (callback) => on("load-file-after-reload", callback),
    saveTimes: (start, end, time) => invoke("save-times", start, end, time),
    onTranslationLoaded: (callback) => on("translation-loaded", callback),

    loadHALinks: () => invoke("load-ha-links"),
    saveHALinks: (links) => invoke("save-ha-links", links),
    getHAEntities: () => invoke("get-ha-entities"),
    getHAAreas: () => invoke("get-ha-areas"),
    getContainers: () => invoke("get-containers"),
    // Used by control_section/roomBar.js to show this room's display name.
    listRooms: () => invoke("list-rooms"),
    // Over HTTP the server is simply where this page came from.
    getServerOrigin: () => Promise.resolve(location.origin),
    getHALinksFile: () => invoke("get-ha-links-file"),
    onDoMinimizeContainer: (callback) => on("do-minimize-container", callback),
    onDoMaximizeContainer: (callback) => on("do-maximize-container", callback),
    onDoToggleContainer: (callback) => on("do-toggle-container", callback),
  };

  window.mediaAPI = {
    getMediaConfig: () => invoke("load-config"),
    onWallpaperSelected: (callback) => on("wallpaper-selected", callback),
    onMusicSelected: (callback) => on("music-selected", callback),
    onSoundSelected: (callback) => on("sound-selected", callback),
    onVideoSelected: (callback) => on("video-selected", callback),
    saveVolumes: (volumes) => send("save-volumes", volumes),
  };

  // Phase C4: the same camera API the Electron preload exposes, over the WS
  // transport, so camera configuration is not Electron-IPC-only.
  //
  // Camera VIDEO is deliberately absent: getStreamInfo() returns WHEP URLs and
  // the page connects to MediaMTX directly. Video must NEVER be proxied
  // through this WebSocket (CAMERA_PLAN.md Phase C4). Note that MediaMTX is
  // loopback-only, so a page served to another machine can hold this API but
  // cannot reach the video - that, and authentication, is Phase C4's stated
  // out-of-scope work.
  // Per-room staff documents: training material and room reset guides. Read-only
  // for the operators who USE them during a shift - listing and viewing need
  // nothing but the URL the server returns. Upload and delete are here so the
  // same screen can maintain them, over either transport.
  window.documentsAPI = {
    listDocuments: (roomId) => invoke("list-documents", roomId),
    deleteDocument: (roomId, category, fileName) =>
      invoke("delete-document", roomId, category, fileName),
    uploadDocument: (file, category, options = {}) =>
      uploadFile(file, { ...options, category }),
  };

  window.cameraAPI = {
    getCameras: () => invoke("get-cameras"),
    getCameraStatus: () => invoke("get-camera-status"),
    saveCamera: (camera) => invoke("save-camera", camera),
    deleteCamera: (id) => invoke("delete-camera", id),
    testCamera: (camera) => invoke("test-camera", camera),
    getStreamInfo: (id) => invoke("get-camera-stream-info", id),
    restartService: () => invoke("restart-camera-service"),
    ptz: (id, action) => invoke("camera-ptz", id, action),
    // Phase C11: the controls beside the pad. `value` is only meaningful for
    // the controls that take one (volume, preset name); the rest ignore it.
    control: (id, action, value) => invoke("camera-control", id, action, value),
    controlState: (id) => invoke("camera-control-state", id),
    // The wall order, as camera ids. Array order is the order they are shown in.
    reorderCameras: (ids) => invoke("reorder-cameras", ids),
  };

  // RELAY_PLAN.md R5. The LonHand relay boards - one per room.
  //
  // Note what is NOT here: there is no way to read a board's state, because the
  // protocol is write-only and the board reports nothing. getStatus returns
  // each channel's `commandedState` - a memory of what was last SENT from this
  // machine - and never a reading. UI code must keep calling it that.
  //
  // There is also no way to fetch a board password. The store has no accessor
  // for one and this shim could not reach it if it did.
  window.relayAPI = {
    getStatus: () => invoke("get-relay-status"),

    // Settings.
    saveBoard: (board) => invoke("save-relay-board", board),
    saveChannel: (channel) => invoke("save-relay-channel", channel),
    deleteChannel: (id) => invoke("delete-relay-channel", id),

    // A TCP connect and nothing more. A success means a socket opened, not
    // that the board understood anything - the reply says so itself.
    testConnection: () => invoke("test-relay-connection"),

    // The tail of this room's relay log, newest first. What was SENT, and when.
    getAudit: (limit) => invoke("get-relay-audit", limit),

    // Commands. `state` is "on" or "off".
    //
    // Neither takes an actor or an origin: the server stamps those from the
    // connection, and anything passed here would be ignored. That is
    // deliberate - a client must not be able to describe itself in an audit
    // log that exists to record what clients did.
    // Called by the panel as it opens: re-authenticates (dropping the cached
    // driver so the stored password is re-read) and locks every held channel
    // still reading "unknown". Does NOT touch a channel already commanded this
    // session, so opening the panel mid-game cannot undo a team's progress.
    prepare: () => invoke("relay-prepare"),

    set: (channelId, state) => invoke("relay-set", channelId, state),
    pulse: (channelId, ms) => invoke("relay-pulse", channelId, ms),
  };
})();
