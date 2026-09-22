// ipc/inventoryHandlers.js
//
// The main-process half of the inventory manager: what the venue physically
// owns (props, keys, padlocks, torches, spare fuses) and what state each item
// is in. One flat list for the whole venue, with an optional `roomId` on each
// item, because a prop moves between rooms far more often than it is retired -
// modelling it as a per-room collection would mean a move was a delete plus an
// add, and the item's history would restart every time it was carried down the
// corridor.
//
// This file is a THIN dispatch table, exactly like the staff channels in
// sessionHandlers.js. All the policy - validation, id allocation, the
// duplicate-name rule - lives in analytics/inventoryService.js, and the file
// itself is owned solely by storage/sessionStore.js. Nothing here caches: two
// control clients (a browser on the floor and the Electron console in the
// office) can both have the page open, and an item one of them flags as broken
// has to be visible to the other on its next refresh.
//
// There is no `register(ipcMain)` here, unlike sessionHandlers.js. Every
// renderer in this app - including the Electron windows, which main.js points
// at `localServer.origin` rather than loading from disk - reaches the main
// process over the WebSocket invoke envelope in server/localServer.js. A
// second Electron-only binding would be dead code with its own drift risk.

const inventoryService = require("../analytics/inventoryService.js");

// Cross-room by design, so none of these is listed in a room-scoped set: an
// item's room is a FIELD on the record, not the socket's connected room. A GM
// standing in one room must be able to see and correct the whole venue's list,
// which is the same reason the staff channels are cross-room.
const invokeHandlers = {
  "get-inventory": async () => inventoryService.listInventory(),

  // What is running out, and what is broken - a deliberately small payload,
  // because unlike the others this one is POLLED: the Rooms page asks for it
  // on a timer so the bell in its title bar is current for whoever walks past.
  // It carries no notes and no timestamps for that reason, and it is not
  // admin-gated: the entire point of the alert is that the Game Master on
  // shift sees it, and a notification behind a password is not a notification.
  "get-inventory-alerts": async () => inventoryService.getAlerts(),

  // Read-only and, like the alerts, NOT admin-gated. It reports on stock the
  // Game Master can already see item by item on the same page - showing them
  // the average of numbers they are looking at anyway protects nothing, and a
  // password between an operator and "which props do we keep running out of"
  // is friction that just means nobody ever asks the question.
  //
  // Unlike get-inventory-alerts this one is NOT polled: it is built on demand
  // when the panel opens, because it replays the whole change log and there is
  // no reason to pay for that on a timer nobody is watching.
  "get-inventory-analytics": async () => inventoryService.getAnalytics(),
  "add-inventory-item": async (payload) => inventoryService.addItem(payload),
  "update-inventory-item": async (payload) => inventoryService.updateItem(payload),
  "delete-inventory-item": async (payload) => inventoryService.removeItem(payload),

  // The venue-wide review date rides the same open, cross-room treatment as
  // the rest of this file (see server/localServer.js ADMIN_ONLY_CHANNELS):
  // any operator on shift may read or update it, from any room.
  "get-inventory-review": async () => inventoryService.getReview(),
  "save-inventory-review": async (payload) => inventoryService.saveReview(payload),
};

module.exports = {
  invokeHandlers,
};
