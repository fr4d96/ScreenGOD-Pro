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

    fillSelect(
      els.room,
      report.rooms.map((room) => ({
        value: room.roomId,
        label: room.roomName,
      })),
      state.filters.roomId,
      "All Rooms"
    );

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
    state.filters.roomId = els.room.value;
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
    state.filters.roomId = els.room.value;
    state.filters.period = els.period.value;
    state.filters.staffId = els.staff.value;
    await refresh();
  }

  // -------------------------------------------------------------------------
  // Open / close
  // -------------------------------------------------------------------------

  async function open() {
    if (!state.els) return;
    state.open = true;
    show(state.els.modal, true);
    show(state.els.error, false);
    selectTab(state.tab);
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

  function init() {
    const modal = document.getElementById("leaderboard-modal");
    const openButton = document.getElementById("leaderboard-open");
    if (!modal || !openButton) return; // a page without this modal

    state.els = {
      modal,
      openButton,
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

    els.openButton.addEventListener("click", open);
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
    // click that started inside the panel must not close it.
    modal.addEventListener("click", (event) => {
      if (event.target === modal) close();
    });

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
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
