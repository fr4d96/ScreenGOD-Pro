// The first-time question on a room PC: which monitor is the players' screen?
//
// The answer is not taken from this page. main.js looks at which monitor this
// window is actually on when the button is pressed.

"use strict";

(function () {
  const $ = (id) => document.getElementById(id);

  function busy(isBusy) {
    $("here").disabled = isBusy;
    $("none").disabled = isBusy;
  }

  $("here").addEventListener("click", async () => {
    busy(true);
    const result = await window.kiosk.guestScreenHere();
    // On success main.js closes this window.
    if (!result.ok) {
      busy(false);
      $("status").textContent = result.error;
    }
  });

  $("none").addEventListener("click", async () => {
    busy(true);
    const result = await window.kiosk.noGuestScreen();
    if (!result.ok) {
      busy(false);
      $("status").textContent = result.error || "That did not work.";
    }
  });
})();
