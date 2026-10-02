// The hint translation editor: every text hint of the room's clue file down the
// left, a box for its translation beside it, saved as the room's translation
// for the chosen language.
//
// Opened from the language dropdown's "+ Add" (control_section/languageBar.js).
// It writes nothing itself: Save builds the translation file and hands it to
// the same `add-language` channel an imported file goes through, so a typed
// translation gets exactly the checks, the file name and the broadcast an
// imported one does (server/room.js addLanguage).
//
// What it builds is the shape the send path reads (clues.js:sendCurrentClue):
// the original sections, each holding a COPY of every translated text clue
// with only `text` replaced. The copy matters - the send path swaps the whole
// clue object in by `uniqueID`, compared with ===, so the id has to be the
// original value, number or string, untouched.
//
// Left out on purpose:
//   - Photo hints. Nothing in them to translate, and the send path sends them
//     as authored whatever the language.
//   - Hints left blank. An untranslated hint goes out in the original
//     language, and the dropdown's "41 of 43" is what tells a GM so. Writing
//     the English text in as a "translation" would hide that gap.
//
// DRAFTS. Typing 70-odd hints is a long job, so what is typed is kept in this
// browser's localStorage - one draft per room and language - shortly after
// each keystroke, and comes back when that language is opened again. Saving
// for real deletes it. A draft is per-browser on purpose: it is one GM's
// unfinished work, not something the other consoles should see; the saved
// translation is what they share.
(function () {
  const api = window.electronAPI;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // ---- drafts (localStorage) -----------------------------------------------
  //
  // Every access is wrapped: storage can be full, disabled, or throw on the
  // accessor itself (private windows, blocked site data). A draft that cannot
  // be kept must never stop the editor working.

  const DRAFT_PREFIX = "screengod.translationDraft";
  const DRAFT_DELAY_MS = 500;

  function roomKey() {
    return new URLSearchParams(location.search).get("room") || window.currentRoomId || "default";
  }

  function draftKey(code) {
    return `${DRAFT_PREFIX}:${roomKey()}:${code}`;
  }

  function readDraft(code) {
    try {
      const raw = localStorage.getItem(draftKey(code));
      const draft = raw ? JSON.parse(raw) : null;
      return draft && typeof draft === "object" && draft.texts ? draft : null;
    } catch (error) {
      return null;
    }
  }

  function writeDraft(code, draft) {
    try {
      localStorage.setItem(draftKey(code), JSON.stringify(draft));
      return true;
    } catch (error) {
      console.warn("[translationEditor] Could not keep the draft:", error);
      return false;
    }
  }

  function deleteDraft(code) {
    try {
      localStorage.removeItem(draftKey(code));
    } catch (error) {
      // Nothing to do - a draft that cannot be removed cannot be read either.
    }
  }

  function timeLabel(ms) {
    const when = new Date(ms);
    const sameDay = when.toDateString() === new Date().toDateString();
    const time = when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return sameDay ? time : `${when.toLocaleDateString()} ${time}`;
  }

  /**
   * @param {object} options
   * @param {Array<{code: string, name: string, english: string}>} options.catalogue
   * @param {Array<{code: string, name: string}>} options.existing languages the room already has
   * @param {string|null} options.baseName what the original clues are called
   * @param {() => void} [options.onSaved]
   */
  async function open({ catalogue, existing, baseName, onSaved }) {
    if (!api || !window.clueAPI) return;

    let sections;
    try {
      sections = await window.clueAPI.readClues();
    } catch (error) {
      console.error("[translationEditor] Could not read the clues:", error);
      return;
    }
    if (!Array.isArray(sections)) sections = [];

    const existingCodes = new Set((existing || []).map((entry) => entry.code));
    const originalLabel = baseName || "Original";

    // ---- frame ------------------------------------------------------------

    const overlay = el("div", "translation-overlay");
    const panel = el("div", "translation-panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "Translate hints");

    const head = el("div", "translation-head");
    head.appendChild(el("h2", null, "Translate hints"));

    const picker = el("select", "translation-language");
    picker.setAttribute("aria-label", "Language");
    picker.appendChild(Object.assign(el("option", null, "Choose a language"), { value: "" }));

    // Languages the room already has come first, so finishing a half-done
    // translation is one pick away; everything else is a new one.
    const byEnglish = (a, b) => a.english.localeCompare(b.english);
    const label = (entry) =>
      entry.name === entry.english ? entry.english : `${entry.english} - ${entry.name}`;
    const editable = catalogue.filter((entry) => existingCodes.has(entry.code)).sort(byEnglish);
    const fresh = catalogue.filter((entry) => !existingCodes.has(entry.code)).sort(byEnglish);
    for (const [title, entries] of [
      ["Edit a translation", editable],
      ["New language", fresh],
    ]) {
      if (!entries.length) continue;
      const group = document.createElement("optgroup");
      group.label = title;
      for (const entry of entries) {
        group.appendChild(Object.assign(el("option", null, label(entry)), { value: entry.code }));
      }
      picker.appendChild(group);
    }

    const progress = el("span", "translation-progress");
    const close = el("button", "translation-close", "✕");
    close.type = "button";
    close.title = "Close without saving";
    close.setAttribute("aria-label", "Close");
    head.append(picker, progress, close);

    const body = el("div", "translation-body");
    const foot = el("div", "translation-foot");
    const message = el("div", "translation-message");
    // Shows whether the typing is safe: "Draft kept 14:32".
    const draftStatus = el("span", "translation-draft-status");
    const discard = el("button", "camera-btn is-small translation-discard", "Discard draft");
    discard.type = "button";
    discard.title = "Throw away the unsaved typing for this language";
    discard.hidden = true;
    const cancel = el("button", "camera-btn is-small", "Close");
    cancel.type = "button";
    const save = el("button", "camera-btn is-small translation-save", "Save");
    save.type = "button";
    foot.append(message, draftStatus, discard, cancel, save);

    panel.append(head, body, foot);
    overlay.appendChild(panel);

    // ---- rows -------------------------------------------------------------

    // Every text box, so loading a language and saving can walk them.
    const nameFields = []; // { section, input }
    const clueFields = []; // { clue, input }

    const columns = el("div", "translation-columns");
    columns.append(el("span", null, originalLabel), el("span", null, "Translation"));
    body.appendChild(columns);

    for (const section of sections) {
      const textClues = (section.clues || []).filter((clue) => clue && clue.type === "text");
      if (!textClues.length) continue;

      const block = el("section", "translation-section");

      const headRow = el("div", "translation-row is-section");
      headRow.appendChild(el("div", "translation-original", section.name || ""));
      const nameInput = el("input", "translation-input");
      nameInput.type = "text";
      nameInput.placeholder = "Section name (optional)";
      headRow.appendChild(nameInput);
      nameFields.push({ section, input: nameInput });
      block.appendChild(headRow);

      for (const clue of textClues) {
        const row = el("div", "translation-row");
        row.appendChild(el("div", "translation-original", clue.text || ""));
        const input = el("textarea", "translation-input");
        input.rows = 2;
        input.placeholder = "Type the translation";
        row.appendChild(input);
        clueFields.push({ clue, input });
        block.appendChild(row);
      }
      body.appendChild(block);
    }

    if (!clueFields.length) {
      body.appendChild(el("p", "translation-empty", "This room has no text hints to translate."));
    }

    // ---- state ------------------------------------------------------------

    let busy = false;
    // The language the boxes currently hold, and a pending draft write for it.
    let current = "";
    let draftTimer = null;

    function translatedCount() {
      return clueFields.filter(({ input }) => input.value.trim()).length;
    }

    function updateProgress() {
      progress.textContent = picker.value
        ? `${translatedCount()} of ${clueFields.length} translated`
        : "";
    }

    function setEnabled(on) {
      for (const { input } of [...nameFields, ...clueFields]) input.disabled = !on;
    }

    // Every box, keyed by the ids the file uses - the draft's whole state.
    function snapshot() {
      const texts = {};
      const names = {};
      for (const { clue, input } of clueFields) texts[String(clue.uniqueID)] = input.value;
      for (const { section, input } of nameFields) names[String(section.uniqueID)] = input.value;
      return { texts, names, savedAt: Date.now() };
    }

    function applyDraft(draft) {
      for (const { clue, input } of clueFields) {
        const text = draft.texts[String(clue.uniqueID)];
        if (typeof text === "string") input.value = text;
      }
      for (const { section, input } of nameFields) {
        const name = draft.names && draft.names[String(section.uniqueID)];
        if (typeof name === "string") input.value = name;
      }
    }

    function showDraftState(draft) {
      discard.hidden = !draft;
      draftStatus.textContent = draft ? `Draft kept ${timeLabel(draft.savedAt)}` : "";
    }

    // Writes the pending draft now - before switching language or closing, so
    // the last half-second of typing is never the part that goes missing.
    function flushDraft() {
      if (!draftTimer) return;
      clearTimeout(draftTimer);
      draftTimer = null;
      if (!current) return;
      const draft = snapshot();
      if (writeDraft(current, draft)) showDraftState(draft);
      else draftStatus.textContent = "Draft could not be kept in this browser";
    }

    body.addEventListener("input", () => {
      message.textContent = "";
      updateProgress();
      if (!current) return;
      clearTimeout(draftTimer);
      draftTimer = setTimeout(flushDraft, DRAFT_DELAY_MS);
      draftStatus.textContent = "Keeping draft";
    });

    // Fills the boxes for `code`: its saved translation if the room has one,
    // then any unsaved draft on top. Returns false if the GM moved on meanwhile.
    async function load(code) {
      for (const { input } of [...nameFields, ...clueFields]) input.value = "";
      message.textContent = "";
      showDraftState(null);

      if (code && existingCodes.has(code)) {
        setEnabled(false);
        message.textContent = "Loading the saved translation";
        try {
          const result = await api.getLanguage(code);
          if (picker.value !== code) return false;
          if (!result || !result.success) {
            message.textContent = (result && result.error) || "Could not load the translation.";
          } else {
            fill(result.data);
            message.textContent = "";
          }
        } catch (error) {
          console.error("[translationEditor] get-language failed:", error);
          message.textContent = "Could not reach the server.";
        }
      }

      const draft = code ? readDraft(code) : null;
      if (draft) {
        applyDraft(draft);
        showDraftState(draft);
        message.textContent = "Your unsaved draft was restored.";
      }

      current = code;
      setEnabled(Boolean(code));
      updateProgress();
      return true;
    }

    // Switching language never loses anything: the old one's draft is written
    // first, and comes back when it is picked again.
    picker.addEventListener("change", () => {
      flushDraft();
      current = "";
      load(picker.value);
    });

    discard.addEventListener("click", async () => {
      if (!current) return;
      if (!window.confirm("Throw away the unsaved typing for this language?")) return;
      clearTimeout(draftTimer);
      draftTimer = null;
      const code = current;
      deleteDraft(code);
      current = "";
      await load(code);
    });

    // Matched as strings for READING, as the coverage count does; the file
    // written back always carries the original ids (see header).
    function fill(data) {
      const texts = new Map();
      const names = new Map();
      for (const section of data || []) {
        if (!section) continue;
        if (section.uniqueID !== undefined && section.name) names.set(String(section.uniqueID), section.name);
        for (const clue of section.clues || []) {
          if (clue && clue.uniqueID !== undefined && typeof clue.text === "string") {
            texts.set(String(clue.uniqueID), clue.text);
          }
        }
      }
      for (const { clue, input } of clueFields) input.value = texts.get(String(clue.uniqueID)) || "";
      for (const { section, input } of nameFields) {
        const name = names.get(String(section.uniqueID));
        // A saved name identical to the original is "not translated" - leave
        // the box empty so the placeholder says so.
        input.value = name && name !== section.name ? name : "";
      }
    }

    function build() {
      const typed = new Map(clueFields.map(({ clue, input }) => [clue, input.value.trim()]));
      const sectionNames = new Map(nameFields.map(({ section, input }) => [section, input.value.trim()]));
      const out = [];
      for (const section of sections) {
        const clues = (section.clues || [])
          .filter((clue) => typed.get(clue))
          .map((clue) => ({ ...clue, text: typed.get(clue) }));
        if (!clues.length) continue;
        const { clues: _ignored, ...rest } = section;
        out.push({ ...rest, name: sectionNames.get(section) || section.name, clues });
      }
      return out;
    }

    // ---- open / close -----------------------------------------------------

    // The tab closing or reloading mid-sentence: write what is pending now,
    // since the half-second timer will never fire.
    window.addEventListener("pagehide", flushDraft);

    function teardown() {
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pagehide", flushDraft);
      overlay.remove();
    }

    // Closing keeps the draft, so there is nothing to confirm.
    function dismiss() {
      if (busy) return;
      flushDraft();
      teardown();
    }

    function onKey(event) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }
    }

    close.addEventListener("click", dismiss);
    cancel.addEventListener("click", dismiss);
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) dismiss();
    });
    document.addEventListener("keydown", onKey, true);

    save.addEventListener("click", async () => {
      const code = picker.value;
      if (!code) {
        message.textContent = "Choose the language first.";
        picker.focus();
        return;
      }
      if (!translatedCount()) {
        message.textContent = "Type at least one translation before saving.";
        return;
      }

      busy = true;
      save.disabled = true;
      cancel.disabled = true;
      message.textContent = "Saving";
      try {
        const content = JSON.stringify(build(), null, 2);
        // Editing a language the room has IS replacing it - the GM chose it
        // from "Edit a translation" and has the saved text in front of them.
        const result = await api.addLanguage(code, content, existingCodes.has(code));
        if (result && result.success) {
          // Saved for real, so the draft has done its job. A keystroke still
          // waiting to be written is dropped with it.
          clearTimeout(draftTimer);
          draftTimer = null;
          deleteDraft(code);
          busy = false;
          teardown();
          if (onSaved) onSaved(result);
          return;
        }
        if (result && result.adminPrompt === "cancelled") {
          message.textContent = "Saving a language needs the admin password.";
        } else if (result && result.adminPrompt === "wrong-password") {
          message.textContent = "That admin password was wrong.";
        } else {
          message.textContent = (result && result.error) || "Could not save the translation.";
        }
      } catch (error) {
        console.error("[translationEditor] add-language failed:", error);
        message.textContent = "Could not reach the server.";
      } finally {
        busy = false;
        save.disabled = false;
        cancel.disabled = false;
      }
    });

    setEnabled(false);
    updateProgress();
    document.body.appendChild(overlay);
    picker.focus();
  }

  window.translationEditor = { open };
})();
