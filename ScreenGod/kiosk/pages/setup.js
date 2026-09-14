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
  $("fullscreen").checked = current ? current.fullscreen : true;
  $("keepAwake").checked = current ? current.keepAwake : true;

  if (!firstRun) {
    $("lede").textContent = "Change which server this screen shows, or how it opens.";
    $("cancel").hidden = false;
  }

  $("keys").innerHTML =
    `<kbd>${mod}</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> this screen &nbsp; ` +
    `<kbd>F11</kbd> fullscreen &nbsp; <kbd>${mod}</kbd>+<kbd>R</kbd> reload &nbsp; ` +
    `<kbd>${mod}</kbd>+<kbd>Q</kbd> quit` +
    (current && current.version ? ` &nbsp; &middot; v${current.version}` : "");

  $("test").addEventListener("click", async () => {
    busy(true);
    say("Checking...");
    const result = await window.kiosk.testServer($("server").value);
    busy(false);
    if (result.ok) say(`ScreenGOD is answering at ${result.origin}.`, "ok");
    else say(result.error, "bad");
  });

  $("cancel").addEventListener("click", () => window.kiosk.closeSetup());

  $("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    busy(true);
    say("Opening...");
    const chosen = document.querySelector('input[name="startPage"]:checked');
    const result = await window.kiosk.save({
      server: $("server").value,
      startPage: chosen ? chosen.value : "last",
      fullscreen: $("fullscreen").checked,
      keepAwake: $("keepAwake").checked,
    });
    // On success main.js navigates away, so there is nothing more to do here.
    if (!result.ok) {
      busy(false);
      say(result.error, "bad");
    }
  });

  $("server").focus();
  $("server").select();
})();
