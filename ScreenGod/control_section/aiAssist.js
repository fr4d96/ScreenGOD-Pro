// The AI Assist drawer: a Game Master's chat with the room's assistant.
//
// This file only ever talks to window.agentAPI, which is wired up elsewhere
// in this same change (see the shim that defines isConfigured/ask). That
// split matters for two reasons. First, an API key has no business anywhere
// in the renderer - it never gets an opportunity to end up in this file, in
// a stack trace, or in anything the served browser page can read. Second,
// the transport underneath agentAPI can change without this drawer caring,
// the same way cameraSettings.js works unmodified over both Electron IPC and
// the WS server.
//
// Like consoleDock.js, this module takes the defensive stance of doing
// nothing at all rather than half-working: no room in the URL, no markup on
// the page, or no agentAPI at all, and it quietly steps aside.
(function () {
  const roomId = new URLSearchParams(location.search).get("room");
  // A browser tab with no room in its URL has nothing for the assistant to
  // be an assistant ABOUT - there is no game state, no clue sheet, nothing
  // scoped to ask about. Rather than build a drawer that opens onto an error,
  // this simply never wires itself up.
  if (!roomId) return;

  const state = {
    open: false,
    configured: false,
    busy: false,
    // Kept only for this page's lifetime, on purpose - see the module
    // comment in aiAssistPresets.js's sibling discussion in the plan: a
    // fresh reload should not resurrect a stale conversation someone else
    // had with the assistant about a game that has since moved on.
    history: [],
  };

  let els = null;

  function presetsForRoom() {
    const table = window.aiAssistPresets || {};
    return table[roomId] || table.default || [];
  }

  // ---------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------

  function makeRow(kind) {
    const row = document.createElement("div");
    row.className = "ai-assist-row is-" + kind;
    const bubble = document.createElement("div");
    bubble.className = "ai-assist-bubble";
    row.appendChild(bubble);
    return { row, bubble };
  }

  // Every string that reaches this function may have come from the player-
  // facing assistant itself, which makes it untrusted input exactly like a
  // clue someone typed. textContent is the only thing used to place it in
  // the DOM - never innerHTML - so nothing it contains can ever be parsed
  // as markup.
  function appendMessage(kind, text) {
    const { row, bubble } = makeRow(kind);
    bubble.textContent = text;
    els.messages.appendChild(row);
    els.messages.scrollTop = els.messages.scrollHeight;
    return row;
  }

  function appendError(text, question) {
    const { row, bubble } = makeRow("error");
    bubble.textContent = text;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "ai-assist-retry";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => {
      row.remove();
      sendQuestion(question);
    });
    bubble.appendChild(retry);
    els.messages.appendChild(row);
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function appendThinkingRow() {
    const { row, bubble } = makeRow("status");
    const spinner = document.createElement("span");
    spinner.className = "ai-assist-spinner";
    const label = document.createElement("span");
    label.textContent = "Thinking…";
    bubble.appendChild(spinner);
    bubble.appendChild(label);
    els.messages.appendChild(row);
    els.messages.scrollTop = els.messages.scrollHeight;
    return row;
  }

  function renderPresets() {
    els.presets.innerHTML = "";
    const presets = presetsForRoom();
    if (presets.length === 0) {
      els.presets.classList.add("hidden");
      return;
    }
    els.presets.classList.remove("hidden");
    presets.forEach((question) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "ai-assist-preset";
      chip.textContent = question;
      chip.addEventListener("click", () => sendQuestion(question));
      els.presets.appendChild(chip);
    });
  }

  function setBusy(busy) {
    state.busy = busy;
    els.input.disabled = busy;
    els.send.disabled = busy;
    Array.prototype.forEach.call(els.presets.querySelectorAll(".ai-assist-preset"), (chip) => {
      chip.disabled = busy;
    });
  }

  // ---------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------

  async function sendQuestion(question) {
    const text = (question || "").trim();
    if (!text || state.busy) return;

    appendMessage("user", text);
    state.history.push({ role: "user", text });
    setBusy(true);
    const thinkingRow = appendThinkingRow();

    let result;
    try {
      result = await window.agentAPI.ask(roomId, text);
    } catch (error) {
      // The contract says ask() never rejects for expected failures, but a
      // shim that throws anyway should still land as a retryable row rather
      // than break the drawer.
      console.error("[aiAssist] ask() threw unexpectedly:", error);
      result = { ok: false, error: "Something went wrong asking the assistant." };
    }

    thinkingRow.remove();
    setBusy(false);

    if (result && result.ok) {
      appendMessage("agent", result.reply);
      state.history.push({ role: "agent", text: result.reply });
    } else {
      const message = (result && result.error) || "The assistant could not answer that.";
      appendError(message, text);
    }
  }

  // ---------------------------------------------------------------------
  // Open / close
  // ---------------------------------------------------------------------

  function open() {
    if (!state.configured) return;
    state.open = true;
    els.overlay.classList.remove("hidden");
    // One frame between removing `hidden` and adding `is-open`, so the panel
    // actually starts from translateX(100%) and the browser has something to
    // transition FROM rather than jumping straight to its resting position.
    requestAnimationFrame(() => els.overlay.classList.add("is-open"));
    els.input.focus();
  }

  function close() {
    state.open = false;
    els.overlay.classList.remove("is-open");
    // Give the slide-out transition a chance to run before the panel leaves
    // the layout entirely; prefers-reduced-motion users just get an early
    // `hidden` with no visible animation to have skipped anyway.
    window.setTimeout(() => {
      if (!state.open) els.overlay.classList.add("hidden");
    }, 220);
  }

  // ---------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------

  function buildDrawer() {
    const overlay = document.createElement("div");
    overlay.className = "ai-assist-overlay hidden";
    overlay.id = "ai-assist-drawer";

    const panel = document.createElement("div");
    panel.className = "ai-assist-panel";

    const head = document.createElement("div");
    head.className = "ai-assist-head";
    const title = document.createElement("h2");
    title.textContent = "AI Assist";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "ai-assist-close";
    closeBtn.id = "ai-assist-close";
    closeBtn.title = "Close";
    closeBtn.innerHTML = "&#10005;";
    closeBtn.addEventListener("click", close);
    head.appendChild(title);
    head.appendChild(closeBtn);

    const presets = document.createElement("div");
    presets.className = "ai-assist-presets";
    presets.id = "ai-assist-presets";

    const messages = document.createElement("div");
    messages.className = "ai-assist-messages";
    messages.id = "ai-assist-messages";

    const inputRow = document.createElement("div");
    inputRow.className = "ai-assist-input-row";
    const input = document.createElement("textarea");
    input.className = "ai-assist-input";
    input.id = "ai-assist-input";
    input.rows = 1;
    input.placeholder = "Ask a question";
    const send = document.createElement("button");
    send.type = "button";
    send.className = "ai-assist-send";
    send.id = "ai-assist-send";
    send.textContent = "Send";
    inputRow.appendChild(input);
    inputRow.appendChild(send);

    panel.appendChild(head);
    panel.appendChild(presets);
    panel.appendChild(messages);
    panel.appendChild(inputRow);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    return { overlay, panel, closeBtn, presets, messages, input, send };
  }

  function submitInput() {
    const text = els.input.value;
    els.input.value = "";
    sendQuestion(text);
  }

  function wireInput() {
    els.send.addEventListener("click", submitInput);

    // Enter sends; Shift+Enter inserts a newline, the same convention every
    // chat surface a Game Master has already used elsewhere trains them to
    // expect.
    els.input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        submitInput();
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && state.open) close();
    });
  }

  async function init() {
    const button = document.getElementById("ai-assist-open");
    // The button ships in index.html unconditionally; if it is ever pared
    // back, do nothing rather than throwing during page setup, the same
    // stance consoleDock.js takes about its own markup.
    if (!button) return;

    if (!window.agentAPI || typeof window.agentAPI.isConfigured !== "function") {
      button.disabled = true;
      button.title = "API key not configured";
      return;
    }

    let status;
    try {
      status = await window.agentAPI.isConfigured();
    } catch (error) {
      console.error("[aiAssist] isConfigured() threw unexpectedly:", error);
      status = { configured: false };
    }

    if (!status || !status.configured) {
      button.disabled = true;
      button.title = "API key not configured";
      return;
    }

    state.configured = true;
    els = buildDrawer();
    renderPresets();
    wireInput();

    button.addEventListener("click", () => {
      if (state.open) {
        close();
      } else {
        open();
      }
    });

    // Read-only introspection, in the same spirit as consoleDock.js's
    // window.consoleDockHidden: lets a smoke test assert the drawer's state
    // without reaching into its classes.
    window.aiAssistOpen = () => state.open;
  }

  init();
})();
