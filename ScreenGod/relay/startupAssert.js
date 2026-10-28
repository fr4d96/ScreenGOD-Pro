// Reading every board's actual relay state when ScreenGod starts.
//
// WHAT THIS USED TO DO, AND WHY IT CHANGED - 2026-09-17
//
// Until today this file SENT. It drove every channel to its configured
// restingState at startup, because the board could not be asked what state it
// was in and "establish a known state" was the only option available.
//
// The board can now be asked. relay/lonhandStatus.js found a status read on the
// board's HTTP bridge, so startup reads instead of writing, on Fred's ask. That
// is a strictly smaller action: reading changes nothing physical, where the old
// behaviour re-locked every held channel - including, after a mid-game restart,
// cabinets and doors a team had already earned.
//
// WHAT IT GIVES UP, SAID OUT LOUD
//
// ScreenGod no longer guarantees "everything is locked" after a restart. A lock
// left released by the previous session stays released. That is a real change
// in guarantee and it was made deliberately: the GM panel now SHOWS which
// channels are released, so an open cabinet is visible rather than silently
// closed. Visible truth was judged better than an invisible corrective action -
// particularly one that fires relays as a side effect of an app launch.
//
// The startup log names every channel it finds OFF for the same reason.
//
// WHAT IT SENDS: nothing. The only traffic is the status read, which is the
// same request the board's own web page makes every 1.5 seconds. See
// lonhandStatus.js for why only UWHEXVAL=0 may ever be sent that way.
//
// The module and the RELAY_ASSERT_ON_STARTUP env flag keep their old names on
// purpose: room PCs already have that name in their .env, and renaming it would
// silently turn this off on machines that are already installed.
//
// WHY THIS IS A SEPARATE FILE
//
// It reverses a deliberate rule, and a reversal should be visible rather than
// buried in main.js. RELAY_PLAN.md R4 says the relay service never acts on its
// own. Reading is a far smaller reversal than writing was, but it is still the
// app doing something no human asked for in that moment, so it stays here where
// it can be seen.

const DEFAULT_TIMEOUT_MS = 15000;

// Logs one board's reading and returns its { on, off } counts. `which` is ""
// for a one-board room (the log line it always had) and "board 1 "/"board 2 "
// when a room has two, so the operator knows which board to walk over to.
function logBoard(label, reading, which) {
  const on = Object.values(reading.outputs || {}).filter((v) => v === "on").length;
  const off = Object.values(reading.outputs || {}).filter((v) => v === "off").length;
  console.log(`${label} ${which}Board state read: ${on} on, ${off} off (mask ${reading.mask})`);

  // WHICH channels are sitting released, not just how many. A count tells an
  // operator nothing; naming the channel tells them what to walk over and
  // check before a team goes in.
  for (const [channel, value] of Object.entries(reading.outputs || {})) {
    if (value === "off") console.log(`${label}   ${which}channel ${channel} is OFF (released)`);
  }
  return { on, off };
}

// Per room, so one unreachable board cannot hold up the others or the app.
async function assertRoom(relayService, room, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const label = `[relay:${room.id}]`;

  // Deliberately NOT unref()'d. The timeout exists for a board that is switched
  // off - and a dead board may leave nothing else holding the event loop open.
  // An unref'd timer is exactly the one Node will not wait for, so the process
  // could exit with this race still pending: the case it exists to catch is the
  // case it would silently fail to. It cannot keep anything alive for long
  // either way - `finally` clears it the moment the race settles, and it settles
  // within timeoutMs by construction.
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });

  try {
    const outcome = await Promise.race([relayService.readBoardState(room), timeout]);

    if (outcome && outcome.timedOut) {
      // A venue board that is switched off or unplugged. Worth a line, never
      // worth delaying the console for - the room is still fully operable by
      // hand, which is exactly what it was before this existed.
      console.warn(`${label} Board state not read within ${timeoutMs}ms - continuing.`);
      return { roomId: room.id, timedOut: true, read: false, sent: 0, skipped: 0, failed: 0 };
    }

    // A room with a second board comes back as board 1's result with
    // `board2` attached. Board 1's readings are still good when board 2 alone
    // failed, so log what was read before deciding the whole read failed.
    const second = outcome && outcome.board2 ? outcome.board2 : null;
    if (outcome && outcome.outputs && second && second.ok !== true) {
      logBoard(label, outcome, "");
    }

    if (!outcome || outcome.ok !== true) {
      // A board that is off, unreachable, or rejecting the web password. Not
      // fatal and not worth acting on: an unread board leaves every channel
      // reading "unknown", which is the truth.
      const why = outcome && outcome.error ? outcome.error : "no board configured";
      console.log(`${label} Board state not read: ${why}`);
      return { roomId: room.id, read: false, error: why, sent: 0, skipped: 0, failed: 0 };
    }

    const first = logBoard(label, outcome, second ? "board 1 " : "");
    let { on, off } = first;
    if (second) {
      const other = logBoard(label, second, "board 2 ");
      on += other.on;
      off += other.off;
    }
    return { roomId: room.id, read: true, on, off, sent: 0, skipped: 0, failed: 0 };
  } catch (error) {
    // Never fatal. A relay problem must not stop the console coming up; a room
    // with no relays still runs a game.
    console.warn(`${label} Could not read board state: ${error.message}`);
    return { roomId: room.id, read: false, error: error.message, sent: 0, skipped: 0, failed: 0 };
  } finally {
    clearTimeout(timer);
  }
}

// Every room, in parallel: each board is a separate TCP connection and a slow
// one should not queue behind another.
async function assertAllRooms(relayService, rooms, options = {}) {
  if (!relayService || !Array.isArray(rooms) || rooms.length === 0) return [];
  return Promise.all(rooms.map((room) => assertRoom(relayService, room, options)));
}

module.exports = { assertRoom, assertAllRooms, DEFAULT_TIMEOUT_MS };
