// control_section/issuesPanel.js
//
// "Report Issues" — the troubleshooting tracker's console-side half. A GM
// standing at a room files what just went wrong (a camera that won't focus,
// a lock that sticks) and sees, at a glance, how many things this room still
// has open, without leaving the console.
//
// TRANSPORT
//   window.issuesAPI, defined in webShim.js right beside window.inventoryAPI.
//   There is no separate Electron preload any more — PLAN.md Phase 3 retired
//   preload.js, and every renderer (Electron window or browser tab) now gets
//   its API objects from webShim.js over the same WebSocket. So unlike some
//   older features there is only ONE surface to keep in sync here, not two.
//
// WHY THIS FILE BUILDS ITS OWN MARKUP INSTEAD OF READING IT FROM index.html
//   Every other console panel (room-inventory, the relay panel, relay
//   settings) has its markup already sitting in index.html and this kind of
//   file just wires listeners to ids that are already there. This feature's
//   markup does not exist anywhere on disk - it is built here, at runtime,
//   with document.createElement.
//
//   The overlay/panel/head/close/body chrome reuses room-inventory.css's
//   `room-inv-*` classes, the same as every other console dialog - that
//   part genuinely is generic dialog chrome. The form and the issue list are
//   NOT generic, though: they used to borrow relay.css's `relay-grid` /
//   `relay-btn` (a grid built for hardware relay BUTTONS, not a form), which
//   is why Title and "Reported by" used to sit oddly indented. Those two
//   pieces now have their own rules in styles/issues.css instead.
//
// WHERE THE BUTTON LIVES
//   Appended as the last child of #relay-strip, the bar control_section/
//   relayStrip.js draws across the very bottom of the console - so it lands
//   at that strip's bottom-right end, the same corner its own refresh button
//   used to be the rightmost thing in. relayStrip.js no longer hides that
//   whole container when a room has no relay board (see its own comment) for
//   exactly this reason: this button has to keep showing regardless.
(function () {
  "use strict";

  // How often the badge re-reads the room's open count. Not tied to the
  // relay strip's own 4s timer - that one polls hardware-adjacent state and
  // this one is a plain journal read, so there is no reason to couple them.
  const BADGE_REFRESH_MS = 8000;

  const MAX_TITLE_LENGTH = 120;
  const MAX_DESCRIPTION_LENGTH = 2000;
  const MAX_NAME_LENGTH = 80;

  const state = {
    roomId: null,
    issues: [],
    open: false,
    submitting: false,
    // Active staff for the "Reported by" / "Resolved by" pickers. Refetched
    // on every open (see loadStaff) rather than cached across opens - Stage
    // 3's own staff API is deliberately pass-through with no cache, since a
    // second console can add or retire someone between one open and the next.
    activeStaff: [],
    els: {},
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // A generic warning-triangle, inline for the same reason relayStrip.js
  // draws its own power glyph: no font, no network, no icon-library CDN.
  function warningIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");

    const body = document.createElementNS("http://www.w3.org/2000/svg", "path");
    body.setAttribute(
      "d",
      "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"
    );
    const stem = document.createElementNS("http://www.w3.org/2000/svg", "path");
    stem.setAttribute("d", "M12 9v4");
    const dot = document.createElementNS("http://www.w3.org/2000/svg", "path");
    dot.setAttribute("d", "M12 17h.01");

    svg.append(body, stem, dot);
    return svg;
  }

  // Same resolution order roomInventory.js uses to find which room this
  // console is pinned to - copied rather than shared, because that file is
  // outside the set this feature is allowed to touch and duplicating four
  // lines is cheaper than a new shared module for them.
  async function resolveRoomId() {
    const fromUrl = new URLSearchParams(location.search).get("room");
    if (fromUrl) return fromUrl;
    if (window.currentRoomId) return window.currentRoomId;

    if (!window.electronAPI || typeof window.electronAPI.listRooms !== "function") {
      return null;
    }
    try {
      const { activeRoomId } = await window.electronAPI.listRooms();
      return activeRoomId || null;
    } catch (_err) {
      return null;
    }
  }

  // Same lookup control_section/roomBar.js already does to put a human name
  // on the console dock's room label: ask list-rooms (which server/
  // roomRegistry.js fills in from the room's own config, falling back to the
  // id) and match this console's room against it. Reused rather than
  // re-derived, so the heading and the dock label can never disagree.
  async function resolveRoomName(roomId) {
    if (!roomId) return null;
    if (!window.electronAPI || typeof window.electronAPI.listRooms !== "function") {
      return null;
    }
    try {
      const { rooms } = await window.electronAPI.listRooms();
      const match = Array.isArray(rooms) ? rooms.find((r) => r.id === roomId) : null;
      return match ? match.name : null;
    } catch (_err) {
      return null;
    }
  }

  function openIssueCount(issues) {
    return issues.filter((issue) => issue.status !== "resolved").length;
  }

  // ---- staff, for the "Reported by" / "Resolved by" pickers ---------------

  // Same source control_section/gameSetup.js already reads for the Start Game
  // dialog's staff select (window.gameSession, which forwards to Stage 3's
  // get-active-staff over whichever transport this page has - preload.js in
  // Electron, webShim.js in a browser tab). Copied rather than re-derived, so
  // this panel's dropdown and the Start dialog's can never disagree about who
  // counts as "active".
  async function loadStaff() {
    if (!window.gameSession || typeof window.gameSession.getActiveStaff !== "function") {
      state.activeStaff = [];
      return;
    }
    try {
      const active = await window.gameSession.getActiveStaff();
      state.activeStaff = Array.isArray(active) ? active : [];
    } catch (error) {
      console.error("[issuesPanel] Could not read the staff list:", error);
      state.activeStaff = [];
    }
  }

  // Builds the "Reported by" / "Resolved by" control itself: a <select> of
  // active staff names when the list is usable, or a plain text input when
  // it is empty or unreadable - never an empty, unpickable dropdown. Either
  // way the element this returns has a plain `.value`, so callers (submitIssue,
  // buildResolveForm) never need to know which one they got.
  //
  // The value stored and sent is always the staff NAME, not an id: the
  // existing reportedBy/resolvedBy records are free text (there is already a
  // live record naming "Emily"), and a select of ids would mean migrating
  // that field's shape. A blank first option keeps the field optional.
  function buildNameField(id) {
    if (state.activeStaff.length === 0) {
      const input = document.createElement("input");
      input.type = "text";
      input.maxLength = MAX_NAME_LENGTH;
      input.placeholder = "Optional";
      input.id = id;
      return input;
    }

    const select = document.createElement("select");
    select.id = id;
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "Optional";
    select.appendChild(blank);
    for (const member of state.activeStaff) {
      if (!member || !member.staffName) continue;
      const option = document.createElement("option");
      option.value = member.staffName;
      option.textContent = member.staffName;
      select.appendChild(option);
    }
    return select;
  }

  // ---- the button + badge, living inside #relay-strip ---------------------

  function buildTrigger(strip) {
    const button = el("button", "camera-btn is-small console-dock-action");
    button.type = "button";
    button.id = "report-issues-open";
    // A little breathing room from whatever the strip already drew (the
    // relay chips, or nothing at all in a boardless room) - margin-left auto
    // pins it to the strip's right end regardless of how much sits before it.
    button.style.marginLeft = "auto";
    button.style.display = "inline-flex";
    button.style.alignItems = "center";
    button.style.gap = "6px";
    button.style.flex = "0 0 auto";

    button.appendChild(warningIcon());
    // Icon only; the words show as a tooltip on hover or focus (todo.css
    // .dock-icon-btn) and stay as the accessible name. Plain words, no
    // ellipsis - the project's own rule for a button that opens a dialog.
    button.classList.add("dock-icon-btn");
    button.dataset.label = "Report Issues";
    button.setAttribute("aria-label", "Report Issues");

    const badge = el("span", null, "0");
    badge.id = "report-issues-badge";
    badge.hidden = true;
    badge.style.cssText =
      "display:inline-flex;align-items:center;justify-content:center;" +
      "min-width:16px;height:16px;padding:0 4px;border-radius:var(--radius-pill);" +
      "background:var(--danger);color:#fff;font-size:10px;font-weight:600;line-height:16px;";
    button.appendChild(badge);

    button.addEventListener("click", open);
    strip.appendChild(button);

    state.els.trigger = button;
    state.els.badge = badge;
  }

  function renderBadge() {
    const badge = state.els.badge;
    if (!badge) return;
    const count = openIssueCount(state.issues);
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.hidden = count === 0;
  }

  async function refreshBadge() {
    if (!window.issuesAPI || !state.roomId) return;
    try {
      const issues = await window.issuesAPI.getIssues(state.roomId);
      state.issues = Array.isArray(issues) ? issues : [];
    } catch (_err) {
      return; // Transient - the next tick tries again. No error surface for a badge nobody asked about yet.
    }
    // The open panel re-renders its list too, so a resolve from another
    // console (or another tab) shows up here without a manual refresh.
    renderBadge();
    // Skip the list re-render while a row's resolve form is open. renderList
    // rebuilds every row from scratch, so a tick in the middle of writing a
    // fix note would throw the half-typed note away - and a note easily
    // takes longer than one BADGE_REFRESH_MS to write. The list catches up
    // on the first tick after the form closes.
    const body = state.els.body;
    if (state.open && !(body && body.querySelector(".issues-resolve-form"))) renderList();
  }

  // ---- the panel ------------------------------------------------------------

  function buildPanel() {
    const overlay = el("div", "room-inv-overlay hidden");
    overlay.id = "issues-panel";

    const panel = el("div", "room-inv-panel");

    const head = el("div", "room-inv-head");
    const title = el("h2", null, "Issues");
    title.id = "issues-panel-title";
    const close = el("button", "room-inv-close", "✕");
    close.type = "button";
    close.title = "Close";
    close.addEventListener("click", closePanel);
    head.append(title, close);

    const error = el("p", "room-inv-empty room-inv-sub is-flagged");
    error.hidden = true;

    // ---- the new-issue form -------------------------------------------------
    // Its own .issues-form grid (styles/issues.css), modelled on
    // .camera-settings-form, rather than relay.css's .relay-grid - that grid
    // is built for hardware relay BUTTONS and put Title/Description/Reported
    // by out of alignment with each other.
    const form = el("div", "issues-form");

    const titleLabel = el("label", null, "Title");
    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.maxLength = MAX_TITLE_LENGTH;
    titleInput.placeholder = "What's wrong";
    titleLabel.htmlFor = "issues-field-title";
    titleInput.id = "issues-field-title";

    const descLabel = el("label", null, "Description");
    const descInput = document.createElement("textarea");
    descInput.id = "issues-field-description";
    descInput.maxLength = MAX_DESCRIPTION_LENGTH;
    descInput.rows = 3;
    descInput.placeholder = "Details a Game Master fixing it later would want";

    const nameLabel = el("label", null, "Reported by");
    nameLabel.htmlFor = "issues-field-name";
    // A plain wrapper, not the field itself: the field swaps between a
    // <select> and a text <input> depending on whether the staff list came
    // back usable (see buildNameField/renderReportNameField), and this is
    // what gets cleared and refilled when it does.
    const nameWrap = el("div", "issues-field-name-wrap");

    form.append(titleLabel, titleInput, descLabel, descInput, nameLabel, nameWrap);

    // The submit button sits under the value column, in line with the fields
    // above it rather than the label column - .issues-form-actions pins it to
    // grid-column 2 for exactly that.
    const submitRow = el("div", "issues-form-actions");
    const submit = el("button", "camera-btn is-primary", "Report issue");
    submit.type = "button";
    submitRow.appendChild(submit);
    form.appendChild(submitRow);

    const body = el("div", "room-inv-body");
    body.id = "issues-panel-body";

    panel.append(head, error, form, body);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) closePanel();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open) closePanel();
    });

    submit.addEventListener("click", () => submitIssue());

    state.els.overlay = overlay;
    state.els.title = title;
    state.els.body = body;
    state.els.error = error;
    state.els.titleInput = titleInput;
    state.els.descInput = descInput;
    state.els.nameWrap = nameWrap;
    state.els.submit = submit;
  }

  // Rebuilds the report form's "Reported by" field from the current
  // state.activeStaff - called every time the panel loads (see load()), so a
  // staff member added or retired on another console shows up the next time
  // this one is opened, the same "no cache" rule the staff API itself uses.
  function renderReportNameField() {
    const wrap = state.els.nameWrap;
    if (!wrap) return;
    const previous = state.els.nameInput ? state.els.nameInput.value : "";
    wrap.textContent = "";
    const field = buildNameField("issues-field-name");
    // Keep whatever the GM had already picked or typed, if that value still
    // makes sense on the rebuilt field - a staff refresh mid-report should
    // not silently clear a field the GM is halfway through filling in.
    field.value = previous;
    wrap.appendChild(field);
    state.els.nameInput = field;
  }

  function showError(message) {
    const e = state.els.error;
    if (!e) return;
    e.textContent = message;
    e.hidden = !message;
  }

  async function submitIssue() {
    if (state.submitting) return;
    const { titleInput, descInput, nameInput, submit } = state.els;
    const title = titleInput.value.trim();
    if (!title) {
      showError("A title is required.");
      titleInput.focus();
      return;
    }
    if (!state.roomId) {
      showError("This console is not pinned to a room, so an issue cannot be filed against one.");
      return;
    }

    state.submitting = true;
    submit.disabled = true;
    showError("");
    try {
      await window.issuesAPI.createIssue({
        roomId: state.roomId,
        title,
        description: descInput.value.trim(),
        reportedBy: nameInput.value.trim(),
      });
      titleInput.value = "";
      descInput.value = "";
      nameInput.value = "";
      await load();
    } catch (err) {
      showError((err && err.message) || "Could not report the issue.");
    } finally {
      state.submitting = false;
      submit.disabled = false;
    }
  }

  // "19:42" in the viewer's own locale, or "27 Sep 19:42" once it is not
  // today - the same rule control_section/relayFormat.js uses for a relay's
  // last-sent time, so a GM reading times in this console sees them written
  // the same way twice over.
  function formatWhen(iso) {
    if (!iso) return null;
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return null;
    const now = new Date();
    const sameDay =
      at.getFullYear() === now.getFullYear() &&
      at.getMonth() === now.getMonth() &&
      at.getDate() === now.getDate();
    const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return sameDay ? time : `${at.toLocaleDateString([], { day: "2-digit", month: "short" })} ${time}`;
  }

  function renderRow(issue) {
    const resolved = issue.status === "resolved";
    const row = el("div", "issues-list-row " + (resolved ? "is-resolved" : "is-open"));

    // The body + action button sit in their own flex row (.issues-list-row-main)
    // rather than directly in `row`, so the inline resolve form - appended to
    // `row` itself, below this - can span the row's full width instead of
    // fighting the button for space beside it.
    const main = el("div", "issues-list-row-main");

    const body = el("div", "issues-list-body");
    body.append(el("div", "issues-list-title", issue.title));

    if (issue.description) {
      body.append(el("div", "issues-list-description", issue.description));
    }

    // The fix note a resolved issue carries - shown de-emphasised like the
    // rest of a resolved row (the row's own .is-resolved opacity covers it),
    // right under the original description so the two read as "what went
    // wrong" then "what was done about it".
    if (resolved && issue.resolution) {
      body.append(
        el("div", "issues-list-description issues-list-resolution", "Fixed: " + issue.resolution)
      );
    }

    // Who and when, plus the status word itself - the three things the old
    // one-line "notes" summary buried inside a run-on string of dots.
    const meta = el("div", "issues-list-meta");
    const metaParts = [];
    if (issue.reportedBy) metaParts.push("Reported by " + issue.reportedBy);
    const reportedWhen = formatWhen(issue.reportedAt);
    if (reportedWhen) metaParts.push(reportedWhen);
    if (resolved && issue.resolvedBy) metaParts.push("Resolved by " + issue.resolvedBy);
    meta.textContent = metaParts.length ? metaParts.join(" · ") + " · " : "";
    const status = el("span", "issues-list-status", resolved ? "Resolved" : "Open");
    meta.append(status);
    body.append(meta);

    main.append(body);

    // Plain .camera-btn, not .is-primary - Resolve/Reopen are routine, not
    // the form's main action, the way "Report issue" is.
    const action = el("button", "camera-btn", resolved ? "Reopen" : "Resolve");
    action.type = "button";
    if (resolved) {
      action.addEventListener("click", () => reopenIssue(issue, action));
    } else {
      // Resolving needs a fix note first - see buildResolveForm - so this
      // opens an inline form instead of calling the API straight away.
      action.addEventListener("click", () => toggleResolveForm(issue, row, action));
    }
    main.append(action);

    // Delete is for a mis-filed or duplicate report, not the normal way to
    // finish with one - Resolve keeps the record, so it stays the first
    // button and this one is plain too rather than a red alarm on every row.
    // Admin-only on the server; nothing is checked here, see deleteIssue.
    const remove = el("button", "camera-btn", "Delete");
    remove.type = "button";
    remove.addEventListener("click", () => deleteIssue(issue, remove));
    main.append(remove);

    row.append(main);
    return row;
  }

  async function reopenIssue(issue, button) {
    button.disabled = true;
    try {
      await window.issuesAPI.unresolveIssue(issue.id);
      await load();
    } catch (err) {
      showError((err && err.message) || "Could not update that issue.");
      button.disabled = false;
    }
  }

  // In-page, not window.confirm(): native dialogs are suppressed in the
  // embedded contexts these pages run in (the Electron console and a served
  // browser tab alike), where confirm() returns false at once and the button
  // would silently do nothing - the same note control_section/updateButton.js's
  // confirmInstall() and leaderboard.js's confirmDeleteGame() carry. Styled
  // inline like updateButton's, so it needs no rule in issues.css. Names the
  // issue by title so a row among similar ones cannot be deleted by mistake.
  function confirmDeleteIssue(issue) {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.style.cssText =
        "border:1px solid #4a4030;background:#221f19;color:#e8e2d4;border-radius:6px;" +
        "padding:16px 18px;max-width:min(420px,92vw);font:14px Arial,Helvetica,sans-serif;";

      const title = el("div", null, "Delete this issue?");
      title.style.cssText = "font-weight:bold;font-size:16px;margin-bottom:6px;";
      const name = el("div", null, issue.title);
      name.style.cssText = "margin-bottom:8px;overflow-wrap:anywhere;";
      const warn = el(
        "div",
        null,
        "This permanently removes the report. It cannot be undone. To keep " +
          "the record, resolve it instead."
      );
      warn.style.cssText = "margin-bottom:14px;opacity:0.8;";

      const actions = el("div");
      actions.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
      const cancel = el("button", "camera-btn", "Cancel");
      cancel.type = "button";
      const ok = el("button", "camera-btn", "Delete");
      ok.type = "button";
      actions.append(cancel, ok);

      dlg.append(title, name, warn, actions);
      document.body.appendChild(dlg);

      const finish = (value) => {
        dlg.close();
        dlg.remove();
        resolve(value);
      };
      ok.onclick = () => finish(true);
      cancel.onclick = () => finish(false);
      dlg.oncancel = () => finish(false); // Esc

      dlg.showModal();
      cancel.focus(); // Enter must not delete a report by accident
    });
  }

  // Modelled on reopenIssue, plus the confirmation. A needsAdmin result is
  // NOT an error: webShim's invoke() has already asked for the password, so
  // it only reaches here if the operator cancelled or got it wrong, and the
  // row is simply left as it was (see media.js / lights.js for the same).
  async function deleteIssue(issue, button) {
    button.disabled = true;
    try {
      if (!(await confirmDeleteIssue(issue))) {
        button.disabled = false;
        return;
      }
      const result = await window.issuesAPI.deleteIssue(issue.id);
      if (result && result.needsAdmin) {
        button.disabled = false;
        return;
      }
      await load();
    } catch (err) {
      showError((err && err.message) || "Could not delete that issue.");
      button.disabled = false;
    }
  }

  // Opens (or, on a second click, cancels) the inline "what was fixed" form
  // for one row. Only one form is ever built per row - a second click on the
  // same Resolve button is a cancel, not a second form stacked on the first.
  function toggleResolveForm(issue, row, triggerButton) {
    const existing = row.querySelector(".issues-resolve-form");
    if (existing) {
      existing.remove();
      triggerButton.disabled = false;
      return;
    }
    triggerButton.disabled = true;
    const form = buildResolveForm(issue, row, triggerButton);
    row.append(form);
    form.querySelector("textarea").focus();
  }

  // The row's inline resolve form: a required "What was fixed" note (Confirm
  // stays disabled until it holds non-whitespace text) and an optional
  // "Resolved by". No prompt()/confirm() - this is a real form, built the
  // same createElement/textContent way as the report form above, so a fix
  // note can never be parsed as HTML either.
  function buildResolveForm(issue, row, triggerButton) {
    const form = el("div", "issues-resolve-form");

    const noteLabel = el("label", null, "What was fixed");
    const noteInput = document.createElement("textarea");
    noteInput.maxLength = MAX_DESCRIPTION_LENGTH;
    noteInput.rows = 2;
    noteInput.placeholder = "What was done to fix it";
    noteLabel.htmlFor = "issues-resolve-note-" + issue.id;
    noteInput.id = "issues-resolve-note-" + issue.id;

    const nameLabel = el("label", null, "Resolved by");
    nameLabel.htmlFor = "issues-resolve-name-" + issue.id;
    // Built from the same active-staff list the report form's field uses -
    // load() refreshes state.activeStaff on every open, and this form is
    // only ever opened after that, so it is never more than one open stale.
    const nameInput = buildNameField("issues-resolve-name-" + issue.id);

    form.append(noteLabel, noteInput, nameLabel, nameInput);

    const error = el("p", "issues-resolve-error");
    error.hidden = true;
    form.append(error);

    const actions = el("div", "issues-resolve-actions");
    const cancel = el("button", "camera-btn", "Cancel");
    cancel.type = "button";
    const confirm = el("button", "camera-btn is-primary", "Confirm");
    confirm.type = "button";
    // Disabled until there is a real note - a whitespace-only textarea must
    // not count, or "   " would sail through as a fix description.
    confirm.disabled = true;
    actions.append(cancel, confirm);
    form.append(actions);

    noteInput.addEventListener("input", () => {
      confirm.disabled = !noteInput.value.trim();
    });

    cancel.addEventListener("click", () => {
      form.remove();
      triggerButton.disabled = false;
    });

    confirm.addEventListener("click", async () => {
      const resolution = noteInput.value.trim();
      if (!resolution) return; // belt-and-braces; the button is disabled without it
      confirm.disabled = true;
      cancel.disabled = true;
      error.hidden = true;
      try {
        await window.issuesAPI.resolveIssue(issue.id, nameInput.value.trim(), resolution);
        await load();
      } catch (err) {
        error.textContent = (err && err.message) || "Could not resolve that issue.";
        error.hidden = false;
        confirm.disabled = false;
        cancel.disabled = false;
      }
    });

    return form;
  }

  function renderList() {
    const body = state.els.body;
    if (!body) return;
    body.textContent = "";

    if (!state.roomId) {
      body.append(
        el(
          "p",
          "room-inv-empty",
          "This console is not pinned to a room, so it cannot show one room's issues."
        )
      );
      return;
    }

    if (state.issues.length === 0) {
      body.append(
        el("p", "room-inv-empty issues-empty", "Nothing reported for this room. Good.")
      );
      return;
    }

    // Open first, newest first within each group - matching ipc/
    // issueHandlers.js's own sortIssues, which is what "get-issues" already
    // hands back.
    for (const issue of state.issues) body.append(renderRow(issue));
  }

  async function load() {
    state.roomId = await resolveRoomId();
    if (state.els.title) {
      const roomName = await resolveRoomName(state.roomId);
      // Fall back to the raw id only when the name is genuinely unavailable
      // (list-rooms unreachable, or this room missing from it) - never show
      // the slug-like id when a human name exists.
      state.els.title.textContent = state.roomId
        ? (roomName || state.roomId) + " issues"
        : "Issues";
    }

    await loadStaff();
    renderReportNameField();

    if (!window.issuesAPI || !state.roomId) {
      state.issues = [];
      renderBadge();
      renderList();
      return;
    }

    try {
      state.issues = (await window.issuesAPI.getIssues(state.roomId)) || [];
    } catch (_err) {
      state.issues = [];
    }
    renderBadge();
    renderList();
  }

  async function open() {
    state.open = true;
    state.els.overlay.classList.remove("hidden");
    await load();
  }

  function closePanel() {
    state.open = false;
    state.els.overlay.classList.add("hidden");
  }

  document.addEventListener("DOMContentLoaded", async () => {
    const strip = document.getElementById("relay-strip");
    // Pages that do not carry the console dock (a guest display, say) simply
    // do not get this feature - the same guard roomInventory.js and relay.js
    // use for their own trigger buttons.
    if (!strip) return;

    buildTrigger(strip);
    buildPanel();

    state.roomId = await resolveRoomId();
    await refreshBadge();
    setInterval(refreshBadge, BADGE_REFRESH_MS);
  });

  window.issuesPanel = { open, close: closePanel };
})();
