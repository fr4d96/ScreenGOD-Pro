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
  // The Configure dropdown's value for ScreenGOD's own Thunder effect. Not a
  // name HA could ever use for one of its effects.
  const THUNDER_VALUE = "__thunder__";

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
    // Same idea for colour: an off bulb's picker shows the colour it last had.
    lastColor: {},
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
      configPlugs: document.getElementById("lights-config-plugs"),
      configSave: document.getElementById("lights-config-save"),
      configCancel: document.getElementById("lights-config-cancel"),
    };
    return state.els;
  }

  function api() {
    return window.lightAPI || null;
  }

  // The room's smart plugs (Special Effects page buttons) are chosen here too.
  function plugApi() {
    return window.plugAPI || null;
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
    // Every row shares one grid (styles/lights.css). A column no light in the
    // room uses is dropped, so a room without colour bulbs or effects has no
    // empty gap where they would go.
    e.body.classList.toggle("has-color", lights.some((l) => l.supportsColor));
    e.body.classList.toggle("has-effect", lights.some((l) => l.effect));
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
    // An open colour picker counts too: rebuilding the row would remove the
    // input the picker belongs to and close it under the GM.
    return !!document.querySelector(".lights-slider[data-dragging], .lights-color[data-picking]");
  }

  // Name | On/Off | colour | brightness | effect, in the same columns on every
  // row. The On/Off switch is the light's state, so there is no separate pill.
  // A light HA cannot reach shows its name and why, not a row of dead controls.
  function rowFor(l, connected) {
    const row = document.createElement("div");
    row.className = "lights-row";

    const name = document.createElement("span");
    name.className = "lights-row-name";
    name.textContent = l.label;
    name.title = l.entityId;
    row.appendChild(name);

    const reachable = connected && l.state !== "unavailable" && l.state !== "unknown";
    if (!reachable) {
      row.classList.add("is-disabled");
      const note = document.createElement("span");
      note.className = "lights-row-note";
      note.textContent = !connected
        ? "Home Assistant not connected"
        : l.state === "unavailable"
          ? "Unavailable"
          : "State unknown";
      row.appendChild(note);
      return row;
    }

    row.appendChild(segmentControl(l, false));
    row.appendChild(l.supportsColor ? colorControl(l, false) : spacer("lights-color"));
    row.appendChild(l.supportsBrightness ? brightnessControl(l, false) : spacer("lights-brightness"));
    row.appendChild(l.effect ? effectButton(l, false) : spacer("lights-effect"));
    return row;
  }

  // Holds a column for a control this light does not have.
  function spacer(kind) {
    const span = document.createElement("span");
    span.className = `lights-spacer ${kind}-spacer`;
    span.setAttribute("aria-hidden", "true");
    return span;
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

  function toHex(rgb) {
    return "#" + rgb.map((n) => n.toString(16).padStart(2, "0")).join("");
  }

  function fromHex(hex) {
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }

  // The browser's own colour picker. Like the slider, it sends on change (the
  // picker closing on a choice), not on every input while the GM browses.
  function colorControl(l, disabled) {
    const input = document.createElement("input");
    input.type = "color";
    input.className = "lights-color";
    input.title = "Change this light's colour";
    if (l.rgbColor) state.lastColor[l.entityId] = l.rgbColor;
    input.value = toHex(l.rgbColor || state.lastColor[l.entityId] || [255, 255, 255]);
    input.disabled = disabled;
    input.addEventListener("click", () => input.setAttribute("data-picking", "1"));
    input.addEventListener("blur", () => input.removeAttribute("data-picking"));
    input.addEventListener("change", () => {
      input.removeAttribute("data-picking");
      const rgb = fromHex(input.value);
      state.lastColor[l.entityId] = rgb;
      runCommand(l.entityId, { state: "on", rgbColor: rgb });
    });
    return input;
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

  // One tap starts the effect an admin chose for this light (e.g. Lightning
  // with the thunder sound); a second tap stops it and puts the light back.
  // The server runs the loop, so the button only mirrors what it reports.
  function effectButton(l, disabled) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lights-effect";
    paintEffectButton(button, l.effect, l.effectPlaying);
    button.disabled = disabled;
    button.addEventListener("click", () => toggleEffect(l, button));
    return button;
  }

  function paintEffectButton(button, effect, playing) {
    button.classList.toggle("is-playing", playing);
    button.textContent = playing ? `Stop ${effect.name}` : effect.name;
    const rhythm =
      effect.kind === "thunder"
        ? `${effect.sound} on the room display, the light flashing on each clap`
        : effect.pauseSeconds > 0
        ? `a strike every ${effect.pauseSeconds}s or so`
        : "without a break";
    button.title = playing
      ? effect.kind === "thunder"
        ? `Stop ${effect.name} - the light stays blue until Cleaning/Reset is switched off`
        : `Stop ${effect.name} and put the light back`
      : `Play ${effect.name}, ${rhythm}, until stopped`;
  }

  async function toggleEffect(l, button) {
    const light = api();
    if (!light || typeof light.startEffect !== "function") return;
    const starting = !button.classList.contains("is-playing");
    paintEffectButton(button, l.effect, starting);
    try {
      const result = starting ? await light.startEffect(l.entityId) : await light.stopEffect(l.entityId);
      if (result && result.success === false) {
        showError(result.error || "The effect did not respond.");
        refresh();
        return;
      }
      hideError();
      setTimeout(refresh, AFTER_COMMAND_DELAY_MS);
    } catch (error) {
      showError(error && error.message ? error.message : "The effect did not respond.");
      refresh();
    }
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
    // Configure takes the panel over: the room's lights are hidden meanwhile,
    // so the choice list gets the room it needs.
    e.overlay.classList.add("is-configuring");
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

    const plug = plugApi();
    if (!plug) return renderPlugList([], []);
    try {
      const [available, status] = await Promise.all([
        plug.listAvailable(),
        plug.getStatus().catch(() => ({ plugs: [] })),
      ]);
      renderPlugList(available || [], (status && status.plugs) || []);
    } catch (error) {
      showError(error && error.message ? error.message : "Could not load Home Assistant's plugs.");
    }
  }

  // A tick and an optional label per plug, like a light without the effect.
  function renderPlugList(available, current) {
    const e = els();
    if (!e.configPlugs) return;
    e.configPlugs.innerHTML = "";

    if (!available || available.length === 0) {
      const empty = document.createElement("p");
      empty.className = "lights-config-empty";
      empty.textContent = "Home Assistant has no smart plugs, or is not connected.";
      e.configPlugs.appendChild(empty);
      return;
    }

    // As in renderConfigList: a label equal to HA's name counts as unset.
    const currentByEntity = new Map(
      (current || []).map((p) => [p.entityId, p.label === p.name ? "" : p.label])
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
      labelInput.placeholder = "Button name (optional)";
      labelInput.title = `Name on the Special Effects button. Blank uses "${item.name}"; keep it short.`;
      labelInput.value = currentByEntity.get(item.entityId) || "";
      row.appendChild(labelInput);

      row._checkbox = checkbox;
      row._labelInput = labelInput;
      row._entityId = item.entityId;
      e.configPlugs.appendChild(row);
    }
  }

  function hideConfig() {
    const e = els();
    if (!e.config) return;
    e.config.classList.add("hidden");
    if (e.overlay) e.overlay.classList.remove("is-configuring");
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
    const effectByEntity = new Map((current || []).map((l) => [l.entityId, l.effect || null]));
    const savedByEntity = new Map((current || []).map((l) => [l.entityId, l]));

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
      labelInput.placeholder = "Name (optional)";
      labelInput.title = `Name shown in the panel. Blank uses "${item.name}".`;
      labelInput.value = currentByEntity.get(item.entityId) || "";
      row.appendChild(labelInput);

      const effects = item.effects || [];
      const saved = effectByEntity.get(item.entityId);
      const savedThunder = saved && saved.kind === "thunder";
      const effectWrap = document.createElement("span");
      effectWrap.className = "lights-config-effect";
      // The chosen effect's own settings, on a line of their own under the row.
      const extras = document.createElement("div");
      extras.className = "lights-config-effect-extras";

      const select = document.createElement("select");
      select.title = "Effect the light's button plays";
      const addOption = (value, text) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = text;
        select.appendChild(option);
      };
      addOption("", "No effect button");
      // ScreenGOD's own: the room display plays the thunder recording and the
      // light flashes on its claps. Works with any light, so always offered.
      addOption(THUNDER_VALUE, "Thunder");
      // A saved effect HA no longer lists stays selectable, so opening and
      // saving Configure while HA is offline does not silently drop it.
      const names =
        saved && !savedThunder && !effects.includes(saved.name) ? [saved.name, ...effects] : effects;
      for (const name of names) addOption(name, name);
      select.value = savedThunder ? THUNDER_VALUE : saved ? saved.name : "";

      const field = (caption, input, unit, title) => {
        const label = document.createElement("label");
        label.textContent = caption;
        label.title = title;
        label.appendChild(input);
        if (unit) label.appendChild(document.createTextNode(unit));
        extras.appendChild(label);
        return label;
      };
      const numberInput = (value, min, max, step) => {
        const input = document.createElement("input");
        input.type = "number";
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(value);
        return input;
      };

      effectWrap.appendChild(select);
      const haSaved = saved && !savedThunder ? saved : null;
      row._effectStrike = numberInput(haSaved ? haSaved.strikeSeconds : 2, 0.5, 60, 0.5);
      row._effectPause = numberInput(haSaved ? haSaved.pauseSeconds : 4, 0, 60, 0.5);
      const strikeLabel = field("strike", row._effectStrike, "s", "How long each strike plays");
      const pauseLabel = field(
        "pause",
        row._effectPause,
        "s",
        "Rest between strikes, varied a little each time. 0 runs the effect without a break."
      );

      row._effectSound = document.createElement("input");
      row._effectSound.type = "text";
      row._effectSound.className = "lights-config-sound";
      row._effectSound.value = savedThunder ? saved.sound : "Thunder.mp3";
      row._effectLead = numberInput(savedThunder ? saved.leadMs : 1500, -3000, 3000, 50);
      const soundLabel = field(
        "sound",
        row._effectSound,
        "",
        "Audio file in this room's media, played on the room display"
      );
      const leadLabel = field(
        "early",
        row._effectLead,
        "ms",
        "Flash this long before each clap is heard: the lightning, then the thunder. Raise it for a longer gap; lower it to bring them closer together."
      );

      // A light with no effect button of its own joins the room's Mine lights
      // flicker when Special effects are on. Unticked, it stays a plain bulb.
      const current = savedByEntity.get(item.entityId);
      row._flicker = document.createElement("input");
      row._flicker.type = "checkbox";
      row._flicker.checked = !current || current.flicker !== false;
      const flickerLabel = field(
        "flicker",
        row._flicker,
        "",
        "Flicker with the room's Mine lights while Special effects are on. Untick to keep this light steady."
      );

      // The light's brightness limits for its effect: the flicker moves
      // between them; Thunder rests at min and flashes at max. Blank keeps the
      // effect's own levels, shown as the placeholder.
      const limitInput = (value) => numberInput(value == null ? "" : value, 1, 100, 1);
      row._minBrightness = limitInput(current && current.minBrightnessPct);
      row._maxBrightness = limitInput(current && current.maxBrightnessPct);
      const minLabel = field("min", row._minBrightness, "%", "");
      const maxLabel = field("max", row._maxBrightness, "%", "");

      // Only the boxes that mean something for the chosen effect.
      const showFields = () => {
        const thunder = select.value === THUNDER_VALUE;
        const ha = select.value !== "" && !thunder;
        const plain = select.value === "";
        strikeLabel.hidden = !ha;
        pauseLabel.hidden = !ha;
        soundLabel.hidden = !thunder;
        leadLabel.hidden = !thunder;
        flickerLabel.hidden = !plain;
        // HA's own effects set their own brightness, so no limits for them.
        const limits = thunder || (plain && row._flicker.checked);
        minLabel.hidden = !limits;
        maxLabel.hidden = !limits;
        row._minBrightness.placeholder = thunder ? "45" : "1";
        row._maxBrightness.placeholder = "100";
        minLabel.title = thunder
          ? "Brightness the light rests at between flashes. Blank: 45%."
          : "Darkest the flicker goes. Blank: almost off.";
        maxLabel.title = thunder
          ? "Brightness of each flash. Blank: 100%."
          : "Brightest the flicker goes. Blank: 100%.";
        extras.hidden = false;
      };
      row._flicker.addEventListener("change", showFields);
      select.addEventListener("change", showFields);
      showFields();

      row.appendChild(effectWrap);
      row.appendChild(extras);
      row._effectSelect = select;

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
    // Checked here, where the light's name can go in the message; the server
    // refuses it too.
    for (const row of rows.filter((r) => r._checkbox.checked)) {
      const min = row._minBrightness.value.trim();
      const max = row._maxBrightness.value.trim();
      const bad = (v) => v !== "" && !(Number(v) >= 1 && Number(v) <= 100);
      const name = row._labelInput.value.trim() || row.querySelector(".lights-config-row-name").firstChild.textContent;
      if (bad(min) || bad(max)) {
        showError(`${name}: brightness must be between 1 and 100%.`);
        return;
      }
      if (min !== "" && max !== "" && Number(min) > Number(max)) {
        showError(`${name}: min brightness must not be above max brightness.`);
        return;
      }
    }
    const lights = rows
      .filter((row) => row._checkbox.checked)
      .map((row) => {
        const entry = {
          entityId: row._entityId,
          // Blank means "use HA's name" - the server fills it in on every read.
          label: row._labelInput.value.trim(),
        };
        if (row._effectSelect && row._effectSelect.value === THUNDER_VALUE) {
          entry.effect = {
            kind: "thunder",
            sound: row._effectSound.value.trim(),
            leadMs: Number(row._effectLead.value),
          };
        } else if (row._effectSelect && row._effectSelect.value) {
          entry.effect = {
            name: row._effectSelect.value,
            strikeSeconds: Number(row._effectStrike.value),
            pauseSeconds: Number(row._effectPause.value),
          };
        }
        if (!entry.effect && !row._flicker.checked) entry.flicker = false;
        // Kept whatever the effect, so switching the dropdown back and forth
        // does not lose them; HA effects ignore them.
        const min = row._minBrightness.value.trim();
        const max = row._maxBrightness.value.trim();
        if (min !== "") entry.minBrightnessPct = Number(min);
        if (max !== "") entry.maxBrightnessPct = Number(max);
        return entry;
      });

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
      if (!(await savePlugs())) return;
      hideConfig();
      hideError();
      refresh();
    } catch (error) {
      showError(error && error.message ? error.message : "Could not save the room's lights.");
    }
  }

  // After the lights, so the admin password prompt (if any) came up once and
  // the session it opened covers this save too. Rows only exist once the
  // plug list loaded, so a failed load never saves an empty list over it.
  async function savePlugs() {
    const e = els();
    const plug = plugApi();
    if (!plug || !e.configPlugs) return true;
    const rows = Array.from(e.configPlugs.children).filter((row) => row._checkbox);
    if (rows.length === 0) return true;
    const plugs = rows
      .filter((row) => row._checkbox.checked)
      .map((row) => ({ entityId: row._entityId, label: row._labelInput.value.trim() }));
    const result = await plug.save(plugs);
    if (result && result.needsAdmin) return false;
    if (result && result.success === false) {
      showError(result.error || "Could not save the room's plugs.");
      return false;
    }
    return true;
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
