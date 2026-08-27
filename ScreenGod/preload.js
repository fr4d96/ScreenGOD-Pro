const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("clueAPI", {
  saveClues: (collection) => ipcRenderer.send("save-clues", collection),
  readClues: () => ipcRenderer.invoke("get-clues"),
  onSaveClues: (callback) => ipcRenderer.on("save-clues-request", callback), // ✅ Listen for save request
  onClueSaved: (callback) => ipcRenderer.on("clues-saved", callback), // ✅ Listen for save confirmation
  getDataFolderPath: () => ipcRenderer.invoke("get-data-folder-path"),
  getThumbnailPath: (fullImagePath) =>
    ipcRenderer.invoke("get-thumbnail-path", fullImagePath),
});

contextBridge.exposeInMainWorld("electronAPI", {
  openImageDialog: () => ipcRenderer.invoke("dialog:openImage"),
  sendToMain: (channel, data) => ipcRenderer.send(channel, data),
  // Electron loads these pages from disk, so the renderer needs to be told
  // where the local HTTP server is (used by the display preview iframe).
  getServerOrigin: () => ipcRenderer.invoke("get-server-origin"),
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
