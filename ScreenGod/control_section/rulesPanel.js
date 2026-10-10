// control_section/rulesPanel.js
//
// "Rules" - the briefing a Game Master reads to the players before they go
// into the room. The text is static markup in index.html (#rules-panel), the
// same for every room, so this file only opens and closes it.
//
// Closes the way the Inventory panel does (roomInventory.js): the ✕, Escape,
// or a press on the dimmed backdrop.
(function () {
  "use strict";

  function init() {
    const overlay = document.getElementById("rules-panel");
    const openBtn = document.getElementById("rules-open");
    const closeBtn = document.getElementById("rules-panel-close");
    // Shared dock markup; a page without the panel must not throw.
    if (!overlay || !openBtn) return;

    const body = overlay.querySelector(".rules-body");

    function open() {
      overlay.classList.remove("hidden");
      // Always start at the top: the script is read from the beginning.
      if (body) body.scrollTop = 0;
    }

    function close() {
      overlay.classList.add("hidden");
    }

    openBtn.addEventListener("click", open);
    if (closeBtn) closeBtn.addEventListener("click", close);

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !overlay.classList.contains("hidden")) close();
    });

    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
