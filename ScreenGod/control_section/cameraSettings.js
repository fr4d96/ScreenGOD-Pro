// Phase C6 (CAMERA_PLAN.md): the camera settings screen.
//
// "Game Masters should not edit JSON or YAML." This is the list of cameras
// (Name / Address / Status), the Add Camera action and the edit form, so a
// camera can be added, edited, disabled and deleted from inside ScreenGod with
// no restart.
//
// TRANSPORT
//   Everything here goes through window.cameraAPI, which is identical whether
//   preload.js (Electron) or webShim.js (served browser page) installed it, so
//   this screen is NOT Electron-only. It is a modal inside index.html rather
//   than a second BrowserWindow (the shape the Home Assistant linker uses)
//   precisely so the served page gets the same screen from the same code.
//
//   It is reachable two ways: the Cameras menu in Electron (which sends
//   "open-camera-settings" to the renderer) and the "Cameras..." button in the
//   camera panel's control strip, which is the only route a browser tab has.
//
// CREDENTIALS - the rule this file has to keep
//   A plaintext password may travel renderer -> main (that is what saving a
//   camera is). NOTHING comes back: window.cameraAPI has no accessor that
//   returns a password, a ciphertext or a credentialed RTSP URL, and this file
//   never asks for one. A camera that already has a saved password shows the
//   fixed mask below - eight bullets that are a UI token and nothing else.
//   The mask is never sent anywhere. Leaving the field untouched omits the
//   `password` key entirely from the saved record, which is how
//   CameraConfigStore.updateCamera() is told to keep the stored ciphertext.
//
//   Test Connection runs in the main process (ipc/cameraHandlers.js speaks
//   RTSP to the camera itself) and answers with one of a fixed set of safe
//   strings. The URL never comes back here, so there is nothing to leak.

(function () {
  "use strict";

  // What a saved-but-unknown password looks like in the form. Never sent.
  const PASSWORD_MASK = "••••••••";
  // A Foscam answers its web API (and so its direct controls) on 88 unless it
  // has been changed - the same default camera/foscamPtz.js falls back to.
  const DIRECT_CONTROLS_DEFAULT_PORT = 88;

  // Same cadence the camera wall polls at.
  const STATUS_POLL_INTERVAL_MS = 4000;

  // getCameraStatus() can never say whether a Home Assistant camera is really
  // reachable - cameraService.js reports "connecting" for every one of them
  // unconditionally, because that question is only settled by actually
  // resolving its stream (control_section/cameras.js does this with
  // getStreamInfo() before it ever builds a player). Re-resolving on every
  // STATUS_POLL_INTERVAL_MS tick would mean hammering Home Assistant with a
  // fresh request every 4s for as long as this screen is open, so a resolved
  // camera - reachable or not - is only rechecked this often instead.
  const HA_STATUS_RECHECK_MS = 15000;

  // The Rotation select is built here rather than in index.html so the field
  // exists wherever this module runs. It goes just above "Enabled", outside the
  // MediaMTX-only rows, because rotation applies to every camera source.
  function ensureRotationField() {
    let select = document.getElementById("camera-field-rotation");
    if (select) return select;
    const enabled = document.getElementById("camera-field-enabled");
    const anchor = enabled && enabled.closest(".camera-settings-checkbox");
    const label = document.createElement("label");
    label.setAttribute("for", "camera-field-rotation");
    label.textContent = "Rotation";
    select = document.createElement("select");
    select.id = "camera-field-rotation";
    [0, 90, 180, 270].forEach((deg) => {
      const option = document.createElement("option");
      option.value = String(deg);
      option.textContent = `${deg}\u00b0`;
      select.appendChild(option);
    });
    const hint = document.createElement("p");
    hint.className = "camera-settings-hint";
    hint.textContent = "Turns the picture on the room card. Use it for a camera mounted sideways or upside down.";
    if (anchor && anchor.previousElementSibling && anchor.parentNode) {
      const parent = anchor.parentNode;
      const enabledLabel = anchor.previousElementSibling;
      parent.insertBefore(label, enabledLabel);
      parent.insertBefore(select, enabledLabel);
      parent.insertBefore(hint, enabledLabel);
    }
    return select;
  }

  const DEFAULTS = {
    rtspPort: 88,
    subStreamPath: "videoSub",
    mainStreamPath: "videoMain",
    transport: "tcp",
    rotation: 0,
  };

  // The five states ipc/cameraHandlers.js may report, plus the CSS class each
  // one borrows from styles/cameras.css so the wall and this list agree.
  const STATE_VIEW = {
    online: { label: "Live", cls: "state-live" },
    connecting: { label: "Connecting", cls: "state-connecting" },
    offline: { label: "Offline", cls: "state-offline" },
    error: { label: "Error", cls: "state-error" },
    disabled: { label: "Disabled", cls: "state-disabled" },
  };

  const state = {
    els: null,
    open: false,
    view: "list", // "list" | "form"
    cameras: [], // credential-free records from cameraAPI.getCameras()
    status: new Map(), // id -> { state, lastError }
    // Home Assistant cameras only: id -> { state, lastError, checkedAt }. Kept
    // separately from `status` (which is rebuilt from scratch every poll) so a
    // resolution survives until HA_STATUS_RECHECK_MS says it is time to ask
    // again - see resolveHomeAssistantStatus.
    haStatus: new Map(),
    haChecking: new Set(), // ids with a getStreamInfo() still in flight
    editing: null, // the camera being edited, or null when adding
    passwordTouched: false,
    pendingDeleteId: null,
    pollTimer: null,
    busy: false,
    // Home Assistant entity picker. Reset on every openForm() so each form
    // session gets its own lookup instead of reusing a stale/failed one from
    // whatever camera was open before it. null means "not loaded" (either
    // never attempted, or the attempt failed); an array means a successful
    // listHaCameras() result, even if it is empty.
    haEntitiesLoaded: false,
    haEntities: null,
  };

  // -------------------------------------------------------------------------
  // Small helpers
  // -------------------------------------------------------------------------

  function show(element, visible) {
    element.classList.toggle("hidden", !visible);
  }

  function setMessage(text, kind) {
    const el = state.els.message;
    el.textContent = text || "";
    el.classList.toggle("is-error", kind === "error");
    el.classList.toggle("is-success", kind === "success");
  }

  // Disables every action while a save/test/delete is in flight, so a second
  // click cannot start a second MediaMTX reload on top of the first.
  function setBusy(busy) {
    state.busy = busy;
    const els = state.els;
    [els.add, els.test, els.save, els.cancel, els.deleteBtn].forEach((button) => {
      if (button) button.disabled = busy;
    });
    els.rows.querySelectorAll("button").forEach((button) => {
      button.disabled = busy;
    });
  }

  function addressOf(camera) {
    if (!camera) return "";
    // A Home Assistant camera has no host:port of its own - ScreenGod never
    // dials it. Showing the entity id instead keeps the column answering the
    // question it is really asking ("which camera is this row?") rather than
    // sitting blank and looking like a half-configured MediaMTX camera.
    if (camera.source === "homeassistant") return camera.haEntityId || "Home Assistant";
    if (!camera.host) return "";
    return camera.rtspPort ? `${camera.host}:${camera.rtspPort}` : camera.host;
  }

  // -------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------

  async function loadCameras() {
    try {
      const [cameras, status] = await Promise.all([
        window.cameraAPI.getCameras(),
        window.cameraAPI.getCameraStatus(),
      ]);
      state.cameras = Array.isArray(cameras) ? cameras : [];
      state.status = new Map();
      ((status && status.cameras) || []).forEach((entry) => {
        state.status.set(entry.id, { state: entry.state, lastError: entry.lastError });
      });
      resolveHomeAssistantStatus();
      return status;
    } catch (error) {
      // error.message here is the transport's own message; a camera credential
      // cannot be in it, because nothing in the camera API ever returns one.
      console.error("[cameraSettings] Could not read cameras:", error);
      setMessage("Could not read the camera configuration.", "error");
      return null;
    }
  }

  // getCameraStatus() (above) reports every Home Assistant camera as
  // "connecting", unconditionally - see cameraService.js's _cameraState,
  // which can only say that for a camera whose real state is settled by a
  // WebRTC/HLS negotiation it does not perform. That left this screen stuck
  // on "Connecting" forever, including for a camera that will never connect
  // (Home Assistant unreachable, wrong entity, bad token).
  //
  // getStreamInfo() is how control_section/cameras.js already answers that
  // same question before it builds a player: it resolves the camera through
  // Home Assistant and, when that fails, comes back with a safe `state:
  // "offline"` and a redacted `lastError` instead of throwing (see
  // ipc/cameraHandlers.js). Reusing it here - rather than polling Home
  // Assistant on every STATUS_POLL_INTERVAL_MS tick, which getStreamInfo() was
  // never built for - turns a genuine failure into a real state instead of a
  // permanent "Connecting".
  //
  // Not awaited by loadCameras: an unreachable Home Assistant takes its full
  // request timeout (10s) to fail, and the list must not sit blank for that.
  // Rows show "Connecting" until their check lands, then redraw.
  function resolveHomeAssistantStatus() {
    const now = Date.now();
    const due = state.cameras.filter((camera) => {
      if (camera.source !== "homeassistant" || !camera.enabled) return false;
      if (state.haChecking.has(camera.id)) return false;
      const cached = state.haStatus.get(camera.id);
      return !cached || now - cached.checkedAt >= HA_STATUS_RECHECK_MS;
    });

    due.forEach(async (camera) => {
      state.haChecking.add(camera.id);
      let info = null;
      try {
        info = await window.cameraAPI.getStreamInfo(camera.id);
      } catch (error) {
        console.error(`[cameraSettings] Could not resolve "${camera.id}" via Home Assistant:`, error);
      }
      state.haChecking.delete(camera.id);
      const resolved = {
        // A resolved stream (info.state absent) means Home Assistant
        // answered and does not report the entity as unavailable - the
        // best "live" signal available without negotiating a stream.
        state: (info && info.state) || (info ? "online" : "offline"),
        lastError: (info && info.lastError) || (info ? null : "Could not reach Home Assistant."),
        checkedAt: Date.now(),
      };
      state.haStatus.set(camera.id, resolved);
      state.status.set(camera.id, { state: resolved.state, lastError: resolved.lastError });
      if (state.open && state.view === "list" && !state.pendingDeleteId) renderList();
    });

    applyHomeAssistantStatus();
  }

  function applyHomeAssistantStatus() {
    state.cameras.forEach((camera) => {
      if (camera.source !== "homeassistant") return;
      const resolved = state.haStatus.get(camera.id);
      if (resolved) state.status.set(camera.id, { state: resolved.state, lastError: resolved.lastError });
    });
  }

  // -------------------------------------------------------------------------
  // List
  // -------------------------------------------------------------------------

  function renderList() {
    const els = state.els;
    els.rows.innerHTML = "";

    show(els.empty, state.cameras.length === 0);
    show(els.table, state.cameras.length > 0);

    state.cameras.forEach((camera) => {
      const row = document.createElement("tr");
      row.dataset.cameraId = camera.id;

      const name = document.createElement("td");
      name.className = "camera-settings-name";
      name.textContent = camera.name || camera.id;
      row.appendChild(name);

      const address = document.createElement("td");
      address.className = "camera-settings-address";
      address.textContent = addressOf(camera);
      row.appendChild(address);

      const status = document.createElement("td");
      const reported = state.status.get(camera.id);
      const key = !camera.enabled ? "disabled" : (reported && reported.state) || "connecting";
      const view = STATE_VIEW[key] || STATE_VIEW.connecting;
      const badge = document.createElement("span");
      badge.className = `camera-state ${view.cls}`;
      badge.textContent = view.label;
      badge.title = (reported && reported.lastError) || "";
      status.appendChild(badge);
      row.appendChild(status);

      const actions = document.createElement("td");
      actions.appendChild(
        state.pendingDeleteId === camera.id ? deleteConfirmFor(camera) : rowActionsFor(camera)
      );
      row.appendChild(actions);

      els.rows.appendChild(row);
    });
  }

  function rowActionsFor(camera) {
    const wrap = document.createElement("div");
    wrap.className = "camera-settings-row-actions";

    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "camera-btn is-small";
    edit.textContent = "Edit";
    edit.addEventListener("click", () => openForm(camera));
    wrap.appendChild(edit);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "camera-btn is-small is-danger";
    remove.textContent = "Delete";
    remove.addEventListener("click", () => {
      state.pendingDeleteId = camera.id;
      setMessage("");
      renderList();
    });
    wrap.appendChild(remove);

    return wrap;
  }

  // Deleting a camera cannot be undone, so it is confirmed - in the row itself
  // rather than in a second dialog, which keeps the thing being deleted on
  // screen next to the confirmation.
  function deleteConfirmFor(camera) {
    const wrap = document.createElement("div");
    wrap.className = "camera-settings-row-actions";

    const question = document.createElement("span");
    question.textContent = "Delete?";
    wrap.appendChild(question);

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "camera-btn is-small";
    cancel.textContent = "No";
    cancel.addEventListener("click", () => {
      state.pendingDeleteId = null;
      renderList();
    });
    wrap.appendChild(cancel);

    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "camera-btn is-small is-danger";
    confirm.textContent = "Yes";
    confirm.addEventListener("click", () => deleteCamera(camera));
    wrap.appendChild(confirm);

    return wrap;
  }

  async function deleteCamera(camera) {
    setBusy(true);
    setMessage("Deleting...");
    let result;
    try {
      result = await window.cameraAPI.deleteCamera(camera.id);
    } catch (error) {
      console.error("[cameraSettings] Delete failed:", error);
      setBusy(false);
      setMessage("The camera could not be deleted.", "error");
      return;
    }

    state.pendingDeleteId = null;
    setBusy(false);

    if (!result || !result.ok) {
      setMessage(errorsOf(result, "The camera could not be deleted."), "error");
      await refresh();
      return;
    }

    await refresh();
    setMessage(`Deleted "${camera.name || camera.id}". ${reloadNote(result)}`, "success");
  }

  // -------------------------------------------------------------------------
  // Form
  // -------------------------------------------------------------------------

  function openForm(camera) {
    const els = state.els;
    state.editing = camera || null;
    state.passwordTouched = false;
    state.pendingDeleteId = null;
    // A fresh form session gets its own Home Assistant lookup - see
    // loadHaEntities, which fetches at most once per open.
    state.haEntitiesLoaded = false;
    state.haEntities = null;

    const record = camera || {};
    const source = record.source === "homeassistant" ? "homeassistant" : "mediamtx";
    els.name.value = record.name || "";
    els.source.value = source;
    els.host.value = record.host || "";
    els.rtspPort.value = record.rtspPort == null ? DEFAULTS.rtspPort : record.rtspPort;
    els.httpPort.value = record.httpPort == null ? "" : record.httpPort;
    els.username.value = record.username || "";
    // An existing password is shown as the mask and nothing else - the real one
    // is encrypted in the store and no API can read it back.
    els.password.value = camera && camera.hasPassword ? PASSWORD_MASK : "";
    els.subStreamPath.value = record.subStreamPath || DEFAULTS.subStreamPath;
    els.mainStreamPath.value = record.mainStreamPath == null ? (camera ? "" : DEFAULTS.mainStreamPath) : record.mainStreamPath;
    els.transport.value = record.transport || DEFAULTS.transport;
    els.rotation.value = String([0, 90, 180, 270].includes(Number(record.rotation)) ? Number(record.rotation) : DEFAULTS.rotation);
    els.enabled.checked = camera ? !!record.enabled : true;

    show(els.passwordHint, !!(camera && camera.hasPassword));
    clearFieldErrors();
    applySourceVisibility();
    if (source === "homeassistant") {
      // Lazy: fetched only because this camera actually needs the entity
      // list, so a venue with no Home Assistant integration never pays for a
      // failed call just by opening the form.
      loadHaEntities(record.haEntityId || null);
    } else {
      els.haEntity.innerHTML = "";
      els.haHint.textContent = "";
    }

    els.title.textContent = camera ? `Edit ${record.name || record.id}` : "Add Camera";
    show(els.deleteBtn, !!camera);
    setView("form");
    setMessage("");
    els.name.focus();
  }

  // Home Assistant needs none of the RTSP fields - it fetches the picture
  // itself - so those rows are hidden for it. The address, HTTP port and login
  // rows stay, under a "Direct controls (optional)" heading: for a Home
  // Assistant camera they are the camera's own login for the controls Home
  // Assistant does not offer (presets, cruise, mirror/flip, night vision).
  //
  // Test Connection stays too. For a Home Assistant camera it tests that
  // login rather than a stream (ipc/cameraHandlers.js, testDirectControls).
  function applySourceVisibility() {
    const els = state.els;
    const isHa = els.source.value === "homeassistant";
    show(els.haRow, isHa);
    show(els.directHead, isHa);
    show(els.rtspRow, !isHa);
    show(els.streamRows, !isHa);
    els.httpPort.placeholder = isHa ? String(DIRECT_CONTROLS_DEFAULT_PORT) : "";
    els.httpHint.textContent = isHa
      ? `The port the camera's own web page answers on. Leave empty for ${DIRECT_CONTROLS_DEFAULT_PORT}.`
      : "Optional. Only needed for pan/tilt when the camera answers its web API on a different port from RTSP.";
  }

  // Fetches the Home Assistant camera list at most once per form session
  // (see state.haEntitiesLoaded). Never throws: a broken or absent Home
  // Assistant connection is shown in the hint and leaves the form usable.
  async function loadHaEntities(selectedEntityId) {
    const els = state.els;
    if (state.haEntitiesLoaded) {
      applyHaEntityOptions(selectedEntityId);
      return;
    }
    state.haEntitiesLoaded = true;
    els.haEntity.innerHTML = "";
    els.haHint.textContent = "Loading Home Assistant cameras...";

    let result;
    try {
      result = await window.cameraAPI.listHaCameras();
    } catch (error) {
      console.error("[cameraSettings] Could not list Home Assistant cameras:", error);
      result = null;
    }

    if (!result || !result.ok) {
      state.haEntities = null;
      els.haEntity.innerHTML = "";
      els.haHint.textContent = (result && result.error) || "Could not reach Home Assistant.";
      return;
    }

    state.haEntities = Array.isArray(result.cameras) ? result.cameras : [];
    applyHaEntityOptions(selectedEntityId);
  }

  // Rebuilds the <option> list from the last successful listHaCameras()
  // result. A saved entity Home Assistant no longer reports is kept selected
  // rather than dropped - silently losing the reference would break a working
  // camera the next time this form is saved.
  function applyHaEntityOptions(selectedEntityId) {
    const els = state.els;
    const entities = state.haEntities || [];
    els.haEntity.innerHTML = "";

    entities.forEach((entity) => {
      const option = document.createElement("option");
      option.value = entity.entityId;
      // WebRTC is the low-latency path; HLS is seconds behind, so an operator
      // choosing a camera needs to see the difference up front.
      option.textContent = entity.supportsWebRtc === false ? `${entity.name} (no WebRTC)` : entity.name;
      els.haEntity.appendChild(option);
    });

    const known = entities.some((entity) => entity.entityId === selectedEntityId);
    if (selectedEntityId && !known) {
      const option = document.createElement("option");
      option.value = selectedEntityId;
      option.textContent = selectedEntityId;
      els.haEntity.appendChild(option);
    }
    if (selectedEntityId) els.haEntity.value = selectedEntityId;

    if (selectedEntityId && !known) {
      els.haHint.textContent = "This camera's saved entity is no longer reported by Home Assistant.";
    } else if (entities.length === 0) {
      els.haHint.textContent = "Home Assistant reported no cameras.";
    } else {
      els.haHint.textContent = "";
    }
  }

  function setView(view) {
    const els = state.els;
    state.view = view;
    show(els.listView, view === "list");
    show(els.formView, view === "form");
    show(els.listActions, view === "list");
    show(els.formActions, view === "form");
    if (view === "list") els.title.textContent = "Cameras";
  }

  function clearFieldErrors() {
    state.els.formView
      .querySelectorAll("input, select")
      .forEach((field) => field.classList.remove("error"));
  }

  // Reads the form into the record shape cameraConfigStore.validateCamera()
  // expects. `password` is present ONLY when the operator actually typed a new
  // one: omitting the key is what tells the store to keep the stored
  // ciphertext (see CameraConfigStore.updateCamera).
  function readForm() {
    const els = state.els;
    const source = els.source.value === "homeassistant" ? "homeassistant" : "mediamtx";
    const record = {
      name: els.name.value.trim(),
      source,
      enabled: els.enabled.checked,
      // Up here, not with the MediaMTX fields: rotation applies to every
      // source, and the Home Assistant branch below returns early.
      rotation: Number(els.rotation.value) || 0,
    };
    if (state.editing) record.id = state.editing.id;

    if (source === "homeassistant") {
      // Home Assistant holds this camera's stream; ScreenGod only needs to
      // know which entity to ask for. The RTSP-only fields are left off the
      // record entirely rather than sent as empty strings - an empty string
      // would fail validation as a malformed value instead of being treated
      // as absent.
      record.haEntityId = els.haEntity.value;
      // Direct controls. `host` is always sent, even empty: an empty address is
      // how an operator removes direct controls (the store then drops the
      // password too - see CameraConfigStore.updateCamera).
      record.host = els.host.value.trim();
      if (record.host) {
        record.httpPort = els.httpPort.value.trim();
        record.username = els.username.value.trim();
        const typedHa = els.password.value;
        if (typedHa && typedHa !== PASSWORD_MASK) record.password = typedHa;
      }
      return record;
    }

    record.host = els.host.value.trim();
    record.rtspPort = els.rtspPort.value.trim();
    record.httpPort = els.httpPort.value.trim();
    record.username = els.username.value.trim();
    record.subStreamPath = els.subStreamPath.value.trim();
    record.mainStreamPath = els.mainStreamPath.value.trim();
    record.transport = els.transport.value;

    // The mask is a UI token, never a password: it is the one string that can
    // never be sent. An empty field on an edit means "unchanged" too, so the
    // key is omitted and the stored ciphertext survives.
    const typed = els.password.value;
    if (typed && typed !== PASSWORD_MASK) record.password = typed;

    return record;
  }

  // Cheap client-side pass so an obvious mistake does not need a round trip.
  // The store validates everything again in the main process regardless - this
  // is feedback, not the gate.
  function validateForm(record, { requirePassword }) {
    const els = state.els;
    clearFieldErrors();
    const problems = [];

    if (!record.name) {
      problems.push("Camera name is required.");
      els.name.classList.add("error");
    }

    if (record.source === "homeassistant") {
      // None of the RTSP checks below apply. Direct controls are optional, but
      // once an address is given the login has to be complete, or the
      // controls would only ever fail.
      if (!record.haEntityId) {
        problems.push("Choose a Home Assistant camera.");
        els.haEntity.classList.add("error");
      }
      if (record.host) {
        if (record.httpPort) {
          const httpPort = Number.parseInt(record.httpPort, 10);
          if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
            problems.push("HTTP port must be a whole number between 1 and 65535.");
            els.httpPort.classList.add("error");
          }
        }
        if (!record.username) {
          problems.push("Enter the camera's username for direct controls.");
          els.username.classList.add("error");
        }
        const hasStored = !!(state.editing && state.editing.hasPassword && state.editing.host);
        if (!record.password && !hasStored) {
          problems.push("Enter the camera's password for direct controls.");
          els.password.classList.add("error");
        }
      }
      return problems;
    }

    if (!record.host) {
      problems.push("Camera IP address or hostname is required.");
      els.host.classList.add("error");
    }
    const port = Number.parseInt(record.rtspPort, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      problems.push("RTSP port must be a whole number between 1 and 65535.");
      els.rtspPort.classList.add("error");
    }
    if (record.httpPort) {
      const httpPort = Number.parseInt(record.httpPort, 10);
      if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) {
        problems.push("HTTP port must be a whole number between 1 and 65535.");
        els.httpPort.classList.add("error");
      }
    }
    if (!record.username) {
      problems.push("Camera username is required.");
      els.username.classList.add("error");
    }
    if (!record.subStreamPath) {
      problems.push("Substream path is required (for example videoSub).");
      els.subStreamPath.classList.add("error");
    }
    if (requirePassword && !record.password) {
      problems.push("A password is required when adding a camera.");
      els.password.classList.add("error");
    }

    return problems;
  }

  function errorsOf(result, fallback) {
    if (result && Array.isArray(result.errors) && result.errors.length) return result.errors.join(" ");
    return fallback;
  }

  // Says whether MediaMTX actually took the change, without claiming more than
  // the service reported. Phase C3 verifies the reload against the Control API,
  // so this is a real answer, not an assumption.
  function reloadNote(result) {
    const reload = result && result.reload;
    if (!reload) return "";
    if (reload.ok && reload.hotReloaded) return "Cameras reloaded - no restart needed.";
    if (reload.ok) return "Saved. MediaMTX will use it when it next starts.";
    // Saving again rewrites the config file, which is what makes MediaMTX
    // notice - see the Phase C6 note about two saves landing inside one of its
    // reload windows. The change IS in the store either way; only MediaMTX is
    // behind, so telling the operator what to do beats a bare error.
    return `Saved, but MediaMTX did not reload: ${reload.error || "unknown reason"}. Save again to re-apply it.`;
  }

  // The save flow CAMERA_PLAN.md specifies:
  //   validate -> encrypt credentials -> save camera config -> regenerate
  //   MediaMTX config -> MediaMTX hot reload -> refresh status
  // Only the first step happens here; the rest is one main-process call
  // (cameraService.saveCamera), which is what keeps the plaintext password out
  // of every stage after encryption.
  async function save() {
    const record = readForm();
    const problems = validateForm(record, { requirePassword: !state.editing });
    if (problems.length) {
      setMessage(problems.join(" "), "error");
      return;
    }

    setBusy(true);
    setMessage("Saving...");

    let result;
    try {
      result = await window.cameraAPI.saveCamera(record);
    } catch (error) {
      console.error("[cameraSettings] Save failed:", error);
      setBusy(false);
      setMessage("The camera could not be saved.", "error");
      return;
    }

    setBusy(false);

    if (!result || !result.ok) {
      setMessage(errorsOf(result, "The camera could not be saved."), "error");
      return;
    }

    const wasEditing = !!state.editing;
    state.editing = null;
    setView("list");
    await refresh();
    setMessage(
      `${wasEditing ? "Saved" : "Added"} "${(result.camera && result.camera.name) || record.name}". ${reloadNote(result)}`,
      "success"
    );
  }

  // Test Connection. The whole exchange happens in the main process - this only
  // sends the form's values and shows the fixed, credential-free string that
  // comes back.
  async function test() {
    const record = readForm();
    if (record.source === "homeassistant" && !record.host) {
      setMessage("Enter the camera's address under Direct controls to test it.", "error");
      state.els.host.classList.add("error");
      return;
    }
    // The password is the one field the test can do without: an existing camera
    // falls back to the stored one in main.
    const problems = validateForm(record, { requirePassword: !state.editing });
    if (problems.length) {
      setMessage(problems.join(" "), "error");
      return;
    }

    setBusy(true);
    setMessage("Testing connection...");

    let result;
    try {
      result = await window.cameraAPI.testCamera(record);
    } catch (error) {
      console.error("[cameraSettings] Test failed:", error);
      setBusy(false);
      setMessage("The connection test could not be run.", "error");
      return;
    }

    setBusy(false);
    const message = (result && result.message) || "Connection failed";
    setMessage(message, result && result.ok ? "success" : "error");
  }

  // -------------------------------------------------------------------------
  // Open / close / refresh
  // -------------------------------------------------------------------------

  async function refresh() {
    await loadCameras();
    if (state.view === "list") renderList();
  }

  function startPolling() {
    if (state.pollTimer !== null) return;
    state.pollTimer = window.setInterval(() => {
      // Never repaint under a confirmation or an in-flight operation.
      if (!state.open || state.view !== "list" || state.busy || state.pendingDeleteId) return;
      loadCameras().then(() => {
        if (state.open && state.view === "list" && !state.pendingDeleteId) renderList();
      });
    }, STATUS_POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (state.pollTimer === null) return;
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  async function open() {
    if (!state.els) return;
    if (!window.cameraAPI) {
      console.warn("[cameraSettings] window.cameraAPI is not available.");
      return;
    }
    state.open = true;
    state.pendingDeleteId = null;
    state.editing = null;
    show(state.els.overlay, true);
    setView("list");
    setMessage("");
    await refresh();
    startPolling();
  }

  function close() {
    state.open = false;
    stopPolling();
    state.pendingDeleteId = null;
    state.editing = null;
    // The password field must not survive the screen being closed.
    if (state.els) {
      state.els.password.value = "";
      show(state.els.overlay, false);
    }
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  function init() {
    const overlay = document.getElementById("camera-settings");
    if (!overlay) return; // page without the settings screen

    state.els = {
      overlay,
      panel: overlay.querySelector(".camera-settings-panel"),
      title: document.getElementById("camera-settings-title"),
      closeBtn: document.getElementById("camera-settings-close"),
      listView: document.getElementById("camera-settings-list-view"),
      formView: document.getElementById("camera-settings-form-view"),
      table: document.getElementById("camera-settings-table"),
      rows: document.getElementById("camera-settings-rows"),
      empty: document.getElementById("camera-settings-empty"),
      message: document.getElementById("camera-settings-message"),
      listActions: document.getElementById("camera-settings-list-actions"),
      formActions: document.getElementById("camera-settings-form-actions"),
      add: document.getElementById("camera-settings-add"),
      test: document.getElementById("camera-settings-test"),
      save: document.getElementById("camera-settings-save"),
      cancel: document.getElementById("camera-settings-cancel"),
      deleteBtn: document.getElementById("camera-settings-delete"),
      name: document.getElementById("camera-field-name"),
      source: document.getElementById("camera-field-source"),
      haRow: document.getElementById("camera-field-ha-row"),
      haEntity: document.getElementById("camera-field-ha-entity"),
      haHint: document.getElementById("camera-field-ha-hint"),
      directHead: document.getElementById("camera-field-direct-head"),
      rtspRow: document.getElementById("camera-field-rtsp-row"),
      streamRows: document.getElementById("camera-field-stream-rows"),
      httpHint: document.getElementById("camera-field-http-hint"),
      host: document.getElementById("camera-field-host"),
      rtspPort: document.getElementById("camera-field-rtsp-port"),
      httpPort: document.getElementById("camera-field-http-port"),
      username: document.getElementById("camera-field-username"),
      password: document.getElementById("camera-field-password"),
      passwordHint: document.getElementById("camera-field-password-hint"),
      subStreamPath: document.getElementById("camera-field-sub"),
      mainStreamPath: document.getElementById("camera-field-main"),
      transport: document.getElementById("camera-field-transport"),
      rotation: ensureRotationField(),
      enabled: document.getElementById("camera-field-enabled"),
      openBtn: document.getElementById("camera-settings-open"),
    };

    const els = state.els;

    if (els.openBtn) els.openBtn.addEventListener("click", open);
    els.closeBtn.addEventListener("click", close);
    els.add.addEventListener("click", () => openForm(null));
    els.cancel.addEventListener("click", () => {
      state.editing = null;
      setView("list");
      setMessage("");
      renderList();
    });
    els.save.addEventListener("click", save);
    els.test.addEventListener("click", test);
    els.source.addEventListener("change", () => {
      applySourceVisibility();
      if (els.source.value === "homeassistant") loadHaEntities(els.haEntity.value || null);
    });
    els.deleteBtn.addEventListener("click", () => {
      if (!state.editing) return;
      const camera = state.editing;
      state.editing = null;
      state.pendingDeleteId = camera.id;
      setView("list");
      renderList();
    });

    // First keystroke in a masked password field clears the mask, so the
    // operator never has to delete eight bullets before typing.
    els.password.addEventListener("focus", () => {
      if (els.password.value === PASSWORD_MASK) els.password.value = "";
    });
    els.password.addEventListener("input", () => {
      state.passwordTouched = true;
    });
    // Blurring an untouched field puts the mask back, so an existing password
    // still reads as "there is one" rather than "there is none".
    els.password.addEventListener("blur", () => {
      if (!state.passwordTouched && state.editing && state.editing.hasPassword && !els.password.value) {
        els.password.value = PASSWORD_MASK;
      }
    });

    // Enter saves from any single-line field; Escape backs out one level.
    els.formView.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.target.tagName === "INPUT") {
        event.preventDefault();
        if (!state.busy) save();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !state.open) return;
      if (state.view === "form") {
        state.editing = null;
        setView("list");
        setMessage("");
        renderList();
      } else {
        close();
      }
    });
    // Clicking the backdrop closes the list, but never the form - a half-typed
    // camera should not disappear because of a stray click.
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay && state.view === "list") close();
    });

    // The Electron menu's Cameras -> Camera Settings item. onFromMain is the
    // generic renderer listener both preload.js and webShim.js already expose,
    // so this needed no new API surface.
    if (window.electronAPI && typeof window.electronAPI.onFromMain === "function") {
      window.electronAPI.onFromMain("open-camera-settings", () => open());
    }

    window.addEventListener("pagehide", stopPolling);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
