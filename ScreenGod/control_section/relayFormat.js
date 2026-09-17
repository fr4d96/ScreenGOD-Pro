// Phase R6 (RELAY_PLAN.md): the wording and grouping rules for the relay panel.
//
// Split out from control_section/relay.js so it can be tested. The DOM half is
// untestable in this project (no browser test runner); this half is where every
// rule that matters actually lives, so this is the half worth pinning down.
//
// Loaded as a plain <script> in index.html AND required by the test file, so it
// publishes to `window` in a browser and to `module.exports` under Node.
//
// THE ONE RULE
//
// The board never reports anything. Everything below describes what ScreenGod
// last SENT. No function here may produce a word that reads as a measurement -
// no "is", no "open", no bare "ON". Every state string carries "sent" and a
// time, or says "unknown".

(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.relayFormat = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Order matters: doors first, because they are the ones a GM must not reach
  // for by accident, and burying them under a list of locks is how that
  // happens.
  const GROUPS = [
    { kind: "door", title: "Doors" },
    { kind: "lock", title: "Locks" },
  ];

  function groupChannels(channels) {
    const list = Array.isArray(channels) ? channels : [];
    return GROUPS.map((group) => ({
      ...group,
      channels: list.filter((channel) => channel && channel.kind === group.kind),
    })).filter((group) => group.channels.length > 0);
  }

  // "19:42" in the viewer's own locale. Date only when it was not today,
  // because "sent 19:42" on a log line from Tuesday is worse than no time.
  function formatSentTime(iso, now = new Date()) {
    if (!iso) return null;
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return null;
    const sameDay =
      at.getFullYear() === now.getFullYear() &&
      at.getMonth() === now.getMonth() &&
      at.getDate() === now.getDate();
    const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return sameDay ? time : `${at.toLocaleDateString([], { day: "2-digit", month: "short" })} ${time}`;
  }

  // What a held channel's relay state MEANS, given its wiring.
  //
  // restingState is the relay state that holds the thing shut, so the opposite
  // is released. Recorded per channel because which way round it goes is an
  // NO/NC wiring fact, not something to infer.
  function describeHeldState(channel, state) {
    const resting = channel.restingState === "off" ? "off" : "on";
    if (state !== "on" && state !== "off") return null;
    return state === resting ? "Locked" : "Released";
  }

  // The state line beside a channel. Never a claim about the world.
  function describeCommanded(channel, now = new Date()) {
    const state = channel.commandedState;
    if (state !== "on" && state !== "off") {
      return {
        text: "Unknown - nothing sent since ScreenGod started",
        isUnknown: true,
      };
    }

    const when = formatSentTime(channel.commandedAt, now);
    const suffix = when ? `, sent ${when}` : ", sent";

    const held = describeHeldState(channel, state);
    return { text: `${held}${suffix}`, isUnknown: false };
  }

  // What a GM should actually believe about a channel, when both a memory and
  // a measurement are on the table.
  //
  // observedState is the board's own answer, asked for over the HTTP bridge -
  // the closest thing this system has to ground truth about the relay coil,
  // though even that is not evidence a door is shut, only that the coil is
  // where the board says it is. commandedState is only ever our memory of what
  // we last told it. When the board has spoken, believe the board: it can see
  // things we cannot, such as someone flipping the relay from the vendor app,
  // a firmware input button, or the board rebooting and forgetting everything.
  // Only fall back to commandedState when nobody has asked the board yet this
  // session, or the ask failed - and even then, call it what it is.
  function authoritativeState(channel) {
    const observed = channel.observedState;
    if (observed === "on" || observed === "off") {
      return { state: observed, source: "observed" };
    }
    const commanded = channel.commandedState;
    if (commanded === "on" || commanded === "off") {
      return { state: commanded, source: "commanded" };
    }
    return { state: "unknown", source: "none" };
  }

  // True only when the board and our memory both have an opinion AND those
  // opinions conflict. Not a bug to hide - it is exactly the situation a GM
  // needs flagged, because it means something touched this channel outside
  // ScreenGod's own commands. Silent whenever either side is still unknown,
  // because "we haven't asked" and "we disagree" are not the same fact.
  function statesDisagree(channel) {
    const observed = channel.observedState;
    const commanded = channel.commandedState;
    const observedKnown = observed === "on" || observed === "off";
    const commandedKnown = commanded === "on" || commanded === "off";
    return observedKnown && commandedKnown && observed !== commanded;
  }

  // The two segments of a held channel's control. `commanded` marks which one
  // was last sent - and NEITHER when the state is unknown, which is why this is
  // two segments rather than one flip-flop button.
  function segmentsFor(channel) {
    const resting = channel.restingState === "off" ? "off" : "on";
    const released = resting === "on" ? "off" : "on";
    const state = channel.commandedState;
    return [
      { label: "Lock", state: resting, commanded: state === resting },
      { label: "Release", state: released, commanded: state === released },
    ];
  }

  // Why a channel cannot be fired, in words a GM can act on. null when it can.
  function blockedReason(channel) {
    if (channel.canFire) return null;
    if (channel.enabled === false) return "Disabled in relay settings.";
    if (channel.kind === "door" && !channel.signedOff) {
      return "This door has not been signed off. Complete the door register and the power-cut drill before ScreenGod can drive it.";
    }
    return "This channel cannot be driven.";
  }

  // Nothing here asks before it acts. Doors included.
  //
  // A door used to raise a confirmation. Fred's call, 2026-09-10, to remove it,
  // and it is the right one: the moment a GM most needs a door released is the
  // moment a dialog is worst, and a trained operator pressing a labelled door
  // control has already decided. Friction between an operator and an egress
  // door is not a safety feature.
  //
  // What still stands between software and a door is the SIGN-OFF gate in
  // RelayConfigStore.canFire() - a deliberate configuration act, made once,
  // in front of the register and after the power-cut drill. That is the check
  // that was ever worth having; a modal in the middle of a live game was not.
  function confirmationFor() {
    return null;
  }

  // How a frame turned out, in three words that mean exactly what they say.
  //
  // "sent" means the bytes left this machine. It does NOT mean a relay moved -
  // nothing in this system can ever know that, so no wording here may suggest
  // it. "failed" means they did not leave. "unknown" means ScreenGod stopped
  // between deciding to send and finding out, which is neither of the above and
  // must not be rounded to either.
  const OUTCOMES = {
    sent: { label: "sent", tone: "ok" },
    failed: { label: "FAILED", tone: "failed" },
    pending: { label: "unknown", tone: "unknown" },
  };

  function describeOutcome(outcome) {
    return OUTCOMES[outcome] || OUTCOMES.pending;
  }

  // One line of the audit tail.
  function describeAuditLine(entry, now = new Date()) {
    const when = formatSentTime(entry.at, now) || "";
    const state = entry.state === "on" ? "ON " : "OFF";
    const origin = entry.origin === "on-site" ? "on-site" : "remote";
    const where = entry.client ? ` ${entry.client}` : "";
    const outcome = describeOutcome(entry.outcome);
    const why = entry.outcome === "failed" && entry.error ? ` - ${entry.error}` : "";
    return {
      text: `${when}  ${outcome.label.padEnd(6)}  ${state}  ${entry.semanticChannel} (ch${entry.physicalChannel})  ${origin}${where}${why}`,
      isRemote: origin === "remote",
      tone: outcome.tone,
    };
  }

  return {
    GROUPS,
    groupChannels,
    formatSentTime,
    describeHeldState,
    describeCommanded,
    authoritativeState,
    statesDisagree,
    segmentsFor,
    blockedReason,
    confirmationFor,
    describeAuditLine,
    describeOutcome,
  };
});
