const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const { saveClues, readClues, saveDateTimes, loadConfig, updateConfig } = require("../fileManager.js");
const { getOrCreateThumbnail } = require("../thumbnailLoader.js");
const clueHandlers = require("../ipc/clueHandlers.js");
const mediaHandlers = require("../ipc/mediaHandlers.js");
const haHandlers = require("../ipc/haHandlers.js");
const cameraHandlers = require("../ipc/cameraHandlers.js");
const sessionHandlers = require("../ipc/sessionHandlers.js");
const displayHub = require("./displayHub.js");

// Phase 1: proves the HTTP+WebSocket transport works, running ALONGSIDE the
// existing Electron IPC path (not replacing it). Binds to localhost only -
// no authentication yet. See PLAN.md Phase 1 for the full design and the
// hard requirement to add auth before any LAN/remote rollout.

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

// Only these root-level files and top-level directories are servable -
// deliberately not a generic static server over the whole app folder
// (which would also expose node_modules, package.json, .env, etc).
//
// Phase C5 adds vendor/mediamtx/reader.js as an EXACT path, not as another
// entry in STATIC_ROOT_DIRS: vendor/mediamtx also holds the MediaMTX binaries,
// which have no business being downloadable.
const STATIC_ROOT_FILES = [
  "index.html",
  "secondWindow.html",
  "haAutomiser.html",
  "webShim.js",
  "vendor/mediamtx/reader.js",
];
const STATIC_ROOT_DIRS = ["styles", "clues_section", "control_section", "automation"];

function resolveStaticFile(appRootPath, urlPath) {
  let rel = decodeURIComponent(urlPath.split("?")[0]);
  if (rel === "/") rel = "/index.html";
  rel = rel.replace(/^\/+/, "");

  const topSegment = rel.split("/")[0];
  const allowed = STATIC_ROOT_FILES.includes(rel) || STATIC_ROOT_DIRS.includes(topSegment);
  if (!allowed) return null;

  const resolved = path.join(appRootPath, rel);
  if (!resolved.startsWith(appRootPath + path.sep) && resolved !== appRootPath) return null;
  return resolved;
}

function resolveMediaFile(dataFolderPath, urlPath) {
  let rel = decodeURIComponent(urlPath.split("?")[0]).replace(/^\/media\/?/, "");
  if (!rel) return null;

  const resolved = path.join(dataFolderPath, rel);
  if (!resolved.startsWith(dataFolderPath + path.sep)) return null; // path traversal guard
  return resolved;
}

function mediaUrlToAbsolute(mediaUrl, dataFolderPath) {
  const rel = decodeURIComponent(String(mediaUrl).replace(/^\/media\//, ""));
  return path.join(dataFolderPath, rel);
}

function absoluteToMediaUrl(absolutePath, dataFolderPath) {
  const rel = path.relative(dataFolderPath, absolutePath).replace(/\\/g, "/");
  return `/media/${rel}`;
}

function serveFile(res, absolutePath) {
  fs.stat(absolutePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const ext = path.extname(absolutePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType, "Content-Length": stats.size });
    fs.createReadStream(absolutePath).pipe(res);
  });
}

function handleHttpRequest(req, res, { appRootPath, getDataFolderPath }) {
  const urlPath = req.url || "/";

  const mediaPath = urlPath.startsWith("/media/") ? resolveMediaFile(getDataFolderPath(), urlPath) : null;
  if (mediaPath) return serveFile(res, mediaPath);

  const staticPath = resolveStaticFile(appRootPath, urlPath);
  if (staticPath) return serveFile(res, staticPath);

  res.writeHead(404);
  res.end("Not found");
}

// Request/response style handlers (today's ipcRenderer.invoke channels).
// Bodies here reuse the same underlying functions the Electron IPC path
// uses (fileManager/thumbnailLoader/ipc-module exports) rather than
// reimplementing the logic.
function buildInvokeHandlers({ getDataFolderPath, getHaClient, getCameraService }) {
  const cameraService = () => (getCameraService ? getCameraService() : null);

  return {
    "get-clues": async () => readClues(),

    "get-data-folder-path": async () => "/media",

    "get-thumbnail-path": async (mediaPath) => {
      const dataFolderPath = getDataFolderPath();
      const absoluteImagePath = mediaUrlToAbsolute(mediaPath, dataFolderPath);
      const thumbAbsolute = await getOrCreateThumbnail(absoluteImagePath);
      return absoluteToMediaUrl(thumbAbsolute, dataFolderPath);
    },

    "save-times": async (start, end, time) => {
      saveDateTimes(start, end, time);
    },

    "load-config": async () =>
      mediaHandlers.resolveMediaConfig((relativePath) => `/media/${relativePath.replace(/\\/g, "/")}`),

    "load-ha-links": async () => {
      try {
        const haLinksPath = haHandlers.getHALinksPath();
        if (fs.existsSync(haLinksPath)) {
          return JSON.parse(fs.readFileSync(haLinksPath, "utf8"));
        }
        return [];
      } catch (error) {
        console.error("Error loading HA links:", error);
        return [];
      }
    },

    "save-ha-links": async (links) => {
      try {
        const haLinksPath = haHandlers.getHALinksPath();
        fs.writeFileSync(haLinksPath, JSON.stringify(links, null, 2), "utf8");
        haHandlers.setupHAEventListeners(links, getHaClient());
        return { success: true };
      } catch (error) {
        console.error("Error saving HA links:", error);
        return { success: false, error: error.message };
      }
    },

    "get-ha-links-file": async () => {
      const config = loadConfig();
      return config.haLinksFile || "ha-links.json";
    },

    "get-ha-entities": async () => haHandlers.getHaEntities(getHaClient()),
    "get-ha-areas": async () => haHandlers.getHaAreas(getHaClient()),
    "get-containers": async () => clueHandlers.getContainers(),

    // ---- cameras (Phase C4) ----------------------------------------------
    //
    // The same functions the Electron IPC handlers call, not a reimplementation
    // (the pattern the HA and clue channels above already use). Every reply is
    // credential-free by construction: see the security model at the top of
    // ipc/cameraHandlers.js.
    //
    // Camera VIDEO is deliberately NOT here and must never be added: WHEP goes
    // browser -> MediaMTX directly, never through this WebSocket.
    //
    // SECURITY: this transport still has no authentication (Phase 1 / PLAN.md
    // Phase 4). It stays bound to loopback, so these channels are no more
    // reachable than the clue and HA channels already beside them - but they do
    // add camera administration to what an unauthenticated local client can do.
    // Authentication must land before this server is exposed to LAN/Tailscale.
    "get-cameras": async () => cameraHandlers.getCameras(cameraService()),
    "get-camera-status": async () => cameraHandlers.getCameraStatus(cameraService()),
    "get-camera-stream-info": async (id) => cameraHandlers.getStreamInfo(cameraService(), id),
    "save-camera": async (camera) => cameraHandlers.saveCamera(cameraService(), camera),
    "delete-camera": async (id) => cameraHandlers.deleteCamera(cameraService(), id),
    "test-camera": async (camera) => cameraHandlers.testCamera(cameraService(), camera),
    "restart-camera-service": async () => cameraHandlers.restartService(cameraService()),
    "camera-ptz": async (id, action) => cameraHandlers.ptzCommand(cameraService(), id, action),

    // Stage 2 session channels. Spread from ipc/sessionHandlers.js rather than
    // reimplemented, so the WS transport and the Electron IPC transport cannot
    // drift apart (the three-place rule, LEADERBOARD_PLAN.md).
    ...sessionHandlers.invokeHandlers,

    "dialog:openImage": async () => {
      console.warn(
        "dialog:openImage was requested over the web transport - native file " +
          "dialogs aren't available to a remote/browser client yet (Phase 1 limitation)."
      );
      return null;
    },
  };
}

// Fire-and-forget handlers (today's ipcRenderer.send channels). `ctx.reply`
// sends an event back to just the client that sent the message (mirrors
// ipcMain.on's `event.reply`).
function buildEventHandlers() {
  return {
    "save-clues": (collection, ctx) => {
      saveClues(collection);
      ctx.reply("clues-saved", "Clues saved successfully!");
    },
    "timer-update": (data) => displayHub.toDisplay("update-timer", data),
    "to-second-window": ({ channel, data }) => displayHub.toDisplay(channel, data),
    "to-main-window": ({ channel, data }) => displayHub.toControl(channel, data),
    "send-clue": (clueObject) => displayHub.toDisplay("display-clue", clueObject),
    // The authoritative-clock notifications (Stage 2) plus `hint-sent`
    // (Stage 4), shared verbatim with the Electron IPC path. `ctx` is unused by
    // these - they are all fire-and-forget.
    ...sessionHandlers.eventHandlers,

    "save-volumes": (volumes) => {
      const { volume_music, volume_sound, volume_video } = volumes;
      updateConfig("volume_music", volume_music);
      updateConfig("volume_sound", volume_sound);
      updateConfig("volume_video", volume_video);
      console.log("Volume levels updated in config:", volumes);
    },
  };
}

function startLocalServer({ port, getDataFolderPath, appRootPath, getHaClient, getCameraService }) {
  const invokeHandlers = buildInvokeHandlers({ getDataFolderPath, getHaClient, getCameraService });
  const eventHandlers = buildEventHandlers();

  const httpServer = http.createServer((req, res) =>
    handleHttpRequest(req, res, { appRootPath, getDataFolderPath })
  );

  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url, "http://localhost");
    const role = url.searchParams.get("role") === "display" ? "display" : "control";
    displayHub.registerWsClient(ws, role);
    console.log(`[localServer] WS client connected (role: ${role})`);

    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (error) {
        console.error("[localServer] Malformed WS message:", error);
        return;
      }

      if (msg.type === "invoke") {
        const handler = invokeHandlers[msg.channel];
        let ok = true;
        let result;
        let error;
        try {
          if (!handler) throw new Error(`Unknown channel: ${msg.channel}`);
          result = await handler(...(msg.args || []));
        } catch (err) {
          ok = false;
          error = err.message;
        }
        ws.send(JSON.stringify({ type: "invoke-reply", id: msg.id, ok, result, error }));
      } else if (msg.type === "event") {
        const handler = eventHandlers[msg.channel];
        if (handler) {
          handler(msg.data, { reply: (channel, data) => displayHub.sendEventToClient(ws, channel, data) });
        } else {
          console.warn(`[localServer] Unknown event channel: ${msg.channel}`);
        }
      }
    });
  });

  // Bind explicitly to loopback only - Phase 1 has no authentication, so
  // this must not be reachable from the LAN yet (see PLAN.md Phase 4).
  httpServer.listen(port, "127.0.0.1", () => {
    console.log(`[localServer] Listening on http://localhost:${port}`);
  });

  return {
    httpServer,
    wss,
    stop: () =>
      new Promise((resolve) => {
        wss.close(() => httpServer.close(resolve));
      }),
  };
}

module.exports = { startLocalServer };
