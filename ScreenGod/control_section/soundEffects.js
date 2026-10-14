// The GM Sounds page: four looping sound effects played on the room display,
// on the second page of the Game history card (the › button in its header).
// A press starts a sound, a second press stops it. The page also carries the
// room's light effects (e.g. Thunder) - the same start/stop as the Lights
// panel's effect button (control_section/lights.js), through window.lightAPI. The server keeps the
// truth about what is playing (so a reload or a second GM sees it), so the
// buttons only mirror what it reports.
//
// Transport is window.soundEffectsAPI (webShim.js); this file degrades cleanly
// when it is missing.

(function () {
  "use strict";

  const REFRESH_INTERVAL_MS = 4000;
  const state = { open: false, timer: null, busy: new Set() };

  function el(id) {
    return document.getElementById(id);
  }

  function api() {
    return window.soundEffectsAPI || null;
  }

  function buttons() {
    return Array.from(document.querySelectorAll("#sfx-panel .sfx-btn[data-sfx]"));
  }

  function lightApi() {
    const light = window.lightAPI;
    return light && typeof light.startEffect === "function" ? light : null;
  }

  function showError(message) {
    const node = el("sfx-error");
    if (!node) return;
    node.textContent = message || "";
    node.classList.toggle("hidden", !message);
  }

  function paint(playing) {
    const on = new Set(playing || []);
    for (const button of buttons()) {
      const active = on.has(button.dataset.sfx);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  async function refresh() {
    const sfx = api();
    if (!state.open || !sfx) return;
    try {
      const result = await sfx.getState();
      if (result && result.success !== false) paint(result.playing);
    } catch (error) {
      showError(error && error.message ? error.message : "Could not read the sounds.");
    }
  }

  // Thunder has its own; any other effect an admin saves gets the sparkle.
  function effectIcon(effect) {
    return effect.kind === "thunder" || /thunder|lightning|storm/i.test(effect.name) ? "⛈️" : "✨";
  }

  // One button per light that has an effect saved. Rebuilt on each refresh;
  // a light the server cannot reach is shown but disabled, as in lights.js.
  function paintEffects(status) {
    const box = el("sfx-effects");
    if (!box) return;
    const connected = Boolean(status && status.connected);
    paintCleaning(Boolean(status && status.cleaning));
    const lights = ((status && status.lights) || []).filter((l) => l.effect);
    box.replaceChildren(
      ...lights.map((l) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "sfx-btn sfx-effect";
        const icon = document.createElement("span");
        icon.className = "sfx-icon";
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = effectIcon(l.effect);
        button.append(icon, l.effect.name);
        button.classList.toggle("is-active", Boolean(l.effectPlaying));
        button.setAttribute("aria-pressed", l.effectPlaying ? "true" : "false");
        button.title = l.effectPlaying
          ? `Stop ${l.effect.name} on ${l.label} and put the light back`
          : `Play ${l.effect.name} on ${l.label} until stopped`;
        button.disabled = !connected || l.state === "unavailable" || l.state === "unknown";
        button.addEventListener("click", () => toggleEffect(l, button));
        return button;
      })
    );
  }

  async function refreshEffects() {
    const light = lightApi();
    if (!state.open || !light) return;
    try {
      paintEffects(await light.getStatus());
    } catch {
      // The sounds still work without Home Assistant; leave the effects as drawn.
    }
  }

  async function toggleEffect(l, button) {
    const light = lightApi();
    if (!light || state.busy.has(l.entityId)) return;
    const starting = !button.classList.contains("is-active");
    state.busy.add(l.entityId);
    button.classList.toggle("is-active", starting);
    try {
      const result = starting ? await light.startEffect(l.entityId) : await light.stopEffect(l.entityId);
      if (result && result.success === false) showError(result.error || "The effect did not respond.");
      else showError("");
    } catch (error) {
      showError(error && error.message ? error.message : "The effect did not respond.");
    } finally {
      state.busy.delete(l.entityId);
      refreshEffects();
    }
  }

  // Stops all four sounds whatever the buttons show (a stop on a silent one is
  // harmless), and only the light effects actually running - stopping an
  // effect also puts its light back, which must not touch an idle light.
  async function stopAll() {
    const sfx = api();
    const light = lightApi();
    const jobs = [];
    if (sfx) for (const button of buttons()) jobs.push(sfx.stop(button.dataset.sfx));
    if (light) {
      try {
        const status = await light.getStatus();
        for (const l of (status && status.lights) || []) {
          if (l.effect && l.effectPlaying) jobs.push(light.stopEffect(l.entityId));
        }
      } catch {
        // Home Assistant unreachable: the sounds still stop below.
      }
    }
    const results = await Promise.allSettled(jobs);
    const failed = results.find(
      (r) => r.status === "rejected" || (r.value && r.value.success === false)
    );
    if (failed) {
      const reason = failed.status === "rejected" ? failed.reason : failed.value;
      showError((reason && (reason.message || reason.error)) || "Something did not stop.");
    } else {
      showError("");
    }
    refresh();
    refreshEffects();
  }

  // Cleaning: every light in the room up to 100% so the GM can reset it; a
  // second press puts each light back how it was. The server holds the on/off
  // (ipc/lightHandlers.js startRoomCleaning), so the button mirrors it.
  function paintCleaning(on) {
    const button = el("sfx-cleaning");
    if (!button) return;
    button.classList.toggle("is-active", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
    button.title = on
      ? "Put this room's lights back how they were before Cleaning"
      : "Turn every light in this room on at 100% for cleaning and resetting the room";
  }

  async function toggleCleaning() {
    const light = lightApi();
    if (!light || typeof light.startCleaning !== "function") {
      return showError("Lights are not available in this build.");
    }
    const button = el("sfx-cleaning");
    if (!button || button.disabled) return;
    const starting = !button.classList.contains("is-active");
    button.disabled = true;
    paintCleaning(starting);
    try {
      const result = starting ? await light.startCleaning() : await light.stopCleaning();
      if (result && result.success === false) showError(result.error || "The lights did not respond.");
      else showError("");
    } catch (error) {
      showError(error && error.message ? error.message : "Could not reach the lights.");
    } finally {
      button.disabled = false;
      refreshEffects();
    }
  }

  async function toggle(button) {
    const sfx = api();
    const name = button.dataset.sfx;
    if (!sfx || state.busy.has(name)) return;
    const starting = !button.classList.contains("is-active");
    state.busy.add(name);
    try {
      const result = starting ? await sfx.play(name) : await sfx.stop(name);
      if (result && result.success === false) {
        showError(result.error || "The sound did not respond.");
        refresh();
        return;
      }
      showError("");
      paint(result && result.playing);
    } catch (error) {
      showError(error && error.message ? error.message : "The sound did not respond.");
      refresh();
    } finally {
      state.busy.delete(name);
    }
  }

  // The card's two pages share its header: page 1's buttons (Leaderboard,
  // History, Clear, the hints badge) are hidden by CSS on .is-sounds-page.
  function setPage(sounds) {
    const card = el("game-history");
    const page = el("sfx-panel");
    const list = el("game-history-list");
    if (!card || !page) return;
    card.classList.toggle("is-sounds-page", sounds);
    page.hidden = !sounds;
    if (list) list.hidden = sounds;
    const title = el("game-history-title");
    if (title) title.textContent = sounds ? "Special Effects" : "Game history";
    const pager = el("game-history-pager");
    if (pager) {
      pager.innerHTML = sounds ? "&#8249;" : "&#8250;";
      const label = sounds ? "Back to Game history" : "Next page: Special Effects";
      pager.title = label;
      pager.setAttribute("aria-label", label);
    }
    state.open = sounds;
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (!sounds) return;
    if (!api()) return showError("Sounds are not available in this build.");
    showError("");
    refresh();
    refreshEffects();
    // Another GM may start a sound; keep the buttons honest while it shows.
    state.timer = setInterval(() => {
      refresh();
      refreshEffects();
    }, REFRESH_INTERVAL_MS);
  }

  const open = () => setPage(true);
  const close = () => setPage(false);

  document.addEventListener("DOMContentLoaded", () => {
    if (!el("sfx-panel")) return;
    for (const button of buttons()) button.addEventListener("click", () => toggle(button));
    const stopAllButton = el("sfx-stop-all");
    if (stopAllButton) stopAllButton.addEventListener("click", stopAll);
    const cleaningButton = el("sfx-cleaning");
    if (cleaningButton) cleaningButton.addEventListener("click", toggleCleaning);
    const pager = el("game-history-pager");
    if (pager) pager.addEventListener("click", () => setPage(!state.open));
  });

  window.soundEffectsPanel = { open, close, refresh, stopAll, toggleCleaning };
})();
