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
// THIS DIALOG NO LONGER GATES START - IT RUNS ALONGSIDE THE GAME
//   Stage 3 put this dialog in FRONT of clues.js's startGame(): the GM filled
//   it in, pressed Start Game, and only then did anything happen. That is
//   backwards for the busiest thirty seconds of a shift, so the order is now
//   inverted. Pressing Start starts the game immediately - intro video, timer
//   armed, session created - and opens this dialog beside it, non-blocking,
//   for the GM to fill in while the room is already running.
//
//   Four things follow from that, and each of them is a behaviour change a GM
//   will notice:
//
//     - CANCEL IS NOW CLOSE. It cannot mean "don't start", because the game is
//       already running and no button in this dialog can un-start it. It means
//       "leave the details as they are": whatever the session already carries
//       - the auto team name, staff Unknown - stands, and the game runs on.
//       The button is labelled Close and Escape does the same thing.
//
//     - GAME MASTER IS NO LONGER A BLOCKING REQUIREMENT. It cannot be:
//       refusing to close a dialog does not un-start a room. It is still
//       ASKED for, twice - a standing line under the field whenever nothing is
//       selected, and a one-time confirm on Save Details that says in as many
//       words what the record will say instead. Press Save Details a second
//       time and it saves as "Unknown". Closing the dialog does the same
//       thing, silently, which is the point: a GM who walked away mid-game
//       must not come back to a broken session.
//
//     - THE TEAM NAME IS ONLY EVER AN UPGRADE. A typed name replaces the auto
//       one. A blank one changes nothing at all - the main process omits
//       absent fields from its patch rather than writing placeholders over
//       them, so no real name can ever be overwritten by an automatic one.
//
//     - CONFIRM UPDATES A RUNNING SESSION. The values no longer ride on
//       `game-started` (that notification has already been sent, before this
//       dialog existed on screen). They go to `update-session-details`, which
//       patches both the live session and the IN_PROGRESS record already in
//       the journal.
//
//   The auto team name shown as the field's placeholder is READ BACK from the
//   live session rather than computed here. Main is the side that knows the
//   room, main has already stamped the name on the session, and asking for it
//   is the only way the placeholder and the record are guaranteed to be the
//   same string. Computing a second opinion of it in the renderer is the bug
//   commit 7e51bc7 fixed, and this is what stops it coming back.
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

  // The name a game keeps when no Game Master is ever chosen. Taken from the
  // shared rules rather than spelled out here, so the string the dialog warns
  // about and the string the record holds cannot drift apart.
  const PLACEHOLDER_STAFF_NAME =
    (rules && rules.PLACEHOLDER_STAFF_NAME) || "Unknown";

  const state = {
    els: null,
    dialogOpen: false,
    staffOpen: false,
    staff: [], // scratch for the current render; re-read on every open
    activeStaff: [],
    busy: false,
    // Where the staff manager was opened from, so Done goes back there.
    returnToDialog: false,
    // The running session these details are for, read when the dialog opens.
    sessionId: null,
    // Has the GM already been told, this time round, that leaving Game Master
    // blank records the game as "Unknown"? The warning is shown once and then
    // stands aside - it is a prompt, not a gate.
    staffPrompted: false,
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
    renderStaffHint();
  }

  /**
   * The standing prompt for the Game Master, shown under the field whenever
   * nothing is selected. Not an error - the game is already running and this
   * is a request, not a rule - so it says what the record will actually hold
   * rather than what the GM has failed to do.
   */
  function renderStaffHint() {
    const hint = state.els.staffHint;
    if (!hint) return;
    const chosen = Boolean(state.els.staffSelect.value);
    hint.textContent = chosen
      ? ""
      : `Not set - this game is recorded as "${PLACEHOLDER_STAFF_NAME}" until you choose one.`;
    show(hint, !chosen);
  }

  /**
   * The game this dialog is about. Start has already run by the time the
   * dialog opens, so there is normally a live session with a real id and the
   * auto team name main stamped on it - and reading THAT back is what
   * guarantees the placeholder and the permanent record are the same string.
   */
  async function renderActiveSession() {
    const notice = state.els.activeNotice;
    let active = null;
    try {
      active = await window.gameSession.getActiveSession();
    } catch (error) {
      console.error("[gameSetup] Could not read the active session:", error);
    }

    state.sessionId = active ? active.sessionId : null;

    const autoName = (active && active.teamName) || (await fallbackAutoName());
    state.els.teamName.placeholder = autoName;
    if (state.els.teamNameHint) {
      state.els.teamNameHint.textContent = active
        ? `Optional - left blank, this game stays recorded as "${autoName}".`
        : `Optional - blank records a game as "${autoName}".`;
    }

    if (active) {
      const label = active.sessionId ? ` ${active.sessionId}` : "";
      const elapsed = active.timerStartedAt
        ? `${clockText(active.elapsedSeconds)} played`
        : "the intro video is still playing";
      notice.textContent =
        `The game is running${label} (${elapsed}). Fill these in while it runs - ` +
        `Save Details updates the record that is already being written. ` +
        `Close leaves it exactly as it is.`;
      // Blue, not amber: this is the normal state of affairs now, not a
      // warning about one. The amber styling is kept for the branch below,
      // where something genuinely is wrong.
      notice.classList.add("is-info");
    } else {
      // Stop was pressed while this was open, or Start never reached the main
      // process. Either way there is nothing live to attach details to; say so
      // rather than let the GM type into a form that will refuse to save.
      notice.textContent =
        "No game is being recorded right now, so there is nothing to attach " +
        "these details to.";
      notice.classList.remove("is-info");
    }
    show(notice, true);
  }

  /**
   * The auto name to SHOW when there is no live session to read one off. Only
   * a display fallback - a real record's name is always main's, computed from
   * the room main knows about.
   */
  async function fallbackAutoName() {
    let roomName = "";
    try {
      const room = await window.gameSession.getRoomIdentity();
      roomName = (room && room.roomName) || "";
    } catch (error) {
      console.error("[gameSetup] Could not read the room name:", error);
    }
    return window.gameDetails.autoTeamName(new Date(), roomName);
  }

  async function refreshDialog() {
    await loadStaff();
    renderStaffOptions();
    await renderActiveSession();
  }

  /**
   * Opened by the Start button IMMEDIATELY AFTER clues.js's startGame(), so
   * the game is already running by the time any of this renders.
   */
  async function openDialog() {
    if (!state.els) return;
    state.dialogOpen = true;
    state.staffPrompted = false;
    state.sessionId = null;
    show(state.els.dialog, true);
    clearFieldErrors();
    setMessage(state.els.dialogMessage, "");
    state.els.teamName.value = "";
    state.els.teamSize.value = "";
    setBusy(false);

    await refreshDialog();
    state.els.teamName.focus();
  }

  function closeDialog() {
    state.dialogOpen = false;
    state.staffPrompted = false;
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

  /**
   * Save Details. The one place in this file that writes anything.
   *
   * It no longer starts a game - the game has been running since the button
   * was pressed - so the only thing that can be genuinely WRONG here is a Team
   * Size that is not a number, and that is the only thing that blocks. Game
   * Master gets one confirm and then gets out of the way.
   */
  async function saveDetails() {
    if (state.busy) return;
    const raw = readDialog();

    clearFieldErrors();
    setMessage(state.els.dialogMessage, "");

    // The SAME rules the main process re-applies (control_section/
    // gameDetails.js). `errors` block; `warnings` do not.
    const verdict = rules.validate(raw);

    // Errors first. Only a malformed Team Size can be one: "400" is a typo
    // worth catching while the GM is still looking at the field.
    if (!verdict.ok) {
      if (verdict.fields.includes("teamSize")) {
        state.els.teamSize.classList.add("error");
        state.els.teamSize.focus();
      }
      setMessage(state.els.dialogMessage, verdict.errors.join(" "), "error");
      return;
    }

    // The Game Master prompt: shown once, and then it stands aside. A second
    // press saves as "Unknown", and so does Close. A game that is already
    // running must not be held hostage to a dropdown.
    if (verdict.warnings.length && !state.staffPrompted) {
      state.staffPrompted = true;
      if (verdict.warningFields.includes("staffId")) {
        state.els.staffSelect.classList.add("error");
      }
      const how =
        state.activeStaff.length === 0
          ? "Use Manage Staff to add one, or press Save Details again to record it as is."
          : "Choose one, or press Save Details again to record it as is.";
      setMessage(
        state.els.dialogMessage,
        `${verdict.warnings.join(" ")} ${how}`,
        "error"
      );
      return;
    }

    setBusy(true);
    setMessage(state.els.dialogMessage, "Saving...");

    let outcome;
    try {
      outcome = await window.gameSession.updateSessionDetails({
        sessionId: state.sessionId || undefined,
        // The name AS TYPED, blank included. A blank one is not "call it
        // Unnamed" - it is "I did not type one", and main leaves the auto name
        // it already stamped on the session alone. Filling a fallback in here
        // would send a finished name that main keeps verbatim, which is the
        // bug commit 7e51bc7 fixed.
        teamName: String(raw.teamName || "").trim(),
        teamSize: raw.teamSize,
        staffId: raw.staffId,
        staffName: raw.staffName,
      });
    } catch (error) {
      console.error("[gameSetup] Could not update the game details:", error);
      setBusy(false);
      setMessage(
        state.els.dialogMessage,
        "The details could not be saved.",
        "error"
      );
      return;
    }
    setBusy(false);

    if (!outcome || !outcome.ok) {
      // Left OPEN on failure, unlike the success path: the GM has typed
      // something that has not been recorded, and closing the dialog would
      // throw it away silently.
      setMessage(
        state.els.dialogMessage,
        (outcome && outcome.error) || "The details could not be saved.",
        "error"
      );
      return;
    }

    closeDialog();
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
  // Team flags: No hints / On fire / Struggling
  // -------------------------------------------------------------------------
  //
  // Icon buttons over the timer box rather than fields in the dialog above: the
  // dialog is closed for most of a game, and a GM sets these mid-game with a
  // hand already on the console. It is built here because this is the file
  // that already sends team details to `update-session-details`, and the flags
  // ride the same channel - the main process owns the on-fire / struggling
  // exclusion, so this only reports which button was pressed. They float in
  // the timer box's corner, out of flow: .custom-hint is the column's only
  // flexible row, and the Start/Stop row has no width to spare, so a row of
  // their own (or a place in that one) costs space the console does not have.
  //
  // Re-read from the session on a timer, not held locally, for the same reason
  // as the staff list: a second console can change them, and a page reloaded
  // mid-game has no memory of what was set.

  // Stroke is currentColor so an icon takes its button's on/off colour. The
  // same drawings are in rooms.html's badges; keep the two in step.
  const FLAG_SVG_OPEN =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
  const FLAGS = [
    { key: "onFire", label: "Fire", title: "On fire - the team is flying", css: "fire", icon: '<path d="M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 .3 1.2 1 1.8 1.8 2C10.5 8.5 11 5.5 12 3z"/>' },
    { key: "struggling", label: "Slow", title: "Struggling - the team is stuck", css: "struggling", icon: '<circle cx="10" cy="11" r="5.5"/><path d="M10 11.5a1 1 0 1 1 1-1 2.5 2.5 0 1 1-2.5-2.5"/><path d="M3 19h16a2 2 0 0 0 2-2v-4"/><path d="M21 13l1-3M19 13l-.5-3"/>' },
    { key: "noHints", label: "No hints", title: "No hints - the team asked not to get any", css: "nohints", icon: '<path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/><path d="M10 19h4M4 4l16 16"/>' },
  ];
  const FLAG_POLL_MS = 2000;

  const flagState = { strip: null, buttons: {}, busy: false, badges: null };

  // The flags that are on, repeated as big badges in the timer box's top-right
  // corner. The buttons are small and sit up in the camera pad; the clock is
  // where a GM's eyes are, so that is where "this team asked for no hints"
  // has to be impossible to miss. Display only - pressing is the buttons' job.
  const BADGE_SVG_OPEN = FLAG_SVG_OPEN.replace(/width="16" height="16"/, 'width="22" height="22"');

  function paintBadges(active) {
    const box = flagState.badges;
    if (!box) return;
    box.textContent = "";
    if (!active) return;
    for (const flag of FLAGS) {
      if (!active[flag.key]) continue;
      const badge = document.createElement("span");
      badge.className = `timer-flag-badge ${flag.css}`;
      badge.title = flag.title;
      // Static markup from FLAGS, no user text.
      badge.innerHTML = BADGE_SVG_OPEN + flag.icon + "</svg>" + `<span>${flag.label}</span>`;
      box.append(badge);
    }
  }

  function paintFlags(active) {
    const strip = flagState.strip;
    if (!strip) return;
    // Always on screen, so a GM knows where they are before the game starts.
    // Between games there is no team to flag - the flags belong to a session -
    // so they show but cannot be pressed, and the tooltip says why.
    for (const flag of FLAGS) {
      const on = !!(active && active[flag.key]);
      const button = flagState.buttons[flag.key];
      button.classList.toggle("is-on", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
      button.disabled = !active;
      button.title = active ? flag.title : `${flag.title} (start a game first)`;
    }
    paintBadges(active);
  }

  async function refreshFlags() {
    // Mid-click the answer is about to change; painting the old one back would
    // make the button flicker.
    if (flagState.busy) return;
    let active = null;
    try {
      active = await window.gameSession.getActiveSession();
    } catch (error) {
      active = null;
    }
    if (!flagState.busy) paintFlags(active);
  }

  async function toggleFlag(flag) {
    if (flagState.busy) return;
    flagState.busy = true;
    const button = flagState.buttons[flag.key];
    const turningOn = !button.classList.contains("is-on");
    FLAGS.forEach((f) => {
      flagState.buttons[f.key].disabled = true;
    });
    try {
      // Only the pressed key is sent. The main process clears the other
      // performance flag when this one goes on.
      const outcome = await window.gameSession.updateSessionDetails({
        [flag.key]: turningOn,
      });
      if (outcome && outcome.ok === false) console.warn("[gameSetup]", outcome.error);
    } catch (error) {
      console.error("[gameSetup] Could not set a team flag:", error);
    }
    flagState.busy = false;
    FLAGS.forEach((f) => {
      flagState.buttons[f.key].disabled = false;
    });
    await refreshFlags();
  }

  function initFlags() {
    // In the camera pad's header row, just before the gear: that row is on
    // screen all game and was empty but for the gear. The command column has
    // no room - every row added there comes out of the custom-clue box.
    const anchor = document.getElementById("camera-ctl-toggle");
    if (!anchor || !window.gameSession) return; // a page without the console

    const strip = document.createElement("div");
    strip.className = "team-flag-strip";
    strip.id = "team-flag-strip";
    for (const flag of FLAGS) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `team-flag-btn ${flag.css}`;
      button.innerHTML =
        FLAG_SVG_OPEN + flag.icon + "</svg>" +
        `<span class="team-flag-text">${flag.label}</span>`;
      // The word is hidden in a narrow window (console-layout.css), so the
      // name is on the button as well; the tooltip says what the word means.
      button.title = flag.title;
      button.setAttribute("aria-label", flag.label);
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", () => toggleFlag(flag));
      flagState.buttons[flag.key] = button;
      strip.append(button);
    }
    anchor.before(strip);
    flagState.strip = strip;

    const timerBox = document.getElementById("timer-section");
    if (timerBox) {
      const badges = document.createElement("div");
      badges.className = "timer-flag-badges";
      badges.id = "timer-flag-badges";
      timerBox.append(badges);
      flagState.badges = badges;
    }

    refreshFlags();
    setInterval(refreshFlags, FLAG_POLL_MS);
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
      staffHint: document.getElementById("start-game-staff-hint"),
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

    els.confirm.addEventListener("click", saveDetails);
    // Close, not Cancel. The game is already running; this leaves the details
    // as they are and the game runs on.
    els.cancel.addEventListener("click", closeDialog);
    els.dialogClose.addEventListener("click", closeDialog);

    // Choosing a Game Master clears the prompt that asked for one.
    els.staffSelect.addEventListener("change", () => {
      els.staffSelect.classList.remove("error");
      setMessage(els.dialogMessage, "");
      renderStaffHint();
    });
    els.manageStaff.addEventListener("click", () =>
      openStaffManager({ fromDialog: true })
    );
    els.addStaffFromNotice.addEventListener("click", () =>
      openStaffManager({ fromDialog: true })
    );

    els.staffAdd.addEventListener("click", addStaff);
    els.staffDone.addEventListener("click", closeStaffManager);
    els.staffClose.addEventListener("click", closeStaffManager);

    // Enter saves from any field in the dialog, and adds from the staff name
    // box - the same convention the camera settings form uses.
    dialog.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const tag = event.target.tagName;
      if (tag !== "INPUT" && tag !== "SELECT") return;
      event.preventDefault();
      saveDetails();
    });
    els.staffName.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      addStaff();
    });

    // Escape backs out one level: the staff manager first, then the dialog.
    // Backing out of the dialog is a Close - it leaves the details as they
    // are. It cannot mean "don't start": the game is already running.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (state.staffOpen) closeStaffManager();
      else if (state.dialogOpen) closeDialog();
    });

    initFlags();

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
