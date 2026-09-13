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
//   2. IT HIDES WHEN THERE IS NOTHING TO CHOOSE. Most rooms are single-language
//      (jackpot has no translations at all), and a dropdown with one entry is
//      furniture. It appears when the room folder has a translation in it.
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
  if (!select || !wrapper) return;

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

  function render({ languages, activeCode, baseName }) {
    // Nothing to choose between - leave the dock to the buttons that do
    // something.
    if (!Array.isArray(languages) || languages.length === 0) {
      wrapper.hidden = true;
      return;
    }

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
