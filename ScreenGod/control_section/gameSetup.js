// control_section/gameSetup.js
//
// Stage 3 (LEADERBOARD_PLAN.md): the Start Game dialog and the staff manager.
//
// WHAT THIS FILE IS FOR
//   Until now a game was recorded as "Unnamed Team" played by "Unknown". These
//   two modals are where a real team name, an optional team size and a Game
//   Master come from, so the leaderboard Stage 6 builds has something to rank
//   and someone to attribute.
//
// HOW IT INTERPOSES ON START
//   The Start button used to call clues.js's startGame() directly from a
//   delegated click listener. It now opens this dialog instead, and the dialog
//   calls the SAME startGame() on confirm, with the values it collected. That
//   means:
//     - Cancel does nothing at all. No session, no timer reset, no intro video,
//       because none of that code is reached until confirm.
//     - Everything startGame() does still happens in exactly the same order,
//       including notifyGameStarted() as its first statement. The dialog's
//       values ride along ON that notification rather than through a second
//       channel, so the ordering property Stage 2 depends on (the reset that
//       follows lands on the NEW session) is untouched.
//
// TRANSPORT
//   Everything goes through window.gameSession, which is backed by
//   window.sessionAPI - defined by preload.js in Electron and rebuilt by
//   webShim.js over the WebSocket in a served browser tab. The four staff
//   channels exist in both, so these modals are not Electron-only.
//
// NO CACHING
//   Two control clients can be open at once (the Electron console and a browser
//   tab). The staff list is therefore re-read from the main process every time
//   either modal opens and after every change, never held in a module-level
//   variable that outlives the dialog. `state.staff` below is scratch for the
//   render that follows it, not a cache.

(function () {
  "use strict";

  const rules = window.gameDetails; // control_section/gameDetails.js

  const state = {
    els: null,
    dialogOpen: false,
    staffOpen: false,
    staff: [], // scratch for the current render; re-read on every open
    activeStaff: [],
    busy: false,
    // Where the staff manager was opened from, so Done goes back there.
    returnToDialog: false,
  };

  // -------------------------------------------------------------------------
  // Small helpers (same shapes cameraSettings.js uses)
  // -------------------------------------------------------------------------

  function show(element, visible) {
    if (element) element.classList.toggle("hidden", !visible);
  }

  function setMessage(element, text, kind) {
    if (!element) return;
    element.textContent = text || "";
    element.classList.toggle("is-error", kind === "error");
    element.classList.toggle("is-success", kind === "success");
  }

  function clearFieldErrors() {
    const els = state.els;
    [els.teamName, els.teamSize, els.staffSelect].forEach((field) =>
      field.classList.remove("error")
    );
  }

  function setBusy(busy) {
    state.busy = busy;
    const els = state.els;
    [
      els.confirm,
      els.cancel,
      els.manageStaff,
      els.addStaffFromNotice,
      els.staffAdd,
      els.staffDone,
    ].forEach((button) => {
      if (button) button.disabled = busy;
    });
    els.staffRows.querySelectorAll("button").forEach((button) => {
      button.disabled = busy;
    });
  }

  function clockText(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const mm = String(Math.floor(total / 60)).padStart(2, "0");
    const ss = String(total % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  // -------------------------------------------------------------------------
  // Staff data
  // -------------------------------------------------------------------------

  async function loadStaff() {
    try {
      const [all, active] = await Promise.all([
        window.gameSession.getStaff(),
        window.gameSession.getActiveStaff(),
      ]);
      state.staff = Array.isArray(all) ? all : [];
      state.activeStaff = Array.isArray(active) ? active : [];
      return true;
    } catch (error) {
      console.error("[gameSetup] Could not read the staff list:", error);
      state.staff = [];
      state.activeStaff = [];
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // The Start Game dialog
  // -------------------------------------------------------------------------

  function renderStaffOptions() {
    const select = state.els.staffSelect;
    const previous = select.value;
    select.innerHTML = "";

    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = state.activeStaff.length
      ? "Select..."
      : "No staff configured";
    select.appendChild(blank);

    state.activeStaff.forEach((member) => {
      const option = document.createElement("option");
      option.value = member.staffId;
      option.textContent = member.staffName || member.staffId;
      select.appendChild(option);
    });

    // Keep the GM's choice across a staff edit if they are still active. With
    // exactly one active member, pre-select them: that is the single-operator
    // case, and it is the answer every time.
    if (previous && state.activeStaff.some((m) => m.staffId === previous)) {
      select.value = previous;
    } else if (state.activeStaff.length === 1) {
      select.value = state.activeStaff[0].staffId;
    } else {
      select.value = "";
    }

    // A fresh install has no staff at all. Say so and offer the way out,
    // instead of leaving an empty dropdown and a validation dead end.
    show(state.els.noStaffNotice, state.activeStaff.length === 0);
    state.els.staffSelect.disabled = state.activeStaff.length === 0;
  }

  // Stage 2 finalizes a still-running game as ABORTED when a new one starts.
  // That is deliberate and stays; this only makes sure it is never a surprise.
  async function renderActiveSessionNotice() {
    const notice = state.els.activeNotice;
    let active = null;
    try {
      active = await window.gameSession.getActiveSession();
    } catch (error) {
      console.error("[gameSetup] Could not read the active session:", error);
    }

    if (!active) {
      notice.textContent = "";
      show(notice, false);
      return;
    }

    const label = active.sessionId ? `${active.sessionId} ` : "";
    const elapsed = active.timerStartedAt
      ? ` (${clockText(active.elapsedSeconds)} played)`
      : " (the countdown has not started yet)";
    notice.textContent =
      `A game is already running: ${label}for "${active.teamName}"${elapsed}. ` +
      `Starting a new game will end it and record it as ABORTED.`;
    show(notice, true);
  }

  async function refreshDialog() {
    await loadStaff();
    renderStaffOptions();
    await renderActiveSessionNotice();
  }

  async function openDialog() {
    if (!state.els) return;
    state.dialogOpen = true;
    show(state.els.dialog, true);
    clearFieldErrors();
    setMessage(state.els.dialogMessage, "");
    state.els.teamName.value = "";
    state.els.teamSize.value = "";

    // Show the name this game would get if the GM just presses Start. Seeing
    // "03/09/2026 11:15 - Gold Heist" in the field beats being told the rule,
    // and a group with no name is the common case, not the exception.
    //
    // The room is re-read on every open rather than cached: it is a config
    // value someone can change while the app is running, and a stale room name
    // shown here would not match the one the record actually gets.
    let roomName = "";
    try {
      const room = await window.gameSession.getRoomIdentity();
      roomName = (room && room.roomName) || "";
    } catch (error) {
      console.error("[gameSetup] Could not read the room name:", error);
    }
    const autoName = window.gameDetails.autoTeamName(new Date(), roomName);
    state.els.teamName.placeholder = autoName;
    if (state.els.teamNameHint) {
      state.els.teamNameHint.textContent = `Optional — blank records this game as "${autoName}".`;
    }

    await refreshDialog();
    state.els.teamName.focus();
  }

  function closeDialog() {
    state.dialogOpen = false;
    show(state.els.dialog, false);
    setMessage(state.els.dialogMessage, "");
    clearFieldErrors();
  }

  function readDialog() {
    const els = state.els;
    const selected = els.staffSelect.value;
    const member = state.activeStaff.find((m) => m.staffId === selected);
    return {
      teamName: els.teamName.value,
      teamSize: els.teamSize.value,
      staffId: selected,
      staffName: member ? member.staffName : "",
    };
  }

  // Confirm. The one place in this file that starts a game.
  function confirmStart() {
    if (state.busy) return;
    const raw = readDialog();
    const verdict = rules.validate(raw);

    clearFieldErrors();
    if (!verdict.ok) {
      if (verdict.fields.includes("teamName")) {
        state.els.teamName.classList.add("error");
      }
      if (verdict.fields.includes("teamSize")) {
        state.els.teamSize.classList.add("error");
      }
      if (verdict.fields.includes("staffId")) {
        state.els.staffSelect.classList.add("error");
      }
      // With no staff at all, "Select a Game Master" is not actionable on its
      // own - say where the GM has to go.
      const extra =
        state.activeStaff.length === 0
          ? " Use Manage Staff to add one first."
          : "";
      setMessage(
        state.els.dialogMessage,
        verdict.errors.join(" ") + extra,
        "error"
      );
      return;
    }

    // Hide the dialog BEFORE starting: startGame() plays the intro video and
    // scrolls the clue list, and the GM should be looking at the console for
    // that, not at a modal.
    closeDialog();

    if (typeof window.startGame === "function") {
      // Send the team name the GM ACTUALLY TYPED - including a blank one -
      // rather than verdict.details.teamName, which validate() has already
      // filled in with a fallback.
      //
      // The fallback has to be applied in the main process, because that is the
      // side that authoritatively knows the room, and the name ends with it.
      // Filling it in here would send a finished name that main then keeps
      // verbatim, and the record would read "03/09/2026 11:26" while the dialog
      // promised "03/09/2026 11:26 - Gold Heist". Everything else on the
      // payload is validate()'s normalized value; only the name passes through
      // raw.
      window.startGame({
        ...verdict.details,
        teamName: String(raw.teamName || "").trim(),
      });
    } else {
      console.error("[gameSetup] clues.js's startGame() is not available.");
    }
  }

  // -------------------------------------------------------------------------
  // The staff manager
  // -------------------------------------------------------------------------

  function renderStaffList() {
    const els = state.els;
    els.staffRows.innerHTML = "";

    show(els.staffEmpty, state.staff.length === 0);
    show(els.staffTable, state.staff.length > 0);

    state.staff.forEach((member) => {
      const active = member.active !== false;
      const row = document.createElement("tr");
      row.dataset.staffId = member.staffId;
      if (!active) row.className = "game-setup-staff-inactive";

      const name = document.createElement("td");
      name.className = "game-setup-staff-name";
      name.textContent = member.staffName || member.staffId;
      row.appendChild(name);

      const status = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `game-setup-staff-state${active ? "" : " is-inactive"}`;
      badge.textContent = active ? "Active" : "Inactive";
      status.appendChild(badge);
      row.appendChild(status);

      const actions = document.createElement("td");
      const wrap = document.createElement("div");
      wrap.className = "game-setup-row-actions";
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = `camera-btn is-small${active ? " is-danger" : ""}`;
      toggle.textContent = active ? "Deactivate" : "Reactivate";
      // Staff are never deleted - historic sessions reference them by id and
      // name. Deactivating only takes them out of the dropdown, so it is
      // reversible and needs no confirmation.
      toggle.addEventListener("click", () => setActive(member, !active));
      wrap.appendChild(toggle);
      actions.appendChild(wrap);
      row.appendChild(actions);

      els.staffRows.appendChild(row);
    });
  }

  async function refreshStaffManager() {
    const ok = await loadStaff();
    renderStaffList();
    if (!ok) {
      setMessage(state.els.staffMessage, "Could not read the staff list.", "error");
    }
    // The dialog behind this one is showing a dropdown built from the same
    // data, so keep it in step.
    if (state.dialogOpen) renderStaffOptions();
  }

  async function addStaff() {
    if (state.busy) return;
    const els = state.els;
    const name = els.staffName.value.trim();
    els.staffName.classList.remove("error");

    if (!name) {
      els.staffName.classList.add("error");
      setMessage(els.staffMessage, "A staff name is required.", "error");
      els.staffName.focus();
      return;
    }

    setBusy(true);
    setMessage(els.staffMessage, "Adding...");
    let result;
    try {
      result = await window.gameSession.addStaff(name);
    } catch (error) {
      console.error("[gameSetup] Add staff failed:", error);
      setBusy(false);
      setMessage(els.staffMessage, "The staff member could not be saved.", "error");
      return;
    }
    setBusy(false);

    if (!result || !result.ok) {
      els.staffName.classList.add("error");
      setMessage(
        els.staffMessage,
        (result && result.error) || "The staff member could not be saved.",
        "error"
      );
      return;
    }

    els.staffName.value = "";
    await refreshStaffManager();
    setMessage(els.staffMessage, `Added "${result.staff.staffName}".`, "success");
    els.staffName.focus();
  }

  async function setActive(member, active) {
    if (state.busy) return;
    setBusy(true);
    setMessage(state.els.staffMessage, active ? "Reactivating..." : "Deactivating...");

    let result;
    try {
      result = await window.gameSession.setStaffActive(member.staffId, active);
    } catch (error) {
      console.error("[gameSetup] Staff update failed:", error);
      setBusy(false);
      setMessage(
        state.els.staffMessage,
        "The staff member could not be updated.",
        "error"
      );
      return;
    }
    setBusy(false);

    if (!result || !result.ok) {
      setMessage(
        state.els.staffMessage,
        (result && result.error) || "The staff member could not be updated.",
        "error"
      );
      return;
    }

    await refreshStaffManager();
    setMessage(
      state.els.staffMessage,
      `${active ? "Reactivated" : "Deactivated"} "${member.staffName || member.staffId}".`,
      "success"
    );
  }

  async function openStaffManager({ fromDialog }) {
    if (!state.els) return;
    state.staffOpen = true;
    state.returnToDialog = !!fromDialog;
    show(state.els.staffModal, true);
    setMessage(state.els.staffMessage, "");
    state.els.staffName.value = "";
    state.els.staffName.classList.remove("error");
    await refreshStaffManager();
    state.els.staffName.focus();
  }

  async function closeStaffManager() {
    state.staffOpen = false;
    show(state.els.staffModal, false);
    setMessage(state.els.staffMessage, "");
    // Coming back to the Start dialog, the dropdown has to reflect whatever
    // just changed - including a Game Master who was deactivated while
    // selected, which renderStaffOptions() drops back to "Select...".
    if (state.dialogOpen) {
      await loadStaff();
      renderStaffOptions();
      setMessage(state.els.dialogMessage, "");
      state.els.staffSelect.classList.remove("error");
    }
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  function init() {
    const dialog = document.getElementById("start-game-dialog");
    const staffModal = document.getElementById("staff-manager");
    if (!dialog || !staffModal) return; // a page without these modals

    if (!rules) {
      console.error(
        "[gameSetup] control_section/gameDetails.js must load before this file."
      );
      return;
    }

    state.els = {
      dialog,
      staffModal,
      teamName: document.getElementById("start-game-team-name"),
      teamNameHint: document.getElementById("start-game-team-name-hint"),
      teamSize: document.getElementById("start-game-team-size"),
      staffSelect: document.getElementById("start-game-staff"),
      dialogMessage: document.getElementById("start-game-message"),
      activeNotice: document.getElementById("start-game-active-notice"),
      noStaffNotice: document.getElementById("start-game-no-staff"),
      addStaffFromNotice: document.getElementById("start-game-add-staff"),
      confirm: document.getElementById("start-game-confirm"),
      cancel: document.getElementById("start-game-cancel"),
      manageStaff: document.getElementById("start-game-manage-staff"),
      dialogClose: document.getElementById("start-game-close"),
      staffTable: document.getElementById("staff-manager-table"),
      staffRows: document.getElementById("staff-manager-rows"),
      staffEmpty: document.getElementById("staff-manager-empty"),
      staffName: document.getElementById("staff-manager-name"),
      staffAdd: document.getElementById("staff-manager-add"),
      staffDone: document.getElementById("staff-manager-done"),
      staffClose: document.getElementById("staff-manager-close"),
      staffMessage: document.getElementById("staff-manager-message"),
    };

    const els = state.els;

    els.confirm.addEventListener("click", confirmStart);
    els.cancel.addEventListener("click", closeDialog);
    els.dialogClose.addEventListener("click", closeDialog);
    els.manageStaff.addEventListener("click", () =>
      openStaffManager({ fromDialog: true })
    );
    els.addStaffFromNotice.addEventListener("click", () =>
      openStaffManager({ fromDialog: true })
    );

    els.staffAdd.addEventListener("click", addStaff);
    els.staffDone.addEventListener("click", closeStaffManager);
    els.staffClose.addEventListener("click", closeStaffManager);

    // Enter confirms from any field in the dialog, and adds from the staff
    // name box - the same convention the camera settings form uses.
    dialog.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const tag = event.target.tagName;
      if (tag !== "INPUT" && tag !== "SELECT") return;
      event.preventDefault();
      confirmStart();
    });
    els.staffName.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      addStaff();
    });

    // Escape backs out one level: the staff manager first, then the dialog.
    // Backing out of the dialog is a Cancel, so no game starts.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (state.staffOpen) closeStaffManager();
      else if (state.dialogOpen) closeDialog();
    });

    window.startGameDialog = {
      open: openDialog,
      close: closeDialog,
      openStaffManager: () => openStaffManager({ fromDialog: false }),
      isOpen: () => state.dialogOpen,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
