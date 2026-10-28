const fs = require("fs");
const net = require("net");
const path = require("path");

const { RelayConfigStore, credentialKey, normalizeBoardNumber } = require("./relayConfigStore.js");
const { LonhandOutputDriver } = require("./lonhandDriver.js");
const { createTcpRelayTransport } = require("./lonhandTcp.js");
const { createHttpStatusReader } = require("./lonhandHttp.js");

// Phase R4 (RELAY_PLAN.md): the relay service.
//
// Owns one driver per BOARD (a room has one board, or two if the operator added
// a second), builds them lazily from each room's config store,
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
// ONE DRIVER PER BOARD, AND WHY IT IS CACHED
//
// The driver serialises commands through a shared lock, so only one frame is
// in flight to a board at a time. Rebuilding a driver per command would throw
// that away and let two concurrent commands interleave their frames. So
// drivers are cached, and invalidate() drops one when its configuration
// changes.
//
// Rooms are independent: a board that is unplugged in Jackpot fails Jackpot's
// commands and does not touch Gold Heist.
//
// TWO BOARDS IN A ROOM. Anything that is per board - the driver and its
// transport, the HTTP status read, what the board last reported (`observed`) -
// is keyed by boardKey(): the bare room id for board 1 (as it always was) and
// "<roomId>#2" for board 2. Anything that is per CHANNEL - `commanded`, the
// audit's semanticChannel - stays keyed by channel id, because ids are unique
// per room. A command resolves its channel's board through the store, so a
// board-2 channel can never be sent down the board-1 socket. Each board has its
// own lock queue: the two boards are independent devices, so a slow frame to
// one does not hold up the other.

const LOG_PREFIX = "[Relay]";

// A reachability probe is a TCP connect and nothing else, so it can be short.
const CONNECT_TIMEOUT_MS = 2000;

// The board's web server, where the status read lives. Not board.port - that is
// the command socket on 8899, which cannot be asked anything.
const HTTP_STATUS_PORT = 80;

// Key for per-board maps. Board 1 keeps the bare room id; same convention as
// the credentials file (see credentialKey in relayConfigStore.js).
function boardKey(roomId, boardNumber = 1) {
  return credentialKey(roomId, boardNumber);
}

const AUDIT_FILENAME = "relay-audit.jsonl";

// How far back to replay the audit when rebuilding a room's commanded memory.
// One game's worth of commands is a handful of lines per channel, so this is
// generous by a wide margin and still one small file read.
const HYDRATE_LIMIT = 500;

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
    createStatusReader = createHttpStatusReader,
    probe = tcpProbe,
    now = () => new Date(),
  } = {}) {
    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;
    this.createTransport = createTransport;
    this.createStatusReader = createStatusReader;
    this.probe = probe;
    this.now = now;

    // roomId -> RelayConfigStore
    this.stores = new Map();
    // boardKey(roomId, board) -> { driver, transport }
    this.drivers = new Map();
    // roomId -> Map(channelId -> { state, at, error? })
    //
    // A MEMORY OF WHAT WAS SENT, and of what the board said back. Never a
    // sensor reading: the board acknowledges a command and reports the state it
    // believes a channel is in, but nothing in this system can see a relay
    // move or a door open.
    //
    // Rebuilt from the audit log on first use for a room, so it survives a
    // restart - see #commandedFor(). Before that it lived only in memory, which
    // meant every restart made every channel unknown, and the lock sweep then
    // re-locked cabinets a team had already opened.
    this.commanded = new Map();

    // boardKey(roomId, board) -> { outputs, mask, modes, at } | { error, at }
    //
    // THE OTHER KIND OF FACT. Where `commanded` remembers what we SENT, this
    // holds what the BOARD SAID when it was last asked - over the HTTP bridge
    // on port 80, not the command socket on 8899. See lonhandStatus.js.
    //
    // The two are deliberately kept apart and never merged. They disagree for
    // real reasons worth seeing: someone drove a channel from the vendor app, a
    // Mode 2 input button flipped a relay in firmware underneath us, or the
    // board lost power and came back. Collapsing them into one "state" would
    // throw that disagreement away, and the disagreement is the useful part.
    //
    // It is still only the COIL. A set bit means a relay is energised. It is not
    // a sensor and it cannot tell you a door opened.
    //
    // Never read by applyRestingStates(). See the comment there.
    this.observed = new Map();

    // roomIds whose memory has been rebuilt from disk. Rebuilding is a file
    // read, so it happens once per room per process, not per call.
    this.hydrated = new Set();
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
  driverFor(room, boardNumber = 1) {
    const number = normalizeBoardNumber(boardNumber);
    const key = boardKey(room.id, number);
    const cached = this.drivers.get(key);
    if (cached) return { ok: true, driver: cached.driver };

    const store = this.storeFor(room);
    const built = store.buildDriverOptions(number);
    if (!built.ok) return { ok: false, error: built.error };

    const transport = this.createTransport({
      host: built.options.host,
      port: built.options.port,
      password: built.options.password,
    });

    const driver = new LonhandOutputDriver({
      transport,
      channels: built.options.channels,
      // Every line says which board it went to. Stamped here, on the way out,
      // so it covers every path (a button, the lock sweep) with one line.
      audit: (entry) => this.#writeAudit(room, { ...entry, board: number }),
      now: this.now,
    });

    this.drivers.set(key, { driver, transport });
    return { ok: true, driver };
  }

  // Drop a room's cached drivers (both boards) so the next command rebuilds it from current
  // configuration. R5 calls this after any config or password change - a driver
  // holds a channel map and a password captured when it was built.
  async invalidate(roomId) {
    this.stores.delete(roomId);
    for (const key of [boardKey(roomId, 1), boardKey(roomId, 2)]) {
      const cached = this.drivers.get(key);
      if (!cached) continue;
      this.drivers.delete(key);
      try {
        await cached.driver.close();
      } catch (error) {
        console.error(`${LOG_PREFIX} Could not close the driver for ${key}:`, safeMessage(error));
      }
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

    // The channel's own board. canFire() above already proved the channel
    // exists, so this cannot be null.
    const boardNumber = store.getChannel(channelId).board;
    const built = this.driverFor(room, boardNumber);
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
      this.#remember(room, channelId, { state: endState, at });
      return { ok: true, channel: channelId, board: boardNumber, state: endState, at };
    } catch (error) {
      // A failed send tells us nothing about what the board did with whatever
      // bytes arrived, so the remembered state becomes unknown rather than
      // staying confidently stale.
      const message = safeMessage(error, "The relay command failed.");
      this.#remember(room, channelId, { state: "unknown", at, error: message });
      return { ok: false, error: message };
    }
  }

  // Bring every held channel to its resting state.
  //
  // Called by a human opening the relay screen, AND once at app start
  // (relay/startupAssert.js) so a restart leaves each room in its known state
  // instead of whatever the boards happened to be latched to. That startup
  // call reverses R4's original "never acts on its own" rule - deliberately,
  // on the operator's ask. Nothing here runs on a timer or off the game clock.
  //
  // It does NOT consult this.observed, and must not be changed to. A board
  // reading is the truth about a coil right now, which sounds like exactly what
  // this wants and is exactly the wrong input. A power blip reads as "every
  // maglock is off"; feeding that here would make a restart re-lock every door a
  // team had earned, which is the failure this method already exists to avoid.
  // Resting states answer "what did we intend", and intent lives in `commanded`.
  //
  // `onlyUnknown` is the whole safety of it. A channel ScreenGod has already
  // commanded this session is left alone, so opening the panel mid-game to
  // release one thing cannot silently re-lock what a team has already earned.
  // Only channels still reading "unknown" - nothing sent since startup - are
  // asserted, which is exactly the case where "everything is locked" is a
  // useful thing to establish and a harmless one to establish.
  //
  // At app start every channel reads unknown, so the startup call asserts all
  // of them. That is the intent there, and it is also why restarting mid-game
  // is not a neutral act: a door a team had earned goes back to resting.
  async applyRestingStates(room, context = {}, { onlyUnknown = true } = {}) {
    const store = this.storeFor(room);
    const wanted = store.restingStates();
    const commanded = this.#commandedFor(room);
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
  async testConnection(room, boardNumber = 1) {
    const store = this.storeFor(room);
    const board = store.getBoard(boardNumber);
    if (!board) return { ok: false, error: "No relay board is configured for this room." };
    const result = await this.probe({ host: board.host, port: board.port });
    return result.ok
      ? { ok: true, ms: result.ms, note: "A socket opened. This does not prove the board understood anything." }
      : { ok: false, error: result.error, ms: result.ms };
  }

  // Ask the board what state its relays are actually in.
  //
  // This is the one thing in this service that READS. It goes out over the
  // board's HTTP bridge on port 80 - a different path entirely from the command
  // socket on 8899, which has no status read - and caches the answer in
  // this.observed for getStatus() to report. See lonhandStatus.js for the wire
  // format and for why only UWHEXVAL=0 may ever be sent.
  //
  // Never throws: a board that is off, unreachable or rejecting credentials is a
  // Tuesday, and the panel needs a message rather than an exception.
  //
  // The credential is the SAME board password used for the 8899 handshake. On
  // this hardware the web login and the command-socket password are the same
  // "device password", but that is an assumption, not a measurement - if a board
  // ever 401s while commands still work, that is the assumption breaking, and
  // the config store needs a second field rather than a workaround here.
  //
  // Room-wide: reads board 1 and, if the room has one, board 2. The reply is
  // board 1's own result (outputs, mask, modes, at - the shape callers already
  // know) with `board2: <that board's result>` added when there is a second
  // board. `ok` is true only if every configured board was read; a failure on
  // board 2 alone leaves board 1's readings in place and names board 2 in
  // `error`.
  async readBoardState(room) {
    const first = await this.#readOneBoard(room, 1);
    if (!this.storeFor(room).getBoard(2)) return first;

    const second = await this.#readOneBoard(room, 2);
    const result = { ...first, board2: second, ok: first.ok && second.ok };
    if (first.ok && !second.ok) result.error = `Board 2: ${second.error}`;
    return result;
  }

  async #readOneBoard(room, boardNumber) {
    const store = this.storeFor(room);
    const key = boardKey(room.id, boardNumber);
    const board = store.getBoard(boardNumber);
    if (!board) return { ok: false, error: "No relay board is configured for this room." };

    const built = store.buildDriverOptions(boardNumber);
    if (!built.ok) return { ok: false, error: built.error };

    const reader = this.createStatusReader({
      host: board.host,
      // Port 80, not board.port. board.port is the command socket; the status
      // bridge is the board's ordinary web server and is not configurable in
      // its firmware.
      port: HTTP_STATUS_PORT,
      password: built.options.password,
    });

    const result = await reader.read();
    const at = this.now().toISOString();

    if (!result.ok) {
      this.observed.set(key, { error: result.error, at });
      return { ok: false, error: result.error, at };
    }

    const entry = { outputs: result.outputs, mask: result.mask, modes: result.modes, at };
    this.observed.set(key, entry);
    return { ok: true, ...entry };
  }

  // Everything a renderer needs, and nothing it must not have. No password, no
  // ciphertext, no host credentials of any kind.
  getStatus(room) {
    const store = this.storeFor(room);
    const board = store.getBoard();
    const board2 = store.getBoard(2);
    const commanded = this.#commandedFor(room);
    const observed = this.observed.get(boardKey(room.id, 1)) || null;
    const observed2 = this.observed.get(boardKey(room.id, 2)) || null;

    return {
      roomId: room.id,
      configured: !!board,
      enabled: store.isServiceEnabled(),
      hasPassword: store.hasPassword(),
      board: board ? { name: board.name, host: board.host, port: board.port, mac: board.mac } : null,
      // The optional second board, with its own password flag and its own
      // read result. null when the room has only one board.
      board2: board2 ? { name: board2.name, host: board2.host, port: board2.port, mac: board2.mac } : null,
      hasPassword2: board2 ? store.hasPassword(2) : false,
      observedAt: observed ? observed.at : null,
      observedError: observed && observed.error ? observed.error : null,
      observedAt2: observed2 ? observed2.at : null,
      observedError2: observed2 && observed2.error ? observed2.error : null,
      channels: store.listChannels().map((channel) => {
        const last = commanded.get(channel.id) || null;
        // A channel's reading comes from ITS board's read. Channel 3 on board
        // 2 is a different relay from channel 3 on board 1.
        const fromBoard = channel.board === 2 ? observed2 : observed;
        return {
          ...channel,
          // "commandedState" and not "state", everywhere, all the way up. It is
          // what we last SENT. Nothing here has ever read a board.
          commandedState: last ? last.state : "unknown",
          commandedAt: last ? last.at : null,
          // What the board said when last asked, or "unknown" if it has not been
          // asked, the read failed, or this channel is past the eight the HTTP
          // bridge reports. A separate field from commandedState on purpose -
          // see this.observed in the constructor.
          observedState:
            fromBoard && fromBoard.outputs && fromBoard.outputs[channel.channel]
              ? fromBoard.outputs[channel.channel]
              : "unknown",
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
    // Driver keys are board keys ("<roomId>" or "<roomId>#2"); invalidate()
    // takes the room id and drops both boards.
    const roomIds = new Set([...this.drivers.keys()].map((key) => key.replace(/#2$/, "")));
    for (const roomId of roomIds) await this.invalidate(roomId);
    this.stores.clear();
    this.commanded.clear();
    this.hydrated.clear();
  }

  // ---- internals ----------------------------------------------------------

  // This room's commanded memory, rebuilt from the audit log the first time it
  // is asked for.
  //
  // The audit is already a durable, append-only record of every command and how
  // it turned out, so there is no second file to keep in step with it - the
  // log IS the record, and replaying it is how the memory comes back.
  //
  // WHAT THIS DOES NOT SURVIVE, and cannot: the board losing power while
  // ScreenGod was down. Maglocks hold only while energised, so a blip drops
  // them, and this memory would then report "locked" for a cabinet that is
  // sitting open. There is no way to detect that - the board has no uptime we
  // can read and no sensor to contradict us. The honest summary is that this
  // remembers what WE did, not what happened.
  #commandedFor(room) {
    const existing = this.commanded.get(room.id);
    if (existing && this.hydrated.has(room.id)) return existing;

    const forRoom = existing || new Map();
    this.commanded.set(room.id, forRoom);
    this.hydrated.add(room.id);

    // Oldest first, so later commands overwrite earlier ones.
    for (const entry of this.readAudit(room, HYDRATE_LIMIT).reverse()) {
      const channelId = entry && entry.semanticChannel;
      if (!channelId) continue;

      // An intent with no resolution says only that we stopped before finding
      // out, and a failure says the bytes never left. Neither is evidence of a
      // state, so both land as unknown rather than being skipped - skipping
      // would leave an older, more confident entry standing.
      if (entry.outcome === "pending" || entry.outcome === "failed") {
        forRoom.set(channelId, { state: "unknown", at: entry.at, error: entry.error });
        continue;
      }

      // boardState is what the board said; entry.state is what we asked for.
      // Prefer the board's word where we have it.
      const state = entry.boardState || entry.state;
      if (state === "on" || state === "off") forRoom.set(channelId, { state, at: entry.at });
    }

    return forRoom;
  }

  #remember(room, channelId, entry) {
    this.#commandedFor(room).set(channelId, entry);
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

module.exports = { RelayService, boardKey, safeMessage, tcpProbe, AUDIT_FILENAME };
