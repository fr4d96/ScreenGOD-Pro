// The language dropdown in the console dock: which language this room's hints
// go out in.
//
// It replaces the Electron menu's "Language -> Select translation", a native
// file dialog that only existed on the venue PC. This is a <select> on the page
// every console loads, so a GM working remotely has it too - the reason the
// setting moved onto the room and onto the wire (server/languages.js).
//
// Three rules it follows:
//
//   1. IT LISTS, IT DOES NOT BROWSE. The options are the translations the room
//      actually holds, discovered by the server. A GM can no longer pick a
//      translation belonging to a different clue set, because such a file is
//      never offered.
//
//   2. IT HIDES WHEN THERE IS NOTHING TO CHOOSE. Most rooms are single-language,
//      and a dropdown with one entry is furniture. It appears when the room
//      folder has a translation in it. The "+ Add" button beside it shows
//      whenever the room has a clue file, so the FIRST translation can be added
//      from here too.
//
//      Adding is not browsing (rule 1 still holds): the GM picks a file from
//      their own machine, says which language it is, and the server saves it
//      under the name the room's discovery reads (room.addLanguage). The file
//      then appears in this list like any other.
//
//   3. IT FOLLOWS THE ROOM, NOT THIS PAGE. `language-changed` arrives on every
//      console on the room, so the second GM's dropdown moves when the first
//      GM changes it - the same reason the clock and the clue board are
//      server-owned.
//
// Coverage is shown only when a translation is INCOMPLETE ("Nederlands - 41 of
// 43"). A complete translation needs no number, and printing one for every
// entry would bury the case that matters: an untranslated clue is sent in the
// original language silently (clues.js:sendCurrentClue), so the count is the
// only warning a GM gets, and it has to read as an exception.
(function () {
  const select = document.getElementById("console-dock-language");
  const wrapper = document.getElementById("console-dock-language-wrap");
  const addButton = document.getElementById("console-dock-language-add");
  const label = wrapper && wrapper.querySelector(".console-dock-language-label");
  if (!select || !wrapper) return;

  // The languages the Add dialog offers, from the last list-languages reply.
  let catalogue = [];
  // The room's current languages and what its originals are called, for the
  // translation editor (control_section/translationEditor.js).
  let roomLanguages = [];
  let roomBaseName = null;

  const api = window.electronAPI;
  if (!api || typeof api.listLanguages !== "function") return;

  // The value of the "no translation" option. Empty string rather than null
  // because a <select> value is always a string, and "" cannot collide with a
  // language code.
  const ORIGINAL = "";

  function optionLabel(entry) {
    const incomplete = entry.total > 0 && entry.translated < entry.total;
    return incomplete ? `${entry.name} - ${entry.translated} of ${entry.total}` : entry.name;
  }

  function render({ languages, activeCode, baseName, canAdd, catalogue: offered }) {
    catalogue = Array.isArray(offered) ? offered : [];
    roomLanguages = Array.isArray(languages) ? languages : [];
    roomBaseName = baseName || null;
    const addable = Boolean(canAdd) && Boolean(addButton) && typeof api.addLanguage === "function";
    if (addButton) addButton.hidden = !addable;

    // Nothing to choose between - leave the dock to the buttons that do
    // something. The Add button, when there is one, is such a button.
    if (!Array.isArray(languages) || languages.length === 0) {
      select.hidden = true;
      if (label) label.hidden = true;
      wrapper.hidden = !addable;
      return;
    }
    select.hidden = false;
    if (label) label.hidden = false;

    select.innerHTML = "";

    const original = document.createElement("option");
    original.value = ORIGINAL;
    // "Original" unless the room has said what its clues are written in. The
    // server does not guess that, and neither does this.
    original.textContent = baseName || "Original";
    select.appendChild(original);

    for (const entry of languages) {
      const option = document.createElement("option");
      option.value = entry.code;
      option.textContent = optionLabel(entry);
      if (entry.total > 0 && entry.translated < entry.total) {
        option.title = `${entry.total - entry.translated} clue(s) have no ${
          entry.name
        } translation and will be sent in the original language.`;
      }
      select.appendChild(option);
    }

    // A configured language whose file has since been deleted would otherwise
    // select nothing and read as "Original" while the board still said
    // otherwise. Falling back to the original is honest: that IS what the
    // server will send.
    const has = languages.some((entry) => entry.code === activeCode);
    select.value = has ? activeCode : ORIGINAL;
    wrapper.hidden = false;
  }

  function refresh() {
    return api
      .listLanguages()
      .then(render)
      .catch(() => {
        // A language selector that cannot reach the server has nothing true to
        // show, so it shows nothing rather than a stale list.
        wrapper.hidden = true;
      });
  }

  select.addEventListener("change", async () => {
    const chosen = select.value || null;
    select.disabled = true;
    try {
      const result = await api.setLanguage(chosen);
      if (result && result.success === false) {
        console.error("[languageBar] Could not set the language:", result.error);
        // Snap back to what the room actually runs. Showing the GM's failed
        // choice would tell them hints are going out in a language they are not.
        await refresh();
      }
    } catch (error) {
      console.error("[languageBar] set-language failed:", error);
      await refresh();
    } finally {
      select.disabled = false;
    }
  });

  // ---- Add a language ------------------------------------------------------

  // Two-letter codes that are also everyday English words, so a file named
  // "Jackpot it final.json" does not get guessed as Italian.
  const AMBIGUOUS_CODES = new Set(["id", "is", "it", "no"]);

  // A first guess at the language from the file name - "Jackpot_ZH_final.json"
  // -> zh, "Jackpot Dutch.json" -> nl. Only a prefill: the GM confirms it.
  function guessCode(fileName) {
    const words = fileName.replace(/\.json$/i, "").split(/[^A-Za-zÀ-ɏ-]+/).filter(Boolean);
    for (const word of words) {
      const lower = word.toLowerCase();
      const match = catalogue.find(
        (entry) =>
          (entry.code === lower && !AMBIGUOUS_CODES.has(lower)) ||
          entry.english.toLowerCase() === lower ||
          entry.name.toLowerCase() === lower
      );
      if (match) return match.code;
    }
    return "";
  }

  function pickJsonFile() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,application/json";
      input.hidden = true;
      document.body.appendChild(input);
      input.addEventListener("change", () => {
        const file = input.files && input.files[0];
        input.remove();
        resolve(file || null);
      });
      // A dismissed picker never fires "change"; the element is simply left
      // unused, which is harmless.
      input.click();
    });
  }

  // Styled the same way as webShim.js's admin-password dialog, so the two read
  // as one family.
  function askLanguage(fileName, content) {
    const dlg = document.createElement("dialog");
    dlg.style.cssText =
      "border:1px solid #4a4030;background:#221f19;color:#e8e2d4;border-radius:6px;" +
      "padding:16px 18px;max-width:min(420px,92vw);font:14px Arial,Helvetica,sans-serif;";

    const title = document.createElement("div");
    title.textContent = "Add a language";
    title.style.cssText = "font-weight:bold;font-size:16px;margin-bottom:6px;";

    const body = document.createElement("div");
    body.textContent = `Which language is ${fileName} written in?`;
    body.style.cssText = "color:#b9a97e;margin-bottom:12px;line-height:1.4;word-break:break-word;";

    const picker = document.createElement("select");
    picker.style.cssText =
      "width:100%;padding:8px;border-radius:4px;border:1px solid #444;" +
      "background:#111;color:#fff;box-sizing:border-box;";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a language";
    picker.appendChild(placeholder);
    const sorted = [...catalogue].sort((a, b) => a.english.localeCompare(b.english));
    for (const entry of sorted) {
      const option = document.createElement("option");
      option.value = entry.code;
      option.textContent =
        entry.name === entry.english ? entry.english : `${entry.english} - ${entry.name}`;
      picker.appendChild(option);
    }
    picker.value = guessCode(fileName);

    const message = document.createElement("div");
    message.style.cssText = "color:#e07a5f;margin-top:10px;line-height:1.4;min-height:1em;";

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:12px;";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.style.cssText = "padding:8px 14px;border-radius:4px;background:#444;color:#fff;";

    const ok = document.createElement("button");
    ok.type = "button";
    ok.textContent = "Add";
    ok.style.cssText = "padding:8px 14px;border-radius:4px;background:#2d6a4f;color:#fff;";

    actions.append(cancel, ok);
    dlg.append(title, body, picker, message, actions);
    document.body.appendChild(dlg);

    // Set once the server has said this language already exists, so the next
    // press of the (relabelled) button replaces it.
    let overwrite = false;
    picker.addEventListener("change", () => {
      overwrite = false;
      ok.textContent = "Add";
      message.textContent = "";
    });

    const close = () => {
      dlg.close();
      dlg.remove();
    };

    ok.onclick = async () => {
      const code = picker.value;
      if (!code) {
        message.textContent = "Choose the language first.";
        return;
      }
      ok.disabled = true;
      cancel.disabled = true;
      message.textContent = "";
      try {
        const result = await api.addLanguage(code, content, overwrite);
        if (result && result.success) {
          close();
          await refresh();
          return;
        }
        if (result && result.adminPrompt === "cancelled") {
          message.textContent = "Adding a language needs the admin password.";
        } else if (result && result.adminPrompt === "wrong-password") {
          message.textContent = "That admin password was wrong.";
        } else if (result && result.exists) {
          message.textContent = `${result.error}. Press Replace to use this file instead.`;
          overwrite = true;
          ok.textContent = "Replace";
        } else {
          message.textContent = (result && result.error) || "Could not add the language.";
        }
      } catch (error) {
        console.error("[languageBar] add-language failed:", error);
        message.textContent = "Could not reach the server.";
      } finally {
        ok.disabled = false;
        cancel.disabled = false;
      }
    };
    cancel.onclick = close;
    dlg.oncancel = close; // Esc

    dlg.showModal();
    picker.focus();
  }

  async function importFile() {
    const file = await pickJsonFile();
    if (!file) return;
    let content;
    try {
      content = await file.text();
    } catch (error) {
      console.error("[languageBar] Could not read the file:", error);
      return;
    }
    askLanguage(file.name, content);
  }

  function openEditor() {
    window.translationEditor.open({
      catalogue,
      existing: roomLanguages,
      baseName: roomBaseName,
      onSaved: () => refresh(),
    });
  }

  // "+ Add" offers both ways in: a translation file someone already has, or
  // typing one hint by hint. One button rather than two keeps the dock narrow.
  function chooseHow() {
    const dlg = document.createElement("dialog");
    dlg.style.cssText =
      "border:1px solid #4a4030;background:#221f19;color:#e8e2d4;border-radius:6px;" +
      "padding:16px 18px;max-width:min(540px,94vw);font:14px Arial,Helvetica,sans-serif;";

    const title = document.createElement("div");
    title.textContent = "Add a language";
    title.style.cssText = "font-weight:bold;font-size:16px;margin-bottom:6px;";

    const body = document.createElement("div");
    body.textContent =
      "Import a translation file, or type the translation for each hint. " +
      "Typing also lets you finish or correct a language the room already has.";
    body.style.cssText = "color:#b9a97e;margin-bottom:14px;line-height:1.4;";

    const actions = document.createElement("div");
    // One row of three. Wide enough to fit them; on a phone-narrow console
    // they still wrap rather than spill out of the dialog.
    actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;";

    const button = (text, background) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = text;
      b.style.cssText = `padding:8px 14px;border-radius:4px;background:${background};color:#fff;white-space:nowrap;`;
      return b;
    };
    const cancel = button("Cancel", "#444");
    const importButton = button("Import a JSON file", "#4a4030");
    const typeButton = button("Type the translations", "#2d6a4f");
    actions.append(cancel, importButton, typeButton);
    dlg.append(title, body, actions);
    document.body.appendChild(dlg);

    const close = () => {
      dlg.close();
      dlg.remove();
    };
    cancel.onclick = close;
    dlg.oncancel = close;
    importButton.onclick = () => {
      close();
      importFile();
    };
    typeButton.onclick = () => {
      close();
      openEditor();
    };

    dlg.showModal();
    typeButton.focus();
  }

  if (addButton) {
    addButton.addEventListener("click", () => {
      // Without the editor script the only way in is a file, so skip the question.
      if (window.translationEditor) chooseHow();
      else importFile();
    });
  }

  // Another console changed it. Re-reading the whole list (rather than just
  // setting the value) also picks up a translation file that was added or
  // removed in the meantime.
  if (typeof api.onLanguageChanged === "function") {
    api.onLanguageChanged(() => refresh());
  }

  // The clue file can change under us - a different clue set has a different
  // set of translations - so the list is re-read when the board is rebuilt.
  if (window.clueAPI && typeof window.clueAPI.onCluesChanged === "function") {
    window.clueAPI.onCluesChanged(() => refresh());
  }

  document.addEventListener("DOMContentLoaded", refresh);
  if (document.readyState !== "loading") refresh();
})();
