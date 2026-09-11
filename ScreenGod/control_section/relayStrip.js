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

  const state = { els: null, timer: null, busy: new Set(), channels: [] };

  function els() {
    if (state.els) return state.els;
    state.els = {
      strip: document.getElementById("relay-strip"),
      items: document.getElementById("relay-strip-items"),
      refresh: document.getElementById("relay-strip-refresh"),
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

  async function refresh() {
    const relay = api();
    const e = els();
    if (!relay || !e.strip) return;

    let status;
    try {
      status = await relay.getStatus();
    } catch {
      return; // The panel reports errors; the strip stays quiet rather than nagging.
    }

    const channels = (status && status.channels) || [];
    // A room with no board configured gets no strip at all, rather than an
    // empty bar taking height off the camera wall.
    e.strip.hidden = channels.length === 0;
    if (channels.length === 0) return;

    state.channels = channels;
    render(channels);
  }

  function render(channels) {
    const e = els();
    e.items.innerHTML = "";

    // Same order as the panel: doors first, then locks, then props.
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
    const held = channel.kind === "prop" ? null : fmt().describeHeldState(channel, channel.commandedState);

    if (described.isUnknown) chip.classList.add("is-unknown");
    else if (held === "Released") chip.classList.add("is-released");
    else chip.classList.add("is-locked");

    const reason = fmt().blockedReason(channel);
    chip.disabled = !!reason;

    // The honest wording lives here, where there is room for it. The icon
    // carries only the three-way distinction.
    chip.title = reason
      ? `${channel.label || channel.id} - ${reason}`
      : `${channel.label || channel.id} (ch${channel.channel}) - ${described.text}`;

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
  async function toggle(channelId) {
    if (state.busy.has(channelId)) return;
    const relay = api();
    if (!relay) return;

    state.busy.add(channelId);
    try {
      // Fresh state before deciding anything.
      await refresh();

      const channel = state.channels.find((c) => c.id === channelId);
      if (!channel) return; // deleted from config while the strip was open
      if (fmt().blockedReason(channel)) return;

      if (channel.kind === "prop") {
        await relay.pulse(channel.id);
        return;
      }

      const resting = channel.restingState === "off" ? "off" : "on";
      const released = resting === "on" ? "off" : "on";
      const currentlyLocked = channel.commandedState === resting;
      await relay.set(channel.id, currentlyLocked ? released : resting);
    } finally {
      state.busy.delete(channelId);
      refresh();
    }
  }

  // Lock everything on load, not only when the Relays panel opens. Fred's
  // call, twice over.
  //
  // What this means in practice, written down because it is the consequence
  // rather than the intent: after a ScreenGod restart the service's memory of
  // what it commanded is empty, so every held channel reads unknown and every
  // one of them is locked - including the venue's main entrance/exit. If that
  // restart happens mid-game, a team's opened cabinets close again.
  //
  // The onlyUnknown guard still does real work here. It makes this idempotent
  // across clients: the first page to load locks the unknowns, and every other
  // control PC, Electron window and browser tab that loads afterwards finds
  // nothing unknown left and sends nothing. Without it, four clients loading
  // would mean four rounds of relay commands.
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

  // A read, not a command: it re-reads what ScreenGod knows and sends nothing
  // to the board. The spin exists because a refresh that changes nothing would
  // otherwise look like a dead button.
  async function manualRefresh() {
    const e = els();
    if (!e.refresh) return;
    e.refresh.disabled = true;
    e.refresh.classList.remove("is-busy");
    void e.refresh.offsetWidth; // restart the animation
    e.refresh.classList.add("is-busy");
    try {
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
    if (!state.timer) state.timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    await prepareOnLoad();
  });

  window.relayStrip = { refresh, manualRefresh };
})();
