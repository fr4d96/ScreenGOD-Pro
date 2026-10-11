// Motion on the guest screen: a clue arrives with an entrance, a glow round
// the edge of the screen and a chime, and the clock starts to pulse as the
// room's time runs out.
//
// All of it is decoration. The page paints clues and the clock without it, so
// secondWindow.js calls in here through a guard and nothing here may throw on
// a missing element.
//
// Only transform and opacity are animated: the room PCs are modest, and those
// two run on the GPU without laying the page out again.
const displayEffects = (() => {
  // A preview is a mirror on the operator's screen - see secondWindow.js. It
  // gets the motion but never the chime.
  const IS_PREVIEW = new URLSearchParams(location.search).get("preview") === "1";

  // The clock starts its heartbeat at 10 minutes and turns amber with it; at
  // 5 minutes the server's own isRed takes over the colour.
  const HEARTBEAT_FROM_SECONDS = 10 * 60;
  const RED_FROM_SECONDS = 5 * 60;
  const FINAL_MINUTE_SECONDS = 60;

  // Restart a CSS animation, even one already running. Removing and adding
  // the class in the same frame does nothing, so a style flush goes between.
  function replay(el, cls) {
    if (!el) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
  }

  // ---- the chime ----------------------------------------------------------
  //
  // Made with Web Audio rather than shipped as a file, so every room has it
  // with nothing to install. A room PC's kiosk allows audio without a click
  // (kiosk/main.js), so the context starts running; resume() covers a
  // browser that starts it suspended.
  let audioContext = null;

  function chime(volume) {
    if (IS_PREVIEW || !(volume > 0)) return;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    audioContext ||= new AudioContextClass();
    if (audioContext.state === "suspended") audioContext.resume().catch(() => {});

    const start = audioContext.currentTime + 0.02;
    const out = audioContext.createGain();
    out.gain.value = 0.35 * volume;
    out.connect(audioContext.destination);

    // Two bell notes, B5 then E6, each with a quiet overtone for the shimmer.
    for (const [frequency, delay] of [[987.77, 0], [1318.51, 0.13]]) {
      for (const [multiple, level] of [[1, 1], [2.01, 0.25]]) {
        const at = start + delay;
        const osc = audioContext.createOscillator();
        const envelope = audioContext.createGain();
        osc.type = "sine";
        osc.frequency.value = frequency * multiple;
        envelope.gain.setValueAtTime(0.0001, at);
        envelope.gain.exponentialRampToValueAtTime(level, at + 0.01);
        envelope.gain.exponentialRampToValueAtTime(0.0001, at + 1.6);
        osc.connect(envelope).connect(out);
        osc.start(at);
        osc.stop(at + 1.7);
      }
    }
  }

  // ---- clues --------------------------------------------------------------
  //
  // The server sends display-clue far more often than a clue actually
  // changes: every clue-state from any console, and the current clue again
  // whenever this page connects. Only a clue the players have not just been
  // looking at gets the entrance, so a reconnect or a console click does not
  // ring the room.
  let lastClueKey = null;
  let primed = false;

  function clue(clueObject, volume) {
    const firstPaint = !primed;
    primed = true;

    if (!clueObject) {
      lastClueKey = null;
      return;
    }

    const key = `${clueObject.type}:${clueObject.type === "image" ? clueObject.fullPath : clueObject.text}`;
    if (key === lastClueKey) return;
    lastClueKey = key;

    // The clue already on screen when this page loaded: paint it still.
    if (firstPaint) return;

    if (clueObject.type === "text") {
      replay(document.getElementById("text-clue"), "clue-in");
    } else if (clueObject.type === "image") {
      replay(document.getElementById("image-clue"), "clue-in");
    } else {
      return;
    }
    replay(document.getElementById("clue-flash"), "flash");
    chime(volume);
  }

  // ---- the clock ----------------------------------------------------------
  let lastBeatSecond = null;

  function timer({ totalSeconds, isRunning } = {}) {
    const el = document.getElementById("timer");
    if (!el || typeof totalSeconds !== "number") return;

    el.classList.toggle(
      "amber",
      totalSeconds >= RED_FROM_SECONDS && totalSeconds <= HEARTBEAT_FROM_SECONDS
    );

    // A paused clock does not beat, and nor does overtime: the drama is the
    // countdown to zero, not the minutes after it.
    const counting = Boolean(isRunning) && totalSeconds >= 0;
    const finalMinute = counting && totalSeconds <= FINAL_MINUTE_SECONDS;
    if (!finalMinute) document.getElementById("time-vignette")?.classList.remove("pulse");
    if (!counting || totalSeconds > HEARTBEAT_FROM_SECONDS) return;

    // One beat per second shown, whatever the tick rate of update-timer.
    if (totalSeconds === lastBeatSecond) return;
    lastBeatSecond = totalSeconds;

    el.classList.remove("beat", "beat-strong");
    replay(el, finalMinute ? "beat-strong" : "beat");
    if (finalMinute) replay(document.getElementById("time-vignette"), "pulse");
  }

  return { clue, timer };
})();
