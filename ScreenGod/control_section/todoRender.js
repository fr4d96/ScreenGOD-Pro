// control_section/todoRender.js
//
// The drawing half of the Game Master to-do list, shared by the console's
// panel (todoPanel.js, one room + venue-wide) and the rooms page's panel
// (todoRoomsPanel.js, every room at once). Both draw the same thing - a
// section per scope with an add box, open items, and ticked ones under a
// collapsed "Done (n)", deleted ones (kept, not removed) under a collapsed
// "Deleted (n)" - so it lives once here.
//
// It never talks to the server itself. Each caller passes a `ctx`:
//   ctx.api  { createTodo, setTodoDone, deleteTodo } - the two pages reach the
//            server differently (webShim's window.todosAPI vs rooms.html's own
//            socket), so the transport is handed in.
//   ctx.act  (call, fallbackMessage) => Promise - runs a call, then re-reads
//            and redraws, showing a failure in the panel's error line.
(function () {
  "use strict";

  const MAX_TEXT_LENGTH = 200;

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

  // "Added ... · Done ... · Deleted ..."; a missing or invalid date is left out.
  function datesLine(todo) {
    const parts = [];
    const added = formatDate(todo.createdAt);
    if (added) parts.push("Added " + added);
    const done = todo.done ? formatDate(todo.doneAt) : "";
    if (done) parts.push("Done " + done);
    const deleted = formatDate(todo.deletedAt);
    if (deleted) parts.push("Deleted " + deleted);
    return parts.join(" · ");
  }

  // A deleted item is read-only history: greyed, no checkbox, no Delete.
  function renderItem(todo, ctx) {
    const deleted = !!todo.deletedAt;
    const row = el("div", "todo-row" + (todo.done ? " is-done" : "") + (deleted ? " is-deleted" : ""));
    const main = el("div", "todo-main");
    const dates = datesLine(todo);
    const datesNode = dates ? el("div", "todo-dates", dates) : null;

    if (deleted) {
      main.append(el("div", "todo-text", todo.text));
      if (datesNode) main.append(datesNode);
      row.append(main);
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

    const label = el("label", "todo-text", todo.text);
    label.htmlFor = check.id;
    main.append(label);
    if (datesNode) main.append(datesNode);

    const remove = el("button", "camera-btn is-small", "Delete");
    remove.type = "button";
    remove.addEventListener("click", () => {
      remove.disabled = true;
      ctx.act(() => ctx.api.deleteTodo(todo.id), "Could not delete that item.");
    });

    row.append(check, main, remove);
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
      input.value = "";
      ctx.act(() => ctx.api.createTodo({ roomId, text }), "Could not add that item.");
    };
    add.addEventListener("click", submit);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") submit();
    });

    form.append(input, add);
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
    const snap = { openDone: {}, openDeleted: {}, drafts: {} };
    body.querySelectorAll(".todo-section").forEach((section) => {
      const key = section.dataset.todoKey;
      const details = section.querySelector("details.todo-done");
      if (details) snap.openDone[key] = details.open;
      const deletedDetails = section.querySelector("details.todo-deleted");
      if (deletedDetails) snap.openDeleted[key] = deletedDetails.open;
      const input = section.querySelector(".todo-add-input");
      if (input && input.value) snap.drafts[key] = input.value;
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
    });
  }

  // The 8s refresh must not rebuild the list under a GM who is typing.
  function isTyping() {
    const active = document.activeElement;
    return !!(active && active.classList && active.classList.contains("todo-add-input"));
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
    isTyping,
    isOpen: (t) => !t.done && !t.deletedAt,
    buildPanelShell,
  };
})();
