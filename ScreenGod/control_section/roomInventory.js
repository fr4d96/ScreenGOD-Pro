// This room's spare parts, on this room's console.
//
// WHY IT IS HERE AND NOT ON THE ROOMS PAGE
//   The venue's whole inventory has a page of its own (inventory.html), and
//   that is where an item is created, renamed, moved between rooms, marked
//   broken or given a minimum. None of that is what happens during a shift.
//   What happens during a shift is that a Game Master resetting a room notices
//   one fewer padlock than there should be - and they are standing at this
//   console, not at the venue list. So the ONE thing this panel does is move a
//   count up or down, from here, in two presses.
//
//   That is also why it is deliberately not the inventory page in a modal. A
//   panel that could also rename and re-file items would be a second place
//   where those decisions get made, and the two would drift.
//
// ROOM SCOPE
//   The console is already pinned to one room, so this panel never asks which
//   room it is about: it filters the venue list by this room's id. Venue-wide
//   stock (roomId null - padlocks and the like that belong to no one room)
//   stays out on purpose. It is not this room's to count, and showing it on
//   every console would have three rooms each claiming the same padlocks.
//
// TRANSPORT
//   window.inventoryAPI, which is the same object whether this page is an
//   Electron window or a browser tab on the floor (see webShim.js). Nothing is
//   cached between openings: two consoles can be open at once, and a count
//   held from ten minutes ago is exactly the number that sends someone to a
//   cupboard for a part that has already been taken.
(function () {
  "use strict";

  const state = {
    roomId: null,
    // Whatever the dock is calling this room, for the panel's title. Read at
    // open time rather than at load: roomBar.js replaces the raw id with the
    // display name once the server answers, and that can land after this file
    // has run.
    roomName: "",
    items: [],
    // null is "the read failed", which is not the same as "this room tracks
    // nothing" and must not render as it.
    failed: false,
    els: {},
  };

  function show(element, visible) {
    if (element) element.classList.toggle("hidden", !visible);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // The console can be opened without ?room=, in which case the server is
  // driving whichever room is active and the page has to ask which that is -
  // the same lookup roomBar.js does for the name. Without an id this panel
  // cannot filter, and showing the whole venue's stock under this room's name
  // would be worse than showing nothing.
  async function resolveRoomId() {
    const fromUrl = new URLSearchParams(location.search).get("room");
    if (fromUrl) return fromUrl;
    if (window.currentRoomId) return window.currentRoomId;

    // Guarded the same way roomBar.js guards it: this file also loads on pages
    // that do not carry the full shim, and "which room" is a question worth
    // answering with null rather than a thrown TypeError.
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

  async function load() {
    state.failed = false;
    state.items = [];

    const roomId = await resolveRoomId();
    state.roomId = roomId;

    if (!roomId) {
      state.failed = true;
      render();
      return;
    }

    try {
      const items = await window.inventoryAPI.getInventory();
      state.items = Array.isArray(items)
        ? items.filter((item) => item.roomId === roomId)
        : [];
      state.failed = !Array.isArray(items);
    } catch (_err) {
      state.failed = true;
    }

    render();
  }

  function render() {
    const body = state.els.body;
    if (!body) return;

    // Rebuilt in place after every change, so someone must not lose their
    // place in a long list each time they press +.
    const scroll = body.scrollTop;
    body.textContent = "";

    if (state.failed) {
      body.append(
        el(
          "p",
          "room-inv-empty",
          state.roomId
            ? "Could not read the inventory. Try again in a moment."
            : "This console is not pinned to a room, so it cannot show one room's stock."
        )
      );
      return;
    }

    if (state.items.length === 0) {
      // Says what was looked for rather than just "nothing here" - an empty
      // panel reads as broken, and the difference between "this room tracks
      // nothing" and "this is not working" matters to whoever is standing here.
      body.append(
        el(
          "p",
          "room-inv-empty",
          "Nothing is tracked for this room yet. Add its spare parts on the inventory page and they will show up here."
        )
      );
      return;
    }

    for (const item of state.items) {
      body.append(renderRow(item));
    }

    body.scrollTop = scroll;
  }

  function renderRow(item) {
    const row = el("div", "room-inv-row");
    const grow = el("div", "room-inv-name");
    grow.append(el("div", null, item.name));

    // The second line only appears when it has something to say, and every
    // word of it comes from the server's own flags (listInventory's
    // belowMinimum, and status). Nothing here compares a quantity to a
    // minimum: that rule lives in analytics/inventoryService.js and is
    // deliberately in one place, so this panel and the inventory page cannot
    // drift into disagreeing about what "low" means.
    const notes = [];
    if (item.puzzle) notes.push(item.puzzle);
    if (item.status === "broken") notes.push("Broken");
    else if (item.status === "missing") notes.push("Missing");
    if (item.belowMinimum) notes.push("minimum " + item.minimum);

    if (notes.length) {
      const sub = el("div", "room-inv-sub", notes.join(" · "));
      if (item.status === "broken" || item.status === "missing") {
        sub.classList.add("is-flagged");
      } else if (item.belowMinimum) {
        sub.classList.add("is-low");
      }
      grow.append(sub);
    }
    row.append(grow);

    const minus = el("button", "room-inv-step", "−");
    minus.type = "button";
    minus.setAttribute("aria-label", "One fewer " + item.name);
    // 0 is the floor the service enforces (parseQuantity). Disabling the
    // button shows that rule instead of letting the press fail with an error
    // someone has to read to learn it.
    minus.disabled = item.quantity <= 0;

    const count = el("span", "room-inv-qty", String(item.quantity));
    // The number is what changes, so it is what a screen reader should hear;
    // the buttons keep their own static labels.
    count.setAttribute("aria-live", "polite");

    const plus = el("button", "room-inv-step", "+");
    plus.type = "button";
    plus.setAttribute("aria-label", "One more " + item.name);

    minus.onclick = () => step(item, -1, [minus, plus]);
    plus.onclick = () => step(item, 1, [minus, plus]);

    row.append(minus, count, plus);
    return row;
  }

  // One press, one write, one re-read. Both buttons on the row are locked
  // while the write is in flight: each press is computed from the count this
  // page is holding, so two presses racing off the SAME count would land as
  // one.
  async function step(item, delta, buttons) {
    const next = item.quantity + delta;
    if (next < 0) return;
    for (const button of buttons) button.disabled = true;

    let result;
    try {
      result = await window.inventoryAPI.updateItem({
        itemId: item.itemId,
        quantity: next,
      });
    } catch (_err) {
      result = null;
    }

    if (!result || !result.ok) {
      for (const button of buttons) button.disabled = false;
      showError((result && result.error) || "Could not update the inventory.");
      return;
    }

    // Re-read rather than patching the count in place: `belowMinimum` is the
    // server's to decide, and a row showing a new quantity beside a stale
    // "minimum 5" warning would be this page inventing an answer it is not
    // allowed to work out.
    await load();
  }

  // Errors belong in the panel, not in a corner of the console: whoever
  // pressed the button is looking here, and a write that silently did nothing
  // is how an inventory stops being believed.
  function showError(message) {
    const body = state.els.body;
    if (!body) return;
    const line = el("p", "room-inv-empty room-inv-sub is-flagged", message);
    body.prepend(line);
  }

  async function open() {
    state.roomName = (state.els.roomLabel && state.els.roomLabel.textContent.trim()) || "";
    state.els.title.textContent = state.roomName
      ? state.roomName + " inventory"
      : "Inventory";

    state.els.body.textContent = "";
    state.els.body.append(el("p", "room-inv-empty", "Reading the inventory"));
    show(state.els.overlay, true);
    await load();
  }

  function close() {
    show(state.els.overlay, false);
    // Dropped on close so the next opening cannot flash the previous room's
    // list, and so a reply still in flight has nothing stale to render into.
    state.items = [];
    state.failed = false;
  }

  function init() {
    state.els = {
      overlay: document.getElementById("room-inventory"),
      title: document.getElementById("room-inventory-title"),
      body: document.getElementById("room-inventory-body"),
      openBtn: document.getElementById("room-inventory-open"),
      closeBtn: document.getElementById("room-inventory-close"),
      roomLabel: document.getElementById("console-dock-room"),
    };

    // The dock is shared markup; a page that does not carry this panel (the
    // guest display, say) must not have this file throw on load.
    if (!state.els.overlay || !state.els.openBtn) return;

    state.els.openBtn.addEventListener("click", open);
    if (state.els.closeBtn) state.els.closeBtn.addEventListener("click", close);

    // Escape closes it, like every other overlay on this console. Bound on the
    // document because the panel's own buttons are what usually hold focus.
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !state.els.overlay.classList.contains("hidden")) {
        close();
      }
    });

    // A press on the dimmed backdrop closes it too, but a press INSIDE the
    // panel must not - hence the target check rather than a listener on the
    // panel that stops propagation.
    state.els.overlay.addEventListener("click", (event) => {
      if (event.target === state.els.overlay) close();
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
