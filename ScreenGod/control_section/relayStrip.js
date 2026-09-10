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
    if (channel.kind === "door") chip.classList.add("is-door");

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

    chip.addEventListener("click", () => toggle(channel));
    return chip;
  }

  // Press to flip. A channel whose state is unknown LOCKS rather than
  // releases: with nothing known, the safe reading of a press is "put it back
  // where it belongs", and releasing something by accident is the worse of the
  // two mistakes.
  async function toggle(channel) {
    if (state.busy.has(channel.id)) return;
    const relay = api();
    if (!relay) return;

    if (channel.kind === "prop") {
      state.busy.add(channel.id);
      try {
        await relay.pulse(channel.id);
      } finally {
        state.busy.delete(channel.id);
        refresh();
      }
      return;
    }

    const resting = channel.restingState === "off" ? "off" : "on";
    const released = resting === "on" ? "off" : "on";
    const currentlyLocked = channel.commandedState === resting;
    const wanted = currentlyLocked ? released : resting;

    state.busy.add(channel.id);
    try {
      await relay.set(channel.id, wanted);
    } finally {
      state.busy.delete(channel.id);
      refresh();
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    if (!els().strip) return;
    refresh();
    if (!state.timer) state.timer = setInterval(refresh, REFRESH_INTERVAL_MS);
  });

  window.relayStrip = { refresh };
})();
