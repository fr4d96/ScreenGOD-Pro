// The two WebSocket channel gates in server/localServer.js, after
// reorder-cameras moved from one to the other.
//
// WHY THIS FILE EXISTS
//   ADMIN_ONLY_CHANNELS and ROOM_LOCKED_CHANNELS decide, per channel, who may
//   send it and which room it may act on. "reorder-cameras" - dragging a
//   camera tile to change the order a room's wall is drawn in - used to sit
//   in ADMIN_ONLY_CHANNELS purely by association with the other camera
//   channels, even though it carries no credentials and defines nothing: its
//   payload is just a list of camera ids the room already has. That made a
//   Game Master ask for the admin password to do something that protected
//   nothing. It has moved to ROOM_LOCKED_CHANNELS instead: any operator can
//   send it now, but it always acts on the room the socket is actually
//   connected to, never a room named in the message envelope - so a GM can
//   rearrange the wall in front of them, not the one down the corridor
//   another GM is mid-game on.
//
//   These are pure data assertions against the exported Sets - no server or
//   socket involved. They exist so that:
//     - reorder-cameras never quietly drifts back to admin-only (re-adding
//       the friction this change removed), or
//     - reorder-cameras loses its room lock (letting an operator repaint
//       another room's wall), or
//     - save-camera / delete-camera (opened to operators on purpose) lose
//       their room lock, or restart-camera-service (restarts the camera
//       bridge for every room) gets swept out of ADMIN_ONLY_CHANNELS, or
//     - the core admin list (room/venue-shaping channels) gets quietly
//       trimmed, or
//     - a channel ends up in BOTH sets at once, which the enforcement order
//       in localServer.js would turn into a silent contradiction: the admin
//       refusal is checked first, so a channel that is both admin-only and
//       room-locked would have its room lock code path dead - never reached
//       for a non-admin caller, since they are refused before that check
//       ever runs.

const test = require("node:test");
const assert = require("node:assert/strict");

const { ADMIN_ONLY_CHANNELS, ROOM_LOCKED_CHANNELS } = require("../server/localServer.js");

test("reorder-cameras no longer needs the admin password", () => {
  assert.equal(ADMIN_ONLY_CHANNELS.has("reorder-cameras"), false);
});

test("reorder-cameras is pinned to the operator's own room", () => {
  assert.equal(ROOM_LOCKED_CHANNELS.has("reorder-cameras"), true);
});

test("adding, editing and deleting a camera no longer need the admin password", () => {
  // A deliberate venue decision: managing a room's cameras is a Game Master
  // job. save-camera's password travels in only, so nothing stored leaks.
  assert.equal(ADMIN_ONLY_CHANNELS.has("save-camera"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("delete-camera"), false);
});

test("adding, editing and deleting a camera are pinned to the operator's own room", () => {
  assert.equal(ROOM_LOCKED_CHANNELS.has("save-camera"), true);
  assert.equal(ROOM_LOCKED_CHANNELS.has("delete-camera"), true);
});

test("restarting the camera bridge is still admin-only", () => {
  // It restarts every room's cameras at once, so opening save-camera must
  // not read as "camera stuff is now open".
  assert.equal(ADMIN_ONLY_CHANNELS.has("restart-camera-service"), true);
});

test("force-end-game is admin-only and is NOT room-locked", () => {
  // The one channel that has to reach OUT of the socket's own room: an admin
  // on the Rooms page ends a game in a room that page is not connected to.
  // The room lock is what every other cross-room channel uses to stay honest,
  // so the pair of assertions is the whole design:
  //
  //   - drop it from ADMIN_ONLY_CHANNELS and any operator on any console can
  //     stop a game in a room down the corridor, with a team inside it;
  //   - add it to ROOM_LOCKED_CHANNELS and it can only ever act on the
  //     caller's own room, which is the one thing it exists to do differently.
  assert.equal(ADMIN_ONLY_CHANNELS.has("force-end-game"), true);
  assert.equal(ROOM_LOCKED_CHANNELS.has("force-end-game"), false);
});

test("the rest of the admin list has not been quietly emptied", () => {
  for (const channel of [
    "create-room",
    "set-active-room",
    "approve-pending",
    "update-install",
  ]) {
    assert.equal(ADMIN_ONLY_CHANNELS.has(channel), true, `${channel} should still require admin`);
  }
});

test("a channel in BOTH lists means admin-only AND still pinned to its own room", () => {
  // Not a contradiction, and not dead code, though it reads like both at a
  // glance. The admin gate is `ADMIN_ONLY_CHANNELS.has(channel) &&
  // needsApproval`, and needsApproval is `adminEnabled() && !isElevated(ws)` -
  // so it refuses the UNELEVATED only. An admin who has entered the password
  // passes it and then meets the room lock, which is where the second list
  // does its work: "only an admin may do this, and even they must do it from
  // that room's own connection."
  //
  // assign-room-media is the one channel that wants both today - it points a
  // room at a different intro video or music bed, which is an admin decision
  // AND one that must land on the room the console is actually driving. It is
  // asserted by name so that a future reader who spots the overlap and assumes
  // it is a mistake has to delete this test, and read this comment, first.
  const overlap = [...ADMIN_ONLY_CHANNELS].filter((channel) => ROOM_LOCKED_CHANNELS.has(channel));
  assert.deepEqual(overlap, ["assign-room-media"]);

  // reorder-cameras is deliberately NOT one of them: it left the admin list
  // entirely, and the room lock is now the only thing holding it.
  assert.equal(ADMIN_ONLY_CHANNELS.has("reorder-cameras"), false);
});

test("inventory: nothing is admin-gated - adding, editing and removing are all open", () => {
  // Inventory is only worth having if it is kept current by whoever is on
  // shift: the padlock jammed, mark it broken; the delivery arrived, add the
  // spares; the hasp snapped, bin it and take it off the list. Anything behind
  // the password mostly does not get logged, and a stale inventory is worse
  // than none because it still reads as authoritative. Same trade-off as
  // reorder-cameras above.
  //
  // add and delete USED to be gated (they change what the venue owns, which
  // looked like the same class of statement as creating a room). That made
  // the list change only when an admin was standing there, so it drifted, and
  // the gate came off on 2026-09-22. This test pins that it stays off - a
  // later reader looking at "delete has no undo" will be tempted to put it
  // back; the event log in analytics/inventoryService.js is what keeps the
  // history, not the password.
  assert.equal(ADMIN_ONLY_CHANNELS.has("add-inventory-item"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("update-inventory-item"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("delete-inventory-item"), false);

  // The read-only channels are open for the same reason. The bell exists to
  // be seen by whoever is on shift, and a notification behind a password is
  // not a notification; the analytics report only averages numbers the same
  // operator is already looking at item by item on the same page.
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-inventory"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-inventory-alerts"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-inventory-analytics"), false);

  // The venue-wide review date/reminder is open too, same reasoning: it is
  // read by the same bell and saved by whoever just walked the list.
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-inventory-review"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("save-inventory-review"), false);

  // Cross-room on purpose: an item's room is a field on the record, not the
  // socket's connected room, so pinning these to one room would stop a GM
  // seeing or correcting the rest of the venue's list.
  for (const channel of [
    "get-inventory",
    "get-inventory-alerts",
    "get-inventory-analytics",
    "add-inventory-item",
    "update-inventory-item",
    "delete-inventory-item",
    "get-inventory-review",
    "save-inventory-review",
  ]) {
    assert.equal(ROOM_LOCKED_CHANNELS.has(channel), false, `${channel} should not be room-locked`);
  }
});

test("lights: choosing the room's bulbs is gated, switching them is pinned to the room", () => {
  // save-room-lights writes the list that light-set checks every command
  // against - it IS the allow-list - so it sits with save-ha-links behind the
  // password. light-set changes what the players see right now, so like
  // camera-ptz it may not be redirected at another room by the envelope, but
  // an operator needs no password to flick the bulb in front of them.
  assert.equal(ADMIN_ONLY_CHANNELS.has("save-room-lights"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("light-set"), false);
  assert.equal(ROOM_LOCKED_CHANNELS.has("light-set"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("light-effect"), false);
  assert.equal(ROOM_LOCKED_CHANNELS.has("light-effect"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("light-cleaning"), false);
  assert.equal(ROOM_LOCKED_CHANNELS.has("light-cleaning"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-room-lights"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-available-lights"), false);
});
