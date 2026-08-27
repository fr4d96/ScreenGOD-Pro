// Loaded as the FIRST <script> in index.html and secondWindow.html.
//
// Always defines window.mediaUrl(). Additionally, only when there's no
// Electron preload present (i.e. this page was opened in a plain browser
// tab rather than inside an Electron BrowserWindow), rebuilds
// window.clueAPI / window.electronAPI / window.mediaAPI backed by a
// WebSocket to server/localServer.js instead of Electron's ipcRenderer, so
// every other renderer script (clues.js, media.js, timer.js, secondWindow.js,
// popup.js) works completely unchanged regardless of which transport is
// actually in use.
//
// See PLAN.md ("Phase 1") for the WS envelope shape and channel inventory.

// Builds a URL for a data-folder-relative path. `dataFolderBase` is
// whatever getDataFolderPath()/mediaAPI resolved to: an absolute
// filesystem path in Electron, or the string "/media" under this shim.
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
    // Running inside Electron with preload.js already active - nothing to do.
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

  window.currentRoomId = roomId || null;

  const ws = new WebSocket(`ws://${location.host}/ws?role=${role}${roomParam}`);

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

  ws.addEventListener("close", () => {
    console.warn("[webShim] WebSocket connection closed.");
  });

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

  window.clueAPI = {
    saveClues: (collection) => send("save-clues", collection),
    readClues: () => invoke("get-clues"),
    onSaveClues: (callback) => on("save-clues-request", callback),
    onClueSaved: (callback) => on("clues-saved", callback),
    getDataFolderPath: () => invoke("get-data-folder-path"),
    getThumbnailPath: (fullImagePath) => invoke("get-thumbnail-path", fullImagePath),
  };

  window.electronAPI = {
    openImageDialog: () => invoke("dialog:openImage"),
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
})();
