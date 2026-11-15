// The parts of the camera wall that are not the camera wall.
//
// Extracted from control_section/cameras.js when the command centre (a second,
// multi-room view - see command.html) needed exactly the same thing: a WHEP
// reader bound to one <video>, that reconnects on its own and holds the last
// frame while it does. That behaviour took real measurement to get right -
// backoff, a first-frame timeout, a stall watchdog, and capturing the frozen
// frame WHILE LIVE rather than at failure time, when videoWidth is already 0 -
// and two copies of it would have meant fixing the next camera bug twice.
//
// Deliberately UI-agnostic: no grid, no PTZ, no zoom, no expanded view. Those
// stay in cameras.js, which is the console's camera wall specifically. What is
// here is what ANY page showing a camera needs.
//
// On window rather than as a module because every page in this app is a plain
// script tag - same reasoning as webShim.js.

(function () {
  "use strict";

  const RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 10000];
  // A stream that has been live this long is treated as genuinely recovered,
  // so the NEXT failure starts the backoff over from RECONNECT_BACKOFF_MS[0].
  // Without this floor, a camera that flaps - connects, fires "playing" for a
  // moment, then drops again before anyone would call it stable - reset the
  // backoff to its fastest step on every single one of those brief "playing"
  // events, and the reconnect loop never climbed past one second between
  // attempts. That is exactly what a stuck RTSP describe on a Foscam
  // substream looks like from the tile: a picture that "connects", then
  // disconnects and reconnects every one to two seconds, forever, instead of
  // backing off like a stream that is actually just slow to come up.
  const MIN_STABLE_LIVE_MS = 4000;
  // How long a reader may sit connected without the <video> ever producing a
  // frame before we give up and restart it.
  const FIRST_FRAME_TIMEOUT_MS = 12000;
  // Watchdog for a stream that goes silent without the peer connection
  // noticing (camera pulled, network dropped mid-frame).
  const STALL_CHECK_INTERVAL_MS = 5000;
  const STALL_STRIKES = 2;
  // The Home Assistant offer/answer exchange is non-trickle (see
  // HomeAssistantWebrtcReader below) - ICE gathering must finish before the
  // offer is sent. A LAN peer normally gathers in well under this, so the
  // timeout only exists to stop a stalled gather from hanging the connection
  // forever.
  const ICE_GATHERING_TIMEOUT_MS = 2000;
  // ICE "disconnected" is the browser saying it has not heard from the peer
  // for a few seconds, and it very often comes back on its own - only
  // "failed" means the connection is gone. Treating "disconnected" as fatal
  // tore down and renegotiated a Home Assistant stream on every network
  // hiccup (292 of jp-1-2's drops on 2026-10-01, and every HA camera at once
  // when HA/go2rtc wobbled). So wait this long for it to recover first.
  const ICE_DISCONNECT_GRACE_MS = 5000;

  // What the GM sees during a drop. Most drops are back within 2-3s, and a
  // tile that dims, relabels and badges itself for each of those is noise -
  // so a drop from a live picture keeps the last frame up, undimmed, for
  // QUIET_DROP_MS. After that the held frame is dimmed and aged as before
  // (see "last-frame retention" below - a stale picture must look stale),
  // labelled "Reconnecting" while the backoff works, and only "Offline" once
  // it has been down for OFFLINE_AFTER_MS.
  const QUIET_DROP_MS = 3000;
  const OFFLINE_AFTER_MS = 30000;

  // -------------------------------------------------------------------------
  // Is the picture moving?
  // -------------------------------------------------------------------------
  //
  // The stall watchdog and the recovery check both used to ask one question:
  // has video.currentTime moved on? That is the PLAYBACK clock, not the
  // picture, and the two can disagree. jp-1-2 (2026-09-30), pow-1 (2026-10-02)
  // and pow-2 (2026-10-03) all cycled on the exact 10s-stall + retry rhythm
  // while their cameras were up - the shape of a clock that stops while frames
  // keep coming. So the decoded frame count is read as well, and the picture
  // counts as moving when EITHER has gone up. Only both standing still is a
  // stall: where the browser has no frame count, this is exactly the old
  // clock-only check, so it can never call a stall the old one would not.
  function progressOf(video) {
    let frames = null;
    try {
      if (typeof video.getVideoPlaybackQuality === "function") {
        const total = video.getVideoPlaybackQuality().totalVideoFrames;
        if (Number.isFinite(total)) frames = total;
      }
    } catch {
      /* no frame count here - the clock alone decides, as it always did */
    }
    return { time: video.currentTime, frames };
  }

  // Which signal moved between two readings: "frames", "clock", "both", or
  // null for neither. Named rather than boolean so the disconnect log can
  // record it - an "up" that only the frame count saw is the clock being
  // wrong, which is the thing this exists to find out.
  function movedBy(before, after) {
    const clock = after.time > before.time;
    const frames = before.frames !== null && after.frames !== null && after.frames > before.frames;
    if (clock && frames) return "both";
    if (frames) return "frames";
    if (clock) return "clock";
    return null;
  }

  // -------------------------------------------------------------------------
  // Disconnect log
  // -------------------------------------------------------------------------
  //
  // Cameras drop briefly in production and nothing recorded why. Every outage
  // is written to data/camera-disconnects.log by the main process (one JSON
  // line per event - see camera/cameraDisconnectLog.js for the shape); this
  // file only says WHEN something happened. It is purely observational: it
  // reads state the reconnect logic already keeps and never feeds anything
  // back into it, so the backoff and flap handling above are untouched.
  //
  // One outage spans the whole flap: fail() opens it, and only the stability
  // timer in onPlaying() closes it. A camera that "connects" for a moment and
  // drops again is ONE long outage with several failures, not a string of
  // short ones - counting each brief "playing" as a recovery is precisely the
  // mistake MIN_STABLE_LIVE_MS exists to avoid.
  //
  // Diagnostic only: the renderer has no file access (this page is also served
  // to plain browsers), so the line goes over window.cameraAPI, and when that
  // is missing or fails we console.warn and carry on. It must never throw into
  // a reconnect.
  //
  // A multi-room page (command.js) has no window.cameraAPI and passes its own
  // room-bound `signal` instead; its logDisconnect is preferred when present.
  function reportDisconnect(record, signal) {
    try {
      const api = window.cameraAPI;
      const send =
        signal && typeof signal.logDisconnect === "function"
          ? signal.logDisconnect
          : api && typeof api.logCameraDisconnect === "function"
            ? api.logCameraDisconnect
            : null;
      if (!send) {
        console.warn("[cameras] Disconnect not logged (no bridge):", record);
        return;
      }
      const pending = send(record);
      if (pending && typeof pending.catch === "function") {
        pending.catch((error) => {
          console.warn("[cameras] Disconnect not logged:", error, record);
        });
      }
    } catch (error) {
      console.warn("[cameras] Disconnect not logged:", error, record);
    }
  }

  const STATE_LABELS = {
    live: "Live",
    connecting: "Connecting",
    reconnecting: "Reconnecting",
    offline: "Offline",
    error: "Error",
    disabled: "Disabled",
  };

  // Every CameraStream that has been created and not yet closed. Used by the
  // UI to tear everything down, and exposed read-only for leak checking.
  const activeStreams = new Set();

  // -------------------------------------------------------------------------
  // Stream quality: substream or main stream
  // -------------------------------------------------------------------------
  //
  // Every Foscam publishes the same picture twice - a small `videoSub` and a
  // full-resolution `videoMain` - and every page that shows a wall of cameras
  // runs on the substream, because a screenful of simultaneous main streams is
  // exactly the load the camera architecture exists to avoid (CAMERA_PLAN.md).
  // But "small" costs real detail, so each page lets the operator lift one
  // picture at a time.
  //
  // Which URL that means, and remembering the answer, is the same problem on
  // the console wall and the command centre - so it lives here with the reader
  // rather than being written twice. What is NOT here is the button: the two
  // pages draw and place it differently, and this file stays UI-agnostic.
  const QUALITY_SUB = "sub";
  const QUALITY_MAIN = "main";

  // Every tile streams the MAIN stream. The substreams on this site are not
  // dependable: the FI9900E units answer an RTSP DESCRIBE on videoSub and then
  // never play, which strands a grid tile on "Connecting" while the very same
  // camera plays fine in the expanded view. Until that is fixed at the cameras
  // themselves the substream is a fallback for cameras with no main path
  // configured, not something an operator chooses. Set this to false to give
  // the SD/HD choice back.
  const FORCE_MAIN_STREAM = true;

  function whepUrlFor(streamInfo, quality) {
    if (!streamInfo) return null;
    if (FORCE_MAIN_STREAM) return streamInfo.mainWhepUrl || streamInfo.subWhepUrl;
    return quality === QUALITY_MAIN ? streamInfo.mainWhepUrl : streamInfo.subWhepUrl;
  }

  // Does this camera have something playable at all?
  //
  // A MediaMTX camera advertises itself with a WHEP url, so for years "has a
  // subWhepUrl" WAS the question. A Home Assistant camera has no url to give:
  // its stream is negotiated per-connection, so it announces itself with
  // streamKind "webrtc" and null urls. Asking for a url turns those tiles
  // permanently into "Error" without ever building a CameraStream - which is
  // exactly what the command centre did - so ask by capability instead.
  // The camera wall and the command centre both ask it through this copy.
  function hasPlayableStream(streamInfo) {
    if (!streamInfo) return false;
    if (streamInfo.streamKind === "webrtc") return true;
    // Demo mode: drawn by the page itself, no url to ask for.
    if (streamInfo.streamKind === "simulated") return true;
    // Either path counts: forcing the main stream means a camera is playable
    // through mainWhepUrl alone.
    return !!(streamInfo.mainWhepUrl || streamInfo.subWhepUrl);
  }

  // How long a tile with nothing playable waits before asking for its stream
  // info again, by how many times it has already asked.
  //
  // A Home Assistant camera only learns it is playable by asking HA, once, when
  // the tile is built. If HA was restarting or slow at that moment, every HA
  // tile came back with no stream and sat on "Error" until someone reloaded
  // the page - in Auckland, all of them at once (2026-10-28). CameraStream's
  // own backoff never got a say: there was no stream to retry. Slower than
  // RECONNECT_BACKOFF_MS on purpose - each ask is a round trip to HA for every
  // stuck camera, and HA being down is exactly when it is least able to answer.
  const STREAM_INFO_RETRY_MS = [5000, 10000, 20000, 30000];

  function streamInfoRetryDelay(attempt) {
    const index = Math.min(Math.max(0, attempt | 0), STREAM_INFO_RETRY_MS.length - 1);
    return STREAM_INFO_RETRY_MS[index];
  }

  // A per-DEVICE record of which cameras the operator lifted to the main
  // stream, under `storageKey`.
  //
  // Per device and not per venue on purpose: a room PC on a thin link and a
  // console on the switch want different answers, and the camera record has no
  // business holding either. localStorage is exactly the "lightweight
  // per-viewer convenience" case - it can throw or come back empty (private
  // window, cleared data), so every read and write is guarded and a page that
  // cannot remember anything still works for the session it is in.
  //
  // `key` is whatever identifies a camera on the calling page: a camera id on a
  // single-room page, "<roomId>/<cameraId>" on one showing several rooms. The
  // store never parses it, so the caller cannot key two pages into collision by
  // accident.
  function createQualityStore(storageKey) {
    let quality;
    try {
      const raw = window.localStorage.getItem(storageKey);
      const stored = raw ? JSON.parse(raw) : null;
      quality = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
    } catch {
      quality = {};
    }

    return {
      // What this camera should be showing. A camera with no main stream
      // configured has no choice to make, so it always answers "sub" - the
      // same fallback the console's expanded view uses.
      get(key, streamInfo) {
        if (!streamInfo || !streamInfo.mainWhepUrl) return QUALITY_SUB;
        if (FORCE_MAIN_STREAM) return QUALITY_MAIN;
        return quality[key] === QUALITY_MAIN ? QUALITY_MAIN : QUALITY_SUB;
      },

      set(key, value) {
        quality[key] = value === QUALITY_MAIN ? QUALITY_MAIN : QUALITY_SUB;
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(quality));
        } catch {
          /* a screen that cannot remember still switches for this session */
        }
        return quality[key];
      },
    };
  }

  // -------------------------------------------------------------------------
  // The server hands back WHEP URLs built against ITS OWN loopback, which is
  // only correct for the Electron windows running on the server PC. A room PC
  // or a remote operator must reach MediaMTX on the machine serving ScreenGod,
  // so rebuild the URL against the host this page was actually loaded from.
  // Same payload works on the server, across the LAN and over Tailscale.
  function resolveWhepUrl(url, streamInfo) {
    if (!url) return null;
    // file:// (pre-Phase-3 Electron) has no usable hostname; leave it alone.
    if (!location.hostname || location.protocol === "file:") return url;

    try {
      const parsed = new URL(url);
      // Only rewrite the loopback the server assumed - never a host someone
      // deliberately configured.
      if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return url;

      parsed.protocol = location.protocol;
      parsed.hostname = location.hostname;
      if (streamInfo && streamInfo.webrtcPort) parsed.port = String(streamInfo.webrtcPort);
      return parsed.toString();
    } catch {
      return url;
    }
  }

  // -------------------------------------------------------------------------
  // Home Assistant WebRTC reader
  // -------------------------------------------------------------------------
  // Simulated camera reader (demo mode only)
  // -------------------------------------------------------------------------
  //
  // The demo has no cameras, so server/localServer.js answers
  // get-camera-stream-info with streamKind "simulated" (demo/demoChannels.js)
  // and this draws the picture in the browser: an animated canvas labelled
  // "Simulated camera", captured as a MediaStream. It offers CameraStream the
  // same surface as the other readers - onTrack with a stream, close() - so
  // the reconnect, stall-watchdog and frozen-frame machinery all run
  // unchanged against it. It opens no connection of any kind.

  const SIMULATED_FPS = 15;

  class SimulatedCameraReader {
    constructor({ label, onTrack, onError }) {
      this.closed = false;
      this.name = String(label || "camera")
        .replace(/[-_]+/g, " ")
        .replace(/^./, (c) => c.toUpperCase());
      this.started = Date.now();
      this.canvas = document.createElement("canvas");
      this.canvas.width = 640;
      this.canvas.height = 360;
      this.ctx = this.canvas.getContext("2d");

      if (!this.ctx || typeof this.canvas.captureStream !== "function") {
        window.setTimeout(() => {
          if (!this.closed) onError("This browser cannot draw the simulated camera.");
        }, 0);
        return;
      }

      this.draw();
      this.timer = window.setInterval(() => this.draw(), Math.round(1000 / SIMULATED_FPS));
      const stream = this.canvas.captureStream(SIMULATED_FPS);
      // Next tick: CameraStream assigns this.reader after the constructor
      // returns, and its "playing" handler needs it.
      window.setTimeout(() => {
        if (!this.closed) onTrack({ streams: [stream], track: stream.getVideoTracks()[0] });
      }, 0);
    }

    draw() {
      const { ctx, canvas } = this;
      const t = (Date.now() - this.started) / 1000;
      const w = canvas.width;
      const h = canvas.height;

      const sky = ctx.createLinearGradient(0, 0, 0, h);
      sky.addColorStop(0, "#1b2230");
      sky.addColorStop(1, "#0d1118");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);

      // A room: floor line and a window that drifts in brightness.
      ctx.fillStyle = "#161c27";
      ctx.fillRect(0, h * 0.68, w, h * 0.32);
      ctx.fillStyle = "rgba(120,160,210," + (0.18 + 0.08 * Math.sin(t * 0.7)) + ")";
      ctx.fillRect(w * 0.1, h * 0.14, w * 0.2, h * 0.3);

      // Someone walking back and forth.
      const x = w * (0.5 + 0.38 * Math.sin(t * 0.6));
      const bob = Math.abs(Math.sin(t * 3.2)) * 5;
      ctx.fillStyle = "#3b4558";
      ctx.fillRect(x - 14, h * 0.5 - bob, 28, 70);
      ctx.beginPath();
      ctx.arc(x, h * 0.46 - bob, 14, 0, Math.PI * 2);
      ctx.fill();

      // Sensor noise, so a still scene still reads as live video.
      for (let i = 0; i < 90; i += 1) {
        ctx.fillStyle = "rgba(255,255,255," + (Math.random() * 0.08).toFixed(3) + ")";
        ctx.fillRect(Math.random() * w, Math.random() * h, 2, 2);
      }

      // A scan line sweeping down the picture.
      const scan = (t * 90) % h;
      ctx.fillStyle = "rgba(255,255,255,0.05)";
      ctx.fillRect(0, scan, w, 3);

      ctx.font = "bold 20px sans-serif";
      ctx.fillStyle = "rgba(255,255,255,0.92)";
      ctx.fillText("Simulated camera", 16, 32);
      ctx.font = "16px sans-serif";
      ctx.fillStyle = "rgba(255,255,255,0.7)";
      ctx.fillText(this.name, 16, 56);
      ctx.textAlign = "right";
      ctx.fillText(new Date().toLocaleTimeString(), w - 16, h - 16);
      ctx.textAlign = "left";
    }

    close() {
      this.closed = true;
      if (this.timer) window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  // -------------------------------------------------------------------------
  //
  // A Home Assistant camera has no MediaMTX/WHEP path - the offer/answer
  // exchange instead goes through the main process
  // (window.cameraAPI.webrtcOffer), which forwards it to HA's own WebRTC
  // signalling and hands back the answer SDP plus whatever ICE candidates HA
  // gathered. This presents the same small surface CameraStream already
  // relies on from window.MediaMTXWebRTCReader - a constructor that takes
  // onTrack/onError callbacks, and an instance with close() - so CameraStream
  // does not need to know or care which reader it is holding.
  //
  // LAN only: no STUN/TURN configured (iceServers: []) - HA and every
  // ScreenGod client sit on the same network, so there is nothing for a STUN
  // server to discover (see camera-network-subnet-collision.md).
  //
  // Non-trickle by necessity: window.cameraAPI.webrtcOffer is one
  // request/response, not a signalling channel, so the backend cannot receive
  // candidates sent after the offer. Gathering has to finish - or hit
  // ICE_GATHERING_TIMEOUT_MS - BEFORE the offer goes out, unlike WHEP's own
  // incremental exchange.
  //
  // `signal` is how the offer reaches the backend, and it is injected rather
  // than assumed: window.cameraAPI is webShim.js's bridge, which binds a page
  // to ONE room. The command centre (control_section/command.js) is several
  // rooms over one socket and has no cameraAPI at all, so it passes its own
  // room-scoped pair instead. Everything else keeps the single-room default.
  const defaultSignal = {
    offer: (cameraId, offerSdp) => window.cameraAPI.webrtcOffer(cameraId, offerSdp),
    close: (sessionId) => window.cameraAPI.webrtcClose(sessionId),
  };

  class HomeAssistantWebrtcReader {
    constructor({ cameraId, onTrack, onError, signal }) {
      this.cameraId = cameraId;
      this.signal = signal || defaultSignal;
      this.onTrack = typeof onTrack === "function" ? onTrack : function () {};
      this.onError = typeof onError === "function" ? onError : function () {};

      this.sessionId = null;
      this.closed = false;

      this.pc = new RTCPeerConnection({ iceServers: [] });
      this.pc.addEventListener("track", (event) => {
        if (this.closed) return;
        this.onTrack(event);
      });
      // Reports connection loss the same way the WHEP reader's onError does,
      // so it lands on CameraStream.fail() and the existing reconnect
      // backoff takes over - this reader does not run its own retry loop.
      //
      // "failed" ends it at once; "disconnected" gets ICE_DISCONNECT_GRACE_MS
      // to come back first, and only counts if it is still down after that.
      this.disconnectTimer = null;
      this.pc.addEventListener("iceconnectionstatechange", () => {
        if (this.closed) return;
        const state = this.pc.iceConnectionState;
        if (state === "failed") {
          this.clearDisconnectTimer();
          this.onError("Home Assistant stream failed");
        } else if (state === "disconnected") {
          if (this.disconnectTimer !== null) return;
          this.disconnectTimer = window.setTimeout(() => {
            this.disconnectTimer = null;
            if (this.closed) return;
            const now = this.pc.iceConnectionState;
            if (now === "disconnected" || now === "failed") {
              this.onError(`Home Assistant stream ${now}`);
            }
          }, ICE_DISCONNECT_GRACE_MS);
        } else {
          this.clearDisconnectTimer();
        }
      });

      this.negotiate();
    }

    async negotiate() {
      try {
        const pc = this.pc;
        // recvonly for both: the WHEP path takes audio too
        // (vendor/mediamtx/reader.js addTransceiver("audio", ...)), so match
        // it rather than silently dropping camera audio for HA sources.
        pc.addTransceiver("video", { direction: "recvonly" });
        pc.addTransceiver("audio", { direction: "recvonly" });

        await pc.setLocalDescription(await pc.createOffer());
        await this.waitForIceGatheringComplete();
        if (this.closed) return;

        const result = await this.signal.offer(this.cameraId, pc.localDescription.sdp);
        if (this.closed) return;

        if (!result || !result.ok) {
          this.onError((result && result.error) || "Home Assistant WebRTC offer was refused");
          return;
        }

        this.sessionId = result.sessionId;
        await pc.setRemoteDescription({ type: "answer", sdp: result.answerSdp });
        if (this.closed) return;

        const candidates = Array.isArray(result.candidates) ? result.candidates : [];
        for (const candidate of candidates) {
          try {
            await pc.addIceCandidate(candidate);
          } catch (error) {
            // One bad candidate must not kill a stream the rest of the
            // answer is happy with - log and keep going.
            console.warn(`[cameras] Home Assistant ICE candidate rejected for ${this.cameraId}:`, error);
          }
        }
      } catch (error) {
        if (this.closed) return;
        this.onError(error && error.message ? error.message : String(error));
      }
    }

    waitForIceGatheringComplete() {
      const pc = this.pc;
      if (pc.iceGatheringState === "complete") return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          pc.removeEventListener("icegatheringstatechange", onChange);
          window.clearTimeout(timer);
          resolve();
        };
        const onChange = () => {
          if (pc.iceGatheringState === "complete") finish();
        };
        pc.addEventListener("icegatheringstatechange", onChange);
        const timer = window.setTimeout(finish, ICE_GATHERING_TIMEOUT_MS);
      });
    }

    // Safe to call twice - CameraStream's closeReader() and a second close
    // from a fenced callback racing it must not double-send webrtcClose.
    clearDisconnectTimer() {
      if (this.disconnectTimer === null) return;
      window.clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.clearDisconnectTimer();
      try {
        this.pc.close();
      } catch (error) {
        /* already gone */
      }
      if (this.sessionId != null) {
        const sessionId = this.sessionId;
        this.sessionId = null;
        try {
          const result = this.signal.close(sessionId);
          if (result && typeof result.catch === "function") {
            result.catch((error) => {
              console.warn(`[cameras] webrtcClose failed for ${this.cameraId}:`, error);
            });
          }
        } catch (error) {
          console.warn(`[cameras] webrtcClose failed for ${this.cameraId}:`, error);
        }
      }
    }
  }

  // CameraStream: one reader (WHEP or Home Assistant WebRTC) bound to one
  // <video>, with reconnection.
  // -------------------------------------------------------------------------

  class CameraStream {
    constructor({ url, auth, video, label, onState, id, streamKind, signal, roomId, neverUpRetryMs }) {
      this.url = url;
      // MediaMTX credentials, when camera streams are network-exposed.
      this.auth = auth || null;
      this.video = video;
      this.label = label || "camera";
      this.onState = typeof onState === "function" ? onState : function () {};

      // Additive: which camera this is, and which kind of reader it needs.
      // Older/unchanged payloads carry no streamKind at all, and mean WHEP -
      // the only kind that existed before this field did.
      this.cameraId = id || null;
      this.streamKind = streamKind || "whep";
      // Only a Home Assistant reader uses this; null means the single-room
      // window.cameraAPI default (see HomeAssistantWebrtcReader above).
      this.signal = signal || null;
      // Only used to label the disconnect log. Optional: a page that does not
      // pass it gets the server's active room recorded instead.
      this.roomId = roomId || null;
      // Opt-in, for a page that opens every camera on its own rather than
      // because someone asked to watch (rooms.html). Once the backoff has run
      // out, a camera that has NEVER held a picture since this stream was made
      // retries at this pace instead of every 10s forever - a camera that is
      // simply off, or unreachable from this PC, would otherwise cost every
      // open page six failed connects a minute. A camera that was up and then
      // dropped keeps the normal backoff: that is the picture the GM wants
      // back quickly. Null (the default) leaves every other page unchanged.
      this.neverUpRetryMs = Number(neverUpRetryMs) > 0 ? Number(neverUpRetryMs) : null;
      // Set once a picture has held for MIN_STABLE_LIVE_MS, never cleared.
      this.everUp = false;

      this.reader = null;
      this.state = "connecting";
      this.destroyed = false;
      this.generation = 0;
      this.attempt = 0;
      this.reconnectTimer = null;
      this.firstFrameTimer = null;
      this.stallTimer = null;
      this.stabilityTimer = null;
      this.lastProgress = null;
      this.stallStrikes = 0;
      this.lastDelayMs = null;
      this.hasAudio = false;
      this.muted = true;
      this.lastError = null;
      // The open outage, or null. See "Disconnect log" above.
      this.outage = null;
      // When the picture last went away, and whether there WAS one to keep
      // on screen - what viewState is worked out from. Unlike the outage,
      // this clears on the very next frame, flapping or not.
      this.droppedAt = null;
      this.hadPicture = false;
      this.viewTimers = [];
      this.outageCount = 0;

      this.onPlaying = () => {
        if (this.destroyed || !this.reader) return;
        this.clearFirstFrameTimer();
        this.lastError = null;
        this.droppedAt = null;
        this.clearViewTimers();
        this.setState("live");
        // First picture since the last failure. The outage lasted until here;
        // the MIN_STABLE_LIVE_MS wait below only confirms it, so it is not
        // counted as downtime.
        if (this.outage && this.outage.pictureAt === null) this.outage.pictureAt = Date.now();
        this.startStallWatchdog();
        // The backoff itself is NOT reset here - see MIN_STABLE_LIVE_MS above.
        // "playing" fired at all just means a frame arrived, not that the
        // connection is good; a flapping camera fires this every cycle. Only
        // count it as recovered, and give the next failure the fast retry
        // again, once the picture has actually held for a while.
        //
        // "Held" means MOVING, not just present. A stream that delivers one
        // frame and then freezes still fires "playing" and sat out the 4s
        // here, so it was called recovered - the backoff went back to 1s and
        // the stall watchdog killed it again 10s after the frame. jp-1-2 did
        // exactly that every 12s for a whole night (2026-09-30). "Moving" is
        // the same test the stall watchdog uses (progressOf/movedBy above); if
        // nothing has moved, keep waiting, and let the watchdog decide that
        // it is stuck.
        this.clearStabilityTimer();
        const atPicture = progressOf(this.video);
        const confirm = () => {
          this.stabilityTimer = window.setTimeout(() => {
            this.stabilityTimer = null;
            const moved = movedBy(atPicture, progressOf(this.video));
            if (!moved) {
              confirm();
              return;
            }
            // Read BEFORE the reset: the attempts it took are the point.
            this.closeOutage("up", { movedBy: moved });
            this.attempt = 0;
            this.everUp = true;
          }, MIN_STABLE_LIVE_MS);
        };
        confirm();
      };
      this.video.addEventListener("playing", this.onPlaying);

      activeStreams.add(this);
    }

    // -- public ------------------------------------------------------------

    start() {
      if (this.destroyed) return;
      this.clearReconnectTimer();
      this.closeReader();
      this.setState("connecting");

      this.generation += 1;
      const generation = this.generation;
      const fenced = (fn) => (arg) => {
        if (this.destroyed || generation !== this.generation) return;
        fn(arg);
      };

      if (this.streamKind === "hls") {
        // Not built yet - fail clearly instead of pretending to connect.
        // Do not vendor hls.js: index.html's offline comment (see reader.js
        // above it) rules out adding a library just for this.
        this.fail("HLS playback is not built yet.");
        return;
      }

      if (this.streamKind === "mjpeg") {
        // TODO(camera-mjpeg): an MJPEG source is an <img src>, not a WebRTC
        // track - handleTrack(), the frozen-frame canvas and the stall
        // watchdog above are all built around this.video receiving a
        // MediaStream. Wiring MJPEG in properly means rethinking that shape,
        // not bolting an <img> on here. Fail clearly instead of half-working.
        this.fail("MJPEG playback is not wired up yet.");
        return;
      }

      if (this.streamKind === "simulated") {
        // Demo mode: no network, the page draws the picture itself.
        this.reader = new SimulatedCameraReader({
          label: this.cameraId,
          onTrack: fenced((event) => this.handleTrack(event)),
          onError: fenced((error) => this.fail(error)),
        });
      } else if (this.streamKind === "webrtc") {
        try {
          this.reader = new HomeAssistantWebrtcReader({
            cameraId: this.cameraId,
            signal: this.signal,
            onTrack: fenced((event) => this.handleTrack(event)),
            onError: fenced((error) => this.fail(error)),
          });
        } catch (error) {
          this.fail(error && error.message ? error.message : String(error));
          return;
        }
      } else {
        // "whep" - and anything else/unset, which older payloads mean by
        // omission (see the constructor).
        if (typeof window.MediaMTXWebRTCReader !== "function") {
          this.fail("The MediaMTX WebRTC reader is not loaded.");
          return;
        }

        try {
          this.reader = new window.MediaMTXWebRTCReader({
            url: this.url,
            // Present only when camera streams are exposed to the network, in
            // which case MediaMTX requires HTTP Basic and every session is
            // otherwise rejected with "failed to authenticate". The reader turns
            // these into the Authorization header itself.
            ...(this.auth ? { user: this.auth.user, pass: this.auth.pass } : {}),
            onTrack: fenced((event) => this.handleTrack(event)),
            onError: fenced((error) => this.fail(error)),
          });
        } catch (error) {
          this.fail(error && error.message ? error.message : String(error));
          return;
        }
      }

      // Connected-but-silent is indistinguishable from working until a frame
      // actually arrives, so put a deadline on it.
      this.firstFrameTimer = window.setTimeout(() => {
        if (this.destroyed || generation !== this.generation) return;
        this.firstFrameTimer = null;
        if (this.state !== "live") this.fail("no video received");
      }, FIRST_FRAME_TIMEOUT_MS);
    }

    setMuted(muted) {
      this.muted = !!muted;
      this.video.muted = this.muted;
      if (!this.muted) {
        const played = this.video.play();
        if (played && typeof played.catch === "function") played.catch(() => {});
      }
    }

    // Closes the reader, cancels every pending timer and releases the media
    // element. Safe to call twice.
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.closeOutage("abandoned");
      this.generation += 1; // fences any callback already in flight
      this.clearViewTimers();
      this.clearReconnectTimer();
      this.clearFirstFrameTimer();
      this.clearStallWatchdog();
      this.clearStabilityTimer();
      this.closeReader();
      this.video.removeEventListener("playing", this.onPlaying);
      try {
        this.video.pause();
      } catch (error) {
        /* the element may already be detached */
      }
      this.video.srcObject = null;
      activeStreams.delete(this);
    }

    // -- internals ---------------------------------------------------------

    handleTrack(event) {
      const stream = event && event.streams ? event.streams[0] : null;
      if (!stream) return;
      if (this.video.srcObject !== stream) this.video.srcObject = stream;
      this.hasAudio = stream.getAudioTracks().length > 0;
      this.video.muted = this.muted;
      const played = this.video.play();
      if (played && typeof played.catch === "function") played.catch(() => {});
      this.onState(this.state, this);
    }

    fail(error) {
      if (this.destroyed) return;
      const wasLive = this.state === "live";
      this.lastError = typeof error === "string" ? error : String(error);
      this.markDropped(wasLive);
      this.openOutage(wasLive, error);
      this.clearFirstFrameTimer();
      this.clearStallWatchdog();
      // A failure before the stability timer fired means the picture never
      // held for MIN_STABLE_LIVE_MS - leave `attempt` exactly where it was so
      // scheduleReconnect() keeps climbing the backoff instead of restarting
      // it at the fast end for what is actually the same flapping camera.
      this.clearStabilityTimer();
      // Closing the reader here is what stops reader.js from running its own
      // 2s retry loop alongside ours.
      this.closeReader();
      this.video.srcObject = null;
      this.setState("offline");
      this.scheduleReconnect();
    }

    // What the GM should be shown, as opposed to what the connection is doing
    // (`state`). See QUIET_DROP_MS above. "blip" is a drop from a live picture
    // that is still young enough to keep the last frame up as if nothing
    // happened; pages draw it as live.
    get viewState() {
      const state = this.state;
      if (state !== "connecting" && state !== "offline") return state;
      // Still on the first connect - nothing has dropped yet.
      if (this.droppedAt === null) return state;
      const downFor = Date.now() - this.droppedAt;
      if (this.hadPicture && downFor < QUIET_DROP_MS) return "blip";
      return downFor < OFFLINE_AFTER_MS ? "reconnecting" : "offline";
    }

    // The picture went away. Only the FIRST failure since the last frame
    // counts - the retries after it are the same drop - and nothing changes
    // `state` when viewState crosses QUIET_DROP_MS or OFFLINE_AFTER_MS, so
    // those two moments re-run onState themselves.
    markDropped(wasLive) {
      if (this.droppedAt !== null) return;
      this.droppedAt = Date.now();
      this.hadPicture = wasLive;
      this.clearViewTimers();
      const repaint = () => {
        if (!this.destroyed) this.onState(this.state, this);
      };
      const at = wasLive ? [QUIET_DROP_MS, OFFLINE_AFTER_MS] : [OFFLINE_AFTER_MS];
      this.viewTimers = at.map((ms) => window.setTimeout(repaint, ms));
    }

    clearViewTimers() {
      for (const timer of this.viewTimers) window.clearTimeout(timer);
      this.viewTimers = [];
    }

    // Starts the outage record on the first failure and only counts later
    // ones - see "Disconnect log" above. The reason kept is the FIRST one,
    // because the ones after it are usually just the reconnect failing to
    // undo it.
    openOutage(wasLive, error) {
      if (this.outage) {
        this.outage.failures += 1;
        this.outage.pictureAt = null;
        return;
      }
      this.outageCount += 1;
      const now = Date.now();
      this.outage = {
        disconnectId: `${this.cameraId || this.label}-${now}-${this.outageCount}`,
        downAtMs: now,
        downAt: new Date(now).toISOString(),
        pictureAt: null,
        failures: 1,
        reason: error == null || error === "" ? "unknown" : this.lastError,
      };
      reportDisconnect({ ...this.outageFields(), event: "down", wasLive }, this.signal);
    }

    // "up" when the picture held again; "abandoned" when the stream was closed
    // with the outage still open. The downtime of an abandoned outage is how
    // long it had lasted at that point, not a recovery time.
    closeOutage(event, extra = {}) {
      const outage = this.outage;
      if (!outage) return;
      this.outage = null;
      const endMs = event === "up" && outage.pictureAt !== null ? outage.pictureAt : Date.now();
      reportDisconnect({
        ...this.outageFields(outage),
        event,
        downMs: Math.max(0, endMs - outage.downAtMs),
        attempts: this.attempt,
        lastDelayMs: this.lastDelayMs,
        failures: outage.failures,
        ...extra,
      }, this.signal);
    }

    outageFields(outage = this.outage) {
      return {
        disconnectId: outage.disconnectId,
        room: this.roomId,
        cameraId: this.cameraId,
        label: this.label,
        source: this.streamKind === "webrtc" ? "homeassistant-webrtc" : this.streamKind,
        reason: outage.reason,
        downAt: outage.downAt,
      };
    }

    scheduleReconnect() {
      if (this.destroyed || this.reconnectTimer !== null) return;
      const index = Math.min(this.attempt, RECONNECT_BACKOFF_MS.length - 1);
      const slow =
        this.neverUpRetryMs !== null && !this.everUp && this.attempt >= RECONNECT_BACKOFF_MS.length;
      const delay = slow ? this.neverUpRetryMs : RECONNECT_BACKOFF_MS[index];
      this.attempt += 1;
      this.lastDelayMs = delay;
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        if (this.destroyed) return;
        this.start();
      }, delay);
    }

    startStallWatchdog() {
      this.clearStallWatchdog();
      this.lastProgress = progressOf(this.video);
      this.stallStrikes = 0;
      this.stallTimer = window.setInterval(() => {
        if (this.destroyed) return;
        if (this.state !== "live") return;
        const now = progressOf(this.video);
        if (movedBy(this.lastProgress, now)) {
          this.lastProgress = now;
          this.stallStrikes = 0;
          return;
        }
        this.stallStrikes += 1;
        if (this.stallStrikes >= STALL_STRIKES) this.fail("stream stalled");
      }, STALL_CHECK_INTERVAL_MS);
    }

    closeReader() {
      if (!this.reader) return;
      try {
        this.reader.close();
      } catch (error) {
        console.warn(`[cameras] Could not close reader for ${this.label}:`, error);
      }
      this.reader = null;
    }

    clearReconnectTimer() {
      if (this.reconnectTimer === null) return;
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    clearFirstFrameTimer() {
      if (this.firstFrameTimer === null) return;
      window.clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }

    clearStallWatchdog() {
      if (this.stallTimer === null) return;
      window.clearInterval(this.stallTimer);
      this.stallTimer = null;
    }

    clearStabilityTimer() {
      if (this.stabilityTimer === null) return;
      window.clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }

    setState(state) {
      if (this.state === state) return;
      this.state = state;
      this.onState(state, this);
    }
  }

  // --- last-frame retention ------------------------------------------------
  //
  // A WebRTC track that drops leaves the <video> black, which throws away what
  // was on screen at the moment the room mattered most. Instead the last
  // decoded frame is copied to a canvas and held while the stream reconnects.
  //
  // The staleness marker is not decoration. A held frame looks exactly like a
  // live one, and a GM who mistakes a 30-second-old picture for the room right
  // now will act on it - worse than showing them nothing. So a held tile is
  // visibly dimmed and says how old it is, counting up.

  function attachFrozenFrame(root, video) {
    const canvas = document.createElement("canvas");
    canvas.className = "camera-frozen hidden";

    const badge = document.createElement("div");
    badge.className = "camera-frozen-age hidden";

    root.appendChild(canvas);
    root.appendChild(badge);

    let capturedAt = 0;   // when the held frame was grabbed
    let frozenAt = 0;     // when the tile started showing it
    let grabTimer = null;
    let ageTimer = null;

    // Capture WHILE LIVE, not at failure time.
    //
    // The first version grabbed the frame when the state flipped to offline,
    // and got nothing: by then the track has ended and the <video> reports
    // videoWidth 0, so there is no frame left to copy. Keeping a recent one
    // costs one drawImage per second per tile and is always available.
    function grab() {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) return;

      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;

      try {
        canvas.getContext("2d").drawImage(video, 0, 0, w, h);
        capturedAt = Date.now();
      } catch {
        /* not decodable yet - the next tick will do */
      }
    }

    function tickAge() {
      if (!frozenAt) return;
      const seconds = Math.max(0, Math.round((Date.now() - capturedAt) / 1000));
      badge.textContent =
        seconds < 60
          ? `reconnecting - frozen ${seconds}s ago`
          : `reconnecting - frozen ${Math.floor(seconds / 60)}m ${seconds % 60}s ago`;
    }

    return {
      // Called while the stream is healthy.
      live() {
        frozenAt = 0;
        canvas.classList.add("hidden");
        badge.classList.add("hidden");
        if (ageTimer) window.clearInterval(ageTimer);
        ageTimer = null;

        if (!grabTimer) {
          grab();
          grabTimer = window.setInterval(grab, 1000);
        }
      },

      // Called when the stream drops. Shows the most recent captured frame,
      // if there is one - a camera that never connected stays blank.
      //
      // `quiet` is the first few seconds of a drop (see QUIET_DROP_MS): the
      // frame goes up undimmed and unbadged, so a blip looks like nothing
      // happened. A later plain hold() marks the SAME frame as stale.
      hold({ quiet = false } = {}) {
        if (grabTimer) window.clearInterval(grabTimer);
        grabTimer = null;

        if (!capturedAt) return false; // nothing was ever captured
        // Already holding: keep the FIRST frame, and only ever go from quiet
        // to marked - never back, a stale frame must not start looking live.
        if (!frozenAt) {
          frozenAt = Date.now();
          canvas.classList.remove("hidden");
          canvas.classList.toggle("quiet", quiet);
        }
        if (quiet || ageTimer) return true;

        canvas.classList.remove("quiet");
        badge.classList.remove("hidden");
        tickAge();
        ageTimer = window.setInterval(tickAge, 1000);
        return true;
      },

      // Nothing worth holding (disabled camera, never connected).
      clear() {
        if (grabTimer) window.clearInterval(grabTimer);
        if (ageTimer) window.clearInterval(ageTimer);
        grabTimer = null;
        ageTimer = null;
        frozenAt = 0;
        capturedAt = 0;
        canvas.classList.add("hidden");
        badge.classList.add("hidden");
      },

      destroy() {
        if (grabTimer) window.clearInterval(grabTimer);
        if (ageTimer) window.clearInterval(ageTimer);
        grabTimer = null;
        ageTimer = null;
      },
    };
  }

  // How a tile should look for a stream right now: the label/class to paint
  // and what to do with the held frame. Shared so the console's wall and the
  // command centre cannot drift apart on it. `override` is a state the page
  // knows better than the connection does (cameras.js's apiState).
  function tileView(stream, override) {
    const state = override || stream.viewState;
    if (state === "live") return { state, frozen: "live" };
    if (state === "blip") return { state: "live", frozen: "quiet" };
    if (["connecting", "reconnecting", "offline", "error"].includes(state)) {
      return { state, frozen: "held" };
    }
    return { state, frozen: "clear" };
  }

  function applyFrozen(frozen, mode) {
    if (mode === "live") frozen.live();
    else if (mode === "quiet") frozen.hold({ quiet: true });
    else if (mode === "held") frozen.hold();
    else frozen.clear();
  }

  window.ScreenGodCameraKit = {
    CameraStream,
    HomeAssistantWebrtcReader,
    SimulatedCameraReader,
    resolveWhepUrl,
    attachFrozenFrame,
    tileView,
    applyFrozen,
    STATE_LABELS,
    activeStreams,
    QUALITY_SUB,
    QUALITY_MAIN,
    FORCE_MAIN_STREAM,
    whepUrlFor,
    hasPlayableStream,
    streamInfoRetryDelay,
    STREAM_INFO_RETRY_MS,
    createQualityStore,
  };
})();
