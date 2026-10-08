// control_section/todoRoomsPanel.js
//
// The rooms page's "To-do" view: one tab per room plus a last "Venue-wide"
// tab (the Issues dialog's tab look), each showing that scope's list, so an admin or GM standing at rooms.html can see and add to
// any room's list without opening that room's console. The console's own
// panel (todoPanel.js) shows one room; both draw through todoRender.js.
//
// rooms.html does not load webShim.js - it has its own socket and `invoke` -
// so the page hands them in through window.todoRoomsPanel.mount({...}) rather
// than this file reaching for window.todosAPI.
//
// No admin gate: any GM may use it, like the console panel. rooms.html's
// invoke() would prompt for a password on a `needsAdmin` reply, but no to-do
// channel is in ADMIN_ONLY_CHANNELS, so that never happens here.
//
// The selected tab is kept in state (not the DOM) so it survives the refresh
// and closing/reopening the panel; it defaults to the first room. Nothing else
// is cached across openings; an open panel re-reads every 8s, keeping
// drafts and open Done groups (keyed by room id, see todoRender.js), and skips the redraw while an add box, deadline field or open history popover is
// in use (the same rule as the console panel).
(function () {
  "use strict";

  const REFRESH_MS = 8000;
  const R = () => window.todoRender;

  const state = { todos: [], open: false, els: {}, opts: null, timer: null, tab: null };

  function openCount() {
    return state.todos.filter(R().isOpen).length;
  }

  function renderBadge() {
    const badge = state.opts.badge;
    if (!badge) return;
    const count = openCount();
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.hidden = count === 0;
    // Red while any room (or the venue-wide list) has something overdue.
    const overdue = state.todos.some(R().isOverdue);
    badge.classList.toggle("is-overdue-badge", overdue);
    badge.title = overdue ? "Something is overdue" : "";
  }

  async function fetchTodos() {
    const todos = await state.opts.invoke("get-all-todos");
    state.todos = Array.isArray(todos) ? todos : [];
  }

  function showError(message) {
    state.els.error.textContent = message || "";
    state.els.error.hidden = !message;
  }

  const ctx = {
    api: {
      createTodo: (todo) => state.opts.invoke("create-todo", todo),
      setTodoDone: (id, done) => state.opts.invoke("set-todo-done", { id, done }),
      setTodoDue: (id, dueAt) => state.opts.invoke("set-todo-due", { id, dueAt }),
      deleteTodo: (id) => state.opts.invoke("delete-todo", { id }),
    },
    // Runs one call, then re-reads and redraws; a failure shows in the panel.
    async act(call, fallbackMessage) {
      showError("");
      try {
        await call();
        await load();
      } catch (err) {
        showError((err && err.message) || fallbackMessage);
      }
    },
  };

  const VENUE = "venue";

  // The tabs in display order: each room the page lists, then venue-wide. A
  // room with no items still gets its tab. Room names read "GH - Gold Heist
  // in the Gold Rush", which does not fit four tabs across, so a tab shows
  // the code before " - " and keeps the full name for its tooltip and the
  // heading under the tabs. A name without " - " is shown whole.
  function tabList() {
    const tabs = state.opts.getRooms().map((room) => {
      const label = room.name || room.id;
      return { key: room.id, roomId: room.id, label, short: label.split(" - ")[0].trim() || label };
    });
    tabs.push({ key: VENUE, roomId: null, label: "Venue-wide", short: "Venue-wide" });
    return tabs;
  }

  const itemsFor = (roomId) => state.todos.filter((t) => (roomId ? t.roomId === roomId : !t.roomId));

  function renderBody() {
    const body = state.els.body;
    const snap = R().snapshotView(body);
    const tabs = tabList();
    // A room that vanished from the page falls back to the first tab.
    let current = tabs.find((t) => t.key === state.tab) || tabs[0];
    state.tab = current.key;

    body.textContent = "";
    const bar = R().el("div", "issues-tabs todo-tabs");
    for (const tab of tabs) {
      const button = R().el("button", "issues-tab" + (tab === current ? " is-active" : ""));
      button.type = "button";
      button.title = tab.label;
      button.append(R().el("span", "issues-tab-name", tab.short));
      const open = itemsFor(tab.roomId).filter(R().isOpen).length;
      if (open > 0) button.append(R().el("span", "issues-tab-count", String(open)));
      if (itemsFor(tab.roomId).some(R().isOverdue)) {
        const dot = R().el("span", "todo-overdue-dot");
        dot.title = "Has overdue items";
        button.append(dot);
      }
      button.addEventListener("click", () => {
        state.tab = tab.key;
        renderBody();
      });
      bar.append(button);
    }
    body.append(bar, R().renderSection(current.label, current.roomId, itemsFor(current.roomId), ctx));
    R().restoreView(body, snap);
  }

  async function load() {
    try {
      await fetchTodos();
    } catch (err) {
      showError(err && err.message);
      return;
    }
    renderBadge();
    renderBody();
  }

  async function refresh() {
    try {
      await fetchTodos();
    } catch (_err) {
      return; // Transient - the next tick tries again.
    }
    renderBadge();
    if (state.open && !R().isBusy()) renderBody();
  }

  async function open() {
    state.open = true;
    state.els.overlay.classList.remove("hidden");
    showError("");
    await load();
  }

  function closePanel() {
    R().closeHistory();
    state.open = false;
    state.els.overlay.classList.add("hidden");
  }

  // opts: { invoke(channel, ...args), getRooms() -> [{id, name}], button,
  //         badge (optional element for the open-count) }
  function mount(opts) {
    state.opts = opts;
    const shell = R().buildPanelShell("todo-rooms-panel", "To-do", closePanel);
    state.els = shell;
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open && !document.querySelector("dialog[open]")) closePanel();
    });
    opts.button.addEventListener("click", () => open().catch((err) => showError(err && err.message)));
    refresh();
    state.timer = setInterval(refresh, REFRESH_MS);
  }

  window.todoRoomsPanel = { mount, open, close: closePanel };
})();
