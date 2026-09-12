// Bringing every relay to its resting state when ScreenGod starts.
//
// WHY THIS IS A SEPARATE FILE
//
// It reverses a deliberate rule, and a reversal should be visible rather than
// buried in main.js. RELAY_PLAN.md R4 says the relay service never acts on its
// own - "no automatic behaviour of any kind - no startup assertion". That was
// the right call while the protocol was unproven: it kept a untested board from
// being driven by anything except a human pressing something.
//
// The boards have since been driven at the venue, and the operator's ask is the
// opposite one: after a restart, the room should be in its known state without
// somebody walking round pressing eight buttons per room.
//
// WHAT IT ACTUALLY SENDS
//
// Each channel's OWN `restingState`, not a blanket "on". Those happen to be
// identical today - every channel in both rooms rests on - but they are not the
// same instruction. `restingState` is a fact about a channel that the config
// has always carried; blanket-on is an assumption that stops being true the
// first time a channel is configured to rest off. Sending the config means this
// keeps working without anybody remembering this file exists.
//
// Props are excluded by restingStates() itself - firing every prop at startup
// would set the whole room off - and gated doors are skipped rather than
// attempted.
//
// `onlyUnknown: false`, AND WHY THAT IS THE SHARP EDGE
//
// RelayService remembers what it commanded, and rebuilds that memory from the
// audit log on restart precisely so a restart does NOT re-assert - its own
// comment says the earlier in-memory version "meant every restart made every
// channel unknown, and the lock sweep then re-locked cabinets a team had
// already opened".
//
// "Always set the relays at startup" is a request to do exactly that thing on
// purpose. With onlyUnknown:true nothing would fire on a venue that has ever
// run before, because every channel is already remembered - measured on the
// real config: 0 sent, 15 skipped as "already commanded this session".
//
// So this passes false, and the consequence is real: restart ScreenGod during
// a game and every signed-off door and lock goes back to resting, including
// ones a team has already earned. The update button restarts the app, so that
// covers installing an update mid-game.
//
// What still cannot happen: an unsigned door is refused by canFire() no matter
// what is passed here. That gate is not ours to override.

const DEFAULT_TIMEOUT_MS = 15000;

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
    const outcome = await Promise.race([
      relayService.applyRestingStates(room, { source: "startup" }, { onlyUnknown: false }),
      timeout,
    ]);

    if (outcome && outcome.timedOut) {
      // A venue board that is switched off or unplugged. Worth a line, never
      // worth delaying the console for - the room is still fully operable by
      // hand, which is exactly what it was before this existed.
      console.warn(`${label} Resting states not confirmed within ${timeoutMs}ms - continuing.`);
      return { roomId: room.id, timedOut: true, sent: 0, skipped: 0, failed: 0 };
    }

    const results = Array.isArray(outcome) ? outcome : [];
    const skipped = results.filter((r) => r.skipped).length;
    const failed = results.filter((r) => !r.skipped && r.ok === false).length;
    const sent = results.length - skipped - failed;

    if (results.length === 0) {
      // No board configured for this room. Not a fault - most rooms will not
      // have one until somebody wires it.
      return { roomId: room.id, sent: 0, skipped: 0, failed: 0 };
    }

    console.log(
      `${label} Startup resting states: ${sent} sent` +
        `${skipped ? `, ${skipped} skipped` : ""}${failed ? `, ${failed} FAILED` : ""}`
    );

    // WHY a channel was skipped, not just how many. "7 skipped" tells an
    // operator nothing; "door.exit is a door and has not been signed off"
    // tells them the exact thing standing between them and a working startup.
    for (const r of results) {
      if (r.skipped) console.log(`${label}   skipped ${r.channel}: ${r.skipped}`);
      else if (r.ok === false) console.warn(`${label}   FAILED ${r.channel}: ${r.error || "unknown error"}`);
    }
    return { roomId: room.id, sent, skipped, failed };
  } catch (error) {
    // Never fatal. A relay problem must not stop the console coming up; a room
    // with no relays still runs a game.
    console.warn(`${label} Could not apply resting states: ${error.message}`);
    return { roomId: room.id, error: error.message, sent: 0, skipped: 0, failed: 0 };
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
