// control_section/todoRender.js
//
// The drawing half of the Game Master to-do list, shared by the console's
// panel (todoPanel.js, one room + venue-wide) and the rooms page's panel
// (todoRoomsPanel.js, every room at once). Both draw the same thing - a
// section per scope with an add box, open items, and ticked ones under a
// collapsed "Done (n)", deleted ones (kept, not removed) under a collapsed
// "Deleted (n)" - so it lives once here.
//
// Each row leads with its optional DEADLINE chip (the thing a GM scans for:
// red when overdue, amber when due today, neutral later; muted on done/deleted
// rows; a calendar date with no time of day). The Added/Done/Deleted dates are secondary, so they sit behind a small
// history icon: hover shows them for a mouse, a tap pins them for a touch
// screen. The popover is position:fixed on <body> so the scrolling list cannot
// clip it. Overdue/today (by calendar day) is recomputed on every render (the panels redraw on
// their 8s refresh), so a chip turns red without a reload.
//
// It never talks to the server itself. Each caller passes a `ctx`:
//   ctx.api  { createTodo, setTodoDone, setTodoDue, deleteTodo } - the two pages reach the
//            server differently (webShim's window.todosAPI vs rooms.html's own
//            socket), so the transport is handed in.
//   ctx.act  (call, fallbackMessage) => Promise - runs a call, then re-reads
//            and redraws, showing a failure in the panel's error line.
(function () {
  "use strict";

  const MAX_TEXT_LENGTH = 200;

  const isOpen = (t) => !t.done && !t.deletedAt;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // One shared format for every date shown on a row (venue is in NZ).
  function formatDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("en-NZ", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
  }

  // A missing or invalid date is left out.
  function historyLines(todo) {
    const lines = [];
    const added = formatDate(todo.createdAt);
    if (added) lines.push("Added " + added);
    const done = todo.done ? formatDate(todo.doneAt) : "";
    if (done) lines.push("Done " + done);
    const deleted = formatDate(todo.deletedAt);
    if (deleted) lines.push("Deleted " + deleted);
    const dueDay = parseDay(todo.dueAt);
    if (dueDay) lines.push("Deadline " + formatDay(dueDay, null, true));
    return lines;
  }

  // ---- deadlines -------------------------------------------------------------

  // dueAt is "YYYY-MM-DD", parsed as a LOCAL date: new Date("YYYY-MM-DD") is UTC
  // midnight and would read as the previous day in NZ. An older record may still
  // hold an ISO timestamp; that is read as the local calendar day it falls on.
  // Returns a local-midnight Date, or null.
  function parseDay(value) {
    if (!value || typeof value !== "string") return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (m) {
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return d.getMonth() === Number(m[2]) - 1 ? d : null;
    }
    const t = new Date(value);
    return Number.isNaN(t.getTime()) ? null : new Date(t.getFullYear(), t.getMonth(), t.getDate());
  }

  const pad = (n) => String(n).padStart(2, "0");
  const dayKey = (d) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());

  // "Fri 16 Oct"; the year only when it is not the current one (or when forced).
  function formatDay(date, now, forceYear) {
    const opts = { weekday: "short", day: "numeric", month: "short" };
    if (forceYear || date.getFullYear() !== (now || new Date()).getFullYear()) opts.year = "numeric";
    return date.toLocaleDateString("en-NZ", opts).replace(/,/g, "");
  }

  // The chip's text and state for an item: "overdue" | "today" | "later"
  // (open items), or "muted" (done/deleted: shown, never coloured). null when
  // there is no deadline. Days are compared as calendar dates, never instants.
  function dueInfo(todo, now) {
    const date = parseDay(todo.dueAt);
    if (!date) return null;
    now = now || new Date();
    const text = formatDay(date, now);
    if (!isOpen(todo)) return { state: "muted", text: "Due " + text };
    const due = dayKey(date);
    const today = dayKey(now);
    if (due < today) return { state: "overdue", text: "Overdue · " + text };
    if (due === today) return { state: "today", text: "Due today" };
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    if (due === dayKey(tomorrow)) return { state: "later", text: "Due tomorrow" };
    return { state: "later", text: "Due " + text };
  }

  const isOverdue = (todo) => {
    const info = isOpen(todo) ? dueInfo(todo) : null;
    return !!info && info.state === "overdue";
  };

  // <input type="date"> speaks "YYYY-MM-DD", the same shape the record holds.
  const toDateInput = (value) => {
    const d = parseDay(value);
    return d ? dayKey(d) : "";
  };

  function dueInput(className, label) {
    const input = document.createElement("input");
    input.type = "date";
    input.className = className;
    input.setAttribute("aria-label", label);
    return input;
  }

  // Clicking the chip (or "Set deadline") swaps it for an inline editor:
  // Enter or blur saves, Escape cancels, an emptied box removes the deadline.
  function startDueEdit(trigger, todo, ctx) {
    const input = dueInput("todo-due-edit", "Deadline");
    input.value = toDateInput(todo.dueAt);
    let finished = false;
    const finish = (save) => {
      if (finished) return;
      finished = true;
      const next = input.value || null;
      const changed = save && next !== (toDateInput(todo.dueAt) || null);
      if (changed) {
        input.disabled = true;
        ctx.act(() => ctx.api.setTodoDue(todo.id, next), "Could not change that deadline.");
      } else if (input.isConnected) {
        input.replaceWith(trigger);
      }
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        // Stopped here so the panel's own Escape handler does not close the dialog too.
        event.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    trigger.replaceWith(input);
    input.focus();
  }

  function renderDueControl(todo, ctx) {
    const info = dueInfo(todo);
    const open = isOpen(todo);
    let trigger;
    if (info) {
      trigger = el(open ? "button" : "span", "todo-due is-" + info.state, info.text);
    } else if (open) {
      trigger = el("button", "todo-due is-add", "Set deadline");
    } else {
      return null;
    }
    if (open) {
      trigger.type = "button";
      trigger.title = info ? "Change deadline" : "Set a deadline";
      trigger.addEventListener("click", () => startDueEdit(trigger, todo, ctx));
    }
    return trigger;
  }

  // ---- history popover -----------------------------------------------------------
  // One at a time, shown from the row's clock icon. A mouse hovers to peek; a
  // click/tap pins it (touch screens have no hover) until another tap, a tap
  // elsewhere, Escape or a scroll.

  const hist = { btn: null, pop: null, pinned: false };

  function closeHistory() {
    if (hist.pop) hist.pop.remove();
    if (hist.btn) hist.btn.setAttribute("aria-expanded", "false");
    hist.btn = hist.pop = null;
    hist.pinned = false;
  }

  function openHistory(btn, lines) {
    closeHistory();
    const pop = el("div", "todo-history-pop");
    pop.setAttribute("role", "tooltip");
    pop.id = "todo-history-pop";
    for (const line of lines) pop.append(el("div", null, line));
    document.body.append(pop);
    // Fixed from the icon's rect: the list scrolls and would clip an absolute one.
    const r = btn.getBoundingClientRect();
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
    const top = r.bottom + 6 + h > window.innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6;
    pop.style.left = left + "px";
    pop.style.top = top + "px";
    btn.setAttribute("aria-expanded", "true");
    btn.setAttribute("aria-describedby", pop.id);
    hist.btn = btn;
    hist.pop = pop;
  }

  const CLOCK_PATHS = ["M12 7v5l3 2", "M3.5 12a8.5 8.5 0 1 0 2.6-6.1", "M3 4v4h4"];

  function historyButton(todo) {
    const lines = historyLines(todo);
    const btn = el("button", "todo-history");
    btn.type = "button";
    btn.setAttribute("aria-label", "History");
    btn.setAttribute("aria-expanded", "false");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [k, v] of [["viewBox", "0 0 24 24"], ["width", "16"], ["height", "16"], ["fill", "none"], ["stroke", "currentColor"],
      ["stroke-width", "2"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]]) svg.setAttribute(k, v);
    for (const d of CLOCK_PATHS) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      svg.append(path);
    }
    btn.append(svg);

    // pointerType filter: a touch tap also fires emulated mouse enter, which
    // would open it and the click would then immediately close it again.
    btn.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "mouse" && hist.btn !== btn) openHistory(btn, lines);
    });
    btn.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "mouse" && hist.btn === btn && !hist.pinned) closeHistory();
    });
    btn.addEventListener("click", () => {
      if (hist.btn === btn && hist.pinned) return closeHistory();
      if (hist.btn !== btn) openHistory(btn, lines);
      hist.pinned = true;
    });
    return btn;
  }

  document.addEventListener("pointerdown", (event) => {
    if (hist.btn && !hist.btn.contains(event.target) && !hist.pop.contains(event.target)) closeHistory();
  });
  // Capture, so Escape closes only the popover and not the dialog behind it.
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && hist.pop) {
        event.stopPropagation();
        closeHistory();
      }
    },
    true
  );
  document.addEventListener("scroll", () => closeHistory(), true);

  // A deleted item is read-only history: greyed, no checkbox, no Delete.
  function renderItem(todo, ctx) {
    const deleted = !!todo.deletedAt;
    const row = el("div", "todo-row" + (todo.done ? " is-done" : "") + (deleted ? " is-deleted" : ""));
    const main = el("div", "todo-main");
    const due = renderDueControl(todo, ctx);
    const history = historyButton(todo);

    if (deleted) {
      main.append(el("div", "todo-text", todo.text));
      if (due) main.append(due);
      row.append(main, history);
      return row;
    }

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "todo-check";
    check.checked = !!todo.done;
    check.id = "todo-check-" + todo.id;
    check.addEventListener("change", () => {
      check.disabled = true;
      ctx.act(() => ctx.api.setTodoDone(todo.id, check.checked), "Could not update that item.");
    });

    // Plain text, not a <label for=check>: only the box itself ticks an item,
    // so a GM reading or scrolling the list cannot tick one by brushing it.
    main.append(el("div", "todo-text", todo.text));
    check.setAttribute("aria-label", todo.text);
    if (due) main.append(due);

    const remove = el("button", "camera-btn is-small", "Delete");
    remove.type = "button";
    remove.addEventListener("click", () => {
      remove.disabled = true;
      ctx.act(() => ctx.api.deleteTodo(todo.id), "Could not delete that item.");
    });

    row.append(check, main, history, remove);
    return row;
  }

  function renderAddForm(roomId, ctx) {
    const form = el("div", "todo-add");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "todo-add-input";
    input.maxLength = MAX_TEXT_LENGTH;
    input.placeholder = "New item";
    input.setAttribute("aria-label", "New item");

    const due = dueInput("todo-add-due", "Deadline");
    due.title = "Deadline (optional)";

    const add = el("button", "camera-btn is-primary", "Add");
    add.type = "button";

    const submit = () => {
      const text = input.value.trim();
      if (!text) {
        input.focus();
        return;
      }
      add.disabled = true;
      // Cleared first: restoreView carries drafts across a redraw, so a value
      // left here would reappear after the add succeeds.
      const dueAt = due.value || null;
      input.value = "";
      due.value = "";
      ctx.act(() => ctx.api.createTodo({ roomId, text, dueAt }), "Could not add that item.");
    };
    add.addEventListener("click", submit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submit();
    });

    form.append(input, due, add);
    return form;
  }

  // One scope's section: heading, add form, open items, then the done ones
  // greyed under a collapsed <details>.
  function renderSection(heading, roomId, items, ctx) {
    const section = el("section", "todo-section");
    section.dataset.todoKey = roomId || "venue";
    const head = el("div", "todo-section-head");
    head.append(el("h3", null, heading));
    section.append(head, renderAddForm(roomId, ctx));

    // Deleted items never count as open or done; they only appear in their own group.
    const live = items.filter((t) => !t.deletedAt);
    const open = live.filter((t) => !t.done);
    const done = live.filter((t) => t.done);
    const deleted = items.filter((t) => t.deletedAt);

    for (const t of open) section.append(renderItem(t, ctx));
    if (open.length === 0) {
      section.append(el("p", "todo-empty", live.length ? "Everything here is done." : "Nothing here yet."));
    }

    if (done.length) {
      const details = document.createElement("details");
      details.className = "todo-done";
      details.append(el("summary", null, "Done (" + done.length + ")"));
      for (const t of done) details.append(renderItem(t, ctx));
      section.append(details);
    }

    if (deleted.length) {
      const details = document.createElement("details");
      details.className = "todo-deleted";
      details.append(el("summary", null, "Deleted (" + deleted.length + ")"));
      for (const t of deleted) details.append(renderItem(t, ctx));
      section.append(details);
    }
    return section;
  }

  // Redrawing from scratch would collapse an opened "Done" or "Deleted" group and lose a
  // half-typed item, so a caller takes a snapshot before clearing its body and
  // restores it after rebuilding. Keyed by each section's room id (not its
  // position) so it holds when the rooms page shows a different single tab.
  function snapshotView(body) {
    closeHistory();
    const snap = { openDone: {}, openDeleted: {}, drafts: {}, dueDrafts: {} };
    body.querySelectorAll(".todo-section").forEach((section) => {
      const key = section.dataset.todoKey;
      const details = section.querySelector("details.todo-done");
      if (details) snap.openDone[key] = details.open;
      const deletedDetails = section.querySelector("details.todo-deleted");
      if (deletedDetails) snap.openDeleted[key] = deletedDetails.open;
      const input = section.querySelector(".todo-add-input");
      if (input && input.value) snap.drafts[key] = input.value;
      const due = section.querySelector(".todo-add-due");
      if (due && due.value) snap.dueDrafts[key] = due.value;
    });
    return snap;
  }

  function restoreView(body, snap) {
    body.querySelectorAll(".todo-section").forEach((section) => {
      const key = section.dataset.todoKey;
      const details = section.querySelector("details.todo-done");
      if (details) details.open = !!snap.openDone[key];
      const deletedDetails = section.querySelector("details.todo-deleted");
      if (deletedDetails) deletedDetails.open = !!snap.openDeleted[key];
      const input = section.querySelector(".todo-add-input");
      if (input && snap.drafts[key]) input.value = snap.drafts[key];
      const due = section.querySelector(".todo-add-due");
      if (due && snap.dueDrafts[key]) due.value = snap.dueDrafts[key];
    });
  }

  // The 8s refresh must not rebuild the list under a GM who is typing an item,
  // picking a deadline (add box or inline editor), or reading a pinned history popover.
  function isBusy() {
    if (hist.pop) return true;
    const active = document.activeElement;
    return !!(
      active &&
      active.classList &&
      (active.classList.contains("todo-add-input") ||
        active.classList.contains("todo-add-due") ||
        active.classList.contains("todo-due-edit"))
    );
  }

  // The overlay/panel/head/body chrome (.room-inv-*), shared by both pages;
  // .todo-panel (todo.css) makes this one larger than the other dialogs.
  // Returns the pieces; the caller wires up open/close and refresh.
  function buildPanelShell(id, titleText, onClose) {
    const overlay = el("div", "room-inv-overlay hidden todo-plain-buttons");
    overlay.id = id;
    const panel = el("div", "room-inv-panel todo-panel");

    const head = el("div", "room-inv-head");
    const title = el("h2", null, titleText);
    const close = el("button", "room-inv-close", "✕");
    close.type = "button";
    close.title = "Close";
    close.addEventListener("click", onClose);
    head.append(title, close);

    const error = el("p", "room-inv-empty room-inv-sub is-flagged");
    error.hidden = true;

    const body = el("div", "room-inv-body");
    panel.append(head, error, body);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) onClose();
    });
    return { overlay, body, error };
  }

  window.todoRender = {
    el,
    renderSection,
    snapshotView,
    restoreView,
    isBusy,
    isOpen,
    isOverdue,
    closeHistory,
    buildPanelShell,
  };
})();
