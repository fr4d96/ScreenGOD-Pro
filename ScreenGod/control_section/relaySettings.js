// Phase R6b (RELAY_PLAN.md): the relay settings screen.
//
// "Game Masters should not edit JSON." This is the board's address and
// password, plus the channel map - the list of what each relay channel is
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
//   which is how RelayConfigStore.setBoard() is told to keep what it has.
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
    { value: "prop", label: "Prop - momentary, fires once" },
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

  const state = { els: null, open: false, editingId: null, board: null };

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
      renderBoard(status);
      renderChannels(status.channels || []);
    } catch (error) {
      setMessage(messageOf(error, "Could not read the relay configuration."), "error");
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
    if (channel.kind === "prop") return channel.enabled ? "Prop" : "Prop (disabled)";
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

  async function saveBoard() {
    const e = els();
    const record = {
      name: e.boardName.value.trim(),
      host: e.boardHost.value.trim(),
      port: Number(e.boardPort.value) || DEFAULT_PORT,
      mac: e.boardMac.value.trim(),
    };

    // Untouched mask -> omit the key entirely, which keeps the stored
    // ciphertext. The mask itself is never sent.
    const typed = e.boardPassword.value;
    if (typed && typed !== PASSWORD_MASK) record.password = typed;

    const result = await api().saveBoard(record);
    if (result && result.ok === false) {
      return setMessage(errorsOf(result, "The board could not be saved."), "error");
    }
    setMessage("Board saved.", "ok");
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

  // Resting state is meaningless for a momentary prop, and sign-off only
  // applies to a door. Showing either where it does not belong invites someone
  // to set it and wonder why nothing happened.
  function onKindChange() {
    const e = els();
    const kind = e.fieldKind.value;
    e.restingRow.classList.toggle("hidden", kind !== "lock" && kind !== "door");
    e.signOffRow.classList.toggle("hidden", kind !== "door");
    if (kind === "prop") e.fieldResting.value = "off";
    else if (!e.fieldResting.value || e.fieldResting.value === "off") e.fieldResting.value = "on";
  }

  async function saveChannel() {
    const e = els();
    const kind = e.fieldKind.value;

    const record = {
      id: (state.editingId || e.fieldId.value).trim().toLowerCase(),
      label: e.fieldLabel.value.trim(),
      channel: Number(e.fieldChannel.value),
      kind,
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
    e.boardSave.addEventListener("click", saveBoard);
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
