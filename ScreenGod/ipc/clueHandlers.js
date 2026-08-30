// Shared clue logic used by the WebSocket router.
//
// PLAN.md Phase 3: this file used to register the Electron IPC handlers as
// well. Those are gone - every renderer, including Electron's own windows,
// now talks to server/localServer.js over WebSocket. What remains is the
// logic the router calls.
const roomRegistry = require("../server/roomRegistry.js");

// Extracted so the WS server can call the same logic directly instead of
// duplicating it. `room` defaults to the active room for the Electron path.
function getContainers(room) {
  try {
    const target = room || roomRegistry.getActiveRoom();
    const clues = target.readClues();

    if (!Array.isArray(clues)) {
      console.log("No clues data found");
      return [];
    }

    return clues
      .filter((container) => container.uniqueID)
      .map((container) => ({
        id: container.uniqueID,
        name: container.name || `Container ${container.uniqueID}`,
      }));
  } catch (error) {
    console.error("Error getting containers:", error);
    return [];
  }
}

module.exports = { getContainers };
