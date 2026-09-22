// control_section/leaderboard.js
//
// Stage 6 (LEADERBOARD_PLAN.md): the 🏆 Leaderboard / 📊 Analytics modal.
//
// WHAT THIS FILE IS, AND WHAT IT IS NOT
//
//   It is a RENDERER. It computes nothing. Every number on screen comes from
//   one `get-analytics-report` invoke, which runs analytics/analyticsService.js
//   in the main process — the same pure module storage/excelExporter.js calls
//   to build the workbook's Leaderboard sheet. That is the point: there is one
//   implementation of "who is on the leaderboard", so the screen and the
//   spreadsheet cannot disagree.
//
//   It is READ-ONLY where it matters. There is no session channel here, no
//   timer call and no send to the player screen. A GM will open this in the
//   middle of a game to settle an argument about a record, and opening,
//   filtering and closing it must be indistinguishable from not having opened
//   it.
//
//   STAGE 7 ADDED EXACTLY ONE WRITE, and it is worth being precise about what
//   it is: the Export button regenerates `data/ScreenGOD_Data.xlsx`, a DERIVED
//   file rebuilt whole from the journal. It creates no record, changes no
//   record, and cannot affect a game in progress. Pressing it mid-game is safe
//   in a way that pressing anything in the command column is not — which is
//   why it lives here rather than beside Start and Stop.
//
// NO CACHING, THE SAME RULE THE STAFF DROPDOWN FOLLOWS (Stage 3)
//
//   Two control clients can be open at once — the Electron console and a
//   browser tab — and either can finish a game. So the report is fetched on
//   every open and on every filter change, and `state.report` is scratch for
//   the render that immediately follows it, never a cache that outlives the
//   modal. Closing the modal drops it.
//
// FILTERS APPLY TO BOTH TABS
//
//   Room / Period / Staff live in the modal header, above the tab panels, not
//   inside one of them. Switching tabs re-renders from the SAME report, so the
//   two tabs always describe the same set of games; a GM cannot end up reading
//   an escape rate for one filter beside a ranking for another.
//
// ONE RENDERER, TWO PAGES
//
//   The same markup and this same file are used in two places, and which one
//   is decided by the modal element itself:
//
//   - On the console (index.html) the modal is LOCKED TO THE CONSOLE'S ROOM.
//     A GM standing at the Jackpot console who opens History wants Jackpot's
//     games, not every room's; the Room filter is hidden and the room's name
//     goes in the title instead. Which room is asked of the server
//     (getRoomIdentity), not read from the URL, so a console opened without
//     ?room= still locks to the room it is actually driving.
//
//   - On leaderboard.html (`data-lb-standalone` on #leaderboard-modal) the
//     modal IS the page: it opens on load, the Room filter is available with
//     "All Rooms" as the default, and Close / Done / Escape go back to the
//     rooms page. That is the one place the venue-wide overview lives.
//
// EMPTY AND BROKEN STATES ARE FIRST-CLASS
//
//   A fresh install opens this with zero games. The service returns `null` for
//   every average, median and rate on an empty set (never NaN, never a
//   misleading 0%), and this file renders `null` as an em dash. The two empty
//   cases are worded differently on purpose — "no games recorded yet" is a new
//   install, "no games match these filters" is a filter to widen — because the
//   fix is different. A corrupt journal arrives as `{ok: false}` and is shown
//   as an explanation, not as a blank table.

(function () {
  "use strict";

  const DASH = "—";

  const state = {
    els: null,
    open: false,
    busy: false,
    tab: "leaderboard",
    // Scratch for the current render. Dropped on close - see the no-caching
    // note above. Never read without a fetch immediately before it.
    report: null,
    // The filter values the GM has chosen. These DO survive a close, so
    // reopening mid-shift does not reset to All Time every time; they are
    // re-validated against the fresh report's option lists on each open.
    filters: { roomId: "", period: "all", staffId: "" },
    // The console's own room, or null on the standalone page. When set, the
    // Room filter is pinned to it and the select is not offered at all.
    lockedRoom: null,
    // The whole-page mode - see ONE RENDERER, TWO PAGES above.
    standalone: false,
  };

  // -------------------------------------------------------------------------
  // Formatting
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

  /**
   * `MM:SS`, minutes NOT wrapping at 60 — a 67-minute game reads "67:43", the
   * plan's own example, not "1:07:43".
   *
   * Reused from control_section/gameResults.js (Stage 5), which is already
   * loaded in this page and already agrees character-for-character with
   * storage/excelExporter.js's `formatClock`. Duplicating it here would be a
   * third spelling of the same rule; the local fallback exists only so this
   * file cannot throw if the script order is ever changed.
   */
  function clock(seconds) {
    if (seconds === null || seconds === undefined) return DASH;
    const value = Number(seconds);
    if (!Number.isFinite(value)) return DASH;
    if (window.gameResults && typeof window.gameResults.formatClock === "function") {
      return window.gameResults.formatClock(value);
    }
    const total = Math.max(0, Math.round(value));
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(
      total % 60
    ).padStart(2, "0")}`;
  }

  /** A count. Real zeroes are shown as 0; absence is a dash. */
  function count(value) {
    return Number.isFinite(Number(value)) ? String(Number(value)) : DASH;
  }

  /**
   * A percentage. `null` (the service's empty-set answer) becomes a dash — NOT
   * "0%", which would read as "nobody escaped" when the truth is "no games".
   */
  function percent(value) {
    if (value === null || value === undefined) return DASH;
    const n = Number(value);
    if (!Number.isFinite(n)) return DASH;
    return `${n}%`;
  }

  /** A mean that may be fractional (hints per game). `null` → dash. */
  function decimal(value) {
    if (value === null || value === undefined) return DASH;
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : DASH;
  }

  // -------------------------------------------------------------------------
  // Filters
  // -------------------------------------------------------------------------

  function fillSelect(select, options, current, allLabel) {
    if (!select) return;
    select.innerHTML = "";

    const all = document.createElement("option");
    all.value = "";
    all.textContent = allLabel;
    select.appendChild(all);

    options.forEach((option) => {
      const el = document.createElement("option");
      el.value = option.value;
      el.textContent = option.label;
      select.appendChild(el);
    });

    // A filter whose target has vanished from the data (a room that has no
    // games in this journal) falls back to "all" rather than selecting nothing
    // and silently showing an empty table.
    select.value = options.some((o) => o.value === current) ? current : "";
  }

  function renderFilters(report) {
    const els = state.els;

    if (state.lockedRoom) {
      // Pinned. fillSelect() would fall back to "All Rooms" for a room that
      // has no games yet, which here would silently unlock the filter; a room
      // with no games must show its own "no games recorded yet" instead.
      state.filters.roomId = state.lockedRoom.roomId;
    } else {
      fillSelect(
        els.room,
        report.rooms.map((room) => ({
          value: room.roomId,
          label: room.roomName,
        })),
        state.filters.roomId,
        "All Rooms"
      );
    }

    // Period is the one filter that is never "all rooms"-shaped: All Time is a
    // real option in the list rather than the blank entry, so it is filled by
    // hand instead of through fillSelect().
    els.period.innerHTML = "";
    report.periods.forEach((period) => {
      const el = document.createElement("option");
      el.value = period.value;
      el.textContent = period.label;
      els.period.appendChild(el);
    });
    els.period.value = report.filters.period;

    fillSelect(
      els.staff,
      report.staff.map((member) => ({
        value: member.staffId,
        label: member.staffName,
      })),
      state.filters.staffId,
      "All Staff"
    );

    // Adopt whatever the selects settled on, so a fallback above is reflected
    // in the state the next fetch uses.
    if (!state.lockedRoom) state.filters.roomId = els.room.value;
    state.filters.period = els.period.value;
    state.filters.staffId = els.staff.value;
  }

  // -------------------------------------------------------------------------
  // Tab 1: the ranking
  // -------------------------------------------------------------------------

  function renderLeaderboard(report) {
    const els = state.els;
    const rows = report.leaderboard;

    els.rows.innerHTML = "";

    rows.forEach((row) => {
      const tr = document.createElement("tr");
      if (row.rank <= 3) tr.classList.add(`is-rank-${row.rank}`);

      appendCell(tr, String(row.rank), "is-rank");
      appendCell(tr, row.teamName || "(no name)", "is-team");
      appendCell(tr, row.roomName || DASH);
      appendCell(tr, clock(row.completionSeconds), "is-num");
      appendHintsCell(tr, row);
      // No overtime is blank rather than "00:00": a clean finish should not
      // look like it has an overtime value of zero.
      appendCell(
        tr,
        row.overtimeSeconds > 0 ? `+${clock(row.overtimeSeconds)}` : DASH,
        "is-num is-overtime"
      );
      appendCell(tr, row.staffName || DASH);
      appendCell(tr, dateTime(row), "is-when");
      appendActionsCell(tr, row);

      els.rows.appendChild(tr);
    });

    const empty = rows.length === 0;
    show(els.table.parentElement, !empty);
    show(els.empty, empty);
    if (empty) {
      els.empty.textContent =
        report.totalFinishedGames === 0
          ? "No games recorded yet. Finish a game and it will appear here."
          : "No escapes match these filters.";
    }
  }

  // -------------------------------------------------------------------------
  // Tab 3: recent game history
  // -------------------------------------------------------------------------

  /** How a result reads on screen. */
  const RESULT_LABELS = {
    ESCAPED: "Escaped",
    FAILED: "Failed",
    ABORTED: "Aborted",
  };

  /**
   * Every finished game in the current filter, newest first.
   *
   * The Leaderboard tab shows only ranked escapes, so this is where a GM
   * confirms that the failure or abort they just recorded actually saved.
   */
  function renderHistory(report) {
    const els = state.els;
    const rows = report.recentGames || [];

    els.historyRows.innerHTML = "";

    rows.forEach((row) => {
      const tr = document.createElement("tr");
      tr.classList.add(`is-result-${(row.result || "").toLowerCase()}`);
      // An escape that was recorded but excluded from the leaderboard is a
      // real distinction the GM made; dim it rather than hide it.
      if (row.result === "ESCAPED" && !row.leaderboardEligible) {
        tr.classList.add("is-ineligible");
      }

      appendCell(
        tr,
        RESULT_LABELS[row.result] || row.result || DASH,
        "is-result"
      );
      appendCell(tr, row.teamName || "(no name)", "is-team");
      // A game the clock was never stopped on has no trustworthy time - see
      // buildRecentGames. Rendering its completionSeconds 0 as "00:00" would
      // read as a miraculous escape.
      appendCell(
        tr,
        row.hasTrustedTime ? clock(row.completionSeconds) : DASH,
        "is-num"
      );
      appendHintsCell(tr, row);
      appendCell(
        tr,
        row.overtimeSeconds > 0 ? `+${clock(row.overtimeSeconds)}` : DASH,
        "is-num is-overtime"
      );
      appendCell(tr, row.staffName || DASH);
      appendCell(tr, dateTime(row), "is-when");
      // Abort reason and notes share a column: an aborted game's reason is
      // the note that matters, and the two are never both the headline.
      const trailing = [row.abortReason, row.notes]
        .filter((text) => text)
        .join(" — ");
      appendCell(tr, trailing || DASH, "is-notes");
      appendActionsCell(tr, row);

      els.historyRows.appendChild(tr);
    });

    const empty = rows.length === 0;
    show(els.historyTable.parentElement, !empty);
    show(els.historyEmpty, empty);
    if (empty) {
      els.historyEmpty.textContent =
        report.totalFinishedGames === 0
          ? "No games recorded yet. Finish a game and it will appear here."
          : "No games match these filters.";
    }
  }

  /** "2026-09-02 13:22", or just the date when no instant was recorded. */
  function dateTime(row) {
    if (!row.gameDate) return DASH;
    return row.gameTime ? `${row.gameDate} ${row.gameTime}` : row.gameDate;
  }

  /**
   * The Hints cell, clickable when there is something to show.
   *
   * A hint count answers "how much help did they need"; the GM's next question
   * is always "help with what". The detail row underneath answers it without
   * leaving the table or opening a second window.
   *
   * A game with no hints is plain text - nothing to expand, so nothing should
   * look like it expands.
   */
  function appendHintsCell(tr, row) {
    const td = document.createElement("td");
    td.className = "is-num is-hints";

    const hints = row.hintBreakdown || [];
    if (hints.length === 0) {
      td.textContent = count(row.hints);
      td.title = "No hints were sent in this game";
      tr.appendChild(td);
      return;
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "leaderboard-hint-toggle";
    button.textContent = count(row.hints);
    button.title = "Show the hints sent in this game";
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", () => toggleHintDetail(tr, row, button));

    td.appendChild(button);
    tr.appendChild(td);
  }

  /** Open or close the detail row beneath `tr`. */
  function toggleHintDetail(tr, row, button) {
    const existing = tr.nextElementSibling;
    if (existing && existing.classList.contains("leaderboard-hint-detail")) {
      existing.remove();
      button.setAttribute("aria-expanded", "false");
      button.classList.remove("is-open");
      return;
    }

    // Only one open at a time: two expanded games several rows apart are hard
    // to tell apart, and the question is always about one game.
    tr.parentElement
      .querySelectorAll(".leaderboard-hint-detail")
      .forEach((el) => el.remove());
    tr.parentElement
      .querySelectorAll(".leaderboard-hint-toggle.is-open")
      .forEach((el) => {
        el.classList.remove("is-open");
        el.setAttribute("aria-expanded", "false");
      });

    tr.insertAdjacentElement("afterend", buildHintDetailRow(tr, row));
    button.setAttribute("aria-expanded", "true");
    button.classList.add("is-open");
  }

  function buildHintDetailRow(tr, row) {
    const detail = document.createElement("tr");
    detail.className = "leaderboard-hint-detail";

    const cell = document.createElement("td");
    // Span the whole table however many columns this tab has.
    cell.colSpan = tr.children.length;

    const heading = document.createElement("div");
    heading.className = "leaderboard-hint-detail-head";
    heading.textContent = `Hints sent to ${row.teamName || "this team"}`;
    cell.appendChild(heading);

    const list = document.createElement("ol");
    list.className = "leaderboard-hint-list";

    (row.hintBreakdown || []).forEach((hintRow) => {
      const item = document.createElement("li");

      const when = document.createElement("span");
      when.className = "leaderboard-hint-when";
      // Elapsed time into the game, not a clock time of day - that is what
      // the journal records and what makes two games comparable.
      when.textContent = clock(hintRow.elapsedSeconds);
      item.appendChild(when);

      const what = document.createElement("span");
      what.className = "leaderboard-hint-what";
      // A custom hint has no container; a preset one is worth naming, since
      // the container is how this room organises its hints by game phase.
      what.textContent =
        hintRow.hintType === "CUSTOM"
          ? hintRow.clueLabel || "(custom hint)"
          : [hintRow.containerName, hintRow.clueLabel]
              .filter((part) => part)
              .join(" — ") || "(clue)";
      item.appendChild(what);

      if (hintRow.hintType === "CUSTOM") {
        const tag = document.createElement("span");
        tag.className = "leaderboard-hint-tag";
        tag.textContent = "custom";
        item.appendChild(tag);
      }

      list.appendChild(item);
    });

    cell.appendChild(list);
    detail.appendChild(cell);
    return detail;
  }

  // -------------------------------------------------------------------------
  // Delete a game record
  // -------------------------------------------------------------------------
  //
  // THE ONE WRITE IN THIS FILE THAT IS NOT THE WORKBOOK EXPORT, and unlike the
  // export it is not safe to press by reflex: it removes a game record from
  // the journal itself, permanently, with no copy kept anywhere else. Both
  // tabs feed it through the SAME cell helper (appendActionsCell, the pattern
  // appendHintsCell already sets for "a cell that owns a button") so the
  // ranking and the history can never end up with different delete behaviour
  // - the ranking and history diverging on delete would be far worse than
  // them diverging on formatting, since one of them would be lying about
  // whether a game can still be removed.

  /**
   * The trailing delete cell, shared by both renderLeaderboard() and
   * renderHistory(). Copies appendHintsCell()'s shape: build the <td> here,
   * decide what goes in it, append it to the row.
   *
   * `row.sessionId` is supposed to be on every row the service hands back,
   * but this is the one action in the file that destroys data, so a missing
   * id gets a dead cell instead of a button that would call
   * deleteSession(undefined) - which the channel would refuse anyway
   * (MISSING_SESSION_ID), but a button that visibly does nothing on click is
   * a worse failure mode than no button at all.
   */

  /**
   * The confirmation, in-page and promise-returning - NOT window.confirm().
   * Native dialogs are suppressed in the embedded contexts these pages run
   * in (the Electron console and a served browser tab alike), where
   * confirm() returns false at once and the button would silently do
   * nothing; see the identical note above control_section/updateButton.js's
   * confirmInstall(), which this follows. Styled from leaderboard.css's own
   * classes rather than updateButton's hardcoded colours, so it reads as
   * part of THIS modal rather than a borrowed widget's popup.
   *
   * Names the exact team and the exact date/time (via the same dateTime()
   * the table cell uses) so a GM skimming a row of similar-looking test
   * games cannot delete the wrong one by muscle memory, and says plainly
   * that the action cannot be undone - because it cannot: there is no trash,
   * no second copy, nothing to restore from.
   */
  function confirmDeleteGame(row) {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.className = "leaderboard-confirm";

      const title = document.createElement("div");
      title.className = "leaderboard-confirm-title";
      title.textContent = "Delete this game?";

      const body = document.createElement("div");
      body.className = "leaderboard-confirm-body";
      body.textContent = `${row.teamName || "(no name)"} — ${dateTime(row)}`;

      const warn = document.createElement("div");
      warn.className = "leaderboard-confirm-warn";
      warn.textContent =
        "This permanently removes the game record from the journal. It " +
        "cannot be undone and cannot be recovered.";

      const actions = document.createElement("div");
      actions.className = "leaderboard-confirm-actions";

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "leaderboard-confirm-btn";
      cancel.textContent = "Cancel";

      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "leaderboard-confirm-btn is-danger";
      ok.textContent = "Delete game";

      actions.append(cancel, ok);
      dlg.append(title, body, warn, actions);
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
      cancel.focus(); // Enter must not delete a game record by accident
    });
  }

  /**
   * The click handler behind every delete button in both tabs.
   *
   * `window.gameSession.deleteSession()` never rejects - it always resolves
   * to either `{ok:true, ...}` or `{ok:false, error, code}` - so the
   * try/catch below is not for that call failing in the ordinary sense. It
   * is for the one case neither shape covers: the bridge itself missing (an
   * older page, or webShim not loaded), the same case refresh() already
   * guards against a few functions up.
   */
  async function onDeleteClick(row, button) {
    const confirmed = await confirmDeleteGame(row);
    if (!confirmed) return;

    // Belt and braces against a double-click firing the request twice while
    // the first one is still in flight.
    button.disabled = true;
    setMessage(state.els.message, "Deleting the game…");

    let result;
    try {
      result = await window.gameSession.deleteSession(row.sessionId);
    } catch (error) {
      console.error("[leaderboard] The delete request failed:", error);
      result = { ok: false, error: error.message };
    }

    if (!result || !result.ok) {
      // The table is left exactly as it was - nothing changed, so nothing
      // should look changed. Re-enable the button the GM just pressed.
      button.disabled = false;
      setMessage(state.els.message, "");
      show(state.els.error, true);
      state.els.error.textContent = deleteFailureMessage(result);
      return;
    }

    // Success. Re-run the existing refresh() rather than splicing this <tr>
    // out by hand - ranks, the analytics tiles and the clue counts all shift
    // once a game leaves the journal, and refresh() is the one place that
    // already knows how to recompute all three together from a fresh report.
    // This also rebuilds the row (and its now-stale button) from scratch, so
    // there is nothing left here to re-enable on the success path.
    const hintNote =
      result.removedHintEvents > 0
        ? ` and ${result.removedHintEvents} hint event${
            result.removedHintEvents === 1 ? "" : "s"
          }`
        : "";
    await refresh();

    // export.ok === false means the DELETE still succeeded - only the
    // derived spreadsheet is now stale. Saying that as a failure would send
    // a GM looking for a game record that was in fact removed correctly.
    if (result.export && !result.export.ok) {
      show(state.els.error, true);
      state.els.error.textContent =
        `Game deleted${hintNote}, but the workbook could not be ` +
        "regenerated - data/ScreenGOD_Data.xlsx is now out of date. Use " +
        "Export above to retry.";
    } else {
      show(state.els.error, false);
      setMessage(state.els.message, `Game deleted${hintNote}.`, "success");
    }
  }

  /**
   * What the GM is told when a delete did not happen.
   *
   * Three of these are not failures in the sense of "something broke", and
   * wording them as if they were sends a GM to look for a problem that is
   * not there:
   *
   *   - `delete-session` is in localServer's ADMIN_ONLY_CHANNELS, so an
   *     operator who is not elevated gets a `needsAdmin` reply. webShim's
   *     invoke() has ALREADY asked for the password by the time we see it
   *     (see its comment) - so reaching here means the prompt was cancelled
   *     or the password was wrong, not that the request failed. This is the
   *     same three-way split control_section/media.js makes for the room
   *     media pickers, kept in the same order and the same voice.
   *   - SESSION_IN_PROGRESS is the server protecting a game that is still
   *     being played (or still waiting on the Finish Game dialog), which is
   *     a thing the GM can simply finish and come back to.
   *
   * Anything else is a real error and keeps its server-supplied sentence.
   */
  function deleteFailureMessage(result) {
    if (result && result.adminPrompt === "wrong-password") {
      return "Wrong admin password - the game was not deleted.";
    }
    if (result && result.needsAdmin) {
      return "The game was not deleted - that needs the admin password.";
    }
    if (result && result.code === "SESSION_IN_PROGRESS") {
      return (
        "That game is still running, or still waiting on the Finish Game " +
        "dialog. It can only be deleted once it has finished."
      );
    }
    return `The game could not be deleted: ${
      (result && result.error) || "unknown error"
    }`;
  }

  // -------------------------------------------------------------------------
  // Edit a game record
  // -------------------------------------------------------------------------
  //
  // The sibling action to the delete machinery just above, and deliberately
  // built the same way: it shares the one cell helper both renderers use
  // (appendActionsCell), one in-page dialog instead of
  // window.prompt/confirm, and the same three-way failure wording. Unlike
  // delete this does not destroy anything - it corrects a result, a team name
  // or a Game Master on a record that already exists - so the API is not
  // admin-gated and there is no "this cannot be undone" warning here. What IS
  // shared with delete is the reason the confirmation is a real dialog and not
  // a native one: window.prompt()/confirm() are suppressed in the embedded
  // contexts these pages run in (the Electron console and a served browser tab
  // alike) and return instantly, so a button built on either would silently do
  // nothing - see the identical note above control_section/updateButton.js's
  // confirmInstall(), which confirmDeleteGame() above already follows.

  /**
   * The trailing actions cell - Edit and Delete together - shared by both
   * renderLeaderboard() and renderHistory(). Copies appendHintsCell()'s
   * shape: build the <td> here, decide what goes in it, append it to the row.
   *
   * ONE CELL HOLDING TWO BUTTONS, NOT TWO STICKY CELLS. `.is-action` is
   * `position: sticky` so the actions stay reachable while the History
   * table's wider columns scroll underneath (see styles/leaderboard.css).
   * Two separate sticky cells have to be positioned relative to each other
   * by hand - the second one's `right` offset being the first one's rendered
   * WIDTH - and that number cannot be derived from anything self-adjusting.
   * Measured on one machine it left a sub-pixel seam that the scrolling
   * Notes column showed through as a column of sliced letters; measured on
   * this venue's actual Windows consoles, where "Delete" renders at a
   * different width entirely, it would be wrong by more. Putting both
   * buttons in a single cell deletes the arithmetic instead of tuning it.
   *
   * A row with no `row.sessionId` gets a dead cell rather than dead buttons:
   * one of these destroys data, and a button that visibly does nothing on
   * click is a worse failure than no button at all.
   */
  function appendActionsCell(tr, row) {
    const td = document.createElement("td");
    td.className = "is-action";

    if (!row.sessionId) {
      td.textContent = DASH;
      tr.appendChild(td);
      return;
    }

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "leaderboard-edit-btn";
    edit.textContent = "Edit";
    edit.title = `Edit ${row.teamName || "this game"}`;
    edit.addEventListener("click", () => onEditClick(row, edit));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "leaderboard-delete-btn";
    remove.textContent = "Delete";
    remove.title = `Delete ${row.teamName || "this game"}`;
    remove.addEventListener("click", () => onDeleteClick(row, remove));

    td.append(edit, remove);
    tr.appendChild(td);
  }

  /**
   * Fill `select` with the active staff, exactly the way
   * control_section/gameSetup.js's renderStaffOptions() builds the Start
   * dialog's Game Master dropdown (blank/"No staff configured" option first,
   * then one option per active member) - this is the same field on a
   * different dialog and must not invent a second convention for it.
   *
   * THE ANALYTICS REPORT DOES NOT CARRY A staffId. `row` comes from
   * analytics/analyticsService.js's buildLeaderboard()/buildRecentGames()
   * (that file is off limits here - see this file's own header comment on
   * what it is not) and both hand back `staffName` only; nothing before this
   * feature ever needed an id on a read-only report row. So the id this
   * dropdown needs to pre-select has to be RECOVERED, by matching
   * `row.staffName` against the FULL staff list - `getStaff()`, not
   * `getActiveStaff()`, because the one case this matching exists for is a
   * staff member who is no longer active. A name match is weaker than an id
   * would have been (two staff could share a name), but it is the only
   * signal a report row carries, and it fails safe: no match just leaves the
   * dropdown on "Select...", which sends no staff change at all rather than
   * guessing wrong and reassigning the game to someone else.
   *
   * Once a name match is found, gameSetup.js's own rule for "may no longer
   * be active" applies: if that id is not in the active list, it is injected
   * as its own labelled option and pre-selected, rather than silently
   * falling back to whoever the active list would otherwise default to.
   *
   * Neither getStaff() nor getActiveStaff() rejects
   * (control_section/gameSession.js's read() resolves to `[]` on a missing
   * bridge), but the try/catch mirrors loadStaff() in gameSetup.js so a
   * genuinely broken call still leaves the dialog with an
   * empty-but-working dropdown instead of an unhandled rejection.
   *
   * @returns {{namesById: Map<string,string>, resolvedStaffId: string}}
   *   `namesById` (staffId -> staffName) is for building the patch's
   *   staffName when the GM changes the selection (the API wants both).
   *   `resolvedStaffId` is what got pre-selected - the caller compares
   *   against THIS, not against `row.staffId` (which does not exist), to
   *   tell whether the GM actually changed anything.
   */
  async function fillStaffSelect(select, row) {
    let all = [];
    let active = [];
    try {
      const [allList, activeList] = await Promise.all([
        window.gameSession.getStaff(),
        window.gameSession.getActiveStaff(),
      ]);
      all = Array.isArray(allList) ? allList : [];
      active = Array.isArray(activeList) ? activeList : [];
    } catch (error) {
      console.error("[leaderboard] Could not read the staff list:", error);
    }

    // WHO THIS GAME'S GAME MASTER IS, in order of how much the answer can be
    // trusted.
    //
    // 1. `row.staffId`, when the report carries one. analyticsService.js puts
    //    the id on every row beside the name precisely so this dropdown does
    //    not have to guess; an id is unambiguous and survives a rename.
    // 2. Failing that, match the display name against the staff list. Most
    //    records in the field predate staff being picked at Start and carry
    //    `staffId: null` with a name like "Unknown", so without this fallback
    //    the dropdown would open blank on almost every historical game and
    //    quietly offer to set a GM on a record that already names one.
    //
    // The name match is the WEAKER answer and is only ever a fallback: two
    // people sharing a first name resolve to whichever the list holds first,
    // which is why it never overrides an explicit id.
    const rowStaffId = (row.staffId || "").trim();
    const rowName = (row.staffName || "").trim().toLowerCase();
    const byId = rowStaffId
      ? all.find((m) => m.staffId === rowStaffId) || null
      : null;
    const matched =
      byId ||
      (rowName
        ? all.find((m) => (m.staffName || "").trim().toLowerCase() === rowName)
        : null);
    // An id the staff list no longer knows at all is still the truth about
    // this record, so it is kept as the selected value rather than silently
    // becoming "nobody" - the option below carries it even without a name.
    const resolvedStaffId = matched ? matched.staffId : rowStaffId;

    const namesById = new Map();
    select.innerHTML = "";

    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = active.length ? "Select..." : "No staff configured";
    select.appendChild(blank);

    active.forEach((member) => {
      const option = document.createElement("option");
      option.value = member.staffId;
      option.textContent = member.staffName || member.staffId;
      select.appendChild(option);
      namesById.set(member.staffId, member.staffName || member.staffId);
    });

    if (resolvedStaffId && !namesById.has(resolvedStaffId)) {
      // `matched` is null when the id came straight off the record and the
      // staff list has never heard of it - fall back to the name the record
      // itself carries, and to the bare id if it has neither.
      const label =
        (matched && matched.staffName) || row.staffName || resolvedStaffId;
      const inactive = document.createElement("option");
      inactive.value = resolvedStaffId;
      inactive.textContent = `${label} (inactive)`;
      select.appendChild(inactive);
      namesById.set(resolvedStaffId, label);
    }

    select.value = resolvedStaffId;
    select.disabled = false;
    return { namesById, resolvedStaffId };
  }

  /**
   * The edit dialog. Same in-page-<dialog>-and-Promise shape as
   * confirmDeleteGame() above, but resolves to the PATCH to send (built here,
   * next to the fields that produced it) rather than a plain boolean, and to
   * `null` on Cancel/Esc/nothing-changed rather than `false` - callers only
   * ever need to ask "is there something to send".
   *
   * Only changed keys make it into the patch: `updateSessionRecord()` is a
   * partial update, and a key that rides along unchanged is harmless but a
   * key sent as an empty string when the GM never touched that field would
   * blank it (see the contract note on window.gameSession.updateSessionRecord
   * itself). Team name compares directly against `row.teamName`; result and
   * Game Master compare against the RESOLVED baselines `initialResult` and
   * `initialStaffId` instead of the row's raw fields, because the row does
   * not always carry those raw fields in the first place - see the comments
   * where each baseline is computed, a few lines below.
   */
  function openEditDialog(row) {
    return new Promise((resolve) => {
      const ABORTED = (window.gameResults && window.gameResults.RESULT_ABORTED) || "ABORTED";
      const ESCAPED = (window.gameResults && window.gameResults.RESULT_ESCAPED) || "ESCAPED";
      const results = (window.gameResults && window.gameResults.RESULTS) || [];

      // The Leaderboard tab's rows have no `result` field at all -
      // buildLeaderboard() in analytics/analyticsService.js only ever puts a
      // game on that tab when its result IS "ESCAPED" (see this file's own
      // header comment on the two independent gates), so there was never a
      // reason for that row shape to repeat it. Default to ESCAPED for a row
      // that omits it, and treat that default as the baseline for "did the
      // GM change this" below - not `row.result || ""`, which would make
      // every untouched Leaderboard-tab edit look like a result change.
      const initialResult = row.result || ESCAPED;

      const dlg = document.createElement("dialog");
      dlg.className = "leaderboard-confirm leaderboard-edit-dialog";

      const title = document.createElement("div");
      title.className = "leaderboard-confirm-title";
      title.textContent = "Edit this game";

      const body = document.createElement("div");
      body.className = "leaderboard-confirm-body";
      body.textContent = `${row.teamName || "(no name)"} — ${dateTime(row)}`;

      const form = document.createElement("div");
      form.className = "leaderboard-edit-form";

      // --- Result --------------------------------------------------------
      const resultLabel = document.createElement("label");
      resultLabel.className = "leaderboard-edit-field";
      const resultSpan = document.createElement("span");
      resultSpan.className = "leaderboard-edit-label";
      resultSpan.textContent = "Result";
      const resultSelect = document.createElement("select");
      resultSelect.className = "leaderboard-edit-input";
      // Built from window.gameResults.RESULTS rather than hardcoded, so a
      // future fourth result needs no change here.
      results.forEach((r) => {
        const option = document.createElement("option");
        option.value = r.value;
        option.textContent = r.label;
        resultSelect.appendChild(option);
      });
      resultSelect.value = initialResult;
      resultLabel.append(resultSpan, resultSelect);

      // --- Team name -------------------------------------------------------
      const teamLabel = document.createElement("label");
      teamLabel.className = "leaderboard-edit-field";
      const teamSpan = document.createElement("span");
      teamSpan.className = "leaderboard-edit-label";
      teamSpan.textContent = "Team name";
      const teamInput = document.createElement("input");
      teamInput.type = "text";
      teamInput.className = "leaderboard-edit-input";
      teamInput.value = row.teamName || "";
      teamLabel.append(teamSpan, teamInput);

      // --- Game master -----------------------------------------------------
      const staffLabel = document.createElement("label");
      staffLabel.className = "leaderboard-edit-field";
      const staffSpan = document.createElement("span");
      staffSpan.className = "leaderboard-edit-label";
      staffSpan.textContent = "Game master";
      const staffSelect = document.createElement("select");
      staffSelect.className = "leaderboard-edit-input";
      staffSelect.disabled = true; // until fillStaffSelect() resolves
      const loadingOption = document.createElement("option");
      loadingOption.textContent = "Loading staff…";
      staffSelect.appendChild(loadingOption);
      staffLabel.append(staffSpan, staffSelect);
      // `row.staffId` does not exist (see fillStaffSelect()'s own comment) -
      // `initialStaffId` starts blank and is overwritten with whatever
      // fillStaffSelect() manages to resolve from the row's staff NAME, once
      // that lookup resolves. Save cannot be reached before then (the select
      // stays disabled until it does), so by the time the comparison below
      // runs this is always the true baseline, not a guess.
      let namesById = new Map();
      let initialStaffId = "";
      fillStaffSelect(staffSelect, row).then((resolved) => {
        namesById = resolved.namesById;
        initialStaffId = resolved.resolvedStaffId;
      });

      // --- Abort reason - only meaningful, and only shown, on ABORTED ------
      const abortLabel = document.createElement("label");
      abortLabel.className = "leaderboard-edit-field leaderboard-edit-abort";
      const abortSpan = document.createElement("span");
      abortSpan.className = "leaderboard-edit-label";
      abortSpan.textContent = "Abort reason";
      const abortInput = document.createElement("input");
      abortInput.type = "text";
      abortInput.className = "leaderboard-edit-input";
      abortInput.value = row.abortReason || "";
      abortLabel.append(abortSpan, abortInput);

      function syncAbortVisibility() {
        show(abortLabel, resultSelect.value === ABORTED);
      }
      resultSelect.addEventListener("change", syncAbortVisibility);
      syncAbortVisibility();

      form.append(resultLabel, teamLabel, staffLabel, abortLabel);

      // Same wording convention as the field-level errors elsewhere in this
      // app: caught here rather than left for the server's INVALID reply,
      // because the GM should not have to press Save to find out the abort
      // reason is required - the same rule gameResults.validate() enforces on
      // the Finish Game dialog.
      const fieldError = document.createElement("div");
      fieldError.className = "leaderboard-confirm-warn hidden";

      const actions = document.createElement("div");
      actions.className = "leaderboard-confirm-actions";

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "leaderboard-confirm-btn";
      cancel.textContent = "Cancel";

      const save = document.createElement("button");
      save.type = "button";
      save.className = "leaderboard-confirm-btn is-primary";
      save.textContent = "Save";

      actions.append(cancel, save);
      dlg.append(title, body, form, fieldError, actions);
      document.body.appendChild(dlg);

      const finish = (value) => {
        dlg.close();
        dlg.remove();
        resolve(value);
      };

      save.onclick = () => {
        if (resultSelect.value === ABORTED && !abortInput.value.trim()) {
          show(fieldError, true);
          fieldError.textContent = "An aborted game needs a reason.";
          abortInput.focus();
          return;
        }

        // Only the keys that actually changed - see the function comment.
        const patch = { sessionId: row.sessionId };

        if (resultSelect.value && resultSelect.value !== initialResult) {
          patch.result = resultSelect.value;
        }

        const trimmedTeam = teamInput.value.trim();
        if (trimmedTeam !== (row.teamName || "")) {
          patch.teamName = trimmedTeam;
        }

        if (staffSelect.value !== initialStaffId) {
          patch.staffId = staffSelect.value || null;
          patch.staffName = staffSelect.value
            ? namesById.get(staffSelect.value) || ""
            : "";
        }

        // Only sent when the result actually ends up ABORTED - normalize()
        // on the server side drops abortReason for any other result anyway,
        // but there is no reason to carry a stale reason along on, say, a
        // FAILED-to-ESCAPED correction.
        if (resultSelect.value === ABORTED) {
          const trimmedAbort = abortInput.value.trim();
          if (trimmedAbort !== (row.abortReason || "")) {
            patch.abortReason = trimmedAbort;
          }
        }

        // Nothing to send - Save behaves like Cancel rather than making a
        // pointless round trip.
        if (Object.keys(patch).length <= 1) {
          finish(null);
          return;
        }

        finish(patch);
      };
      cancel.onclick = () => finish(null);
      dlg.oncancel = () => finish(null); // Esc

      dlg.showModal();
      teamInput.focus();
    });
  }

  /**
   * The click handler behind every edit button in both tabs. Mirrors
   * onDeleteClick() above: window.gameSession.updateSessionRecord() never
   * rejects, so the try/catch is only for the bridge itself being missing.
   */
  async function onEditClick(row, button) {
    const patch = await openEditDialog(row);
    if (!patch) return; // cancelled, Esc, or nothing changed

    button.disabled = true;
    setMessage(state.els.message, "Saving the game…");

    let result;
    try {
      result = await window.gameSession.updateSessionRecord(patch);
    } catch (error) {
      console.error("[leaderboard] The edit request failed:", error);
      result = { ok: false, error: error.message };
    }

    if (!result || !result.ok) {
      button.disabled = false;
      setMessage(state.els.message, "");
      show(state.els.error, true);
      state.els.error.textContent = editFailureMessage(result);
      return;
    }

    // Success. Re-run refresh() rather than patching this <tr> by hand - a
    // changed result can move the row between tabs (in or out of the ranked
    // leaderboard), re-rank every other row, and shift the analytics tiles -
    // refresh() is the one place that already knows how to recompute all of
    // that from a fresh report. This also rebuilds the row (and its
    // now-stale button) from scratch, so there is nothing left here to
    // re-enable on the success path.
    const changedLabel = describeChangedFields(patch);
    await refresh();

    // export.ok === false means the EDIT still succeeded - only the derived
    // spreadsheet is now stale. Saying that as a failure would send a GM
    // looking for a correction that in fact already landed.
    if (result.export && !result.export.ok) {
      show(state.els.error, true);
      state.els.error.textContent =
        `Game updated${changedLabel}, but the workbook could not be ` +
        "regenerated - data/ScreenGOD_Data.xlsx is now out of date. Use " +
        "Export above to retry.";
    } else {
      show(state.els.error, false);
      setMessage(state.els.message, `Game updated${changedLabel}.`, "success");
    }
  }

  /** " (result, team name)", or "" if somehow nothing changed. */
  function describeChangedFields(patch) {
    const parts = [];
    if (patch.result !== undefined) parts.push("result");
    if (patch.teamName !== undefined) parts.push("team name");
    if (patch.staffId !== undefined || patch.staffName !== undefined) {
      parts.push("Game Master");
    }
    if (patch.abortReason !== undefined) parts.push("abort reason");
    return parts.length ? ` (${parts.join(", ")})` : "";
  }

  /**
   * What the GM is told when an edit did not happen. Same three-way shape as
   * deleteFailureMessage() above:
   *
   *   - `update-session-record` is NOT in localServer's ADMIN_ONLY_CHANNELS
   *     (unlike delete-session), so `needsAdmin`/`adminPrompt` are not
   *     expected in practice - handled anyway, in the same words, in case
   *     that ever changes.
   *   - SESSION_IN_PROGRESS is the server protecting a game that is still
   *     being played (or still waiting on the Finish Game dialog) - it can
   *     only be corrected once it has finished.
   *
   * Anything else, including INVALID, keeps its server-supplied sentence -
   * the dialog already checks the one INVALID case it can (a missing abort
   * reason) before this is ever reached.
   */
  function editFailureMessage(result) {
    if (result && result.adminPrompt === "wrong-password") {
      return "Wrong admin password - the game was not updated.";
    }
    if (result && result.needsAdmin) {
      return "The game was not updated - that needs the admin password.";
    }
    if (result && result.code === "SESSION_IN_PROGRESS") {
      return (
        "That game is still running, or still waiting on the Finish Game " +
        "dialog. It can only be edited once it has finished."
      );
    }
    return `The game could not be updated: ${
      (result && result.error) || "unknown error"
    }`;
  }

  function appendCell(row, text, className) {
    const td = document.createElement("td");
    td.textContent = text;
    if (className) td.className = className;
    // The full value on hover, so an ellipsised long team name is still
    // readable without widening the modal.
    td.title = text;
    row.appendChild(td);
  }

  // -------------------------------------------------------------------------
  // Tab 2: the metrics
  // -------------------------------------------------------------------------

  /**
   * The stat tiles.
   *
   * Each one carries a `note` spelling out its population, because the
   * populations genuinely differ and a GM should not have to read the plan to
   * know which. Escape rate excludes aborts from its denominator; the timing
   * and overtime figures are over leaderboard-eligible escapes; the hint
   * figures are over escapes plus failures. Those are the service's rules, and
   * the notes below are the UI's copy of the same sentences.
   */
  function statTiles(m) {
    return [
      {
        label: "Games Played",
        value: count(m.gamesPlayed),
        note: `${m.escapedCount} escaped · ${m.failedCount} failed · ${m.abortedCount} aborted`,
      },
      {
        label: "Escape Rate",
        value: percent(m.escapeRate),
        // The numerator and the denominator, in full, so the arithmetic is
        // checkable on the screen. Aborts are not in the denominator.
        note:
          m.escapeRateDenominator === 0
            ? "No completed games yet"
            : `${m.escapeRateNumerator} of ${m.escapeRateDenominator} (aborts excluded)`,
      },
      {
        label: "Median Completion",
        value: m.medianCompletionSeconds === null ? DASH : clock(m.medianCompletionSeconds),
        // The average sits in the median's note rather than in a tile of its
        // own, because on its own it says little - the GAP between the two is
        // the reading. An average well above the median means a tail of slow
        // finishes; side by side that is obvious, and a separate tile would
        // have hidden it.
        note:
          m.rankedGameCount === 0
            ? "No ranked escapes"
            : `over ${m.rankedGameCount} ranked escape${
                m.rankedGameCount === 1 ? "" : "s"
              }${
                m.averageCompletionSeconds === null
                  ? ""
                  : ` · avg ${clock(m.averageCompletionSeconds)}`
              }`,
      },
      {
        label: "Fastest Escape",
        value: m.fastestCompletionSeconds === null ? DASH : clock(m.fastestCompletionSeconds),
        note:
          m.slowestCompletionSeconds === null
            ? "No ranked escapes"
            : `slowest ${clock(m.slowestCompletionSeconds)}`,
      },
      {
        label: "Avg Hints / Game",
        value: decimal(m.averageHintsPerGame),
        note:
          m.hintPopulationCount === 0
            ? "No completed games yet"
            : `${m.totalHints} hints over ${m.hintPopulationCount} games (median ${count(
                m.medianHintsPerGame
              )})`,
      },
      {
        label: "No-Hint Games",
        value: count(m.noHintGames),
        note:
          m.noHintGameRate === null
            ? "No completed games yet"
            : `${percent(m.noHintGameRate)} of completed games`,
      },
      {
        label: "Overtime Escapes",
        value: count(m.overtimeGameCount),
        note:
          m.overtimeRate === null
            ? "No ranked escapes"
            : `${percent(m.overtimeRate)} of ranked escapes`,
      },
      {
        label: "Overtime (avg / median / max)",
        value:
          m.overtimeGameCount === 0
            ? DASH
            : `${clock(m.averageOvertimeSeconds)} / ${clock(
                m.medianOvertimeSeconds
              )} / ${clock(m.maxOvertimeSeconds)}`,
        note:
          m.overtimeGameCount === 0
            ? "Nobody ran over"
            : "beyond the official duration",
      },
      {
        label: "Aborted Games",
        value: count(m.abortedCount),
        note:
          m.abortRate === null
            ? "No games yet"
            : `${percent(m.abortRate)} of games played`,
      },
    ];
  }

  function renderAnalytics(report) {
    const els = state.els;
    const m = report.metrics;

    els.stats.innerHTML = "";
    statTiles(m).forEach((tile) => {
      const box = document.createElement("div");
      box.className = "leaderboard-stat";

      const label = document.createElement("span");
      label.className = "leaderboard-stat-label";
      label.textContent = tile.label;

      const value = document.createElement("span");
      value.className = "leaderboard-stat-value";
      value.textContent = tile.value;

      const note = document.createElement("span");
      note.className = "leaderboard-stat-note";
      note.textContent = tile.note;

      box.appendChild(label);
      box.appendChild(value);
      box.appendChild(note);
      els.stats.appendChild(box);
    });

    // ---- Most Used Clues --------------------------------------------------
    els.clueRows.innerHTML = "";
    m.mostUsedClues.forEach((clue) => {
      const tr = document.createElement("tr");
      appendCell(tr, String(clue.rank), "is-rank");

      // Container name and clue label together, because the service groups by
      // BOTH: the same sentence in two rooms is two clues.
      const label = clue.containerName
        ? `${clue.containerName} — ${clue.clueLabel}`
        : clue.clueLabel;
      appendCell(tr, label, "is-clue");

      appendCell(tr, count(clue.uses), "is-num");
      // "% of Games" is the share of GAMES the clue appeared in (distinct
      // games, not raw uses), over every game the current filters admit -
      // aborts included. That is why it can never exceed 100% even though
      // `uses` can exceed the game count.
      appendCell(tr, percent(clue.percentOfGames), "is-num");
      els.clueRows.appendChild(tr);
    });

    const noClues = m.mostUsedClues.length === 0;
    show(els.cluesTable.parentElement, !noClues);
    show(els.cluesEmpty, noClues);
    // Three different empty causes, three different sentences - the fix for
    // each one is different, so they must not share a message.
    els.cluesEmpty.textContent =
      report.totalFinishedGames === 0
        ? "No games recorded yet."
        : m.gamesPlayed === 0
          ? "No games match these filters."
          : "No hints were recorded for these games.";
  }

  // -------------------------------------------------------------------------
  // Tabs
  // -------------------------------------------------------------------------

  const TABS = ["leaderboard", "analytics", "history"];

  function selectTab(tab) {
    state.tab = TABS.includes(tab) ? tab : "leaderboard";
    const els = state.els;

    els.tabs.querySelectorAll("[data-lb-tab]").forEach((button) => {
      button.classList.toggle(
        "is-active",
        button.dataset.lbTab === state.tab
      );
    });

    show(els.tabLeaderboard, state.tab === "leaderboard");
    show(els.tabAnalytics, state.tab === "analytics");
    show(els.tabHistory, state.tab === "history");

    // No refetch: all three tabs render from the SAME report, so switching
    // cannot change which games are being described.
  }

  // -------------------------------------------------------------------------
  // Fetch + render
  // -------------------------------------------------------------------------

  function setBusy(busy) {
    state.busy = busy;
    const els = state.els;
    [els.room, els.period, els.staff, els.refresh, els.export].forEach(
      (control) => {
        if (control) control.disabled = busy;
      }
    );
  }

  // -------------------------------------------------------------------------
  // The workbook (Stage 7)
  // -------------------------------------------------------------------------
  //
  // THE ONE PLACE IN THIS FILE THAT WRITES ANYTHING - and it writes exactly one
  // file, `data/ScreenGOD_Data.xlsx`, which is derived and disposable. It
  // touches no game record, no timer and no player screen, so the read-only
  // promise at the top of this file still holds for everything that matters.
  //
  // The export is deliberately in the MODAL rather than beside Start/Stop, for
  // the same reason the 🏆 button itself is: this is the read-the-numbers
  // surface, and the command column is where a misfired click ends a live game.
  //
  // The GM asked for this one, so the answer comes back HERE, success as well
  // as failure - unlike the automatic export on finalize, which is silent when
  // it works. A failure additionally raises the console-wide strip, so closing
  // this modal does not close the warning.

  async function exportWorkbook() {
    if (state.busy || !window.workbookStatus) return;

    setBusy(true);
    setMessage(state.els.message, "Writing the workbook…");

    const outcome = await window.workbookStatus.exportNow();

    setBusy(false);
    if (!outcome) return;

    // One wording for both surfaces: workbookStatus.describe() is the single
    // definition of what an outcome means.
    const text = window.workbookStatus.describe(outcome);
    if (outcome.ok) {
      setMessage(state.els.message, text, "success");
      show(state.els.error, false);
    } else {
      setMessage(state.els.message, "");
      show(state.els.error, true);
      state.els.error.textContent = text;
    }
  }

  async function refresh() {
    if (!state.els) return;
    const els = state.els;

    setBusy(true);
    setMessage(els.message, "Reading the journal…");

    let response;
    try {
      response = await window.gameSession.getAnalyticsReport({
        roomId: state.filters.roomId,
        period: state.filters.period,
        staffId: state.filters.staffId,
      });
    } catch (error) {
      // getAnalyticsReport() resolves rather than rejects, so reaching here
      // means something below the bridge broke outright.
      console.error("[leaderboard] The report request failed:", error);
      response = { ok: false, error: error.message };
    }
    setBusy(false);

    if (!response || !response.ok) {
      state.report = null;
      const corrupt = response && response.code === "JOURNAL_CORRUPT";
      show(els.error, true);
      els.error.textContent = corrupt
        ? `The game journal could not be read: ${response.error} ` +
          "No data has been changed - the file is still on disk exactly as it " +
          "was, and the app will keep recording new games. Recover or remove " +
          "that file to see the leaderboard again."
        : `The leaderboard could not be loaded: ${
            (response && response.error) || "unknown error"
          }`;
      // Leave the tables as they are rather than clearing them: showing the
      // last good data next to an explicit error is more useful than a blank
      // panel that looks like "no games".
      setMessage(els.message, "");
      return;
    }

    show(els.error, false);
    state.report = response.report;
    renderFilters(state.report);
    renderLeaderboard(state.report);
    renderAnalytics(state.report);
    renderHistory(state.report);

    const m = state.report.metrics;
    setMessage(
      els.message,
      m.gamesPlayed === 0
        ? state.report.totalFinishedGames === 0
          ? "No games recorded yet."
          : "No games match these filters."
        : `${m.gamesPlayed} game${m.gamesPlayed === 1 ? "" : "s"} · ${
            state.report.leaderboard.length
          } ranked`
    );
  }

  async function onFilterChanged() {
    const els = state.els;
    if (!state.lockedRoom) state.filters.roomId = els.room.value;
    state.filters.period = els.period.value;
    state.filters.staffId = els.staff.value;
    await refresh();
  }

  // -------------------------------------------------------------------------
  // Open / close
  // -------------------------------------------------------------------------

  // `tab` is which tab to land on. The two header buttons are named after
  // tabs, so each one must open ON that tab - a "Leaderboard" button that
  // showed whichever tab was last used would look broken next to "History".
  async function open(tab) {
    if (!state.els) return;
    state.open = true;
    show(state.els.modal, true);
    show(state.els.error, false);
    selectTab(tab || state.tab);
    // Always re-read. Another control client may have finished a game since
    // this modal was last open.
    await refresh();

    // Stage 7: if the last export failed, say so here too. The console strip
    // is already showing it, but this is the panel a GM opens when they are
    // thinking about the workbook, and the retry is one button to the right.
    // Only when the journal itself read cleanly - a corrupt-journal message
    // must not be pushed aside by a stale-workbook one.
    const lastExport = window.workbookStatus && window.workbookStatus.last();
    if (lastExport && !lastExport.ok && state.report) {
      show(state.els.error, true);
      state.els.error.textContent = window.workbookStatus.describe(lastExport);
    }
  }

  function close() {
    if (!state.els) return;
    if (state.standalone) {
      // There is nothing behind the modal on this page; closing it means
      // leaving. rooms.html is where the button that opened it lives.
      location.href = "/rooms.html";
      return;
    }
    state.open = false;
    show(state.els.modal, false);
    setMessage(state.els.message, "");
    // Drop the scratch report so nothing stale can ever be rendered without a
    // fetch in front of it.
    state.report = null;
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  /**
   * Pin the modal to the console's room. Asked of the server rather than read
   * from ?room=, for the reason in the header. Runs once at boot; the room a
   * console drives cannot change without the page being re-navigated.
   */
  async function lockToConsoleRoom() {
    const els = state.els;
    let identity = null;
    try {
      if (!window.gameSession) return; // no bridge - nothing to lock to
      identity = await window.gameSession.getRoomIdentity();
    } catch (error) {
      console.error("[leaderboard] Could not resolve this console's room:", error);
    }
    if (!identity || !identity.roomId) return; // unlocked, as before

    state.lockedRoom = {
      roomId: identity.roomId,
      roomName: identity.roomName || identity.roomId,
    };
    state.filters.roomId = identity.roomId;

    // The select is not disabled but hidden: a disabled dropdown reading
    // "Jackpot" invites a GM to wonder why it will not open. The title says
    // which room this is instead.
    show(els.room, false);
    if (els.roomLabel) show(els.roomLabel, false);
    if (els.title) els.title.textContent = `🏆 ${state.lockedRoom.roomName}`;

    // A modal already open when the identity arrives has fetched the
    // all-rooms report; re-read it for the locked room.
    if (state.open) await refresh();
  }

  function init() {
    const modal = document.getElementById("leaderboard-modal");
    const openButton = document.getElementById("leaderboard-open");
    if (!modal) return; // a page without this modal
    state.standalone = modal.hasAttribute("data-lb-standalone");
    if (!openButton && !state.standalone) return; // the modal with no way in

    state.els = {
      modal,
      openButton,
      historyButton: document.getElementById("history-open"),
      close: document.getElementById("leaderboard-close"),
      done: document.getElementById("leaderboard-done"),
      refresh: document.getElementById("leaderboard-refresh"),
      export: document.getElementById("leaderboard-export"),
      tabs: document.getElementById("leaderboard-tabs"),
      tabLeaderboard: document.getElementById("leaderboard-tab-leaderboard"),
      tabAnalytics: document.getElementById("leaderboard-tab-analytics"),
      tabHistory: document.getElementById("leaderboard-tab-history"),
      historyTable: document.getElementById("leaderboard-history-table"),
      historyRows: document.getElementById("leaderboard-history-rows"),
      historyEmpty: document.getElementById("leaderboard-history-empty"),
      room: document.getElementById("leaderboard-room"),
      roomLabel: modal.querySelector('label[for="leaderboard-room"]'),
      title: modal.querySelector(".game-setup-head h2"),
      period: document.getElementById("leaderboard-period"),
      staff: document.getElementById("leaderboard-staff"),
      table: document.getElementById("leaderboard-table"),
      rows: document.getElementById("leaderboard-rows"),
      empty: document.getElementById("leaderboard-empty"),
      stats: document.getElementById("leaderboard-stats"),
      cluesTable: document.getElementById("leaderboard-clues-table"),
      clueRows: document.getElementById("leaderboard-clue-rows"),
      cluesEmpty: document.getElementById("leaderboard-clues-empty"),
      error: document.getElementById("leaderboard-error"),
      message: document.getElementById("leaderboard-message"),
    };

    const els = state.els;

    if (els.openButton) {
      els.openButton.addEventListener("click", () => open("leaderboard"));
    }
    if (els.historyButton) {
      els.historyButton.addEventListener("click", () => open("history"));
    }
    els.close.addEventListener("click", close);
    els.done.addEventListener("click", close);
    els.refresh.addEventListener("click", refresh);
    if (els.export) els.export.addEventListener("click", exportWorkbook);

    els.room.addEventListener("change", onFilterChanged);
    els.period.addEventListener("change", onFilterChanged);
    els.staff.addEventListener("change", onFilterChanged);

    // Delegated, the convention the rest of the console uses - the two tab
    // buttons are markup, not per-button listeners.
    els.tabs.addEventListener("click", (event) => {
      const button = event.target.closest("[data-lb-tab]");
      if (!button) return;
      selectTab(button.dataset.lbTab);
    });

    // Clicking the dimmed backdrop closes, but only the backdrop itself - a
    // click that started inside the panel must not close it. Not on the
    // standalone page, where "close" is a navigation and a stray click on the
    // margin should not throw the reader off the page.
    if (!state.standalone) {
      modal.addEventListener("click", (event) => {
        if (event.target === modal) close();
      });
    }

    // Escape closes. Scoped to this modal being open so it cannot steal the
    // key from the Start or Finish dialogs, which register their own.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (state.open) close();
    });

    window.leaderboardModal = {
      open,
      close,
      refresh,
      isOpen: () => state.open,
    };

    if (state.standalone) {
      // The page is the modal: no button to press first.
      open("leaderboard");
    } else {
      lockToConsoleRoom();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
