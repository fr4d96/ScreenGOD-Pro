// Phase R6b (RELAY_PLAN.md): the relay settings screen.
//
// "Game Masters should not edit JSON." This is the board's address and
// password (and a second board's, if the operator chooses to add one - "Add
// second board" reveals a second form with the same fields), plus the channel
// map - the list of what each relay channel is
// wired to - so a board can be set up and channels added after the bench run
// without a text editor or a restart.
//
// TRANSPORT
//   Everything goes through window.relayAPI, identical over Electron IPC and
//   the served page, so this screen is not Electron-only. A modal inside
//   index.html for the same reason camera settings is one.
//
// CREDENTIALS - the rule this file has to keep
//   A plaintext password may travel renderer -> main (that is what saving a
//   board is). NOTHING comes back: window.relayAPI has no accessor returning a
//   password or a ciphertext, and this file never asks for one. A board that
//   already has a saved password shows the fixed mask below - eight bullets
//   that are a UI token and nothing else, never sent anywhere. Leaving the
//   field untouched omits the `password` key entirely from the saved record,
//   which is how RelayConfigStore.setBoard() is told to keep what it has. The
//   second board's password works exactly the same way.
//
// TWO BOARDS
//   The screen shows ONE board at a time - its form and its channels - and an
//   arrow at the bottom pages to the other once board 2 exists. A new channel
//   goes on the board being viewed, and editing keeps the channel's board, so
//   there is no Board field to get wrong. Channel numbers are per board, so
//   "3" alone no longer names a relay; the page you are on says which.
//
// THE SIGN-OFF CHECKBOX
//   A door channel cannot be driven until it is signed off, and this is the
//   only place that flag can be set. That is deliberately a decision made in
//   front of a human with a confirmation naming what must ALREADY have
//   happened - the register filled in, the power-cut drill passed. The gate
//   exists to force the question, not to be impossible; a gate nobody can ever
//   open just gets worked around in a text editor, which is worse.

(function () {
  "use strict";

  // What a saved-but-unknown password looks like in the form. Never sent.
  const PASSWORD_MASK = "••••••••";

  const DEFAULT_PORT = 8899;

  const KINDS = [
    { value: "lock", label: "Lock - held, e.g. a cabinet maglock" },
    { value: "door", label: "Door - a person walks through it" },
  ];

  const SIGN_OFF_WARNING =
    "Sign off this DOOR channel?\n\n" +
    "Only do this if ALL of the following have already happened:\n\n" +
    "  - the door register in RELAY_PLAN.md is filled in for this door\n" +
    "  - its power-loss state is recorded, and reads 'unlocked'\n" +
    "  - power to the board was cut mid-game and the door opened\n" +
    "  - a physical release exists that bypasses the PC, board and network\n\n" +
    "Signing off lets ScreenGod drive a door people walk through.";

  const state = { els: null, open: false, editingId: null, board: null, board2: null, addingBoard2: false, viewed: 1, roomId: null, status: null, editingBoard: 1 };

  function els() {
    if (state.els) return state.els;
    const id = (name) => document.getElementById(name);
    state.els = {
      overlay: id("relay-settings"),
      close: id("relay-settings-close"),
      message: id("relay-settings-message"),

      boardName: id("relay-field-board-name"),
      boardHost: id("relay-field-board-host"),
      boardPort: id("relay-field-board-port"),
      boardMac: id("relay-field-board-mac"),
      boardPassword: id("relay-field-board-password"),
      boardSave: id("relay-board-save"),

      board2Add: id("relay-board2-add"),
      board2Section: id("relay-board2-section"),
      board2Name: id("relay-field-board2-name"),
      board2Host: id("relay-field-board2-host"),
      board2Port: id("relay-field-board2-port"),
      board2Mac: id("relay-field-board2-mac"),
      board2Password: id("relay-field-board2-password"),
      board2Save: id("relay-board2-save"),
      board2Remove: id("relay-board2-remove"),
      board1Section: id("relay-board1-section"),
      pager: id("relay-settings-pager"),

      rows: id("relay-channel-rows"),
      empty: id("relay-channel-empty"),
      add: id("relay-channel-add"),

      form: id("relay-channel-form"),
      formTitle: id("relay-channel-form-title"),
      fieldId: id("relay-field-id"),
      fieldLabel: id("relay-field-label"),
      fieldChannel: id("relay-field-channel"),
      fieldKind: id("relay-field-kind"),
      fieldResting: id("relay-field-resting"),
      restingRow: id("relay-resting-row"),
      fieldEnabled: id("relay-field-enabled"),
      fieldSignedOff: id("relay-field-signed-off"),
      signOffRow: id("relay-sign-off-row"),
      formSave: id("relay-channel-save"),
      formCancel: id("relay-channel-cancel"),
    };
    return state.els;
  }

  const api = () => window.relayAPI || null;

  // ---- open / close -------------------------------------------------------

  function open() {
    const e = els();
    if (!e.overlay) return;
    e.overlay.classList.remove("hidden");
    state.open = true;
    hideForm();
    state.addingBoard2 = false;
    state.viewed = 1;
    refresh();
  }

  function close() {
    const e = els();
    if (!e.overlay) return;
    e.overlay.classList.add("hidden");
    state.open = false;
    setMessage("", null);
    // The control panel reads commanded state and the channel list; a change
    // here changes both.
    if (window.relayPanel && window.relayPanel.refresh) window.relayPanel.refresh();
  }

  // ---- reading ------------------------------------------------------------

  async function refresh() {
    const relay = api();
    if (!relay) return setMessage("The relay API is unavailable on this page.", "error");
    try {
      const status = await relay.getStatus();
      state.board = status.board || null;
      state.board2 = status.board2 || null;
      if (status.roomId !== state.roomId) {
        state.roomId = status.roomId;
        state.viewed = 1;
        state.addingBoard2 = false;
      }
      state.status = status;
      paint();
    } catch (error) {
      setMessage(messageOf(error, "Could not read the relay configuration."), "error");
    }
  }

  // Paints the board being viewed: its form, its channels, and the arrow.
  function paint() {
    const status = state.status;
    if (!status) return;
    const view = window.relayFormat.boardView(status, state.viewed);
    // An unsaved second board is viewed even though the status has none yet.
    state.viewed = state.addingBoard2 && !state.board2 ? 2 : view.number;
    const on2 = state.viewed === 2;
    const e = els();
    e.board1Section.classList.toggle("hidden", on2);
    renderBoard(status);
    renderBoard2(status);
    // An unsaved board 2 has no channels yet, and cannot take one until it is
    // saved - otherwise its page would list board 1's channels under it.
    const unsaved2 = on2 && !status.board2;
    renderChannels(unsaved2 ? [] : on2 ? view.channels : window.relayFormat.boardView(status, 1).channels);
    if (e.add) e.add.disabled = unsaved2;
    e.pager.classList.toggle("hidden", !view.pager);
    if (view.pager) {
      window.relayFormat.fillPager(e.pager, view.pager);
      e.pager.onclick = () => {
        state.viewed = view.pager.target;
        hideForm();
        paint();
      };
    }
  }

  function renderBoard(status) {
    const e = els();
    const board = status.board;
    e.boardName.value = board ? board.name : "";
    e.boardHost.value = board ? board.host : "";
    e.boardPort.value = board ? board.port : DEFAULT_PORT;
    e.boardMac.value = board && board.mac ? board.mac : "";
    e.boardPassword.value = status.hasPassword ? PASSWORD_MASK : "";
  }

  // The second board's form is visible when the room has a board 2, or while
  // the operator has pressed "Add second board" and not yet saved it.
  function renderBoard2(status) {
    const e = els();
    const board = status.board2;
    // Board 2's form is the viewed page, or the unsaved one just added.
    e.board2Section.classList.toggle("hidden", state.viewed !== 2);
    // "Add second board" lives on board 1's page, until board 2 exists.
    e.board2Add.classList.toggle("hidden", !!board || state.addingBoard2);
    // Before it is saved, Remove just closes the unsaved form.
    if (state.addingBoard2 && !board) return; // keep what is being typed
    e.board2Name.value = board ? board.name : "";
    e.board2Host.value = board ? board.host : "";
    e.board2Port.value = board ? board.port : DEFAULT_PORT;
    e.board2Mac.value = board && board.mac ? board.mac : "";
    e.board2Password.value = status.hasPassword2 ? PASSWORD_MASK : "";
  }

  function renderChannels(channels) {
    const e = els();
    e.rows.innerHTML = "";

    if (channels.length === 0) {
      e.empty.classList.remove("hidden");
      return;
    }
    e.empty.classList.add("hidden");

    for (const channel of channels) {
      const tr = document.createElement("tr");
      // No door highlight. The Kind column below says "Door, rests on, NOT
      // signed off" in words, which identifies it better than a tint and does
      // not compete with the one thing colour means in this feature.

      tr.appendChild(cell(channel.label || channel.id));
      tr.appendChild(cell(channel.id, "relay-mono"));
      tr.appendChild(cell(String(channel.channel), "relay-mono"));
      tr.appendChild(cell(describeKind(channel)));

      const actions = document.createElement("td");
      actions.className = "relay-actions";
      actions.appendChild(button("Edit", () => showForm(channel)));
      actions.appendChild(button("Delete", () => removeChannel(channel), "is-danger"));
      tr.appendChild(actions);

      e.rows.appendChild(tr);
    }
  }

  function describeKind(channel) {
    const resting = channel.restingState === "off" ? "rests off" : "rests on";
    if (channel.kind === "lock") return `Lock, ${resting}`;
    return channel.signedOff ? `Door, ${resting}, signed off` : `Door, ${resting}, NOT signed off`;
  }

  function cell(text, className) {
    const td = document.createElement("td");
    if (className) td.className = className;
    td.textContent = text;
    return td;
  }

  function button(text, onClick, extra) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `relay-row-btn${extra ? ` ${extra}` : ""}`;
    b.textContent = text;
    b.addEventListener("click", onClick);
    return b;
  }

  // ---- board --------------------------------------------------------------

  // boardNumber 1 or 2; the two forms have the same fields.
  async function saveBoard(boardNumber = 1) {
    const e = els();
    const second = boardNumber === 2;
    const record = {
      name: (second ? e.board2Name : e.boardName).value.trim(),
      host: (second ? e.board2Host : e.boardHost).value.trim(),
      port: Number((second ? e.board2Port : e.boardPort).value) || DEFAULT_PORT,
      mac: (second ? e.board2Mac : e.boardMac).value.trim(),
    };

    // Untouched mask -> omit the key entirely, which keeps the stored
    // ciphertext. The mask itself is never sent.
    const typed = (second ? e.board2Password : e.boardPassword).value;
    if (typed && typed !== PASSWORD_MASK) record.password = typed;

    const result = await api().saveBoard(record, boardNumber);
    if (result && result.ok === false) {
      return setMessage(errorsOf(result, `${second ? "The second board" : "The board"} could not be saved.`), "error");
    }
    if (second) state.addingBoard2 = false; // it now exists; stay on its page
    setMessage(second ? "Second board saved." : "Board saved.", "ok");
    refresh();
  }

  function addBoard2() {
    const e = els();
    state.addingBoard2 = true;
    state.viewed = 2;
    hideForm();
    e.board2Name.value = "";
    e.board2Host.value = "";
    e.board2Port.value = DEFAULT_PORT;
    e.board2Mac.value = "";
    e.board2Password.value = "";
    paint();
    e.board2Name.focus();
  }

  async function removeBoard2() {
    // A board that was never saved only needs its form closed.
    if (!state.board2) {
      state.addingBoard2 = false;
      state.viewed = 1;
      return refresh();
    }
    if (!window.confirm("Remove the second board?\n\nIts password is forgotten. Nothing is sent to the board.")) return;
    const result = await api().removeBoard(2);
    if (result && result.ok === false) {
      return setMessage(errorsOf(result, "The second board could not be removed."), "error");
    }
    state.addingBoard2 = false;
    state.viewed = 1;
    setMessage("Second board removed.", "ok");
    refresh();
  }

  // ---- channel form -------------------------------------------------------

  function showForm(channel) {
    const e = els();
    state.editingId = channel ? channel.id : null;

    e.formTitle.textContent = channel ? `Edit ${channel.label || channel.id}` : "Add a channel";
    e.fieldId.value = channel ? channel.id : "";
    e.fieldId.disabled = !!channel; // the id is the channel's identity
    e.fieldLabel.value = channel ? channel.label || "" : "";
    e.fieldChannel.value = channel ? channel.channel : "";
    e.fieldKind.value = channel ? channel.kind : "";
    e.fieldResting.value = channel && channel.restingState ? channel.restingState : "on";
    e.fieldEnabled.checked = channel ? channel.enabled !== false : true;

    // No Board field: a new channel goes on the board being viewed and an
    // edited one keeps the board it is on.
    state.editingBoard = channel ? (channel.board === 2 ? 2 : 1) : state.viewed === 2 ? 2 : 1;
    e.fieldSignedOff.checked = !!(channel && channel.signedOff);

    onKindChange();
    e.form.classList.remove("hidden");
    setMessage("", null);
  }

  function hideForm() {
    const e = els();
    if (e.form) e.form.classList.add("hidden");
    state.editingId = null;
  }

  // Resting state needs a kind chosen first, and sign-off only applies to a
  // door. Showing either where it does not belong invites someone to set it
  // and wonder why nothing happened.
  function onKindChange() {
    const e = els();
    const kind = e.fieldKind.value;
    e.restingRow.classList.toggle("hidden", kind !== "lock" && kind !== "door");
    e.signOffRow.classList.toggle("hidden", kind !== "door");
    if (!e.fieldResting.value) e.fieldResting.value = "on";
  }

  async function saveChannel() {
    const e = els();
    const kind = e.fieldKind.value;

    const record = {
      id: (state.editingId || e.fieldId.value).trim().toLowerCase(),
      label: e.fieldLabel.value.trim(),
      channel: Number(e.fieldChannel.value),
      kind,
      board: state.editingBoard,
      enabled: e.fieldEnabled.checked,
    };
    if (kind === "lock" || kind === "door") record.restingState = e.fieldResting.value;
    if (kind === "door") record.signedOff = e.fieldSignedOff.checked;

    const result = await api().saveChannel(record);
    if (result && result.ok === false) {
      return setMessage(errorsOf(result, "The channel could not be saved."), "error");
    }
    hideForm();
    setMessage("Channel saved.", "ok");
    refresh();
  }

  async function removeChannel(channel) {
    const name = channel.label || channel.id;
    if (!window.confirm(`Delete "${name}"?\n\nThe channel stops being drivable from ScreenGod. Nothing is sent to the board.`)) return;
    const result = await api().deleteChannel(channel.id);
    if (result && result.ok === false) {
      return setMessage(errorsOf(result, "The channel could not be deleted."), "error");
    }
    setMessage("Channel deleted.", "ok");
    refresh();
  }

  // ---- messages -----------------------------------------------------------

  function errorsOf(result, fallback) {
    if (result && Array.isArray(result.errors) && result.errors.length) return result.errors.join(" ");
    if (result && result.error) return result.error;
    return fallback;
  }

  function messageOf(error, fallback) {
    return error && error.message ? error.message : fallback;
  }

  function setMessage(text, tone) {
    const e = els();
    if (!e.message) return;
    e.message.textContent = text || "";
    e.message.classList.toggle("hidden", !text);
    e.message.classList.toggle("is-error", tone === "error");
    e.message.classList.toggle("is-ok", tone === "ok");
  }

  // ---- wiring -------------------------------------------------------------

  document.addEventListener("DOMContentLoaded", () => {
    const e = els();
    if (!e.overlay) return;

    e.close.addEventListener("click", close);
    e.boardSave.addEventListener("click", () => saveBoard(1));
    e.board2Add.addEventListener("click", addBoard2);
    e.board2Save.addEventListener("click", () => saveBoard(2));
    e.board2Remove.addEventListener("click", removeBoard2);
    e.add.addEventListener("click", () => showForm(null));
    e.formCancel.addEventListener("click", hideForm);
    e.formSave.addEventListener("click", saveChannel);
    e.fieldKind.addEventListener("change", onKindChange);

    // Ticking it is the decision. Ask at the moment it is made, not at save,
    // when it would be one of several things being confirmed at once.
    e.fieldSignedOff.addEventListener("change", () => {
      if (e.fieldSignedOff.checked && !window.confirm(SIGN_OFF_WARNING)) {
        e.fieldSignedOff.checked = false;
      }
    });

    e.overlay.addEventListener("click", (event) => {
      if (event.target === e.overlay) close();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open) close();
    });

    // Focus/blur on the password field swaps the mask out of the way, so a new
    // password is typed into an empty box rather than after eight bullets.
    e.boardPassword.addEventListener("focus", () => {
      if (e.boardPassword.value === PASSWORD_MASK) e.boardPassword.value = "";
    });
    e.boardPassword.addEventListener("blur", () => {
      if (e.boardPassword.value === "" && state.board) e.boardPassword.value = PASSWORD_MASK;
    });

    e.board2Password.addEventListener("focus", () => {
      if (e.board2Password.value === PASSWORD_MASK) e.board2Password.value = "";
    });
    e.board2Password.addEventListener("blur", () => {
      if (e.board2Password.value === "" && state.board2) e.board2Password.value = PASSWORD_MASK;
    });

    const openButton = document.getElementById("relay-configure");
    if (openButton) openButton.addEventListener("click", open);

    for (const kind of KINDS) {
      const option = document.createElement("option");
      option.value = kind.value;
      option.textContent = kind.label;
      e.fieldKind.appendChild(option);
    }
  });

  window.relaySettings = { open, close, refresh };
})();
