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
//     - a channel that actually needs credentials (save-camera holds RTSP
//       credentials; restart-camera-service restarts the camera bridge)
//       gets swept out of ADMIN_ONLY_CHANNELS along with it, or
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

test("the camera channels that hold real credentials are still admin-only", () => {
  // save-camera holds RTSP credentials; restart-camera-service restarts the
  // camera bridge. Both must stay gated, or "reorder-cameras is now open"
  // reads as "camera stuff is now open".
  assert.equal(ADMIN_ONLY_CHANNELS.has("save-camera"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("restart-camera-service"), true);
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

test("lights: choosing the room's bulbs is gated, switching them is pinned to the room", () => {
  // save-room-lights writes the list that light-set checks every command
  // against - it IS the allow-list - so it sits with save-ha-links behind the
  // password. light-set changes what the players see right now, so like
  // camera-ptz it may not be redirected at another room by the envelope, but
  // an operator needs no password to flick the bulb in front of them.
  assert.equal(ADMIN_ONLY_CHANNELS.has("save-room-lights"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("light-set"), false);
  assert.equal(ROOM_LOCKED_CHANNELS.has("light-set"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-room-lights"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-available-lights"), false);
});
