// Single place that knows how to reach every connected client of a room.
//
// PLAN.md Phase 3: the Electron windows are now ordinary WebSocket clients
// (loadURL + webShim.js), so this no longer special-cases them. Everything
// that used to exist purely to bridge Electron IPC to WS - the window getters,
// the "is this the active room?" gate, and the dual-payload media send - is
// gone. Routing is now just "which room is this client in".

const { mediaUrl } = require("./mediaUrl.js");

// A client on the SERVER PC itself, i.e. one of the Electron windows. Used for
// the few things that must play out of the venue's own machine rather than a
// remote operator's laptop - see toLocalControl().
function isLocal(ws) {
  return ws.isLocalClient === true;
}

// Called by localServer.js when a WS client identifies its role and room.
function registerWsClient(ws, role, room, { local = false } = {}) {
  ws.isLocalClient = local;

  const set =
    role === "display"
      ? room.displayClients
      : role === "preview"
      ? room.previewClients
      : room.controlClients;

  set.add(ws);
  ws.on("close", () => {
    room.controlClients.delete(ws);
    const wasDisplay = room.displayClients.delete(ws);
    room.previewClients.delete(ws);
    if (wasDisplay) sendDisplayStatus(room);
  });

  // Start waits for a guest display (control_section/displayWindow.js), so a
  // console has to know whether this room has one: told on connect, and again
  // whenever a display comes or goes. Previews do not count - a mirror in a
  // console is not a screen the players can see.
  if (role === "display") sendDisplayStatus(room);
  else if (role !== "preview") sendEvent(ws, "display-status", displayStatus(room));
}

function displayStatus(room) {
  return { displays: room.displayClients.size };
}

function sendDisplayStatus(room) {
  toControl("display-status", displayStatus(room), room);
}

function sendEvent(ws, channel, data) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type: "event", channel, data }));
  }
}

// Every display client of `room`, plus any control-panel previews mirroring it.
function toDisplay(channel, data, room) {
  if (!room) return;
  room.displayClients.forEach((ws) => sendEvent(ws, channel, data));
  room.previewClients.forEach((ws) => sendEvent(ws, channel, data));
}

// Every control client of `room`.
function toControl(channel, data, room) {
  if (!room) return;
  room.controlClients.forEach((ws) => sendEvent(ws, channel, data));
}

// Every control client of `room` except one - normally the client whose action
// caused the event, which already knows and would only be told to reload the
// board it just saved.
function toControlExcept(channel, data, room, exceptWs) {
  if (!room) return;
  room.controlClients.forEach((ws) => {
    if (ws !== exceptWs) sendEvent(ws, channel, data);
  });
}

// Every client of `room`, control and display alike. Used for the room clock,
// which both sides render (server/roomTimer.js).
function toRoom(channel, data, room) {
  toDisplay(channel, data, room);
  toControl(channel, data, room);
}

// Control clients running ON THE SERVER PC only.
//
// Ambient music and sound effects play through whichever machine's control
// panel is open, and that machine is wired to the venue's speakers. Sending
// them to every control client would make a remote operator's laptop start
// playing the room's audio - flagged as a deliberate gap since Phase 1 and
// still not the right behaviour. Phase 4/5 has to decide where room audio
// actually belongs (most likely the in-room display client); until then this
// keeps the existing behaviour exactly.
function toLocalControl(channel, data, room) {
  if (!room) return;
  room.controlClients.forEach((ws) => {
    if (isLocal(ws)) sendEvent(ws, channel, data);
  });
}

// Media selection events carry a URL the client can load. `relativePath` is the
// path as stored in the room's config.json (relative to the room folder).
function sendMediaToDisplay(channel, relativePath, room) {
  if (!room) return;
  toDisplay(channel, mediaUrl(room, relativePath), room);
}

// Media selection for every control client - used for the file-name labels
// beside the pickers, which every operator should see.
function sendMediaToControl(channel, relativePath, room) {
  if (!room) return;
  toControl(channel, mediaUrl(room, relativePath), room);
}

// Same, but restricted to the server PC (e.g. a label only it can act on).
function sendMediaToLocalControl(channel, relativePath, room) {
  if (!room) return;
  toLocalControl(channel, mediaUrl(room, relativePath), room);
}

module.exports = {
  registerWsClient,
  sendMediaToControl,
  toDisplay,
  toControl,
  toControlExcept,
  toRoom,
  toLocalControl,
  sendMediaToDisplay,
  sendMediaToLocalControl,
  sendEventToClient: sendEvent,
};
