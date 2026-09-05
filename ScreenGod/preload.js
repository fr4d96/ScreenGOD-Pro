const { contextBridge, ipcRenderer, desktopCapturer } = require("electron");

contextBridge.exposeInMainWorld("clueAPI", {
  saveClues: (collection) => ipcRenderer.send("save-clues", collection),
  readClues: () => ipcRenderer.invoke("get-clues"),
  onSaveClues: (callback) => ipcRenderer.on("save-clues-request", callback), // ✅ Listen for save request
  onClueSaved: (callback) => ipcRenderer.on("clues-saved", callback), // ✅ Listen for save confirmation
  getDataFolderPath: () => ipcRenderer.invoke("get-data-folder-path"),
  getThumbnailPath: (fullImagePath) =>
    ipcRenderer.invoke("get-thumbnail-path", fullImagePath),
});

contextBridge.exposeInMainWorld("screenAPI", {
  getSources: async () => {
    return await desktopCapturer.getSources({ types: ["screen"] });
  },
});

contextBridge.exposeInMainWorld("electronAPI", {
  openImageDialog: () => ipcRenderer.invoke("dialog:openImage"),
  sendToMain: (channel, data) => ipcRenderer.send(channel, data),
  onFromMain: (channel, callback) =>
    ipcRenderer.on(channel, (event, data) => callback(data)),
  sendToSecondWindow: (channel, data) => {
    ipcRenderer.send("to-second-window", { channel, data });
  },
  onFromSecondWindow: (channel, callback) => {
    ipcRenderer.on(channel, (event, data) => callback(data));
  },
  onLoadFileAfterReload: (callback) => {
    ipcRenderer.on("load-file-after-reload", () => {
      callback();
    });
  },
  saveTimes: (start, end, time) =>
    ipcRenderer.invoke("save-times", start, end, time),
  onTranslationLoaded: (callback) =>
    ipcRenderer.on("translation-loaded", (_, data) => callback(data)),

  // ==================== HOME ASSISTANT LINKER APIs ====================
  loadHALinks: () => ipcRenderer.invoke("load-ha-links"),
  saveHALinks: (links) => ipcRenderer.invoke("save-ha-links", links),
  getHAEntities: () => ipcRenderer.invoke("get-ha-entities"),
  getHAAreas: () => ipcRenderer.invoke("get-ha-areas"),
  getContainers: () => ipcRenderer.invoke("get-containers"),
  getHALinksFile: () => ipcRenderer.invoke("get-ha-links-file"),
  onDoMinimizeContainer: (callback) => {
    ipcRenderer.on("do-minimize-container", (event, containerId) => callback(containerId));
  },
  onDoMaximizeContainer: (callback) => {
    ipcRenderer.on("do-maximize-container", (event, containerId) => callback(containerId));
  },
  onDoToggleContainer: (callback) => {
    ipcRenderer.on("do-toggle-container", (event, containerId) => callback(containerId));
  },
});

// ==================== SESSION / AUTHORITATIVE CLOCK (Stage 2) ============
//
// LEADERBOARD_PLAN.md, "The authoritative clock". Every one of these has a
// twin in webShim.js and a route in server/localServer.js - the three-place
// rule. A channel that exists here only works in Electron and silently does
// nothing in a browser control tab.
//
// The notifications are fire-and-forget: recording a game must never be able
// to stall the game. Only the two reads are invokes.
contextBridge.exposeInMainWorld("sessionAPI", {
  // Stage 3: `details` carries the Start Game dialog's Team Name, Team Size and
  // Game Master. Optional - a Start without them still records a game.
  notifyGameStarted: (details) => ipcRenderer.send("game-started", details),
  notifyGameStopped: () => ipcRenderer.send("game-stopped"),
  notifyTimerStarted: () => ipcRenderer.send("timer-started"),
  notifyTimerResumed: () => ipcRenderer.send("timer-resumed"),
  notifyTimerPaused: () => ipcRenderer.send("timer-paused"),
  notifyTimerAdjusted: (deltaSeconds) =>
    ipcRenderer.send("timer-adjusted", { deltaSeconds }),

  // Stage 4: one hint reached the player screen. Fire-and-forget like the rest -
  // the main process stamps the session, the sequence number and the
  // authoritative elapsed time; this only carries the clue's identity snapshot.
  notifyHintSent: (hint) => ipcRenderer.send("hint-sent", hint),
  getOfficialDurationSeconds: () =>
    ipcRenderer.invoke("get-official-duration-seconds"),
  getRoomIdentity: () => ipcRenderer.invoke("get-room-identity"),
  getActiveSession: () => ipcRenderer.invoke("get-active-session"),

  // Start now begins the game immediately and opens the Start Game dialog
  // beside it, so the dialog's values arrive on their own channel instead of
  // riding on `game-started`. Mirrored in webShim.js and routed by
  // ipc/sessionHandlers.js - the three-place rule.
  updateSessionDetails: (details) =>
    ipcRenderer.invoke("update-session-details", details),

  // Resume Session: un-stop a game the GM stopped by accident. Mirrored in
  // webShim.js and routed by ipc/sessionHandlers.js.
  resumeSession: (payload) => ipcRenderer.invoke("resume-session", payload),

  // Stage 5: the Finish Game dialog. `game-stopped` (above) now only freezes
  // the clock; these three carry the result, the read-only numbers to show
  // while the GM decides, and the startup scan for games that were never
  // finished. Mirrored in webShim.js and routed by ipc/sessionHandlers.js.
  getPendingFinish: () => ipcRenderer.invoke("get-pending-finish"),
  finalizeSession: (finish) => ipcRenderer.invoke("finalize-session", finish),
  getOrphanSessions: () => ipcRenderer.invoke("get-orphan-sessions"),

  // Stage 6: the Leaderboard + Analytics modal's single read. Mirrored in
  // webShim.js and routed by ipc/sessionHandlers.js, whose `invokeHandlers` map
  // server/localServer.js already spreads - the three-place rule.
  getAnalyticsReport: (filters) =>
    ipcRenderer.invoke("get-analytics-report", filters),

  // Stage 7: regenerate ScreenGOD_Data.xlsx on demand - the leaderboard
  // modal's Export button, and the retry after a failed finalize-triggered
  // export. Mirrored in webShim.js and routed by ipc/sessionHandlers.js, whose
  // `invokeHandlers` map server/localServer.js already spreads - the
  // three-place rule. Never rejects: a locked workbook resolves as
  // `{ok: false, code: "WORKBOOK_LOCKED"}`.
  exportWorkbook: () => ipcRenderer.invoke("export-workbook"),
  getWorkbookInfo: () => ipcRenderer.invoke("get-workbook-info"),

  // Stage 3 staff manager. Mirrored in webShim.js and routed by
  // server/localServer.js via ipc/sessionHandlers.js's exported maps.
  getStaff: () => ipcRenderer.invoke("get-staff"),
  getActiveStaff: () => ipcRenderer.invoke("get-active-staff"),
  addStaff: (staffName) => ipcRenderer.invoke("add-staff", { staffName }),
  setStaffActive: (staffId, active) =>
    ipcRenderer.invoke("set-staff-active", { staffId, active }),
});

contextBridge.exposeInMainWorld("mediaAPI", {
  // Get full resolved media paths from main process config
  getMediaConfig: () => ipcRenderer.invoke("load-config"),

  // Runtime updates — main process should send full absolute paths
  onWallpaperSelected: (callback) => {
    ipcRenderer.on("wallpaper-selected", (_, fullPath) => {
      callback(fullPath);
    });
  },
  onMusicSelected: (callback) => {
    ipcRenderer.on("music-selected", (_, fullPath) => {
      callback(fullPath);
    });
  },
  onSoundSelected: (callback) => {
    ipcRenderer.on("sound-selected", (_, fullPath) => {
      callback(fullPath);
    });
  },
  onVideoSelected: (callback) => {
    ipcRenderer.on("video-selected", (_, fullPath) => {
      callback(fullPath);
    });
  },

  saveVolumes: (volumes) => ipcRenderer.send("save-volumes", volumes),
});

// ==================== CAMERA APIs (Phase C4) ====================
//
// Configuration, status and commands only. Camera VIDEO never travels this
// bridge: getStreamInfo() hands back WHEP URLs and the renderer connects to
// MediaMTX (127.0.0.1:8889) directly.
//
// A plaintext password may travel renderer -> main inside saveCamera()/
// testCamera() - that is how the Phase C6 settings form works. Nothing here
// can carry one back: there is deliberately no getCameraPassword(), no
// getRtspUrlWithCredentials(), and no other accessor that returns a password,
// ciphertext or a credentialed RTSP URL. See ipc/cameraHandlers.js.
contextBridge.exposeInMainWorld("cameraAPI", {
  getCameras: () => ipcRenderer.invoke("get-cameras"),
  getCameraStatus: () => ipcRenderer.invoke("get-camera-status"),
  saveCamera: (camera) => ipcRenderer.invoke("save-camera", camera),
  deleteCamera: (id) => ipcRenderer.invoke("delete-camera", id),
  testCamera: (camera) => ipcRenderer.invoke("test-camera", camera),
  getStreamInfo: (id) => ipcRenderer.invoke("get-camera-stream-info", id),
  restartService: () => ipcRenderer.invoke("restart-camera-service"),
  // Phase C10: pan/tilt/cruise. Sends a camera id and a whitelisted action key
  // only - the host, the CGI command and the password all stay in main.
  ptz: (id, action) => ipcRenderer.invoke("camera-ptz", id, action),
});
