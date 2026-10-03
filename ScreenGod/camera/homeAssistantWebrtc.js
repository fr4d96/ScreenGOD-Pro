const WebSocket = require("ws");

// Session manager for Home Assistant's WebRTC camera stream, for the
// Electron MAIN process. No DOM, never require("electron").
//
// Protocol (measured against a live Home Assistant 2025.10.3 - see the task
// brief this was written from, not the HA docs, which do not describe the
// event sequence below): connect to ws://<host>:<port>/api/websocket, do the
// standard auth handshake, then send ONE "camera/webrtc/offer" command. The
// reply comes back on that same id as a "result" (subscription accepted),
// then a "session" event, then an "answer" event, then zero or more trickled
// "candidate" events over the next few seconds. The socket MUST stay open
// for the life of the stream - closing it tears down the go2rtc session.
//
// Exported shape: module.exports = { HomeAssistantWebrtcSessions }. Construct
// with `new HomeAssistantWebrtcSessions({ host, port, token, ssl })`, same
// fields as automation/homeAssistantClient.js and the same ws:// vs wss://
// derivation.
//
// Socket-injection seam for tests: pass options.createSocket(url) to
// startSession() to hand back a fake socket instead of a real one. A fake
// only needs to support .on(event, handler), .send(string) and .close() -
// the same surface `ws` exposes and the only surface this module touches.
// Defaults to `(url) => new WebSocket(url)`.
//
// Security: config.token is a Home Assistant long-lived token. It is sent
// once, in the auth frame, and never appears in a log line, an Error message,
// or the return value of any public method (listSessions() in particular).

const ENTITY_ID_PATTERN = /^camera\.[a-z0-9_]+$/;

const DEFAULTS = {
  host: "homeassistant.local",
  port: 8123,
  candidateWindowMs: 800,
  candidateCap: 12,
  timeoutMs: 15000,
  maxSessionMs: 4 * 60 * 60 * 1000, // 4 hours - guards a renderer that vanished
};

function truncate(value, max = 120) {
  if (typeof value !== "string") return value;
  return value.length > max ? `${value.slice(0, max)}...(${value.length} chars)` : value;
}

class HomeAssistantWebrtcSessions {
  constructor(config = {}) {
    this.config = {
      host: config.host || DEFAULTS.host,
      port: config.port || DEFAULTS.port,
      token: config.token,
      ssl: config.ssl || false,
    };

    // sessionId -> { ws, entityId, openedAt, nextId, reaperTimer }
    this.sessions = new Map();
  }

  // New connection details from the Settings tab. Sessions already open keep
  // their socket; the next camera tile to start uses these.
  setConfig(config = {}) {
    this.config = {
      host: config.host || DEFAULTS.host,
      port: config.port || DEFAULTS.port,
      token: config.token,
      ssl: config.ssl || false,
    };
  }

  getWebSocketUrl() {
    const protocol = this.config.ssl ? "wss" : "ws";
    return `${protocol}://${this.config.host}:${this.config.port}/api/websocket`;
  }

  async startSession(entityId, offerSdp, options = {}) {
    if (typeof entityId !== "string" || !ENTITY_ID_PATTERN.test(entityId)) {
      throw new Error(`Invalid Home Assistant camera entity id: ${JSON.stringify(entityId)}`);
    }

    const candidateWindowMs = options.candidateWindowMs ?? DEFAULTS.candidateWindowMs;
    const candidateCap = options.candidateCap ?? DEFAULTS.candidateCap;
    const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
    const maxSessionMs = options.maxSessionMs ?? DEFAULTS.maxSessionMs;
    const onSessionLost = options.onSessionLost;
    const createSocket = options.createSocket || ((url) => new WebSocket(url));

    const url = this.getWebSocketUrl();
    const socket = createSocket(url);

    return new Promise((resolve, reject) => {
      let settled = false;
      let sessionId = null;
      let answerSdp = null;
      let settleTimer = null;
      let liveEntry = null;
      const candidates = [];

      // Neither startup timer is unref()'d. A fake or dead socket may leave
      // nothing else holding the event loop open, and an unref'd timer is the
      // one Node will not wait for - so the process could exit with the
      // startup still pending (1.6.0's release run died of exactly this; see
      // b462583). They cannot hold anything open for long either way:
      // clearTimers() runs the moment startup settles, and it settles within
      // timeoutMs by construction. The reaper below is different - it is hours
      // long and must never keep the app from quitting.
      const overallTimer = setTimeout(() => {
        failStartup(new Error(`Timed out waiting for the Home Assistant WebRTC answer (entity ${entityId})`));
      }, timeoutMs);

      const clearTimers = () => {
        clearTimeout(overallTimer);
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = null;
      };

      const failStartup = (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        try {
          socket.close();
        } catch (_) {
          // already closed/closing - nothing to do
        }
        reject(err);
      };

      const finishStartup = () => {
        if (settled) return;
        settled = true;
        clearTimers();

        liveEntry = {
          ws: socket,
          entityId,
          openedAt: Date.now(),
          nextId: 2, // id 1 was the offer; never reuse it for a candidate command
        };
        liveEntry.reaperTimer = setTimeout(() => {
          this.closeSession(sessionId);
        }, maxSessionMs);
        if (liveEntry.reaperTimer.unref) liveEntry.reaperTimer.unref();

        this.sessions.set(sessionId, liveEntry);
        resolve({ sessionId, answerSdp, candidates: candidates.slice() });
      };

      const onMessage = (data) => {
        let message;
        try {
          message = JSON.parse(typeof data === "string" ? data : data.toString());
        } catch (_) {
          return; // not JSON we understand - ignore rather than crash the session
        }

        if (message.type === "auth_required") {
          socket.send(JSON.stringify({ type: "auth", access_token: this.config.token }));
          return;
        }
        if (message.type === "auth_invalid") {
          failStartup(new Error(message.message || "Home Assistant authentication failed"));
          return;
        }
        if (message.type === "auth_ok") {
          socket.send(
            JSON.stringify({ id: 1, type: "camera/webrtc/offer", entity_id: entityId, offer: offerSdp })
          );
          return;
        }

        if (message.id !== 1) return; // not our offer/subscription conversation

        if (message.type === "result") {
          if (message.success === false) {
            failStartup(new Error((message.error && message.error.message) || "Home Assistant rejected the WebRTC offer"));
          }
          return; // success:true just means the subscription was accepted; wait for events
        }

        if (message.type !== "event" || !message.event) return;
        const event = message.event;

        switch (event.type) {
          case "session":
            sessionId = event.session_id;
            return;
          case "answer":
            if (settled) return;
            answerSdp = event.answer;
            clearTimeout(overallTimer);
            settleTimer = setTimeout(finishStartup, candidateWindowMs);
            return;
          case "candidate":
            if (settled) return;
            candidates.push(event.candidate);
            if (answerSdp !== null && candidates.length >= candidateCap) {
              finishStartup();
            }
            return;
          case "error":
            failStartup(new Error(event.message || "Home Assistant WebRTC error"));
            return;
          default:
            return;
        }
      };
      socket.on("message", onMessage);

      socket.on("error", (err) => {
        if (!settled) {
          failStartup(err instanceof Error ? err : new Error(String((err && err.message) || err)));
          return;
        }
        // Post-resolve: swallow it. The 'close' handler below does the live
        // cleanup, and an unhandled 'error' listener would otherwise crash
        // the process - this is that listener.
      });

      socket.on("close", () => {
        if (!settled) {
          failStartup(new Error("Home Assistant WebSocket closed before the WebRTC answer arrived"));
          return;
        }
        if (sessionId && this.sessions.get(sessionId) === liveEntry) {
          this.sessions.delete(sessionId);
          clearTimeout(liveEntry.reaperTimer);
          if (typeof onSessionLost === "function") {
            try {
              onSessionLost(sessionId);
            } catch (_) {
              // never throw from the caller's callback path
            }
          }
        }
      });
    });
  }

  async sendCandidate(sessionId, candidate) {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error("sendCandidate requires a non-empty sessionId");
    }
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new Error(`Unknown Home Assistant WebRTC session: ${truncate(sessionId, 64)}`);
    }
    entry.ws.send(
      JSON.stringify({
        id: entry.nextId++,
        type: "camera/webrtc/candidate",
        entity_id: entry.entityId,
        session_id: sessionId,
        candidate,
      })
    );
  }

  closeSession(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.sessions.delete(sessionId);
    clearTimeout(entry.reaperTimer);
    try {
      entry.ws.close();
    } catch (_) {
      // already closed/closing - nothing to do
    }
  }

  closeAll() {
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.closeSession(sessionId);
    }
  }

  listSessions() {
    return Array.from(this.sessions.entries()).map(([sessionId, entry]) => ({
      sessionId,
      entityId: entry.entityId,
      openedAt: entry.openedAt,
    }));
  }
}

module.exports = { HomeAssistantWebrtcSessions };
