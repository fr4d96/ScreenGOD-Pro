const fs = require("fs");
const net = require("net");
const path = require("path");

const { RelayConfigStore } = require("./relayConfigStore.js");
const { LonhandOutputDriver } = require("./lonhandDriver.js");
const { createTcpRelayTransport } = require("./lonhandTcp.js");

// Phase R4 (RELAY_PLAN.md): the relay service.
//
// Owns one driver per room, builds them lazily from each room's config store,
// and is the ONLY thing in ScreenGod that constructs a relay transport - which
// makes it the only place a decrypted board password exists.
//
// WHAT THIS DELIBERATELY DOES NOT DO
//
// Nothing on its own. No timers, no intervals, no polling, no startup
// assertion, no relocking, no reaction to the game timer, to game start, to
// reset, to clues, or to automation. Every frame this service sends was asked
// for by a human, this turn.
//
// That is a scoping decision (Fred, 2026-09-10) and a deliberate one: wiring
// relay control into the game lifecycle before the protocol has ever driven a
// real board would stack the timer and the game state machine on top of an
// assumption. R7 does that work, once R2 has proved the protocol and the
// lifecycle hooks have something trustworthy to hang on.
//
// The one thing that will eventually need it - re-asserting a maglock's
// resting state at game start - lives in RelayConfigStore.restingStates(),
// which has no callers today, on purpose.
//
// ONE DRIVER PER ROOM, AND WHY IT IS CACHED
//
// The driver serialises commands through a shared lock, so only one frame is
// in flight to a board at a time. Rebuilding a driver per command would throw
// that away and let two concurrent commands interleave their frames. So
// drivers are cached, and invalidate() drops one when its configuration
// changes.
//
// Rooms are independent: a board that is unplugged in Jackpot fails Jackpot's
// commands and does not touch Gold Heist.

const LOG_PREFIX = "[Relay]";

// A reachability probe is a TCP connect and nothing else, so it can be short.
const CONNECT_TIMEOUT_MS = 2000;

const AUDIT_FILENAME = "relay-audit.jsonl";

const MAX_MESSAGE_LENGTH = 300;

// Nothing here assembles a credentialed URL, so there is far less to scrub than
// in the camera equivalent - but an error string from a future transport should
// not be the thing that discovers that. Belt and braces.
function safeMessage(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  const text = typeof value === "string" ? value : String(value.message || value);
  const scrubbed = text.replace(/\/\/[^/\s@]*:[^/\s@]*@/g, "//<redacted>@");
  return scrubbed.length > MAX_MESSAGE_LENGTH ? `${scrubbed.slice(0, MAX_MESSAGE_LENGTH)}...` : scrubbed;
}

// Default reachability probe. Injectable so no test opens a socket.
function tcpProbe({ host, port, timeoutMs = CONNECT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ ...result, ms: Date.now() - started });
    };
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: `No answer from ${host}:${port} within ${timeoutMs}ms.` }));
    socket.on("error", (err) => finish({ ok: false, error: safeMessage(err, "Connection failed.") }));
    socket.on("connect", () => finish({ ok: true }));
  });
}

class RelayService {
  // `userDataPath` and `safeStorage` are passed in rather than read from
  // Electron here, so the relay modules stay testable and free of an Electron
  // import - the same arrangement CameraService uses.
  //
  // `createTransport` and `probe` are injectable for the same reason: the unit
  // tests drive the real driver over a recording transport and never touch the
  // network.
  constructor({
    userDataPath,
    safeStorage = null,
    createTransport = createTcpRelayTransport,
    probe = tcpProbe,
    now = () => new Date(),
  } = {}) {
    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;
    this.createTransport = createTransport;
    this.probe = probe;
    this.now = now;

    // roomId -> RelayConfigStore
    this.stores = new Map();
    // roomId -> { driver, transport }
    this.drivers = new Map();
    // roomId -> Map(channelId -> { state, at, error? })
    //
    // A MEMORY OF WHAT WAS SENT. Never a reading - the protocol is write-only
    // and the board reports nothing. It is in memory only, so after a restart
    // every channel is honestly unknown rather than confidently wrong.
    this.commanded = new Map();
  }

  // ---- per-room objects ---------------------------------------------------

  storeFor(room) {
    if (!room) throw new Error("RelayService needs a room.");
    const existing = this.stores.get(room.id);
    if (existing) return existing;
    const store = new RelayConfigStore({
      userDataPath: this.userDataPath,
      safeStorage: this.safeStorage,
      room,
    });
    store.ensureLoaded();
    this.stores.set(room.id, store);
    return store;
  }

  // Builds the driver if this room does not have one. Returns
  // { ok: true, driver } or { ok: false, error } - never throws, so a room with
  // a missing password or a disabled board degrades to a message.
  driverFor(room) {
    const cached = this.drivers.get(room.id);
    if (cached) return { ok: true, driver: cached.driver };

    const store = this.storeFor(room);
    const built = store.buildDriverOptions();
    if (!built.ok) return { ok: false, error: built.error };

    const transport = this.createTransport({
      host: built.options.host,
      port: built.options.port,
      password: built.options.password,
    });

    const driver = new LonhandOutputDriver({
      transport,
      channels: built.options.channels,
      audit: (entry) => this.#writeAudit(room, entry),
      now: this.now,
    });

    this.drivers.set(room.id, { driver, transport });
    return { ok: true, driver };
  }

  // Drop a room's cached driver so the next command rebuilds it from current
  // configuration. R5 calls this after any config or password change - a driver
  // holds a channel map and a password captured when it was built.
  async invalidate(roomId) {
    this.stores.delete(roomId);
    const cached = this.drivers.get(roomId);
    if (!cached) return;
    this.drivers.delete(roomId);
    try {
      await cached.driver.close();
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not close the driver for room ${roomId}:`, safeMessage(error));
    }
  }

  // ---- commands -----------------------------------------------------------

  // context: { actor, origin: "on-site" | "remote", reason }
  async setOutput(room, channelId, state, context = {}) {
    return this.#command(room, channelId, context, (driver) => driver.setOutput(channelId, state), state);
  }

  async pulseOutput(room, channelId, ms, context = {}) {
    // A pulse ends off, whatever it did in between.
    return this.#command(room, channelId, context, (driver) => driver.pulseOutput(channelId, ms), "off");
  }

  async #command(room, channelId, context, run, endState) {
    const store = this.storeFor(room);

    // The gate lives in the store, and every command passes through it here -
    // one place, so the web client in R5 cannot route around it.
    const allowed = store.canFire(channelId);
    if (!allowed.ok) return { ok: false, error: allowed.reason };

    const built = this.driverFor(room);
    if (!built.ok) return { ok: false, error: built.error };

    // Every field here lands verbatim in the audit line (the driver spreads
    // its context into the entry). The transport layer builds this from what
    // the SERVER knows about the connection, never from client arguments -
    // see the note at the top of ipc/relayHandlers.js.
    //
    // `actor` is null in practice today: authentication is a single shared
    // passphrase, so ScreenGod genuinely cannot say who pressed a button.
    // Recording origin, client address and role is honest; inventing a name
    // would not be.
    const driver = built.driver.withContext({
      actor: context.actor ?? null,
      origin: context.origin,
      client: context.client ?? null,
      role: context.role ?? null,
      reason: context.reason,
    });

    const at = this.now().toISOString();
    try {
      await run(driver);
      this.#remember(room.id, channelId, { state: endState, at });
      return { ok: true, channel: channelId, state: endState, at };
    } catch (error) {
      // A failed send tells us nothing about what the board did with whatever
      // bytes arrived, so the remembered state becomes unknown rather than
      // staying confidently stale.
      const message = safeMessage(error, "The relay command failed.");
      this.#remember(room.id, channelId, { state: "unknown", at, error: message });
      return { ok: false, error: message };
    }
  }

  // Bring every held channel to its resting state.
  //
  // HUMAN-INITIATED ONLY. R4's rule that this service never acts on its own
  // still stands: nothing here runs on a timer, at app start, or off the game
  // clock. This runs because somebody opened the relay screen.
  //
  // `onlyUnknown` is the whole safety of it. A channel ScreenGod has already
  // commanded this session is left alone, so opening the panel mid-game to
  // release one thing cannot silently re-lock what a team has already earned.
  // Only channels still reading "unknown" - nothing sent since startup - are
  // asserted, which is exactly the case where "everything is locked" is a
  // useful thing to establish and a harmless one to establish.
  //
  // Props are never included: restingStates() omits them, and firing every
  // prop when a screen opens would set the whole room off.
  async applyRestingStates(room, context = {}, { onlyUnknown = true } = {}) {
    const store = this.storeFor(room);
    const wanted = store.restingStates();
    const commanded = this.commanded.get(room.id) || new Map();
    const results = [];

    for (const [channelId, state] of Object.entries(wanted)) {
      const last = commanded.get(channelId);
      if (onlyUnknown && last && (last.state === "on" || last.state === "off")) {
        results.push({ channel: channelId, skipped: "already commanded this session" });
        continue;
      }

      // A gated door is skipped, not attempted. Expected, not an error: an
      // unsigned door cannot be driven at all, so it cannot be locked either.
      const allowed = store.canFire(channelId);
      if (!allowed.ok) {
        results.push({ channel: channelId, skipped: allowed.reason });
        continue;
      }

      const result = await this.setOutput(room, channelId, state, context);
      results.push({ channel: channelId, state, ...result });
    }

    return results;
  }

  // ---- reads --------------------------------------------------------------

  // A TCP connect and nothing more.
  //
  // REACHABILITY IS NOT HEALTH. Connecting proves a socket opened. It does not
  // prove the board understood a frame, that a relay moved, or that anything is
  // wired where the config says it is. There is no status read in this protocol
  // and nothing here should ever imply otherwise.
  async testConnection(room) {
    const store = this.storeFor(room);
    const board = store.getBoard();
    if (!board) return { ok: false, error: "No relay board is configured for this room." };
    const result = await this.probe({ host: board.host, port: board.port });
    return result.ok
      ? { ok: true, ms: result.ms, note: "A socket opened. This does not prove the board understood anything." }
      : { ok: false, error: result.error, ms: result.ms };
  }

  // Everything a renderer needs, and nothing it must not have. No password, no
  // ciphertext, no host credentials of any kind.
  getStatus(room) {
    const store = this.storeFor(room);
    const board = store.getBoard();
    const commanded = this.commanded.get(room.id) || new Map();

    return {
      roomId: room.id,
      configured: !!board,
      enabled: store.isServiceEnabled(),
      hasPassword: store.hasPassword(),
      board: board ? { name: board.name, host: board.host, port: board.port, mac: board.mac } : null,
      channels: store.listChannels().map((channel) => {
        const last = commanded.get(channel.id) || null;
        return {
          ...channel,
          // "commandedState" and not "state", everywhere, all the way up. It is
          // what we last SENT. Nothing here has ever read a board.
          commandedState: last ? last.state : "unknown",
          commandedAt: last ? last.at : null,
          canFire: store.canFire(channel.id).ok,
        };
      }),
    };
  }

  // The tail of this room's audit log, newest first.
  //
  // "Did that actually fire?" is the question a GM has mid-game, and the honest
  // answer is only ever "here is what was sent, and when". Reads the whole file
  // and keeps the last `limit` lines - these are one game's worth of short
  // lines, not a stream, and a GM opening the panel is not a hot path.
  //
  // A malformed line is skipped rather than throwing: a half-written last line
  // is exactly what a crash mid-append leaves behind, and that is the moment
  // someone most wants to read the log.
  readAudit(room, limit = 50) {
    const file = path.join(room.folderPath, AUDIT_FILENAME);
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      console.error(`${LOG_PREFIX} Could not read the relay audit log:`, safeMessage(error));
      return [];
    }

    // Two lines are written per frame - the intent, then the outcome - sharing
    // an id. Fold them so a caller sees ONE entry per frame carrying how it
    // actually turned out. Map.set keeps the first insertion position, so the
    // folded list stays in command order.
    //
    // A frame with only a "pending" line survives as pending: ScreenGod stopped
    // between writing the intent and learning the outcome, and that is honestly
    // unknown. It must never be folded away or read as success.
    const byFrame = new Map();
    let unkeyed = 0;

    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        // Skip it. A half-written last line is exactly what a crash mid-append
        // leaves, and that is the moment someone most wants to read the log.
        continue;
      }
      // Lines from before outcomes existed have no id. Keep each on its own
      // key so nothing collapses, and let them read as unknown.
      const key = entry && entry.id ? entry.id : `legacy-${(unkeyed += 1)}`;
      byFrame.set(key, entry);
    }

    return [...byFrame.values()].slice(-limit).reverse();
  }

  // ---- lifecycle ----------------------------------------------------------

  async close() {
    const roomIds = [...this.drivers.keys()];
    for (const roomId of roomIds) await this.invalidate(roomId);
    this.stores.clear();
    this.commanded.clear();
  }

  // ---- internals ----------------------------------------------------------

  #remember(roomId, channelId, entry) {
    let forRoom = this.commanded.get(roomId);
    if (!forRoom) {
      forRoom = new Map();
      this.commanded.set(roomId, forRoom);
    }
    forRoom.set(channelId, entry);
  }

  // One JSON line per command, in the room's own folder beside history.txt,
  // because a relay command IS room history. Carries the frame that was sent,
  // who sent it and from where - and no secret: the password is never part of
  // an audit entry, only of the handshake the transport writes.
  //
  // Best-effort by design. A full disk must not stop a GM unlocking a cabinet.
  #writeAudit(room, entry) {
    try {
      room.ensureFolder();
      fs.appendFileSync(path.join(room.folderPath, AUDIT_FILENAME), `${JSON.stringify(entry)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not append to the relay audit log:`, safeMessage(error));
    }
  }
}

module.exports = { RelayService, safeMessage, tcpProbe, AUDIT_FILENAME };
