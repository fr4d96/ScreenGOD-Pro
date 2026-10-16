// control_section/todoPanel.js
//
// "To-do" - what a Game Master still has to do: a plain list of items that
// can be added, ticked and deleted. Two sections: "This room" and
// "Venue-wide" (shared by every room's console). Ticked items sit greyed under
// a collapsed "Done (n)"; deleted ones are kept and listed under a collapsed
// "Deleted (n)". Nothing resets by itself.
//
// The section/item/add-box drawing is control_section/todoRender.js, shared
// with the rooms page's all-rooms view (todoRoomsPanel.js).
//
// Built by copying control_section/issuesPanel.js - read its header for the
// reasoning this file does not repeat.
//
// TRANSPORT
//   window.todosAPI, defined in webShim.js right beside window.issuesAPI, over
//   the one WebSocket every renderer shares (no preload). Server side it is
//   ipc/todoHandlers.js on the todos.json journal.
//
// WHY NOTHING IS CACHED ACROSS OPENINGS
//   Same reasoning as roomInventory.js: two consoles may be open at once, and
//   another GM may tick, add or delete between one opening and the next. So
//   every open re-reads the list from the server, and the badge re-reads it
//   on a timer. Nothing here is written to localStorage either.
//
// WHY THERE IS NO ADMIN GATE
//   Any GM at the console may add, tick, untick and delete, in both
//   scopes. Unlike delete-issue, no channel is in ADMIN_ONLY_CHANNELS.
//
// WHERE THE BUTTON LIVES
//   Appended to #relay-strip right after the Report Issues button, so the
//   two sit together at the strip's right end. The badge counts items not yet
//   ticked in this room's and the venue-wide lists.
(function () {
  "use strict";

  const BADGE_REFRESH_MS = 8000;

  const state = {
    roomId: null,
    todos: [],
    open: false,
    els: {},
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Same resolution order issuesPanel.js / roomInventory.js use to find which
  // room this console is pinned to.
  async function resolveRoomId() {
    const fromUrl = new URLSearchParams(location.search).get("room");
    if (fromUrl) return fromUrl;
    if (window.currentRoomId) return window.currentRoomId;
    if (!window.electronAPI || typeof window.electronAPI.listRooms !== "function") return null;
    try {
      const { activeRoomId } = await window.electronAPI.listRooms();
      return activeRoomId || null;
    } catch (_err) {
      return null;
    }
  }

  function openCount(todos) {
    return todos.filter(window.todoRender.isOpen).length;
  }

  // ---- the button + badge, living inside #relay-strip ---------------------

  function checkIcon() {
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
    const box = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    box.setAttribute("x", "3");
    box.setAttribute("y", "3");
    box.setAttribute("width", "18");
    box.setAttribute("height", "18");
    box.setAttribute("rx", "3");
    const tick = document.createElementNS("http://www.w3.org/2000/svg", "path");
    tick.setAttribute("d", "m8 12 3 3 5-6");
    svg.append(box, tick);
    return svg;
  }

  function buildTrigger(strip) {
    const button = el("button", "camera-btn is-small console-dock-action");
    button.type = "button";
    button.id = "todo-open";
    button.style.display = "inline-flex";
    button.style.alignItems = "center";
    button.style.gap = "6px";
    button.style.flex = "0 0 auto";
    // Report Issues pins itself right with margin-left:auto; if it is absent
    // (no relay strip content), keep this one at the right end too.
    if (!document.getElementById("report-issues-open")) button.style.marginLeft = "auto";

    button.appendChild(checkIcon());
    // Icon only; the word shows as a tooltip on hover or focus (todo.css
    // .dock-icon-btn) and stays as the accessible name.
    button.classList.add("dock-icon-btn");
    button.dataset.label = "To-do";
    button.setAttribute("aria-label", "To-do");

    const badge = el("span", null, "0");
    badge.id = "todo-badge";
    badge.hidden = true;
    badge.style.cssText =
      "display:inline-flex;align-items:center;justify-content:center;" +
      "min-width:16px;height:16px;padding:0 4px;border-radius:var(--radius-pill);" +
      "background:var(--accent);color:#fff;font-size:10px;font-weight:600;line-height:16px;";
    button.appendChild(badge);

    button.addEventListener("click", open);
    strip.appendChild(button);
    state.els.badge = badge;
  }

  function renderBadge() {
    const badge = state.els.badge;
    if (!badge) return;
    const count = openCount(state.todos);
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.hidden = count === 0;
    // Red while anything is overdue: the badge is the one part of the list a
    // GM sees without opening the panel.
    const overdue = state.todos.some(window.todoRender.isOverdue);
    badge.classList.toggle("is-overdue-badge", overdue);
    badge.title = overdue ? "Something is overdue" : "";
  }

  async function fetchTodos() {
    const todos = await window.todosAPI.getTodos(state.roomId);
    state.todos = Array.isArray(todos) ? todos : [];
  }

  async function refreshBadge() {
    if (!window.todosAPI || !state.roomId) return;
    try {
      await fetchTodos();
    } catch (_err) {
      return; // Transient - the next tick tries again.
    }
    renderBadge();
    // Do not rebuild the list under a GM who is typing an item or deadline,
    // or reading a history popover.
    if (state.open && !window.todoRender.isBusy()) renderBody();
  }

  // ---- the panel ------------------------------------------------------------

  function buildPanel() {
    const shell = window.todoRender.buildPanelShell("todo-panel", "To-do", closePanel);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open && !document.querySelector("dialog[open]")) closePanel();
    });
    state.els.overlay = shell.overlay;
    state.els.body = shell.body;
    state.els.error = shell.error;
  }

  function showError(message) {
    const e = state.els.error;
    if (!e) return;
    e.textContent = message || "";
    e.hidden = !message;
  }

  // Runs one API call, then re-reads and redraws. A failure shows in the
  // panel's error line rather than being swallowed.
  async function act(call, fallbackMessage) {
    showError("");
    try {
      await call();
      await load();
    } catch (err) {
      showError((err && err.message) || fallbackMessage);
    }
  }

  const ctx = {
    api: {
      createTodo: (todo) => window.todosAPI.createTodo(todo),
      setTodoDone: (id, done) => window.todosAPI.setTodoDone(id, done),
      setTodoDue: (id, dueAt) => window.todosAPI.setTodoDue(id, dueAt),
      deleteTodo: (id) => window.todosAPI.deleteTodo(id),
    },
    act,
  };

  function renderBody() {
    const body = state.els.body;
    if (!body) return;

    const snap = window.todoRender.snapshotView(body);
    body.textContent = "";

    if (!state.roomId) {
      body.append(el("p", "room-inv-empty", "This console is not pinned to a room, so it cannot show one room's to-do list."));
      return;
    }

    body.append(
      window.todoRender.renderSection("This room", state.roomId, state.todos.filter((t) => t.roomId === state.roomId), ctx),
      window.todoRender.renderSection("Venue-wide", null, state.todos.filter((t) => t.roomId === null), ctx)
    );
    window.todoRender.restoreView(body, snap);
  }

  async function load() {
    state.roomId = await resolveRoomId();
    if (!window.todosAPI || !state.roomId) {
      state.todos = [];
    } else {
      try {
        await fetchTodos();
      } catch (_err) {
        state.todos = [];
      }
    }
    renderBadge();
    renderBody();
  }

  async function open() {
    state.open = true;
    state.els.overlay.classList.remove("hidden");
    showError("");
    await load();
  }

  function closePanel() {
    window.todoRender.closeHistory();
    state.open = false;
    state.els.overlay.classList.add("hidden");
  }

  document.addEventListener("DOMContentLoaded", async () => {
    const strip = document.getElementById("relay-strip");
    // Pages without the console dock do not get this feature.
    if (!strip) return;

    buildTrigger(strip);
    buildPanel();

    state.roomId = await resolveRoomId();
    await refreshBadge();
    setInterval(refreshBadge, BADGE_REFRESH_MS);
  });

  window.todoPanel = { open, close: closePanel };
})();
