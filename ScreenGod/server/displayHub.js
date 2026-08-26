const path = require("path");

// Single place that knows how to reach every connected "control" or
// "display" client, regardless of whether it's an Electron BrowserWindow
// (talking over IPC) or a plain browser tab (talking over WebSocket). Both
// ipc/mediaHandlers.js and server/localServer.js send through here instead
// of touching a window or a socket directly, so an event sent by either
// transport reaches every client on the other transport too.

let getElectronMainWindow = () => null;
let getElectronSecondWindow = () => null;

const wsControlClients = new Set();
const wsDisplayClients = new Set();

// Called once from main.js after the Electron windows are created.
function configureElectronWindows({ getMainWindow, getSecondWindow }) {
  getElectronMainWindow = getMainWindow;
  getElectronSecondWindow = getSecondWindow;
}

// Called by localServer.js when a WS client identifies its role.
function registerWsClient(ws, role) {
  const set = role === "display" ? wsDisplayClients : wsControlClients;
  set.add(ws);
  ws.on("close", () => {
    wsControlClients.delete(ws);
    wsDisplayClients.delete(ws);
  });
}

function sendEvent(ws, channel, data) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type: "event", channel, data }));
  }
}

// Send an event to every display client (Electron's secondWindow + any WS
// display clients).
function toDisplay(channel, data) {
  getElectronSecondWindow()?.webContents.send(channel, data);
  wsDisplayClients.forEach((ws) => sendEvent(ws, channel, data));
}

// Send an event to every control client (Electron's mainWindow + any WS
// control clients).
function toControl(channel, data) {
  getElectronMainWindow()?.webContents.send(channel, data);
  wsControlClients.forEach((ws) => sendEvent(ws, channel, data));
}

// Media selection events (wallpaper/video) need a different payload per
// transport: Electron windows expect an absolute filesystem path, WS clients
// need a "/media/..." URL served by localServer.js. `relativePath` is the
// path as stored in config.json (relative to the data folder).
function sendMediaToDisplay(channel, relativePath, dataFolderPath) {
  const normalized = relativePath.replace(/\\/g, "/");

  getElectronSecondWindow()?.webContents.send(
    channel,
    path.join(dataFolderPath, relativePath)
  );

  const webUrl = `/media/${normalized}`;
  wsDisplayClients.forEach((ws) => sendEvent(ws, channel, webUrl));
}

module.exports = {
  configureElectronWindows,
  registerWsClient,
  toDisplay,
  toControl,
  sendMediaToDisplay,
  sendEventToClient: sendEvent,
};
