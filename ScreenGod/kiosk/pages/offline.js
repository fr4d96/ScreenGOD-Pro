// Shown instead of Chromium's error page when the server cannot be reached.
//
// It retries on its own, checking first that the server answers before
// navigating - so a server that is still down updates this message rather than
// flashing an error page every few seconds in front of whoever is looking.

"use strict";

(function () {
  const RETRY_EVERY_S = 5;
  const params = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);

  $("server").textContent = params.get("server") || "";
  let lastError = params.get("error") || "";
  let remaining = RETRY_EVERY_S;
  let trying = false;

  function render() {
    const detail = lastError ? `${lastError} ` : "";
    $("status").textContent = trying ? `${detail}Trying now...` : `${detail}Trying again in ${remaining}s.`;
  }

  async function attempt() {
    if (trying) return;
    trying = true;
    render();
    const result = await window.kiosk.retry();
    // On success main.js has navigated away; this page is gone.
    trying = false;
    if (result && !result.ok) lastError = result.error || lastError;
    remaining = RETRY_EVERY_S;
    render();
  }

  setInterval(() => {
    if (trying) return;
    remaining -= 1;
    if (remaining <= 0) attempt();
    else render();
  }, 1000);

  $("retry").addEventListener("click", attempt);
  $("setup").addEventListener("click", () => {
    location.href = "setup.html";
  });

  render();
})();
