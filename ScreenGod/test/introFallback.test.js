// The intro must play: control_section/secondWindow.js's fallback ladder.
//
// WHY THIS FILE EXISTS
//   On 2026-09-24 two rooms with a speaker delay set (GH and JP) pressed Start
//   and got no intro at all - the countdown began at once. The display page
//   reported any intro that failed to play as an intro that had ENDED, and
//   `video-ended` is what starts a room's clock. Its one fallback (introAudio
//   failed -> the <video> with its own sound) retried nearly the same thing,
//   and a play() that hung instead of failing was never noticed at all.
//
//   The page now walks down a ladder - split, single, reload, muted - with a
//   watchdog on each rung for the play() that never settles. When every rung
//   fails it still does NOT report the intro over: it reports `intro-failed`,
//   the console asks the operator to try again, and the clock waits. These
//   tests pin that: each kind of failure lands on a rung that PLAYS, no
//   failure of any kind reports `video-ended`, a Try again after a total
//   failure plays from the top, and a reset cancels the ladder outright.
//
//   The page is browser code with no exports, so it is run whole in a vm
//   against fake media elements whose play() can be told to work, fail or
//   hang, and a fake clock the test advances by hand.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "control_section", "secondWindow.js"),
  "utf8"
);

const flush = () => new Promise((resolve) => setImmediate(resolve));

function domError(name) {
  const err = new Error(name);
  err.name = name;
  return err;
}

/**
 * A media element whose play() does what `mode(el)` says:
 *   "ok"     - resolves, and the position advances as the fake clock runs
 *   "reject" - rejects, as an autoplay block or a bad file does
 *   "hang"   - never settles, as a play() waiting on a broken output does
 * pause() and load() reject a pending play() with AbortError, like Chromium.
 */
class FakeMedia {
  constructor() {
    this.src = "";
    this.paused = true;
    this.currentTime = 0;
    this.muted = false;
    this.volume = 1;
    this.loop = false;
    this.moving = false;
    this.mode = () => "ok";
    this.plays = []; // { muted } for every play() call
    this.loads = 0;
    this.pending = null;
    this.listeners = {};
  }

  getAttribute(name) {
    return name === "src" ? this.src || null : null;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  abortPending() {
    if (this.pending) {
      const reject = this.pending;
      this.pending = null;
      reject(domError("AbortError"));
    }
  }

  play() {
    this.plays.push({ muted: this.muted });
    const mode = this.mode(this);
    if (mode === "reject") return Promise.reject(domError("NotAllowedError"));

    this.abortPending();
    this.paused = false;
    if (mode === "hang") {
      return new Promise((_resolve, reject) => {
        this.pending = reject;
      });
    }
    this.moving = true;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
    this.moving = false;
    this.abortPending();
  }

  load() {
    this.loads++;
    this.pause();
    this.currentTime = 0;
  }
}

function fakeElement() {
  const classes = new Set();
  return {
    style: {},
    textContent: "",
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
  };
}

/** Load the page, run DOMContentLoaded with this config, and return handles. */
async function loadDisplay({ speakerDelayMs = 0, preview = false } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();

  const secondVideo = new FakeMedia();
  const audios = [];
  const videoDisplay = fakeElement();
  const elements = { "video-display": videoDisplay, "second-video": secondVideo };

  const fromMain = {};
  const sent = [];
  const pageListeners = {};

  const context = {
    console: { log() {}, warn() {}, error() {} },
    location: { search: preview ? "?preview=1&room=gh" : "?room=gh" },
    URLSearchParams,
    Audio: function Audio() {
      const el = new FakeMedia();
      audios.push(el);
      return el;
    },
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    document: {
      getElementById: (id) => elements[id] || fakeElement(),
      querySelector: () => fakeElement(),
    },
    window: {
      addEventListener(type, fn) {
        (pageListeners[type] ||= []).push(fn);
      },
      removeEventListener() {},
      electronAPI: {
        onFromMain(channel, fn) {
          fromMain[channel] = fn;
        },
        sendToMain(channel, data) {
          sent.push({ channel, data });
        },
      },
      mediaAPI: {
        getMediaConfig: async () => ({
          video: "/media/gh/intro.mp4",
          speaker_delay_ms: speakerDelayMs,
          volume_video: 80,
        }),
        onMusicSelected() {},
        onSoundSelected() {},
        onWallpaperSelected() {},
        onVideoSelected() {},
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);

  // introAudio is the third Audio the page makes, after music and sound.
  const introAudio = audios[2];

  for (const fn of pageListeners.DOMContentLoaded || []) await fn();
  await flush();

  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      let due = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!due || t.at < due.t.at)) due = { id, t };
      }
      const until = due ? due.t.at : target;
      for (const el of [secondVideo, introAudio]) {
        if (el.moving) el.currentTime += (until - now) / 1000;
      }
      now = until;
      if (!due) break;
      timers.delete(due.id);
      due.t.fn();
      await flush();
    }
    await flush();
  }

  async function command(action) {
    fromMain["video-control"]({ action });
    await flush();
    await flush();
  }

  const reported = (name) =>
    sent.filter((m) => m.channel === "to-main-window" && m.data.channel === name).length;
  const videoEndedCount = () => reported("video-ended");
  const introFailedCount = () => reported("intro-failed");

  // The intro playing to its end, as the <video> would announce it.
  const finish = () => {
    for (const fn of secondVideo.listeners.ended || []) fn();
  };

  return {
    secondVideo,
    introAudio,
    videoDisplay,
    advance,
    command,
    finish,
    videoEndedCount,
    introFailedCount,
  };
}

test("the split path that works is left alone", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  await d.command("toggle-play");
  await d.advance(10000);

  assert.equal(d.introAudio.paused, false, "the sound is playing");
  assert.equal(d.introAudio.muted, false, "and audible");
  assert.equal(d.secondVideo.paused, false, "the picture is playing");
  assert.equal(d.secondVideo.muted, true, "muted - introAudio carries the sound");
  assert.equal(d.secondVideo.loads, 0);
  assert.equal(d.videoEndedCount(), 0);
});

test("introAudio failing drops to the <video> with its own sound", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  d.introAudio.mode = () => "reject";
  await d.command("toggle-play");
  await d.advance(10000);

  assert.equal(d.secondVideo.paused, false, "the picture plays");
  assert.equal(d.secondVideo.muted, false, "with its own sound");
  assert.ok(d.secondVideo.currentTime > 0);
  assert.equal(d.videoEndedCount(), 0, "and the clock does not start");
});

test("introAudio that hangs is caught by the watchdog, not left silent", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  d.introAudio.mode = () => "hang";
  await d.command("toggle-play");
  await d.advance(15000);

  assert.equal(d.introAudio.paused, true, "the stuck sound is stopped");
  assert.equal(d.secondVideo.paused, false, "the picture plays");
  assert.equal(d.secondVideo.muted, false, "with its own sound");
  assert.equal(d.videoEndedCount(), 0);
});

test("a picture that fails in the split restarts as a single <video>", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  // Fails while muted (the split), works once it carries its own sound.
  d.secondVideo.mode = (el) => (el.muted ? "reject" : "ok");
  await d.command("toggle-play");
  await d.advance(10000);

  assert.equal(d.introAudio.paused, true, "the split's sound is stopped");
  assert.equal(d.secondVideo.paused, false);
  assert.equal(d.secondVideo.muted, false);
  assert.equal(d.videoEndedCount(), 0);
});

test("a single <video> that hangs is reloaded and played again, with sound", async () => {
  const d = await loadDisplay({ speakerDelayMs: 0 });
  let calls = 0;
  d.secondVideo.mode = () => (calls++ === 0 ? "hang" : "ok");
  await d.command("toggle-play");
  await d.advance(10000);

  assert.equal(d.secondVideo.loads, 1, "reloaded once");
  assert.equal(d.secondVideo.paused, false);
  assert.equal(d.secondVideo.muted, false, "still with sound");
  assert.equal(d.videoEndedCount(), 0);
});

test("when only a muted picture will play, the intro plays muted", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  d.introAudio.mode = () => "reject";
  d.secondVideo.mode = (el) => (el.muted ? "ok" : "reject");
  await d.command("toggle-play");
  await d.advance(20000);

  assert.equal(d.secondVideo.paused, false, "the guests see their intro");
  assert.equal(d.secondVideo.muted, true);
  assert.equal(d.videoEndedCount(), 0, "and the clock waits for it");
});

test("the operator's mute button cannot unmute the muted rung", async () => {
  const d = await loadDisplay({ speakerDelayMs: 0 });
  d.secondVideo.mode = (el) => (el.muted ? "ok" : "reject");
  await d.command("toggle-play");
  await d.advance(20000);
  assert.equal(d.secondVideo.muted, true);

  await d.command("toggle-mute"); // on
  await d.command("toggle-mute"); // and off again
  assert.equal(d.secondVideo.muted, true);
});

test("when every rung fails the console is told - and the clock is not started", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  d.introAudio.mode = () => "reject";
  d.secondVideo.mode = () => "reject";
  await d.command("toggle-play");
  await d.advance(60000);

  assert.equal(d.introFailedCount(), 1, "reported once");
  assert.equal(d.videoEndedCount(), 0, "never as the intro ending");
  assert.equal(d.secondVideo.loads, 2, "the reload and muted rungs both tried");
  assert.equal(d.videoDisplay.classList.contains("hidden"), true);
});

test("every rung hanging is reported too, not left as a frozen room", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  d.introAudio.mode = () => "hang";
  d.secondVideo.mode = () => "hang";
  await d.command("toggle-play");
  await d.advance(60000);

  assert.equal(d.introFailedCount(), 1);
  assert.equal(d.videoEndedCount(), 0);
});

test("Try again after a total failure plays from the top, and its end starts the game", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  d.introAudio.mode = () => "reject";
  d.secondVideo.mode = () => "reject";
  await d.command("toggle-play");
  await d.advance(60000);
  assert.equal(d.introFailedCount(), 1);

  // The operator sorts the speakers out and presses Try again.
  d.introAudio.mode = () => "ok";
  d.secondVideo.mode = () => "ok";
  await d.command("toggle-play");
  await d.advance(10000);

  assert.equal(d.introAudio.paused, false, "the split is back, sound first");
  assert.equal(d.secondVideo.paused, false);
  assert.equal(d.secondVideo.muted, true, "not stuck on the muted rung's flag - introAudio has the sound");
  assert.equal(d.introFailedCount(), 1, "no second failure");

  d.finish();
  assert.equal(d.videoEndedCount(), 1, "the intro's end is what starts the clock");
});

test("a reset inside the delay window cancels the ladder", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000 });
  d.introAudio.mode = () => "hang";
  await d.command("toggle-play");
  await d.advance(1000);
  await d.command("reset");
  const playsBefore = d.secondVideo.plays.length;
  await d.advance(60000);

  assert.equal(d.secondVideo.plays.length, playsBefore, "nothing restarted it");
  assert.equal(d.videoEndedCount(), 0);
});

test("a pause is not mistaken for a stall", async () => {
  const d = await loadDisplay({ speakerDelayMs: 0 });
  await d.command("toggle-play");
  await d.advance(1000);
  await d.command("toggle-play"); // pause
  await d.advance(60000);

  assert.equal(d.secondVideo.paused, true, "still paused");
  assert.equal(d.secondVideo.loads, 0);
  assert.equal(d.videoEndedCount(), 0);
});

test("a preview that cannot play reports nothing at all", async () => {
  const d = await loadDisplay({ speakerDelayMs: 2000, preview: true });
  d.introAudio.mode = () => "reject";
  d.secondVideo.mode = () => "reject";
  await d.command("toggle-play");
  await d.advance(60000);

  assert.equal(d.videoEndedCount(), 0);
  assert.equal(d.introFailedCount(), 0);
});
