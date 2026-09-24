// If you want smoother image loading, consider adding an onload handler to fade images in.
// Unload VIDEO when not playing to save ram
let background;
const videoDisplay = document.getElementById("video-display");
const secondVideo = document.getElementById("second-video");

let endTextTimeout; // To track and cancel previous timeout

// When this page is embedded as the control panel's preview it must stay
// silent - otherwise the room's audio would play out of the operator's
// machine as well as the room.
const IS_PREVIEW = new URLSearchParams(location.search).get("preview") === "1";

// This element carries the intro's own audio, as it always has. It is muted
// ONLY while a room with a speaker delay is using the two-element split, in
// which case `introAudio` below carries the sound instead. `applyMuteState()`
// owns that decision - nothing else should assign `.muted` here.

// A preview additionally can never be unmuted, whatever goes wrong.
if (IS_PREVIEW) {
  secondVideo.addEventListener("play", () => {
    secondVideo.muted = true;
  });
}

// ---------------------------------------------------------------------------
// Room audio.
//
// Ambient music and sound effects play HERE, on the display client - the
// machine in the room, wired to the TV and speakers. It used to play from the
// operator's control panel, which was only ever right while the operator sat
// in the same room as the players. The control panel now just sends commands,
// exactly as it already did for video.
// ---------------------------------------------------------------------------
const audioMusic = new Audio();
const audioSound = new Audio();
audioMusic.loop = true; // ambient bed, not a one-shot

// ---------------------------------------------------------------------------
// The intro's SOUND.
//
// The picture is the <video> above; this element plays the SAME FILE for its
// audio track alone. They are split because a room's speakers can be
// wireless: AirPlay hands the speaker about two seconds of audio ahead of
// time, so a single <video> whose picture and sound leave together puts the
// picture on screen two seconds before the sound reaches the room. Started
// separately, the picture can be held back by exactly that much - the room's
// `speaker_delay_ms` - and the two meet at the speaker.
//
// A wired room has a delay of 0 and then these two start in the same tick,
// which is the behaviour this page has always had. There is deliberately only
// ONE code path: a wired room exercises the same one a wireless room does, so
// a fault here cannot lie hidden until the day somebody sets a delay.
// ---------------------------------------------------------------------------
const introAudio = new Audio();

// Milliseconds to hold the picture back. Loaded from the room's config below
// and live-tunable from the media panel, because the right number is whatever
// the operator's ear says it is - the same as a TV's lip-sync setting.
let speakerDelayMs = 0;

// The pending "now start the picture" timer, kept so a reset or a pause
// arriving INSIDE the delay window can cancel it. Without it, stopping an
// intro during its first two seconds would be followed by the picture
// starting anyway, with nothing left watching to stop it.
let introPictureTimer = null;

// Which run of the intro is current.
//
// play() returns a promise that REJECTS when a later pause(), reset or src
// change aborts it - so a catch here does not mean "playback failed", it can
// equally mean "the operator stopped it". This page has been bitten by that
// before (see the note on the no-src branch below, where an aborted play()
// fired `video-ended` at entirely the wrong moment). Every start takes a copy
// of this counter and every stop bumps it, so a late rejection can tell
// whether it still speaks for the intro that is running.
let introGeneration = 0;

// Is the CURRENT run using the two-element split?
//
// Only a room with a delay set does. This used to be unconditional, on the
// reasoning that one code path cannot hide a bug until somebody first sets a
// delay - which got the trade exactly backwards. Two media elements asked to
// start in the same tick do NOT start together: introAudio is a detached
// element that must spin up its own decode, while the <video> has been sitting
// in the page preloaded, so the picture wins the race by up to a second. That
// skew is the very fault this feature exists to remove, and the unified path
// handed it to every WIRED room, which had never had it.
//
// So a delay of 0 now means literally the old behaviour: one element, one
// decoder, picture and sound locked together by the decoder itself.
let splitActive = false;

// The operator's mute state for the intro, kept here rather than read off an
// element, because WHICH element is audible depends on splitActive.
let introMuted = false;

// Put `introMuted` onto whichever element the room can actually hear. The
// <video> stays muted whenever the split is carrying the sound.
function applyMuteState() {
  introAudio.muted = IS_PREVIEW || introMuted;
  secondVideo.muted = IS_PREVIEW || splitActive || introMuted;
}

// A preview is a second copy of this page embedded in a control panel. It must
// stay silent, or the operator's machine plays the room's audio too.
if (IS_PREVIEW) {
  for (const el of [audioMusic, audioSound, introAudio]) {
    el.muted = true;
    el.addEventListener("play", () => {
      el.muted = true;
    });
  }
}

function trackFor(name) {
  return name === "sound" ? audioSound : audioMusic;
}

// Tell the control panels what the audio is actually doing, so their play /
// mute buttons reflect this machine rather than guessing.
//
// A preview must NEVER report: it is a muted mirror embedded in a control
// panel, and it receives the same audio-control events as the real display.
// Left unguarded it echoes its own (always-muted, then toggled) state and
// overwrites the room's real state on every control panel.
function reportAudioState(track) {
  if (IS_PREVIEW) return;

  const el = trackFor(track);
  window.electronAPI.sendToMain("to-main-window", {
    channel: "audio-state",
    data: { track, playing: !el.paused, muted: el.muted },
  });
}

window.electronAPI.onFromMain("audio-control", ({ track, action, value } = {}) => {
  const el = trackFor(track);
  if (!el) return;

  switch (action) {
    case "toggle-play":
      el.paused ? el.play().catch(() => {}) : el.pause();
      break;
    case "play":
      // Sound effects always restart; music resumes where it was.
      if (track === "sound") el.currentTime = 0;
      el.play().catch((err) => console.warn("Audio play failed:", err));
      break;
    case "pause":
      el.pause();
      break;
    case "reset":
      el.pause();
      el.currentTime = 0;
      break;
    case "toggle-mute":
      el.muted = !el.muted;
      break;
    case "set-volume":
      el.volume = Math.min(1, Math.max(0, Number(value) || 0));
      break;
  }

  // A preview stays silent whatever the command said.
  if (IS_PREVIEW) el.muted = true;

  reportAudioState(track);
});

// Start the music without being asked.
//
// Not in a preview: it is a muted mirror, and a looping track in every
// command-centre tile buys nothing but decode work. Electron's default
// autoplay policy needs no gesture, and a kiosk Chromium launched the way
// PLAN.md says (--autoplay-policy=no-user-gesture-required) is the same. In
// any other browser play() rejects, so rather than leave the room silent for
// the whole game, start on the first click or key the page sees. The console
// learns either way: the element's own play event reports the state.
function autoplayMusic() {
  if (IS_PREVIEW) return;

  audioMusic.play().catch((err) => {
    console.warn("Music autoplay blocked - starting on first interaction:", err);
    const start = () => {
      window.removeEventListener("pointerdown", start);
      window.removeEventListener("keydown", start);
      audioMusic.play().catch(() => {});
    };
    window.addEventListener("pointerdown", start);
    window.addEventListener("keydown", start);
  });
}

for (const [name, el] of [["music", audioMusic], ["sound", audioSound]]) {
  el.addEventListener("play", () => reportAudioState(name));
  el.addEventListener("pause", () => reportAudioState(name));
  el.addEventListener("ended", () => reportAudioState(name));
}

window.mediaAPI.onMusicSelected((url) => {
  audioMusic.src = url;
  reportAudioState("music");
});

window.mediaAPI.onSoundSelected((url) => {
  audioSound.src = url;
});

window.electronAPI.onFromMain("update-timer", ({ timeString, isRed }) => {
  const timer = document.getElementById("timer");
  timer.textContent = timeString;

  if (isRed) {
    timer.classList.add("red");
  } else {
    timer.classList.remove("red");
  }
});

window.electronAPI.onFromMain("display-clue", (clueObject) => {
  const timerAndText = document.getElementById("timer-and-text");
  const textElement = document.getElementById("text-clue");
  const imageElement = document.getElementById("image-clue");
  const imageDisplay = document.querySelector(".image-display");

  // Clear by default
  textElement.textContent = "";
  imageElement.src = "";
  // Hide both by default
  textElement.classList.add("hidden");
  imageDisplay.classList.add("hidden");
  // Shows timer
  timerAndText.classList.remove("hidden");

  if (!clueObject) {
    return;
  }

  if (clueObject.type === "text") {
    const finalText = clueObject.text; // fallback

    textElement.innerHTML = finalText.replace(/\n/g, "<br>");
    textElement.classList.remove("hidden");
  } else if (clueObject.type === "image") {
    imageElement.src = clueObject.fullPath;
    timerAndText.classList.add("hidden");
    imageDisplay.classList.remove("hidden");
  }
});

// A PREVIEW MUST NEVER REPORT video-ended.
//
// The control panel starts the room's clock when it hears video-ended, so this
// message is not a status update - it is a command to start the game. Any copy
// of this page that says it has the same authority as the real display.
//
// That is exactly what went wrong: a preview iframe cannot always autoplay, so
// its play() rejected, it reported video-ended, and the clock started the
// instant Start was pressed - with the intro still running in the room. The
// command centre made it certain rather than occasional by putting one preview
// per room on screen at once.
//
// PLAN.md Phase 4 recorded this exact lesson after the audio bug ("a preview is
// a mirror: it now never reports state... anything added to the display page
// from here on must ask what the preview copy of this does"). video-ended was
// never audited against it.
function reportVideoEnded() {
  if (IS_PREVIEW) return;
  window.electronAPI.sendToMain("to-main-window", { channel: "video-ended", data: {} });
}

// Resolved once DOMContentLoaded has given the <video> its src.
//
// Video commands wait for it. The page used to act on one the instant it
// arrived, and a display that had just (re)loaded had no src yet - so a Start
// pressed while it loaded, or the server's catch-up for an intro already
// running, took the "no video configured" branch below and reported the intro
// over at once: the clock started with the intro still to play. Chained on one
// promise, so commands still run in the order they arrived.
let markMediaReady;
const mediaReady = new Promise((resolve) => {
  markMediaReady = resolve;
});

window.electronAPI.onFromMain("video-control", (message) => {
  mediaReady.then(() => handleVideoControl(message || {}));
});

// The delay this page will actually apply.
//
// A preview applies it too, even though it is muted and so has no sound of its
// own for the picture to wait for. It is the only way to SEE the delay while
// setting it: the number is tuned by eye on the console's own screen instead of
// walking to the room and back for every adjustment.
//
// The cost is a tile that sits on its first frame for the length of the delay,
// which does read as a stall - this used to return 0 here for exactly that
// reason. That traded away the one view an operator can actually watch while
// typing, so a number nobody could verify was the worse of the two.
//
// The preview stays SILENT throughout, and that has not moved: applyMuteState()
// mutes both elements on IS_PREVIEW, and reportVideoEnded() still refuses to
// report - so a tile holding its first frame cannot start a room's clock.
function activeDelayMs() {
  return speakerDelayMs;
}

// Is an intro running RIGHT NOW - including during the delay window, when the
// sound has started and the picture has not?
function introInProgress() {
  return introPictureTimer !== null || !introAudio.paused || !secondVideo.paused;
}

function stopIntroTimer() {
  if (introPictureTimer !== null) {
    clearTimeout(introPictureTimer);
    introPictureTimer = null;
  }
}

function startPicture(generation) {
  secondVideo.play().catch((err) => {
    // Only a genuine failure reports the intro over. A rejection because the
    // operator reset or paused is not the intro ending, and reporting it as
    // one would start the room's clock.
    if (generation !== introGeneration) return;
    console.warn("Video play failed:", err);
    reportVideoEnded();
  });
}

// Start an intro from the top: the sound now, the picture `speakerDelayMs`
// later, so that they coincide at the speaker.
function startIntro() {
  const generation = ++introGeneration;
  const delay = activeDelayMs();

  stopIntroTimer();
  secondVideo.currentTime = 0;

  // NO DELAY: the plain, original path. One <video>, its own audio track, and
  // no second element to fall out of step with. introAudio is left alone and
  // silent - it is not merely unused here, it must not make a sound.
  if (delay <= 0) {
    splitActive = false;
    introAudio.pause();
    applyMuteState();
    startPicture(generation);
    return;
  }

  // A DELAY IS SET: sound now, picture later, so they coincide at the speaker.
  splitActive = true;
  applyMuteState();
  // Seek only when it is not already at the top: a seek on a cold element
  // costs start-up time, which is precisely the skew being compensated for.
  if (introAudio.currentTime !== 0) introAudio.currentTime = 0;

  introAudio.play().catch((err) => {
    if (generation !== introGeneration) return;

    // Sound rather than nothing. Fall back to the single-element behaviour -
    // picture and its own audio, together, uncompensated. That is the wireless
    // lateness back again, but a room that can see and hear its intro beats
    // one left with a frozen frame and silence.
    console.warn("Intro audio failed - falling back to the video's own track:", err);
    stopIntroTimer();
    splitActive = false;
    applyMuteState();
    startPicture(generation);
  });

  introPictureTimer = setTimeout(() => {
    introPictureTimer = null;
    startPicture(generation);
  }, delay);
}

// Carry on from where a pause left off.
//
// The two elements are NOT at the same point in the file while an intro runs -
// the picture is deliberately `speakerDelayMs` behind - and pausing froze them
// both with that gap intact. Simply playing both preserves it, so a resume
// must not re-apply the delay or rewind anything.
function resumeIntro() {
  const generation = ++introGeneration;
  if (splitActive) introAudio.play().catch(() => {});
  startPicture(generation);
}

function pauseIntro() {
  introGeneration++;
  stopIntroTimer();
  introAudio.pause();
  secondVideo.pause();
}

// Back to the top, playing nothing. This is also what the room's clock
// broadcasts to every display the moment it starts counting (server/
// roomTimer.js), so it has to be able to cancel a delay window too.
function resetIntro() {
  introGeneration++;
  stopIntroTimer();
  introAudio.pause();
  introAudio.currentTime = 0;
  secondVideo.pause();
  secondVideo.currentTime = 0;
}

function handleVideoControl({ action, value }) {
  switch (action) {
    // "play" is the idempotent form: the server's catch-up for a display that
    // joins mid-intro (see display-ready in server/localServer.js). A toggle
    // there could land on an intro this page had ALREADY started from a Start
    // that arrived while it loaded - and pause it, so it never ended and the
    // clock never started.
    case "play":
      // `introInProgress()` rather than `!secondVideo.paused`: for the first
      // `speakerDelayMs` of an intro the picture has not started yet, so the
      // <video> IS paused while the intro is very much running. Testing that
      // element alone would let a catch-up `play` landing inside the delay
      // window start the whole intro a second time, over the top of itself.
      if (introInProgress()) break;
    // falls through
    case "toggle-play":
      videoDisplay.classList.remove("hidden");
      // No video configured for this room: report "ended" straight away
      // instead of calling play() on an empty <video>.
      //
      // play() on an element with no source neither resolves NOR rejects in
      // Chromium - the promise simply hangs - so the catch below never runs
      // and `video-ended` is never sent. That left the countdown waiting for
      // an intro that had never started, and left a pending play() that a
      // later `video-control: reset` would abort, firing this catch at
      // entirely the wrong moment. There is no intro to wait for here, so say
      // so immediately: the countdown starts at once, as the comment in
      // startGame() has always claimed it does.
      if (!secondVideo.getAttribute("src")) {
        videoDisplay.classList.add("hidden");
        // Through reportVideoEnded(), so a preview stays silent here too. A
        // preview has no src either, so without this every command-centre tile
        // would have announced that a room's intro was over the moment a game
        // started - the same fault the direct sends below had, arriving by a
        // different route.
        reportVideoEnded();
        break;
      }

      if (introInProgress()) {
        pauseIntro();
      } else if (secondVideo.currentTime > 0) {
        // Part-played: this is a resume, so keep the gap the pause froze.
        resumeIntro();
      } else {
        // At the top. An intro paused inside its own delay window lands here
        // too - the picture never moved, so there is no gap to preserve and
        // the honest thing is to play it again from the start.
        startIntro();
      }

      // Send play state update
      window.electronAPI.sendToMain("to-main-window", {
        channel: "video-play-state",
        data: { isPlaying: introInProgress() },
      });
      break;
    case "toggle-mute":
      // Tracked as one flag and pushed onto both elements, because which one
      // the room can hear depends on whether a delay is set - and that can
      // change between one intro and the next.
      introMuted = !introMuted;
      applyMuteState();

      // Send mute state update
      window.electronAPI.sendToMain("to-main-window", {
        channel: "video-mute-state",
        data: { isMuted: introMuted },
      });

      break;
    case "reset":
      videoDisplay.classList.add("hidden");
      resetIntro();
      break;
    case "set-volume": {
      const level = Math.min(1, Math.max(0, Number(value) || 0));
      introAudio.volume = level;
      secondVideo.volume = level; // only audible in the fallback, but correct there
      break;
    }
    // Live tuning from the media panel: the operator types a number, replays
    // the intro and hears whether it lines up. Not persisted from here - the
    // room's config is written when they Save, exactly like the volumes.
    case "set-speaker-delay":
      speakerDelayMs = Math.round(Math.min(10000, Math.max(0, Number(value) || 0)));
      break;
  }
}

window.addEventListener("DOMContentLoaded", async () => {
  background = document.querySelector(".timer-and-text");
  let mediaPaths = {};
  try {
    mediaPaths = (await window.mediaAPI.getMediaConfig()) || {};
  } catch (error) {
    // Still mark ready below: a page that never did would hold every video
    // command forever, which is the failure this ordering exists to prevent.
    console.error("Could not load this room's media:", error);
  }

  if (mediaPaths.wallpaper) {
    background.style.backgroundImage = `url("${mediaPaths.wallpaper.replace(
      /\\/g,
      "/"
    )}")`;
  }

  // How far this room's speakers run behind. Read before the video is loaded
  // so that a Start arriving the moment this page is ready already has it.
  speakerDelayMs = Math.round(
    Math.min(10000, Math.max(0, Number(mediaPaths.speaker_delay_ms) || 0))
  );

  if (mediaPaths.video) {
    console.log("Video path:", mediaPaths.video);
    // The same file in both elements: the <video> for the picture, introAudio
    // for the sound. Two decodes of one local file, which is the price of
    // being able to start them at different moments.
    secondVideo.src = mediaPaths.video;
    introAudio.src = mediaPaths.video;
    // Both elements get the room's level: either may be the audible one,
    // depending on whether this room has a speaker delay set.
    const videoVolume = (mediaPaths.volume_video ?? 50) / 100;
    introAudio.volume = videoVolume;
    secondVideo.volume = videoVolume;
  }

  // A preview must stay silent; a real display should not.
  applyMuteState();

  // Room audio lives on this machine now, so this page owns loading it.
  if (mediaPaths.music) audioMusic.src = mediaPaths.music;
  if (mediaPaths.sound) audioSound.src = mediaPaths.sound;
  audioMusic.volume = (mediaPaths.volume_music ?? 50) / 100;
  audioSound.volume = (mediaPaths.volume_sound ?? 50) / 100;

  // The ambient bed starts by itself, so a room has its music from the
  // moment the display is up rather than from whenever an operator remembers
  // the play button. Music only: the sound track is a one-shot cue, and a
  // reload firing it at random would be a fault, not a feature.
  if (mediaPaths.music) autoplayMusic();

  markMediaReady();

  // Ask for the intro only now. The server used to push it the moment this
  // page's socket connected, which on a reload is before the page can use it:
  // while secondWindow.js is still downloading there is no listener and the
  // event is simply dropped - the intro never resumed, never ended, and the
  // clock never started. Asking once ready cannot arrive too early.
  window.electronAPI.sendToMain("display-ready", {});
});

// The intro is over when the PICTURE is over, and with a delay set that is
// also the moment the last of the sound leaves the speaker: the picture ran
// `speakerDelayMs` behind, and the sound was `speakerDelayMs` in the
// speaker's buffer. introAudio's own `ended` fires earlier and means only
// that the file has been handed over, not that the room has heard it - so it
// is deliberately NOT what reports here.
//
// That fixes something nobody had noticed: this message starts the room's
// clock, and on a wireless room it used to fire while the intro was still
// audibly playing.
secondVideo.addEventListener("ended", () => {
  videoDisplay.classList.add("hidden");

  // Reset so the next game starts the intro from the beginning.
  introGeneration++;
  stopIntroTimer();
  introAudio.pause();
  introAudio.currentTime = 0;
  secondVideo.currentTime = 0;

  // Only the real display gets to say the intro is over - see above.
  reportVideoEnded();
});

// Two elements playing one file drift apart over a long intro. This nudges
// the picture back onto the sound, and the threshold is deliberately coarse:
// seeking a <video> mid-play is a visible hitch, so it should happen only when
// the alternative is worse than the hitch. Normal jitter never reaches it.
introAudio.addEventListener("timeupdate", () => {
  if (!splitActive) return; // one decoder cannot drift from itself
  if (introPictureTimer !== null) return; // still inside the delay window
  if (introAudio.paused || secondVideo.paused) return;

  const expected = introAudio.currentTime - activeDelayMs() / 1000;
  if (expected < 0) return;
  if (Math.abs(secondVideo.currentTime - expected) > 0.25) {
    secondVideo.currentTime = expected;
  }
});

// This must run outside DOMContentLoaded to register immediately
window.mediaAPI.onWallpaperSelected((fullPath) => {
  background.style.backgroundImage = `url("${fullPath.replace(/\\/g, "/")}")`;
});

window.mediaAPI.onVideoSelected((fullPath) => {
  // Both, or the room would keep playing the sound of the previous intro.
  resetIntro();
  secondVideo.src = fullPath;
  introAudio.src = fullPath;
});
