const { contextBridge, ipcRenderer, desktopCapturer } = require("electron");

contextBridge.exposeInMainWorld("clueAPI", {
  saveClues: (collection) => ipcRenderer.send("save-clues", collection),
  readClues: () => ipcRenderer.invoke("get-clues"),
  onSaveClues: (callback) => ipcRenderer.on("save-clues-request", callback),
  onClueSaved: (callback) => ipcRenderer.on("clues-saved", callback),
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

  // ==================== ADD HOME ASSISTANT LINKER APIs ====================
  // Load saved HA links
  loadHALinks: () => ipcRenderer.invoke('load-ha-links'),
  
  // Save HA links configuration
  saveHALinks: (links) => ipcRenderer.invoke('save-ha-links', links),
  
  // Get Home Assistant entities
  getHAEntities: () => ipcRenderer.invoke('get-ha-entities'),
  
  // Get Home Assistant areas
  getHAAreas: () => ipcRenderer.invoke('get-ha-areas'),
  
  // Get ClueContainer IDs
  getContainers: () => ipcRenderer.invoke('get-containers'),

  // Get current HA links file name
  getHALinksFile: () => ipcRenderer.invoke('get-ha-links-file'),

  // Listen for container control commands from main process
  onDoMinimizeContainer: (callback) => {
    ipcRenderer.on('do-minimize-container', (event, containerId) => callback(containerId));
  },
  onDoMaximizeContainer: (callback) => {
    ipcRenderer.on('do-maximize-container', (event, containerId) => callback(containerId));
  },
  onDoToggleContainer: (callback) => {
    ipcRenderer.on('do-toggle-container', (event, containerId) => callback(containerId));
  },
  // ==================== END HOME ASSISTANT LINKER APIs ====================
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