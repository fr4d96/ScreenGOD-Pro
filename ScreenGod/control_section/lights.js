// The GM lights panel: switch and dim this room's Home Assistant bulbs, and
// choose which HA lights belong to the room.
//
// TRANSPORT
//   Everything goes through window.lightAPI, installed by the backend piece
//   of this feature (Electron preload or the served-page shim). This file
//   does not create it and must degrade cleanly when it is missing.
//
// UNLIKE RELAYS
//   Home Assistant reports the real bulb state, so this panel polls while
//   open (relay.js does not - a relay board never reports anything, so its
//   refresh only re-reads ScreenGod's own memory).

(function () {
  "use strict";

  const REFRESH_INTERVAL_MS = 4000;
  // Long enough for a real bulb to report back through HA before the first
  // repaint; 300ms painted the OLD state and left the poll to catch up.
  const AFTER_COMMAND_DELAY_MS = 800;

  const state = {
    els: null,
    open: false,
    timer: null,
    error: null,
    configOpen: false,
    // Last known non-null brightness per entity, so a bulb that is currently
    // off but has a remembered level shows that level on its slider instead
    // of snapping to some arbitrary default.
    lastBrightness: {},
  };

  function els() {
    if (state.els) return state.els;
    state.els = {
      overlay: document.getElementById("lights-panel"),
      close: document.getElementById("lights-close"),
      refreshButton: document.getElementById("lights-refresh"),
      configureButton: document.getElementById("lights-configure"),
      body: document.getElementById("lights-body"),
      empty: document.getElementById("lights-empty"),
      error: document.getElementById("lights-error"),
      config: document.getElementById("lights-config"),
      configList: document.getElementById("lights-config-list"),
      configSave: document.getElementById("lights-config-save"),
      configCancel: document.getElementById("lights-config-cancel"),
    };
    return state.els;
  }

  function api() {
    return window.lightAPI || null;
  }

  // ---- open / close --------------------------------------------------------

  function open() {
    const e = els();
    if (!e.overlay) return;
    e.overlay.classList.remove("hidden");
    state.open = true;
    hideConfig();

    if (!api()) {
      showError("Lights are not available in this build.");
      return;
    }

    refresh();
    if (!state.timer) state.timer = setInterval(refresh, REFRESH_INTERVAL_MS);
  }

  function close() {
    const e = els();
    if (!e.overlay) return;
    e.overlay.classList.add("hidden");
    state.open = false;
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  // ---- rendering ------------------------------------------------------------

  async function refresh() {
    if (!state.open) return;
    const light = api();
    if (!light) return showError("Lights are not available in this build.");

    try {
      const status = await light.getStatus();
      render(status || { connected: false, lights: [] });
    } catch (error) {
      showError(error && error.message ? error.message : "Could not read light status.");
    }
  }

  function render(status) {
    const e = els();
    if (!e.body) return;

    if (!status.connected) showError("Home Assistant is not connected.");
    else hideError();

    const lights = status.lights || [];
    for (const l of lights) {
      if (l.brightnessPct != null) state.lastBrightness[l.entityId] = l.brightnessPct;
    }

    if (lights.length === 0 && status.connected) {
      e.body.innerHTML = "";
      e.empty.classList.remove("hidden");
      return;
    }
    e.empty.classList.add("hidden");

    // Rebuilding rows while a slider is mid-drag would yank the thumb out from
    // under the GM's finger. Skip the whole repaint until they let go.
    if (isSliderBusy()) return;

    // Rows are rebuilt wholesale; hand focus back to the slider that had it so
    // arrow-key dimming is not interrupted by the 4-second poll.
    const active = document.activeElement;
    const focusedId =
      active && active.classList && active.classList.contains("lights-slider")
        ? active.dataset.entityId
        : null;
    e.body.innerHTML = "";
    for (const l of lights) e.body.appendChild(rowFor(l, status.connected));
    if (focusedId) {
      const again = e.body.querySelector(`.lights-slider[data-entity-id="${CSS.escape(focusedId)}"]`);
      if (again) again.focus({ preventScroll: true });
    }
  }

  function isSliderBusy() {
    // Only an ACTIVE drag blocks a repaint. A slider keeps keyboard focus after
    // it is released, and treating focus as "busy" froze the row - the state
    // pill never caught up with the command the slider had just sent.
    return !!document.querySelector(".lights-slider[data-dragging]");
  }

  function rowFor(l, connected) {
    const row = document.createElement("div");
    row.className = "lights-row";
    const disabled = !connected || l.state === "unavailable" || l.state === "unknown";
    if (disabled) row.classList.add("is-disabled");

    const label = document.createElement("div");
    label.className = "lights-row-label";
    const name = document.createElement("span");
    name.className = "lights-row-name";
    const nameBold = document.createElement("strong");
    nameBold.textContent = l.label;
    name.appendChild(nameBold);
    const meta = document.createElement("span");
    meta.className = "lights-row-meta";
    meta.textContent = l.entityId;
    label.appendChild(name);
    label.appendChild(meta);
    row.appendChild(label);

    row.appendChild(segmentControl(l, disabled));

    if (l.supportsBrightness) row.appendChild(brightnessControl(l, disabled));

    row.appendChild(statePill(l));

    return row;
  }

  function segmentControl(l, disabled) {
    const wrap = document.createElement("div");
    wrap.className = "lights-segments";

    const onButton = document.createElement("button");
    onButton.type = "button";
    onButton.className = "lights-segment";
    onButton.textContent = "On";
    if (l.state === "on") onButton.classList.add("is-active");
    onButton.disabled = disabled;
    onButton.addEventListener("click", () => commandPower(l, onButton, offButton, "on"));

    const offButton = document.createElement("button");
    offButton.type = "button";
    offButton.className = "lights-segment";
    offButton.textContent = "Off";
    if (l.state === "off") offButton.classList.add("is-active");
    offButton.disabled = disabled;
    offButton.addEventListener("click", () => commandPower(l, onButton, offButton, "off"));

    wrap.appendChild(onButton);
    wrap.appendChild(offButton);
    return wrap;
  }

  function brightnessControl(l, disabled) {
    const wrap = document.createElement("div");
    wrap.className = "lights-brightness";

    const initial =
      l.brightnessPct != null
        ? l.brightnessPct
        : l.state === "on"
        ? 100
        : state.lastBrightness[l.entityId] || 100;

    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "1";
    slider.max = "100";
    slider.value = String(initial);
    slider.className = "lights-slider";
    slider.dataset.entityId = l.entityId;
    slider.disabled = disabled;

    const readout = document.createElement("span");
    readout.className = "lights-brightness-value";
    readout.textContent = `${initial}%`;

    slider.addEventListener("input", () => {
      readout.textContent = `${slider.value}%`;
    });
    slider.addEventListener("pointerdown", () => {
      slider.setAttribute("data-dragging", "1");
    });
    for (const done of ["pointerup", "pointercancel"]) {
      slider.addEventListener(done, () => slider.removeAttribute("data-dragging"));
    }
    // change, not input - a slider firing on every pixel of drag would flood
    // Home Assistant with a command per tick.
    slider.addEventListener("change", () => {
      const value = Number(slider.value);
      state.lastBrightness[l.entityId] = value;
      // Moving the slider on an off bulb turns it on - that is what a GM
      // expects to happen when they drag the brightness up.
      runCommand(l.entityId, { state: "on", brightnessPct: value });
    });

    wrap.appendChild(slider);
    wrap.appendChild(readout);
    return wrap;
  }

  function statePill(l) {
    const pill = document.createElement("span");
    pill.className = "lights-state";
    const labels = { on: "On", off: "Off", unavailable: "Unavailable", unknown: "Unknown" };
    const cls = { on: "is-on", off: "is-off", unavailable: "is-unavailable", unknown: "is-unknown" };
    const key = labels[l.state] ? l.state : "unknown";
    pill.textContent = labels[key];
    pill.classList.add(cls[key]);
    return pill;
  }

  function commandPower(l, onButton, offButton, wanted) {
    // Optimistic - flip the segment immediately, then reconcile with
    // whatever refresh() reads back.
    onButton.classList.toggle("is-active", wanted === "on");
    offButton.classList.toggle("is-active", wanted === "off");
    runCommand(l.entityId, { state: wanted });
  }

  async function runCommand(entityId, options) {
    const light = api();
    if (!light) return;
    try {
      const result = await light.set(entityId, options);
      if (result && result.success === false) {
        showError(result.error || "The light command failed.");
        refresh();
        return;
      }
      hideError();
      setTimeout(refresh, AFTER_COMMAND_DELAY_MS);
    } catch (error) {
      showError(error && error.message ? error.message : "The light command failed.");
      refresh();
    }
  }

  // ---- configure ------------------------------------------------------------

  function toggleConfig() {
    if (state.configOpen) hideConfig();
    else showConfig();
  }

  async function showConfig() {
    const e = els();
    if (!e.config) return;
    e.config.classList.remove("hidden");
    state.configOpen = true;

    const light = api();
    if (!light) {
      renderConfigList([], []);
      return;
    }

    try {
      const [available, status] = await Promise.all([
        light.listAvailable(),
        light.getStatus().catch(() => ({ lights: [] })),
      ]);
      renderConfigList(available || [], (status && status.lights) || []);
    } catch (error) {
      showError(error && error.message ? error.message : "Could not load Home Assistant's lights.");
    }
  }

  function hideConfig() {
    const e = els();
    if (!e.config) return;
    e.config.classList.add("hidden");
    state.configOpen = false;
  }

  function renderConfigList(available, current) {
    const e = els();
    if (!e.configList) return;
    e.configList.innerHTML = "";

    if (!available || available.length === 0) {
      const empty = document.createElement("p");
      empty.className = "lights-config-empty";
      empty.textContent = "Home Assistant has no lights, or is not connected.";
      e.configList.appendChild(empty);
      return;
    }

    // getStatus() already substitutes HA's name for a blank label, so a label
    // that merely equals the name is treated as unset here. Otherwise a blank
    // would be saved back as today's HA name and stop following HA renames.
    const currentByEntity = new Map(
      (current || []).map((l) => [l.entityId, l.label === l.name ? "" : l.label])
    );

    for (const item of available) {
      const row = document.createElement("div");
      row.className = "lights-config-row";
      row.dataset.entityId = item.entityId;

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = currentByEntity.has(item.entityId);
      row.appendChild(checkbox);

      const nameWrap = document.createElement("span");
      nameWrap.className = "lights-config-row-name";
      nameWrap.textContent = item.name;
      const idLine = document.createElement("span");
      idLine.className = "lights-config-row-id";
      idLine.textContent = item.entityId;
      nameWrap.appendChild(idLine);
      row.appendChild(nameWrap);

      const labelInput = document.createElement("input");
      labelInput.type = "text";
      labelInput.placeholder = item.name;
      labelInput.value = currentByEntity.get(item.entityId) || "";
      row.appendChild(labelInput);

      row._checkbox = checkbox;
      row._labelInput = labelInput;
      row._entityId = item.entityId;
      e.configList.appendChild(row);
    }
  }

  async function saveConfig() {
    const e = els();
    if (!e.configList) return;
    const light = api();
    if (!light) return;

    const rows = Array.from(e.configList.children).filter((row) => row._checkbox);
    const lights = rows
      .filter((row) => row._checkbox.checked)
      .map((row) => ({
        entityId: row._entityId,
        // Blank means "use HA's name" - the server fills it in on every read.
        label: row._labelInput.value.trim(),
      }));

    try {
      const result = await light.save(lights);
      // Choosing bulbs is admin-only. webShim turns a needsAdmin reply into
      // the password prompt and retries; the reply only reaches here if the
      // operator cancelled, and that is not an error to shout about.
      if (result && result.needsAdmin) return;
      if (result && result.success === false) {
        showError(result.error || "Could not save the room's lights.");
        return;
      }
      hideConfig();
      hideError();
      refresh();
    } catch (error) {
      showError(error && error.message ? error.message : "Could not save the room's lights.");
    }
  }

  // ---- errors -----------------------------------------------------------------

  function showError(message) {
    state.error = message;
    paintError();
  }

  function hideError() {
    state.error = null;
    paintError();
  }

  function paintError() {
    const e = els();
    if (!e.error) return;
    e.error.textContent = state.error || "";
    e.error.classList.toggle("hidden", !state.error);
  }

  // ---- wiring -------------------------------------------------------------------

  document.addEventListener("DOMContentLoaded", () => {
    const e = els();
    if (!e.overlay) return;

    if (e.close) e.close.addEventListener("click", close);
    if (e.refreshButton) e.refreshButton.addEventListener("click", refresh);
    if (e.configureButton) e.configureButton.addEventListener("click", toggleConfig);
    if (e.configSave) e.configSave.addEventListener("click", saveConfig);
    if (e.configCancel) e.configCancel.addEventListener("click", hideConfig);

    e.overlay.addEventListener("click", (event) => {
      if (event.target === e.overlay) close();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open) close();
    });

    const openButton = document.getElementById("lights-open");
    if (openButton) openButton.addEventListener("click", open);
  });

  window.lightsPanel = { open, close, refresh };
})();
