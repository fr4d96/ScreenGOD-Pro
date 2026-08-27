const path = require("path");
const roomRegistry = require("./roomRegistry.js");

// Single place that knows how to reach every connected "control" or
// "display" client, regardless of whether it's an Electron BrowserWindow
// (talking over IPC) or a plain browser tab (talking over WebSocket). Both
// ipc/mediaHandlers.js and server/localServer.js send through here instead
// of touching a window or a socket directly, so an event sent by either
// transport reaches every client on the other transport too.
//
// PLAN.md Phase 2: every send is now scoped to a Room. The client sets live
// on the Room itself (room.controlClients / room.displayClients) rather than
// in module-level globals, and the Electron windows - which still belong to
// exactly one room until Phase 3 - only receive events for the ACTIVE room.
// Without that check, a clue sent to a background room would appear on the
// on-site display of whichever room the operator machine is showing.

let getElectronMainWindow = () => null;
let getElectronSecondWindow = () => null;

// Called once from main.js after the Electron windows are created.
function configureElectronWindows({ getMainWindow, getSecondWindow }) {
  getElectronMainWindow = getMainWindow;
  getElectronSecondWindow = getSecondWindow;
}

// Called by localServer.js when a WS client identifies its role and room.
function registerWsClient(ws, role, room) {
  const set =
    role === "display"
      ? room.displayClients
      : role === "preview"
      ? room.previewClients
      : room.controlClients;

  set.add(ws);
  ws.on("close", () => {
    room.controlClients.delete(ws);
    room.displayClients.delete(ws);
    room.previewClients.delete(ws);
  });
}

function sendEvent(ws, channel, data) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type: "event", channel, data }));
  }
}

function isActive(room) {
  return room && room.id === roomRegistry.getActiveRoom()?.id;
}

function resolve(room) {
  return room || roomRegistry.getActiveRoom();
}

// Send an event to every display client of `room` (plus Electron's
// secondWindow when that room is the active one).
function toDisplay(channel, data, room) {
  const target = resolve(room);
  if (!target) return;

  if (isActive(target)) {
    getElectronSecondWindow()?.webContents.send(channel, data);
  }
  target.displayClients.forEach((ws) => sendEvent(ws, channel, data));
  // Previews mirror the guest display exactly, so they get the same events.
  target.previewClients.forEach((ws) => sendEvent(ws, channel, data));
}

// Send an event to every control client of `room` (plus Electron's
// mainWindow when that room is the active one).
function toControl(channel, data, room) {
  const target = resolve(room);
  if (!target) return;

  if (isActive(target)) {
    getElectronMainWindow()?.webContents.send(channel, data);
  }
  target.controlClients.forEach((ws) => sendEvent(ws, channel, data));
}

// Media selection events (wallpaper/video) need a different payload per
// transport: Electron windows expect an absolute filesystem path, WS clients
// need a "/media/<roomId>/..." URL served by localServer.js. `relativePath`
// is the path as stored in the room's config.json (relative to the room
// folder).
function sendMediaToDisplay(channel, relativePath, room) {
  const target = resolve(room);
  if (!target) return;

  const normalized = relativePath.replace(/\\/g, "/");

  if (isActive(target)) {
    getElectronSecondWindow()?.webContents.send(
      channel,
      path.join(target.folderPath, relativePath)
    );
  }

  const webUrl = `/media/${target.id}/${normalized}`;
  target.displayClients.forEach((ws) => sendEvent(ws, channel, webUrl));
  target.previewClients.forEach((ws) => sendEvent(ws, channel, webUrl));
}

// Send an event to EVERY client of `room` - control and display alike.
// Used for the room clock, which both sides render (server/roomTimer.js).
function toRoom(channel, data, room) {
  toDisplay(channel, data, room);
  toControl(channel, data, room);
}

module.exports = {
  toRoom,
  configureElectronWindows,
  registerWsClient,
  toDisplay,
  toControl,
  sendMediaToDisplay,
  sendEventToClient: sendEvent,
};
