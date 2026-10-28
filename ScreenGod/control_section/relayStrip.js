// Phase R6c (RELAY_PLAN.md): the relay strip.
//
// One row across the very bottom of the console, one power control per
// channel, so a GM can lock or release anything without opening a panel. The
// shape the vendor app's Output column had, in the console the GM already
// watches.
//
// WHAT AN ICON MEANS
//
// The last state SENT, and nothing more. The board acknowledges a command -
// it tells us it received it and which state it believes the channel is in -
// but there is no sensor anywhere in this system, so a lit icon means "we told
// it to lock and it said it did", never "the door is shut". The three-way
// distinction the icon carries is locked / released / unknown, and unknown is
// deliberately the one that catches the eye, because it is the only state
// where the icon is not telling you anything at all.
//
// It shares control_section/relayFormat.js with the Relays panel, so the two
// cannot drift on what a state is called or which way a lock rests.

(function () {
  "use strict";

  const REFRESH_INTERVAL_MS = 4000;

  // How hard we chase the board after sending a command. A relay does not move
  // the instant the frame lands - the board's own web page polls at 1500ms for
  // exactly this reason - so one read straight after a command usually still
  // reports the OLD state.
  //
  // Bounded on purpose: this stops the moment the board agrees, and gives up
  // after SETTLE_ATTEMPTS regardless, so a board that never agrees costs a
  // fixed handful of reads rather than an open-ended poll.
  const SETTLE_ATTEMPTS = 4;
  const SETTLE_GAP_MS = 400;

  // `viewed` is the board whose channels the strip shows (1 or 2); the arrow at
  // the end pages to the other when the room has one. Reset to board 1 when the
  // room changes.
  const state = { els: null, timer: null, busy: new Set(), channels: [], viewed: 1, roomId: null, status: null };

  function els() {
    if (state.els) return state.els;
    state.els = {
      strip: document.getElementById("relay-strip"),
      items: document.getElementById("relay-strip-items"),
      refresh: document.getElementById("relay-strip-refresh"),
      pager: document.getElementById("relay-strip-pager"),
    };
    return state.els;
  }

  const api = () => window.relayAPI || null;
  const fmt = () => window.relayFormat;

  // The standard power glyph, inline so it needs no font and no network.
  function powerIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.classList.add("relay-chip-icon");

    const stem = document.createElementNS("http://www.w3.org/2000/svg", "path");
    stem.setAttribute("d", "M12 2.8v8.6");
    const arc = document.createElementNS("http://www.w3.org/2000/svg", "path");
    arc.setAttribute("d", "M7.2 6.4a7.2 7.2 0 1 0 9.6 0");

    svg.appendChild(arc);
    svg.appendChild(stem);
    return svg;
  }

  // Shows or hides the relay-specific furniture inside the strip - the
  // refresh button and the chip row - independently of
  // the strip container itself. Split out because the container is no
  // longer hidden as a whole: control_section/issuesPanel.js anchors its
  // Report Issues button in this same #relay-strip element (bottom-right, as
  // its last child), and that button has to stay visible in a room with no
  // relay board, where there is nothing for the furniture below to show.
  function setRelayFurnitureVisible(visible) {
    const e = els();
    if (e.refresh) e.refresh.hidden = !visible;
    if (e.pager && !visible) e.pager.hidden = true;
    e.items.hidden = !visible;
    if (!visible) e.items.innerHTML = "";
  }

  async function refresh() {
    const relay = api();
    const e = els();
    if (!e.strip) return;

    // Was `e.strip.hidden = channels.length === 0` - a room with no board
    // configured got no strip at all. Now set unconditionally, up front,
    // because the container also hosts the Report Issues button (see
    // setRelayFurnitureVisible's comment above) and that must render whether
    // or not this room has relays.
    e.strip.hidden = false;

    if (!relay) {
      setRelayFurnitureVisible(false);
      return;
    }

    let status;
    try {
      status = await relay.getStatus();
    } catch {
      return; // The panel reports errors; the strip stays quiet rather than nagging.
    }

    const channels = (status && status.channels) || [];
    setRelayFurnitureVisible(channels.length > 0);
    if (channels.length === 0) return;

    // All channels stay in state.channels: the settle chase looks a channel up
    // by id whichever board it is on.
    state.channels = channels;
    if (status.roomId !== state.roomId) {
      state.roomId = status.roomId;
      state.viewed = 1;
    }
    state.status = status;
    render(status);
  }

  function render(status) {
    const e = els();
    e.items.innerHTML = "";
    const view = fmt().boardView(status, state.viewed);
    state.viewed = view.number;
    const channels = view.channels;

    if (e.pager) {
      e.pager.hidden = !view.pager;
      if (view.pager) {
        fmt().fillPager(e.pager, view.pager);
        e.pager.onclick = () => {
          state.viewed = view.pager.target;
          render(state.status);
        };
      }
    }

    // Same order as the panel: doors first, then locks.
    for (const group of fmt().groupChannels(channels)) {
      for (const channel of group.channels) e.items.appendChild(chipFor(channel));
    }
  }

  function chipFor(channel) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "relay-chip";
    // Doors carry no marker class. Colour in this feature means exactly one
    // thing - whether the lock is holding - and a door is identified by its
    // name, not by competing for the same signal.

    const described = fmt().describeCommanded(channel);

    // The chip's colour is the one place this strip should show the truest
    // answer available, not just our memory of what we sent - so it is driven
    // by authoritativeState (board first, our own command as a fallback),
    // while the tooltip keeps using describeCommanded's wording because that
    // text is specifically about what WE sent, and must not quietly start
    // describing the board instead.
    const authoritative = fmt().authoritativeState(channel);
    const held = fmt().describeHeldState(channel, authoritative.state);

    if (authoritative.state === "unknown") chip.classList.add("is-unknown");
    else if (held === "Released") chip.classList.add("is-released");
    else chip.classList.add("is-locked");

    const reason = fmt().blockedReason(channel);
    chip.disabled = !!reason;

    // The honest wording lives here, where there is room for it. The icon
    // carries only the three-way distinction.
    let title = reason
      ? `${channel.label || channel.id} - ${reason}`
      : `${channel.label || channel.id} (ch${channel.channel}) - ${described.text}`;

    // A disagreement is not a bug to hide in the tooltip - it is the whole
    // reason observedState exists. Spell out both sides rather than just the
    // word "disagrees", because a GM glancing at a tooltip needs to know
    // which one to trust, not just that there is a discrepancy.
    if (fmt().statesDisagree(channel)) {
      title += ` (disagrees: board says ${channel.observedState}, last sent ${channel.commandedState})`;
    }
    chip.title = title;

    chip.appendChild(powerIcon());

    const label = document.createElement("span");
    label.className = "relay-chip-label";
    label.textContent = channel.label || channel.id;
    chip.appendChild(label);

    // By id, not by the object: the chip is rebuilt on every refresh, and a
    // captured object goes stale the moment one happens.
    chip.addEventListener("click", () => toggle(channel.id));
    return chip;
  }

  // Press to flip.
  //
  // REFRESHES FIRST, on Fred's instruction, and it is the right call for a
  // reason worth writing down: this is the only control in the feature that
  // decides a DIRECTION rather than sending a fixed state. It works out which
  // way to go from what it believes the current state is - so if another
  // control PC, the Relays panel, or the load sweep changed a channel since
  // this chip was drawn, a press computed from the stale value sends exactly
  // the wrong command. Re-reading first costs a few milliseconds and removes
  // that whole class of mistake.
  //
  // A channel whose state is unknown LOCKS rather than releases: with nothing
  // established, "put it back where it belongs" is the safer reading of a
  // press, and releasing something by accident is the worse of the two.
  // Ask the board, then repaint. Safe against an older shim that has no
  // readBoardState - that just falls through to a memory-only repaint.
  async function readThenRefresh() {
    const relay = api();
    if (relay && relay.readBoardState) {
      try {
        await relay.readBoardState();
      } catch {
        // A board that is off, unreachable or refusing the web password leaves
        // observedState "unknown", which refresh() renders honestly. The strip
        // reports nothing here; the panel is where errors belong.
      }
    }
    await refresh();
  }

  // Keep asking until the board reports what we just sent, or until we run out
  // of patience. Returns whether it agreed.
  async function settle(channelId, wanted) {
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
      await readThenRefresh();
      const channel = state.channels.find((c) => c.id === channelId);
      if (channel && channel.observedState === wanted) return true;
      if (attempt < SETTLE_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, SETTLE_GAP_MS));
      }
    }
    return false;
  }

  async function toggle(channelId) {
    if (state.busy.has(channelId)) return;
    const relay = api();
    if (!relay) return;

    state.busy.add(channelId);
    try {
      // Ask the BOARD before deciding anything, not just our own memory of what
      // we sent. Two reasons, and the second is the important one: Fred's ask is
      // that pressing a control acts on what is true right now, and if someone
      // released a lock from the vendor app then commandedState is stale and we
      // would toggle the wrong way - re-locking something instead of opening it.
      await readThenRefresh();

      const channel = state.channels.find((c) => c.id === channelId);
      if (!channel) return; // deleted from config while the strip was open
      if (fmt().blockedReason(channel)) return;

      const resting = channel.restingState === "off" ? "off" : "on";
      const released = resting === "on" ? "off" : "on";
      // authoritativeState, not commandedState: the board beats our memory.
      const currentlyLocked = fmt().authoritativeState(channel).state === resting;
      const wanted = currentlyLocked ? released : resting;
      await relay.set(channel.id, wanted);

      // And chase it until the board confirms, so the chip flips on its own
      // rather than waiting for somebody to press refresh by hand.
      await settle(channelId, wanted);
    } finally {
      state.busy.delete(channelId);
      refresh();
    }
  }

  // Read the board on load, not only when the Relays panel opens.
  //
  // This used to LOCK everything on load - every held channel reading "unknown"
  // was driven to its resting state, so a ScreenGod restart mid-game closed
  // cabinets a team had already opened, including the venue's main entrance.
  // Changed 2026-09-17 on Fred's ask: prepare() now reads the board instead of
  // asserting, so opening the console shows the truth and changes nothing.
  //
  // The idempotence that mattered before matters less now, because a read is
  // harmless to repeat: the first page to load reads, and every other control
  // PC, Electron window and browser tab that loads afterwards reads again. Four
  // clients loading means four status reads, not four rounds of relay commands.
  async function prepareOnLoad() {
    const relay = api();
    if (!relay || !relay.prepare) return;
    try {
      await relay.prepare();
    } catch {
      // The panel is where errors are reported. A strip that cannot reach the
      // board simply keeps showing unknown, which is the truth.
    } finally {
      refresh();
    }
  }

  // This is now the one place in the strip that talks to the board rather
  // than to ScreenGod's memory of it - a deliberate asymmetry with the
  // automatic timer below, which stays memory-only. A GM pressing this button
  // is asking "what does the board actually think right now", and answering
  // that with our own commandedState would defeat the point of having asked.
  //
  // The board read happens BEFORE refresh() so that getStatus() picks up
  // whatever observedState the read just produced. If the shim is too old to
  // have readBoardState, or the board read comes back { ok: false }, that is
  // not a reason to leave the strip unpainted - it just means observedState
  // stays "unknown" and refresh() falls through to the same commanded-only
  // picture it always drew.
  async function manualRefresh() {
    const e = els();
    if (!e.refresh) return;
    e.refresh.disabled = true;
    e.refresh.classList.remove("is-busy");
    void e.refresh.offsetWidth; // restart the animation
    e.refresh.classList.add("is-busy");
    try {
      const relay = api();
      if (relay && relay.readBoardState) {
        await relay.readBoardState();
      }
      await refresh();
    } finally {
      e.refresh.disabled = false;
    }
  }

  document.addEventListener("DOMContentLoaded", async () => {
    if (!els().strip) return;
    if (els().refresh) els().refresh.addEventListener("click", manualRefresh);
    // Paint what we already know first - prepare() talks to a board and takes
    // a moment, and an empty bar while it does looks broken.
    await refresh();
    // Deliberately refresh(), never readBoardState(): polling actual hardware
    // on a timer is a separate decision nobody has taken, so only the manual
    // refresh button is allowed to ask the board.
    if (!state.timer) state.timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    await prepareOnLoad();
  });

  window.relayStrip = { refresh, manualRefresh };
})();
