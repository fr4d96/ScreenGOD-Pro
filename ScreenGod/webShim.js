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

  const role = location.pathname.endsWith("secondWindow.html") ? "display" : "control";
  const ws = new WebSocket(`ws://${location.host}/ws?role=${role}`);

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
    getHALinksFile: () => invoke("get-ha-links-file"),
    onDoMinimizeContainer: (callback) => on("do-minimize-container", callback),
    onDoMaximizeContainer: (callback) => on("do-maximize-container", callback),
    onDoToggleContainer: (callback) => on("do-toggle-container", callback),
  };

  // Stage 2: the session / authoritative-clock channels, over WS. Mirrors
  // preload.js exactly - see the three-place rule in LEADERBOARD_PLAN.md.
  // Without this a browser control tab would run a game that never gets
  // recorded, with no error anywhere.
  window.sessionAPI = {
    // Stage 3: the Start Game dialog's values ride along on the same
    // fire-and-forget notification.
    notifyGameStarted: (details) => send("game-started", details),
    notifyGameStopped: () => send("game-stopped"),
    notifyTimerStarted: () => send("timer-started"),
    notifyTimerResumed: () => send("timer-resumed"),
    notifyTimerPaused: () => send("timer-paused"),
    notifyTimerAdjusted: (deltaSeconds) => send("timer-adjusted", { deltaSeconds }),

    // Stage 4: the browser half. Without this a control tab would send hints
    // that reached the players and recorded nothing, with no error anywhere -
    // the exact silent divergence the three-place rule exists to prevent.
    notifyHintSent: (hint) => send("hint-sent", hint),
    getOfficialDurationSeconds: () => invoke("get-official-duration-seconds"),
    getRoomIdentity: () => invoke("get-room-identity"),
    getActiveSession: () => invoke("get-active-session"),

    // The browser half of the two channels the new Start/Stop flow adds.
    // Without `update-session-details` a served control tab would collect a
    // team name and a Game Master and silently throw them away; without
    // `resume-session` its Resume Session button would do nothing at all.
    updateSessionDetails: (details) => invoke("update-session-details", details),
    resumeSession: (payload) => invoke("resume-session", payload),

    // Stage 5: the Finish Game dialog's three channels. Without these a
    // browser control tab would stop a game, freeze its clock, and then have
    // no way to say whether the team escaped - leaving every game it ran
    // stuck IN_PROGRESS.
    getPendingFinish: () => invoke("get-pending-finish"),
    finalizeSession: (finish) => invoke("finalize-session", finish),
    getOrphanSessions: () => invoke("get-orphan-sessions"),

    // Stage 6: the browser half of the leaderboard read. Without it a served
    // control tab would open the modal to a permanently empty table with no
    // error anywhere - the exact silent divergence the three-place rule exists
    // to prevent, and the reason the plan calls for cross-transport checks on
    // this stage specifically.
    getAnalyticsReport: (filters) => invoke("get-analytics-report", filters),

    // Stage 7: the browser half of the workbook export. Without it a served
    // control tab would show an Export button that did nothing - and, worse,
    // a game finished from that tab would get no export attempt and no
    // stale-workbook warning either, which is precisely the silent divergence
    // the three-place rule exists to prevent.
    exportWorkbook: () => invoke("export-workbook"),
    getWorkbookInfo: () => invoke("get-workbook-info"),

    // Stage 3 staff manager - the browser half of the three-place rule. Without
    // these four a served control tab would open the Start dialog to an empty
    // Game Master dropdown and no way to fill it.
    getStaff: () => invoke("get-staff"),
    getActiveStaff: () => invoke("get-active-staff"),
    addStaff: (staffName) => invoke("add-staff", { staffName }),
    setStaffActive: (staffId, active) =>
      invoke("set-staff-active", { staffId, active }),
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
  window.cameraAPI = {
    getCameras: () => invoke("get-cameras"),
    getCameraStatus: () => invoke("get-camera-status"),
    saveCamera: (camera) => invoke("save-camera", camera),
    deleteCamera: (id) => invoke("delete-camera", id),
    testCamera: (camera) => invoke("test-camera", camera),
    getStreamInfo: (id) => invoke("get-camera-stream-info", id),
    restartService: () => invoke("restart-camera-service"),
    ptz: (id, action) => invoke("camera-ptz", id, action),
  };
})();
