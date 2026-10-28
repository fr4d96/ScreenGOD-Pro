// Phase R6 wording tests. Run with:  npm test
//
// The DOM half of the relay panel has no test runner in this project. This
// half - the wording and grouping - is where every rule that matters lives, so
// it is the half worth pinning down.
//
// The rule under test throughout: the board reports NOTHING, so no string here
// may read as a measurement.

const test = require("node:test");
const assert = require("node:assert/strict");

const fmt = require("./relayFormat.js");

const AT = "2026-09-10T19:42:00.000Z";
const NOW = new Date("2026-09-10T20:00:00.000Z");

function lock(overrides = {}) {
  return {
    id: "lock.piano-door",
    label: "Piano Door",
    kind: "lock",
    channel: 3,
    restingState: "on",
    enabled: true,
    canFire: true,
    commandedState: "unknown",
    commandedAt: null,
    ...overrides,
  };
}

function door(overrides = {}) {
  return {
    id: "door.exit.maglock",
    label: "Exit",
    kind: "door",
    channel: 2,
    restingState: "on",
    enabled: true,
    signedOff: false,
    canFire: false,
    commandedState: "unknown",
    commandedAt: null,
    ...overrides,
  };
}

test("nothing claims to have read the board", async (t) => {
  // The words that would turn a memory into a measurement.
  const FORBIDDEN = [/\bis open\b/i, /\bis closed\b/i, /\bis locked\b/i, /\bOPEN\b/, /\bCLOSED\b/];

  await t.test("no state string ever uses them", () => {
    const samples = [
      lock({ commandedState: "on", commandedAt: AT }),
      lock({ commandedState: "off", commandedAt: AT }),
      lock(),
      door({ commandedState: "on", commandedAt: AT, signedOff: true, canFire: true }),
    ];
    for (const channel of samples) {
      const { text } = fmt.describeCommanded(channel, NOW);
      for (const pattern of FORBIDDEN) {
        assert.equal(pattern.test(text), false, `"${text}" must not match ${pattern}`);
      }
    }
  });

  await t.test("a known state always carries the word sent, and a time", () => {
    const { text } = fmt.describeCommanded(lock({ commandedState: "on", commandedAt: AT }), NOW);
    assert.match(text, /sent/);
    assert.match(text, /\d{1,2}:\d{2}/);
  });

  // After a restart every channel is unknown, and that is correct rather than
  // an error - so it gets its own honest wording.
  await t.test("unknown is a first-class state, and says why", () => {
    const result = fmt.describeCommanded(lock(), NOW);
    assert.equal(result.isUnknown, true);
    assert.match(result.text, /Unknown/);
    assert.match(result.text, /since ScreenGod started/);
  });

  await t.test("an unparseable timestamp degrades rather than printing junk", () => {
    const { text } = fmt.describeCommanded(lock({ commandedState: "on", commandedAt: "not a date" }), NOW);
    assert.equal(text.includes("Invalid"), false);
    assert.equal(text.includes("NaN"), false);
  });
});

test("held channels", async (t) => {
  await t.test("resting means locked, the other way means released", () => {
    assert.match(fmt.describeCommanded(lock({ commandedState: "on", commandedAt: AT }), NOW).text, /^Locked/);
    assert.match(fmt.describeCommanded(lock({ commandedState: "off", commandedAt: AT }), NOW).text, /^Released/);
  });

  // Which relay state holds a thing shut is an NO/NC wiring fact.
  await t.test("a lock wired to rest off reads the other way round", () => {
    const inverted = lock({ restingState: "off" });
    assert.equal(fmt.describeHeldState(inverted, "off"), "Locked");
    assert.equal(fmt.describeHeldState(inverted, "on"), "Released");
  });

  await t.test("two segments, and the commanded one is marked", () => {
    const segments = fmt.segmentsFor(lock({ commandedState: "on" }));
    assert.deepEqual(segments.map((s) => s.label), ["Lock", "Release"]);
    assert.deepEqual(segments.map((s) => s.commanded), [true, false]);
  });

  // The reason this is two segments rather than one flip-flop button: with an
  // unknown state a single toggle would have to guess which way it points.
  await t.test("with an unknown state NEITHER segment is marked", () => {
    const segments = fmt.segmentsFor(lock());
    assert.deepEqual(segments.map((s) => s.commanded), [false, false]);
  });

  await t.test("each segment sends an explicit state, not a flip", () => {
    const segments = fmt.segmentsFor(lock({ restingState: "on" }));
    assert.equal(segments[0].state, "on");
    assert.equal(segments[1].state, "off");
  });
});

test("authoritative state - the board beats our memory", async (t) => {
  await t.test("an observed on/off wins even when commanded disagrees", () => {
    const channel = lock({ commandedState: "on", observedState: "off" });
    assert.deepEqual(fmt.authoritativeState(channel), { state: "off", source: "observed" });
  });

  await t.test("falls back to commanded when the board has not been asked", () => {
    const channel = lock({ commandedState: "on", observedState: "unknown" });
    assert.deepEqual(fmt.authoritativeState(channel), { state: "on", source: "commanded" });
  });

  await t.test("falls back to commanded when observedState is absent entirely", () => {
    // A channel object from before this session ever called readBoardState().
    const channel = lock({ commandedState: "off" });
    assert.deepEqual(fmt.authoritativeState(channel), { state: "off", source: "commanded" });
  });

  await t.test("unknown/none when neither side has an opinion", () => {
    const channel = lock({ commandedState: "unknown", observedState: "unknown" });
    assert.deepEqual(fmt.authoritativeState(channel), { state: "unknown", source: "none" });
  });
});

test("states disagree - flagged, never papered over", async (t) => {
  await t.test("true when both sides are known and differ", () => {
    assert.equal(fmt.statesDisagree(lock({ commandedState: "on", observedState: "off" })), true);
  });

  await t.test("false when both sides are known and agree", () => {
    assert.equal(fmt.statesDisagree(lock({ commandedState: "on", observedState: "on" })), false);
  });

  await t.test("false when the board has not been asked, even if it would differ", () => {
    assert.equal(fmt.statesDisagree(lock({ commandedState: "on", observedState: "unknown" })), false);
  });

  await t.test("false when commandedState itself is unknown", () => {
    assert.equal(fmt.statesDisagree(lock({ commandedState: "unknown", observedState: "off" })), false);
  });

  await t.test("false when neither side has an opinion", () => {
    assert.equal(fmt.statesDisagree(lock()), false);
  });
});

test("doors", async (t) => {
  await t.test("an unsigned door explains what would unblock it", () => {
    const reason = fmt.blockedReason(door());
    assert.match(reason, /not been signed off/);
    assert.match(reason, /door register/);
    assert.match(reason, /power-cut drill/);
  });

  await t.test("a signed-off door is not blocked", () => {
    assert.equal(fmt.blockedReason(door({ signedOff: true, canFire: true })), null);
  });

  await t.test("a disabled channel says so", () => {
    assert.match(fmt.blockedReason(lock({ enabled: false, canFire: false })), /Disabled/);
  });

  // Removed deliberately: a dialog between a GM and a door release is friction
  // at the worst possible moment. The sign-off gate is the check that counts.
  await t.test("nothing asks before it acts, doors included", () => {
    assert.equal(fmt.confirmationFor(lock(), "on"), null);
    assert.equal(fmt.confirmationFor(lock(), "off"), null);
    assert.equal(fmt.confirmationFor(door({ signedOff: true, canFire: true }), "off"), null);
  });
});

test("grouping", async (t) => {
  // A GM reaching for a cabinet must not land on a door, and burying doors
  // under a list of locks is how that happens.
  await t.test("doors come first, then locks", () => {
    const groups = fmt.groupChannels([lock(), door()]);
    assert.deepEqual(groups.map((g) => g.title), ["Doors", "Locks"]);
  });

  await t.test("empty groups do not appear", () => {
    const groups = fmt.groupChannels([lock()]);
    assert.deepEqual(groups.map((g) => g.title), ["Locks"]);
  });

  // A room saved before "prop" was retired, seen by a renderer that has not
  // reloaded yet, must not render a group this panel no longer draws.
  await t.test("a leftover prop is not grouped", () => {
    assert.deepEqual(fmt.groupChannels([{ id: "prop.bomb", kind: "prop" }]), []);
  });

  await t.test("junk in the channel list does not crash the panel", () => {
    assert.deepEqual(fmt.groupChannels(null), []);
    assert.deepEqual(fmt.groupChannels([null, undefined, {}]), []);
  });
});

test("the audit tail", async (t) => {
  const entry = {
    at: AT,
    state: "on",
    semanticChannel: "lock.bomb",
    physicalChannel: 4,
    origin: "remote",
    client: "192.168.1.22",
  };

  await t.test("a line carries its outcome, and failure carries the reason", () => {
    assert.match(fmt.describeAuditLine({ ...entry, outcome: "sent" }, NOW).text, /sent/);

    const failed = fmt.describeAuditLine(
      { ...entry, outcome: "failed", error: "EHOSTUNREACH" },
      NOW,
    );
    assert.match(failed.text, /FAILED/);
    assert.match(failed.text, /EHOSTUNREACH/);
    assert.equal(failed.tone, "failed");

    // Neither rounds to the other.
    const pending = fmt.describeAuditLine({ ...entry, outcome: "pending" }, NOW);
    assert.match(pending.text, /unknown/);
    assert.equal(pending.tone, "unknown");
  });

  // A log line from before outcomes existed has none. It is not evidence of
  // success, so it must not read as success.
  await t.test("an entry with no outcome reads as unknown, never as sent", () => {
    const legacy = fmt.describeAuditLine(entry, NOW);
    assert.equal(legacy.tone, "unknown");
    assert.equal(/\bsent\b/.test(legacy.text), false);
  });

  await t.test("a line carries channel, state, origin and where from", () => {
    const line = fmt.describeAuditLine(entry, NOW);
    assert.match(line.text, /lock\.bomb/);
    assert.match(line.text, /ch4/);
    assert.match(line.text, /ON/);
    assert.match(line.text, /remote/);
    assert.match(line.text, /192\.168\.1\.22/);
  });

  await t.test("remote commands are flagged for the eye", () => {
    assert.equal(fmt.describeAuditLine(entry, NOW).isRemote, true);
    assert.equal(fmt.describeAuditLine({ ...entry, origin: "on-site" }, NOW).isRemote, false);
  });

  // A log line from yesterday reading "19:42" is worse than no time at all.
  // Asserted without assuming a date order - "Sep 09" and "09 Sep" are both
  // correct, and which one appears is the runner's locale, not our business.
  await t.test("an entry from another day carries its date", () => {
    const sameDay = fmt.formatSentTime("2026-09-10T19:42:00.000Z", NOW);
    const otherDay = fmt.formatSentTime("2026-09-08T19:42:00.000Z", NOW);
    assert.notEqual(otherDay, sameDay);
    assert.ok(otherDay.length > sameDay.length, "it carries more than a time");
    assert.match(otherDay, /[A-Za-z]{3}/, "and that extra part names a month");
  });
});

test("boardView shows one board at a time", async (t) => {
  const { boardView } = require("./relayFormat.js");
  const status = {
    board: { name: "Front" },
    board2: { name: "Vault" },
    hasPassword: true,
    hasPassword2: false,
    channels: [
      { id: "lock.a", channel: 3, board: 1 },
      { id: "lock.b", channel: 3, board: 2 },
      { id: "lock.old", channel: 4 },
    ],
  };

  await t.test("board 1 view: its channels (a missing board is board 1) and an arrow to board 2", () => {
    const view = boardView(status, 1);
    assert.deepEqual(view.channels.map((c) => c.id), ["lock.a", "lock.old"]);
    assert.equal(view.hasPassword, true);
    assert.deepEqual(view.pager, { target: 2, label: "Vault →", number: 1, here: "Front", to: "Vault" });
  });

  await t.test("board 2 view: only its channels, its password flag, an arrow back", () => {
    const view = boardView(status, 2);
    assert.deepEqual(view.channels.map((c) => c.id), ["lock.b"]);
    assert.equal(view.board.name, "Vault");
    assert.equal(view.hasPassword, false);
    assert.deepEqual(view.pager, { target: 1, label: "← Front", number: 2, here: "Vault", to: "Front" });
  });

  await t.test("a one-board room has no pager and always views board 1", () => {
    const view = boardView({ board: { name: "Front" }, channels: [{ id: "lock.a", board: 1 }] }, 2);
    assert.equal(view.number, 1);
    assert.equal(view.pager, null);
    assert.equal(view.channels.length, 1);
  });
});
