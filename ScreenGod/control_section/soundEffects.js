// The GM Special Effects page: four looping sound effects played on the room
// display, on the second page of the Game history card (the › button in its
// header). A press starts a sound (stopping any other that is playing), a
// second press stops it. The page also carries the room's light effects (e.g.
// Thunder) - the same start/stop as the Lights panel's effect button
// (control_section/lights.js), through window.lightAPI - and Cleaning/Reset.
// Mine lights has no button: it runs by itself whenever the room's bulbs are
// switched on (ipc/lightHandlers.js). The room's smart plugs sit here too, one
// on/off button each (lit = on), through window.plugAPI. The server keeps the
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
          ? l.effect.kind === "thunder"
            ? `Stop ${l.effect.name} on ${l.label} - it stays blue until Cleaning/Reset is switched off`
            : `Stop ${l.effect.name} on ${l.label} and put the light back`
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

  // ---- smart plugs ------------------------------------------------------
  //
  // One button per plug the room's plugs.json names (ipc/plugHandlers.js).
  // Lit while the plug is on; a press switches it the other way. Off is what
  // sets the plug's mechanism off, so Stop all and Cleaning/Reset leave the
  // plugs alone - a plug only ever changes on its own button.

  function plugApi() {
    const plug = window.plugAPI;
    return plug && typeof plug.set === "function" ? plug : null;
  }

  function paintPlugs(status) {
    const box = el("sfx-plugs");
    if (!box) return;
    const connected = Boolean(status && status.connected);
    const plugs = (status && status.plugs) || [];
    box.replaceChildren(
      ...plugs.map((p) => {
        const on = p.state === "on";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "sfx-btn sfx-plug";
        const icon = document.createElement("span");
        icon.className = "sfx-icon";
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = "🔌";
        button.append(icon, p.label);
        button.classList.toggle("is-active", on);
        button.setAttribute("aria-pressed", on ? "true" : "false");
        button.dataset.state = p.state;
        button.title =
          p.state === "on"
            ? `${p.label} is on. Press to turn it off`
            : p.state === "off"
              ? `${p.label} is off. Press to turn it on`
              : `${p.label}: Home Assistant cannot reach it`;
        button.disabled = !connected || (p.state !== "on" && p.state !== "off") || state.busy.has(p.entityId);
        button.addEventListener("click", () => togglePlug(p, button));
        return button;
      })
    );
  }

  async function refreshPlugs() {
    const plug = plugApi();
    if (!state.open || !plug) return;
    try {
      paintPlugs(await plug.getStatus());
    } catch {
      // Leave the plugs as drawn; the next poll tries again.
    }
  }

  async function togglePlug(p, button) {
    const plug = plugApi();
    if (!plug || state.busy.has(p.entityId)) return;
    const wanted = button.dataset.state === "on" ? "off" : "on";
    state.busy.add(p.entityId);
    button.disabled = true;
    try {
      const result = await plug.set(p.entityId, wanted);
      if (result && result.success === false) showError(result.error || "The plug did not respond.");
      else showError("");
    } catch (error) {
      showError(error && error.message ? error.message : "The plug did not respond.");
    } finally {
      state.busy.delete(p.entityId);
      // HA takes a moment to report the plug's new state back.
      setTimeout(refreshPlugs, 800);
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
        if (status && status.mine && typeof light.stopMine === "function") jobs.push(light.stopMine());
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

  // Cleaning/Reset, held on the server (ipc/lightHandlers.js) so the button
  // only mirrors what it reports. On: every sound and light effect stops and
  // every light goes to white at 100%. Off: Mine lights starts again on the
  // bulbs; the other effects stay off.
  function paintCleaning(on) {
    const button = el("sfx-cleaning");
    if (!button) return;
    button.classList.toggle("is-active", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
    button.title = on
      ? "Finish the reset: Mine lights starts again, every other effect stays off"
      : "Stop every effect and turn every light in this room to white at 100% for cleaning and resetting the room";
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
      // Cleaning is off, but a bulb off at the wall kept Mine lights from starting.
      else showError((result && result.warning) || "");
    } catch (error) {
      showError(error && error.message ? error.message : "Could not reach the lights.");
    } finally {
      button.disabled = false;
      refresh(); // the sounds Cleaning/Reset stopped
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

  // The gear beside Stop all: the page's settings (the Thunder light delay)
  // in a popup. Opening it re-reads the saved value, so Cancel - or an edit
  // left unsaved last time - never leaves a number on screen that is not the
  // room's.
  function settingsMessage(text) {
    const node = el("sfx-settings-message");
    if (!node) return;
    node.textContent = text || "";
    node.classList.toggle("hidden", !text);
  }

  async function setSettingsOpen(on) {
    const overlay = el("sfx-settings");
    const gear = el("sfx-settings-btn");
    if (!overlay) return;
    overlay.hidden = !on;
    if (gear) gear.setAttribute("aria-expanded", on ? "true" : "false");
    settingsMessage("");
    if (!on) {
      if (gear && state.open) gear.focus();
      return;
    }
    const input = el("thunder-delay");
    const media = window.mediaAPI;
    if (input && media && typeof media.getMediaConfig === "function") {
      try {
        const config = await media.getMediaConfig();
        input.value = (config && config.thunder_delay_ms) || 0;
      } catch {
        // Keep what the field shows; Save still works.
      }
    }
    if (input) {
      input.focus();
      input.select();
    }
  }

  // Saves the delay on its own - save-volumes leaves the volume levels alone
  // when they are not sent - and closes. runThunder reads it at the next clap;
  // other consoles hear thunder-delay-changed.
  function saveSettings() {
    const input = el("thunder-delay");
    const media = window.mediaAPI;
    if (!input || !media || typeof media.saveVolumes !== "function") {
      return settingsMessage("Settings cannot be saved in this build.");
    }
    const ms = Math.round(Math.min(10000, Math.max(-3000, Number(input.value) || 0)));
    input.value = ms;
    try {
      media.saveVolumes({ thunder_delay_ms: ms });
      setSettingsOpen(false);
    } catch (error) {
      settingsMessage(error && error.message ? error.message : "Could not save the settings.");
    }
  }

  // The card's two pages share its header: page 1's buttons (Leaderboard,
  // History, Clear, the hints badge) are hidden by CSS on .is-sounds-page.
  // While the Special Effects page shows, the state is re-read on a timer, so
  // another GM's sound shows here too.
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
    refreshPlugs();
    state.timer = setInterval(() => {
      refresh();
      refreshEffects();
      refreshPlugs();
    }, REFRESH_INTERVAL_MS);
  }

  const open = () => setPage(true);
  const close = () => setPage(false);

  // The room's Special effects switch (Rooms page, Room setup; off unless
  // turned on). While it is off the Game history card's › button and the
  // header Lights button are hidden, and the card stays on Game history; the
  // server also refuses every start. Hidden until the
  // server says on, so a room that is off never flashes the buttons. Live: the
  // server pushes "special-effects-changed" when the switch is changed.
  function applySpecialEffects(enabled) {
    for (const id of ["game-history-pager", "lights-open"]) {
      const button = el(id);
      if (button) button.style.display = enabled ? "" : "none";
    }
    if (enabled) return;
    const settings = el("sfx-settings");
    if (settings && !settings.hidden) setSettingsOpen(false);
    if (state.open) setPage(false);
    const lights = el("lights-panel");
    const lightsClose = el("lights-close");
    if (lights && !lights.classList.contains("hidden") && lightsClose) lightsClose.click();
  }

  async function loadSpecialEffects() {
    const sfx = api();
    if (!sfx || typeof sfx.isEnabled !== "function") return;
    try {
      const result = await sfx.isEnabled();
      applySpecialEffects(Boolean(result && result.success !== false && result.enabled === true));
    } catch {
      // Unknown: stay hidden.
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    applySpecialEffects(false);
    loadSpecialEffects();
    if (window.electronAPI && typeof window.electronAPI.onFromMain === "function") {
      window.electronAPI.onFromMain("special-effects-changed", (enabled) => applySpecialEffects(enabled === true));
    }
    if (!el("sfx-panel")) return;
    for (const button of buttons()) button.addEventListener("click", () => toggle(button));
    const stopAllButton = el("sfx-stop-all");
    if (stopAllButton) stopAllButton.addEventListener("click", stopAll);
    const cleaningButton = el("sfx-cleaning");
    if (cleaningButton) cleaningButton.addEventListener("click", toggleCleaning);
    const pager = el("game-history-pager");
    if (pager) pager.addEventListener("click", () => setPage(!state.open));
    const gear = el("sfx-settings-btn");
    if (gear) gear.addEventListener("click", () => setSettingsOpen(true));
    const save = el("sfx-settings-save");
    if (save) save.addEventListener("click", saveSettings);
    for (const id of ["sfx-settings-close", "sfx-settings-cancel"]) {
      const button = el(id);
      if (button) button.addEventListener("click", () => setSettingsOpen(false));
    }
    // Enter in the field saves, as in a form.
    const delay = el("thunder-delay");
    if (delay) {
      delay.addEventListener("keydown", (event) => {
        if (event.key === "Enter") saveSettings();
      });
    }
    // Escape, or a press on the dimmed backdrop, closes it without saving.
    const settings = el("sfx-settings");
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && settings && !settings.hidden) setSettingsOpen(false);
    });
    if (settings) {
      settings.addEventListener("click", (event) => {
        if (event.target === settings) setSettingsOpen(false);
      });
    }
  });

  window.soundEffectsPanel = { open, close, refresh, stopAll, toggleCleaning };
})();
