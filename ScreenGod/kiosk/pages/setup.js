// The kiosk's setup screen. Shown on first launch, and whenever someone presses
// Ctrl+Shift+K (Cmd+Shift+K on a Mac).
//
// It only collects an address and two preferences. Nothing about rooms or
// pages is hard-wired here - those come from the server - which is what keeps
// this app from needing an update when ScreenGOD changes.

"use strict";

(async function () {
  const $ = (id) => document.getElementById(id);
  const status = $("status");

  function say(text, kind) {
    status.textContent = text || "";
    status.className = kind || "";
  }

  function busy(isBusy) {
    for (const id of ["save", "test", "cancel"]) $(id).disabled = isBusy;
    for (const button of document.querySelectorAll("#roomList button")) button.disabled = isBusy;
  }

  const current = await window.kiosk.getConfig();
  const firstRun = !current || !current.server;
  const mac = current && current.platform === "darwin";
  const mod = mac ? "Cmd" : "Ctrl";

  if (current && current.server) {
    // Shown the way people type it - but only shortened when that is lossless.
    // "http://host" means port 80, and shortening it to "host" would read back
    // as port 4173.
    const plain = /^http:\/\/([^/]+):4173$/.exec(current.server);
    $("server").value = plain ? plain[1] : current.server;
  }
  const startPage = (current && current.startPage) || "last";
  const radio = document.querySelector(`input[name="startPage"][value="${startPage}"]`);
  if (radio) radio.checked = true;
  $("fullscreen").checked = current ? current.fullscreen : false;
  $("keepAwake").checked = current ? current.keepAwake : true;

  // Which monitor is the players' screen - chosen the first time a room's
  // console opens on a computer with two screens (see lib/screens.js).
  function renderScreens(screens) {
    const state = $("screensState");
    const reset = $("resetScreens");
    if (screens && screens.noGuestScreen) {
      state.textContent = "This computer has no players' screen.";
      reset.hidden = false;
    } else if (screens && screens.guest) {
      state.textContent = "Remembered - a room's console opens its players' screen on the other monitor.";
      reset.hidden = false;
    } else {
      state.textContent =
        "Not chosen yet. The first time a room's console opens on a computer with two screens, it asks.";
      reset.hidden = true;
    }
  }
  renderScreens(current && current.screens);

  $("resetScreens").addEventListener("click", async () => {
    const result = await window.kiosk.resetScreens();
    if (result.ok) {
      renderScreens(null);
      say("Forgotten. The next room console to open will ask which screen the players see.", "ok");
    } else {
      say(result.error, "bad");
    }
  });

  if (!firstRun) {
    $("lede").textContent = "Change which server this screen shows, or how it opens.";
    $("cancel").hidden = false;
  }

  $("keys").innerHTML =
    `<kbd>${mod}</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> this screen &nbsp; ` +
    `<kbd>F11</kbd> fullscreen &nbsp; <kbd>${mod}</kbd>+<kbd>R</kbd> reload &nbsp; ` +
    `<kbd>${mod}</kbd>+<kbd>Q</kbd> quit` +
    (current && current.version ? ` &nbsp; &middot; v${current.version}` : "");

  function readForm() {
    const chosen = document.querySelector('input[name="startPage"]:checked');
    return {
      server: $("server").value,
      startPage: chosen ? chosen.value : "last",
      fullscreen: $("fullscreen").checked,
      keepAwake: $("keepAwake").checked,
    };
  }

  // --- the server's rooms ----------------------------------------------------
  //
  // Everything shown here comes from the server and is rendered with
  // textContent only. This page has the kiosk bridge, so a room name must never
  // be able to become markup.

  const STATE_LABEL = { running: "running", intro: "intro playing", idle: "idle" };

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function showRoomsMessage(text, action) {
    const list = $("roomList");
    list.replaceChildren(element("p", "hint", text));
    if (action) list.append(action);
    $("roomsSection").hidden = false;
  }

  async function loadRooms() {
    $("roomsSection").hidden = false;
    showRoomsMessage("Loading the server's rooms...");

    const result = await window.kiosk.listRooms($("server").value);

    if (result.signedOut) {
      const signIn = element("button", "primary", "Sign in to see the rooms");
      signIn.type = "button";
      signIn.addEventListener("click", async () => {
        busy(true);
        const outcome = await window.kiosk.signIn(readForm());
        if (!outcome.ok) {
          busy(false);
          say(outcome.error, "bad");
        }
      });
      showRoomsMessage(
        "This screen is not signed in to that server yet, so it cannot list the rooms. " +
          "Sign in once and it stays signed in; then come back here with the shortcut below.",
        signIn
      );
      return;
    }

    if (!result.ok) {
      showRoomsMessage(result.error || "The rooms could not be listed.");
      return;
    }
    if (!result.rooms.length) {
      showRoomsMessage("That server has no rooms yet.");
      return;
    }

    const list = $("roomList");
    list.replaceChildren();
    for (const room of result.rooms) {
      const button = element("button", `room is-${room.state}`);
      button.type = "button";

      // A name and whether it is in play - nothing more. The Game Master using
      // this knows every room's story; they need to find the button, not read
      // about the room.
      button.append(element("span", "room-name", room.name));
      if (room.state !== "idle") {
        const state = STATE_LABEL[room.state] || room.state;
        button.append(element("span", "room-state", room.time ? `${state} \u00b7 ${room.time}` : state));
      }

      button.addEventListener("click", async () => {
        busy(true);
        say(`Opening ${room.name}...`);
        const outcome = await window.kiosk.openRoom(readForm(), room.id);
        // On success main.js navigates to the console; this page is gone.
        if (!outcome.ok) {
          busy(false);
          say(outcome.error, "bad");
        }
      });
      list.append(button);
    }
  }

  $("test").addEventListener("click", async () => {
    busy(true);
    say("Checking...");
    const result = await window.kiosk.testServer($("server").value);
    busy(false);
    if (result.ok) {
      say(`ScreenGOD is answering at ${result.origin}.`, "ok");
      loadRooms();
    } else {
      say(result.error, "bad");
      $("roomsSection").hidden = true;
    }
  });

  $("cancel").addEventListener("click", () => window.kiosk.closeSetup());
  $("showLog").addEventListener("click", () => window.kiosk.showLog());

  $("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    busy(true);
    say("Opening...");
    const result = await window.kiosk.save(readForm());
    // On success main.js navigates away, so there is nothing more to do here.
    if (!result.ok) {
      busy(false);
      say(result.error, "bad");
    }
  });

  $("server").focus();
  $("server").select();

  // Opened again for a server that is already saved - the usual way to switch
  // this screen to another room - so show the rooms without making anyone
  // press Test first.
  if (!firstRun) loadRooms();
})();
