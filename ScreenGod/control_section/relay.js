// Phase R6 (RELAY_PLAN.md): the GM relay panel.
//
// The screen a game master uses instead of alt-tabbing to the LonHand app.
//
// TRANSPORT
//   Everything goes through window.relayAPI, which is identical whether
//   preload.js (Electron) or webShim.js (served browser page) installed it, so
//   this screen is NOT Electron-only. A modal inside index.html rather than a
//   second BrowserWindow, for exactly the reason camera settings is one.
//
// WHAT THIS SCREEN MAY AND MAY NOT SAY
//
//   The board is write-only. It never reports anything, ever. So every state
//   on this screen is a memory of what ScreenGod last SENT, and the wording
//   says so - see control_section/relayFormat.js, which holds those rules and
//   is the tested half of this feature.
//
//   Concretely: no "OPEN", no "ON", no green light meaning "confirmed". A held
//   channel shows which of two segments was last commanded, with a time. After
//   a restart everything is honestly "Unknown", because it is.
//
// WHAT IT DOES NOT DO
//
//   No channel configuration. Adding a board or a channel is not buildable
//   here yet, and deliberately so: the channel numbers to put in one are not
//   known until the Phase R2 bench run. Until then a channel can be added from
//   a console with window.relayAPI.saveChannel({...}) - see RELAY_PLAN.md.
//
//   No automatic anything. This screen sends a command when a human clicks.
//   Nothing polls a board; the refresh below re-reads ScreenGod's own memory
//   and the audit file, and touches no hardware.

(function () {
  "use strict";

  // Re-reads local state only - status is ScreenGod's memory of what it sent,
  // and the audit is a file. Neither goes near the board, so this is cheap and
  // safe to run while a game is live.
  const REFRESH_INTERVAL_MS = 3000;

  const AUDIT_LINES = 25;

  const state = {
    els: null,
    open: false,
    timer: null,
    // Channel ids with a command in flight.
    //
    // Per channel, NOT one global flag. A global flag silently swallowed a
    // click on a different channel while any command was running - press Lock
    // on one cabinet, immediately press Release on another, and the lock did nothing
    // with no feedback at all. The driver already serialises commands to a
    // board, so two channels in flight at once is safe; what has to be stopped
    // is double-firing the SAME one.
    busy: new Set(),
    // The message currently shown, and why it survives a refresh.
    //
    // Every command ends with refresh(), and refresh used to decide the error
    // banner purely from the status reply - which meant a command's own error
    // was painted and then wiped a few milliseconds later by the refresh it
    // triggered. A failed click looked like a click that did nothing at all.
    // The message is held here instead, and only a later command or a
    // successful one clears it.
    error: null,
    // Which board the panel is showing (1 or 2) and for which room, so a room
    // change starts back on board 1. Kept while the panel stays open.
    viewed: 1,
    roomId: null,
    status: null,
  };

  function els() {
    if (state.els) return state.els;
    state.els = {
      overlay: document.getElementById("relay-panel"),
      close: document.getElementById("relay-close"),
      boardName: document.getElementById("relay-board-name"),
      boardAddress: document.getElementById("relay-board-address"),
      probe: document.getElementById("relay-board-probe"),
      test: document.getElementById("relay-test"),
      refreshButton: document.getElementById("relay-refresh"),
      body: document.getElementById("relay-body"),
      empty: document.getElementById("relay-empty"),
      pager: document.getElementById("relay-pager"),
      error: document.getElementById("relay-error"),
      audit: document.getElementById("relay-audit"),
      auditList: document.getElementById("relay-audit-list"),
    };
    return state.els;
  }

  function api() {
    return window.relayAPI || null;
  }

  function fmt() {
    return window.relayFormat;
  }

  // ---- open / close -------------------------------------------------------

  async function open() {
    const e = els();
    if (!e.overlay) return;
    e.overlay.classList.remove("hidden");
    state.open = true;

    // Show whatever we already know immediately - prepare() talks to a board
    // and can take a moment, and an empty panel while it does looks broken.
    refresh();
    if (!state.timer) state.timer = setInterval(refresh, REFRESH_INTERVAL_MS);

    // Re-authenticate, and lock every held channel still reading "unknown".
    // Deliberately NOT everything: a channel already commanded this session is
    // left alone, so opening this panel mid-game cannot re-lock what a team
    // has already opened.
    const relay = api();
    if (!relay || !relay.prepare) return;
    try {
      const result = await relay.prepare();
      if (result && result.ok === false && result.errors && result.errors.length) {
        showError(result.errors.join(" "));
      }
    } catch (error) {
      showError(error && error.message ? error.message : "Could not prepare the relay board.");
    } finally {
      refresh();
    }
  }

  function close() {
    const e = els();
    if (!e.overlay) return;
    e.overlay.classList.add("hidden");
    state.open = false;
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  // ---- rendering ----------------------------------------------------------

  async function refresh() {
    if (!state.open) return;
    const relay = api();
    if (!relay) return showError("The relay API is unavailable on this page.");

    try {
      const [status, audit] = await Promise.all([
        relay.getStatus(),
        relay.getAudit(AUDIT_LINES).catch(() => []),
      ]);
      render(status, audit || []);
    } catch (error) {
      showError(error && error.message ? error.message : "Could not read relay status.");
    }
  }

  function render(status, audit) {
    const e = els();
    if (!e.body) return;

    if (status && status.roomId !== state.roomId) {
      state.roomId = status.roomId;
      state.viewed = 1;
    }
    state.status = status;
    state.lastAudit = audit;

    // A configuration-level problem outranks a stale command error.
    if (status && status.error) state.error = status.error;
    paintError();

    const view = fmt().boardView(status, state.viewed);
    state.viewed = view.number;
    renderBoard(view);
    renderChannels(view.channels);
    renderPager(view);
    renderAudit(audit);
  }

  function renderBoard(view) {
    const e = els();
    const board = view.board;
    e.boardName.textContent = board ? board.name : "No board configured";
    e.boardAddress.textContent = board ? `${board.host}:${board.port}` : "";
    if (e.test) e.test.disabled = !board;

    // The probe line belongs to the board on screen; a result for the other
    // board must not linger under this one's name.
    if (state.probedBoard !== view.number) {
      e.probe.textContent = "";
      state.probedBoard = null;
    }
    if (board && !view.hasPassword) {
      e.probe.textContent = "No password stored on this computer.";
    }
  }

  // The arrow at the bottom, present only when the room has a second board.
  function renderPager(view) {
    const e = els();
    if (!e.pager) return;
    e.pager.classList.toggle("hidden", !view.pager);
    if (!view.pager) return;
    window.relayFormat.fillPager(e.pager, view.pager);
    e.pager.onclick = () => {
      state.viewed = view.pager.target;
      if (state.status) render(state.status, state.lastAudit || []);
    };
  }

  function renderChannels(channels) {
    const e = els();

    e.body.innerHTML = "";

    if (channels.length === 0) {
      e.empty.classList.remove("hidden");
      return;
    }
    e.empty.classList.add("hidden");

    for (const group of fmt().groupChannels(channels)) {
      const title = document.createElement("p");
      title.className = "relay-group-title";
      title.textContent = group.title;
      e.body.appendChild(title);
      for (const channel of group.channels) e.body.appendChild(rowFor(channel));
    }
  }

  function rowFor(channel) {
    const row = document.createElement("div");
    row.className = "relay-row";
    // No door marker class - see the note in relayStrip.js. The Doors group
    // heading above the row already says what it is.

    const reason = fmt().blockedReason(channel);
    if (reason) row.classList.add("is-blocked");

    const label = document.createElement("div");
    label.className = "relay-row-label";
    const name = document.createElement("span");
    name.className = "relay-row-name";
    name.textContent = channel.label || channel.id;
    const meta = document.createElement("span");
    meta.className = "relay-row-meta";
    meta.textContent = `${channel.id} · ch${channel.channel}`;
    label.appendChild(name);
    label.appendChild(meta);
    row.appendChild(label);

    const described = fmt().describeCommanded(channel);
    const stateEl = document.createElement("div");
    stateEl.className = "relay-state";
    if (described.isUnknown) stateEl.classList.add("is-unknown");
    stateEl.textContent = described.text;
    row.appendChild(stateEl);

    row.appendChild(segmentControl(channel, reason));

    if (reason) {
      const note = document.createElement("p");
      note.className = "relay-blocked-reason";
      note.textContent = reason;
      row.appendChild(note);
    }

    return row;
  }

  function segmentControl(channel, reason) {
    const wrap = document.createElement("div");
    wrap.className = "relay-segments";
    for (const segment of fmt().segmentsFor(channel)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "relay-segment";
      if (segment.commanded) button.classList.add("is-commanded");
      button.textContent = segment.label;
      button.disabled = !!reason;
      button.addEventListener("click", () => setChannel(channel, segment.state));
      wrap.appendChild(button);
    }
    return wrap;
  }

  function renderAudit(audit) {
    const e = els();
    if (!e.auditList) return;
    e.auditList.innerHTML = "";

    if (!audit || audit.length === 0) {
      const empty = document.createElement("p");
      empty.className = "relay-audit-empty";
      empty.textContent = "Nothing sent to this room's board yet.";
      e.auditList.appendChild(empty);
      return;
    }

    for (const entry of audit) {
      const described = fmt().describeAuditLine(entry);
      const line = document.createElement("div");
      line.className = "relay-audit-line";
      if (described.isRemote) line.classList.add("relay-audit-remote");
      // A frame that never reached the board must not look like one that did.
      line.classList.add(`is-${described.tone}`);
      line.textContent = described.text;
      e.auditList.appendChild(line);
    }
  }

  // ---- commands -----------------------------------------------------------

  async function setChannel(channel, wanted) {
    // No confirmation, doors included - see confirmationFor() in
    // relayFormat.js. The gate that matters is the sign-off in the store, made
    // once in settings, not a modal in the middle of a game.
    await send(channel.id, () => api().set(channel.id, wanted));
  }

  async function send(channelId, run) {
    if (state.busy.has(channelId)) return;
    state.busy.add(channelId);
    try {
      const result = await run();
      if (result && result.ok === false) showError(result.error || "The relay command failed.");
      else hideError();
    } catch (error) {
      showError(error && error.message ? error.message : "The relay command failed.");
    } finally {
      state.busy.delete(channelId);
      refresh();
    }
  }

  async function testConnection() {
    const e = els();
    const relay = api();
    if (!relay) return;
    e.test.disabled = true;
    e.probe.textContent = "Testing...";
    try {
      const viewed = state.viewed;
      const result = await relay.testConnection(viewed);
      state.probedBoard = viewed;
      // The wording matters: a socket opening is not the board agreeing to
      // anything, and this line is where a GM would otherwise assume it was.
      e.probe.textContent = result.ok
        ? `A socket opened in ${result.ms}ms. That does not prove the board understood anything.`
        : result.error || "Could not reach the board.";
    } catch (error) {
      e.probe.textContent = error && error.message ? error.message : "Could not reach the board.";
    } finally {
      e.test.disabled = false;
    }
  }

  // ---- errors -------------------------------------------------------------

  function showError(message) {
    state.error = message;
    paintError();
  }

  function hideError() {
    state.error = null;
    paintError();
  }

  function paintError() {
    const e = els();
    if (!e.error) return;
    e.error.textContent = state.error || "";
    e.error.classList.toggle("hidden", !state.error);
  }

  // ---- wiring -------------------------------------------------------------

  document.addEventListener("DOMContentLoaded", () => {
    const e = els();
    if (!e.overlay) return;

    if (e.close) e.close.addEventListener("click", close);
    if (e.test) e.test.addEventListener("click", testConnection);

    // A read. It re-reads what ScreenGod knows - including what the board said
    // back when each channel was last commanded - and sends nothing.
    if (e.refreshButton) {
      e.refreshButton.addEventListener("click", async () => {
        e.refreshButton.disabled = true;
        try {
          await refresh();
          if (window.relayStrip) await window.relayStrip.refresh();
        } finally {
          e.refreshButton.disabled = false;
        }
      });
    }

    e.overlay.addEventListener("click", (event) => {
      if (event.target === e.overlay) close();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open) close();
    });

    const openButton = document.getElementById("relay-open");
    if (openButton) openButton.addEventListener("click", open);
  });

  // The Electron menu route, mirroring how camera settings is opened.
  if (window.electronAPI && window.electronAPI.onOpenRelayPanel) {
    window.electronAPI.onOpenRelayPanel(open);
  }

  window.relayPanel = { open, close, refresh };
})();
