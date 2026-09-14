// The LonHand output driver: the thing game logic actually calls.
//
// Ported from packages/shared/src/hardware/lonhand-driver.ts. TypeScript ->
// CommonJS; behaviour unchanged. The TypeScript interfaces (OutputDriver,
// RelayTransport) survive here as documented shapes rather than checked types.
//
// TRANSPORT SEAM - the reason this file does not require("net")
//
// The driver is handed something that can deliver bytes. Production passes the
// TCP transport; tests pass a recorder that appends to an array. No test in
// this repo opens a socket.
//
// That seam is not academic tidiness. Per RELAY_PLAN.md there is a live doubt
// about whether these boards speak TCP at all - the vendor app addresses them
// by MAC, which hints at UDP. If the Phase R2 packet capture says UDP, the fix
// is one new transport file. Nothing in this driver, and nothing in game logic,
// changes.
//
// CHANNEL NAMES
//
// Callers address channels SEMANTICALLY - "lock.horse-heads", "door.exit" -
// and the map from name to physical channel number lives in the room's config.
// Rewiring a lock is then a config edit, not a code change. A bare number as a
// string ("7") is accepted as an escape hatch for the bench tool.

const {
  encodeRelayFrame,
  formatFrameHex,
  RelayProtocolError,
} = require("./lonhandProtocol.js");

// Refuse pulses longer than this. Guards against a typo holding a magnet - or
// a maglock - energised for an hour.
const DEFAULT_MAX_PULSE_MS = 30000;

const defaultSleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// One line per relay command: actor, channel, timestamp, and whether it came
// from on-site or remote. The driver only knows the lower half - `actor` and
// `origin` are stamped by whoever owns the session, via withContext().
//
// Shape of an audit entry:
//   { semanticChannel, physicalChannel, state, frameHex, at, actor?, origin?, reason? }

// TWO audit entries per frame, sharing an `id`.
//
// The first is written BEFORE the transport runs, with outcome "pending". The
// second is written after it settles, with "sent" or "failed". Both carry the
// full record, so every line stands on its own and folding them is just "the
// last line for an id wins".
//
// Why not one line written afterwards: it disappears entirely if the process
// dies mid-send, and the audit's whole job is the rare bad case. Why not one
// written only before: that was the original behaviour, and it made a command
// that never reached the board look exactly like one that did, which undercut
// the log's purpose. RELAY_PLAN.md recorded that as a known gap; this is it
// closed.
//
// A "pending" with no resolution is therefore meaningful rather than corrupt:
// ScreenGod stopped between writing the intent and learning the outcome. That
// is honestly unknown, and the panel says so.
//
// Shape of an audit entry:
//   { id, outcome, semanticChannel, physicalChannel, state, frameHex, at,
//     actor?, origin?, reason?, error? }

// Enough to distinguish frames within one log file, which is all folding needs.
let frameCounter = 0;

function nextFrameId() {
  frameCounter += 1;
  return `${Date.now().toString(36)}-${frameCounter.toString(36)}`;
}

class LonhandOutputDriver {
  #transport;
  #channels;
  #audit;
  #sleep;
  #maxPulseMs;
  #now;
  #context = {};

  // Serialises commands. Only one client may ever hold a board's connection, so
  // drivers derived via withContext() share this same lock object rather than
  // each keeping their own queue.
  #lock;

  // options: { transport, channels, audit?, sleep?, maxPulseMs?, now? }
  constructor(options, lock) {
    if (!options || typeof options.transport !== "object" || options.transport === null) {
      throw new TypeError("LonhandOutputDriver requires a transport");
    }
    this.#lock = lock ?? { queue: Promise.resolve() };
    this.#transport = options.transport;
    this.#channels = options.channels ?? {};
    this.#audit = options.audit;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#maxPulseMs = options.maxPulseMs ?? DEFAULT_MAX_PULSE_MS;
    this.#now = options.now ?? (() => new Date());
  }

  // Returns a driver sharing this one's transport and lock, but stamping every
  // audit entry with `context` - who issued the command, and from where. The
  // console creates one per session, so "remote unlock by Ana at 21:04" is
  // recorded without threading an actor through game logic.
  withContext(context) {
    const next = new LonhandOutputDriver(
      {
        transport: this.#transport,
        channels: this.#channels,
        audit: this.#audit,
        sleep: this.#sleep,
        maxPulseMs: this.#maxPulseMs,
        now: this.#now,
      },
      this.#lock,
    );
    next.#context = context ?? {};
    return next;
  }

  // Semantic name, or a bare channel number as a string ("7").
  resolveChannel(channel) {
    const mapped = this.#channels[channel];
    if (mapped !== undefined) return mapped;
    if (/^\d+$/.test(channel)) return Number.parseInt(channel, 10);
    throw new RelayProtocolError(
      `Unknown output channel "${channel}". Add it to the room's channel map (see RELAY_PLAN.md).`,
    );
  }

  async setOutput(channel, state) {
    return this.#enqueue(() => this.#send(channel, state));
  }

  // On, wait, off. Only the bench tool's `fire` uses this now: nothing reachable
  // over the network can pulse, because a pulse ends off and a held maglock
  // that ends off is an open cabinet.
  //
  // The off frame is sent even if the wait is interrupted, so a crash between
  // the two does not leave a channel energised. That is a software guarantee
  // only - the real protection against a stuck output is fail-open wiring.
  async pulseOutput(channel, ms) {
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new RelayProtocolError(`Pulse duration must be a positive number, received ${ms}`);
    }
    if (ms > this.#maxPulseMs) {
      throw new RelayProtocolError(
        `Pulse of ${ms}ms exceeds the ${this.#maxPulseMs}ms safety limit for channel "${channel}"`,
      );
    }
    return this.#enqueue(async () => {
      await this.#send(channel, "on");
      try {
        await this.#sleep(ms);
      } finally {
        await this.#send(channel, "off");
      }
    });
  }

  async close() {
    await this.#lock.queue.catch(() => undefined);
    await this.#transport.close();
  }

  async #send(channel, state) {
    const physicalChannel = this.resolveChannel(channel);
    const frame = encodeRelayFrame(physicalChannel, state);
    const record = {
      id: nextFrameId(),
      semanticChannel: channel,
      physicalChannel,
      state,
      frameHex: formatFrameHex(frame),
      at: this.#now().toISOString(),
      ...this.#context,
    };

    this.#audit?.({ ...record, outcome: "pending" });

    let ack;
    try {
      ack = await this.#transport.send(frame);
    } catch (error) {
      // "failed" means the bytes did not leave this machine. It still does not
      // follow that "sent" means a relay moved - the protocol is write-only and
      // nothing here can ever know that.
      this.#audit?.({
        ...record,
        at: this.#now().toISOString(),
        outcome: "failed",
        error: String((error && error.message) || error),
      });
      throw error;
    }

    // A board that acknowledges tells us the channel it acted on and the state
    // it believes that channel is now in. Verify the channel: an ack for a
    // different one means the frame or the board is not what we think, and
    // quietly accepting it would make the log actively misleading.
    if (ack && ack.channel !== undefined && ack.channel !== physicalChannel) {
      const mismatch = new Error(
        `Relay board acknowledged channel ${ack.channel} for a command sent to channel ${physicalChannel}`,
      );
      this.#audit?.({
        ...record,
        at: this.#now().toISOString(),
        outcome: "failed",
        error: mismatch.message,
      });
      throw mismatch;
    }

    // "confirmed" - the board received it, understood it and reports the
    // channel in `boardState`. Still not proof a relay physically moved, and
    // certainly not that a door opened; a sensor is the only thing that says
    // that. "sent" survives for a transport that returns no acknowledgement.
    this.#audit?.({
      ...record,
      at: this.#now().toISOString(),
      outcome: ack ? "confirmed" : "sent",
      boardState: ack ? ack.state : null,
    });
  }

  #enqueue(task) {
    const run = this.#lock.queue.then(task, task);
    this.#lock.queue = run.catch(() => undefined);
    return run;
  }
}

// The transport tests inject. Records every frame instead of sending it, so a
// test can assert on exactly what would have gone down the wire.
function createRecordingTransport() {
  const frames = [];
  return {
    frames,
    async send(frame) {
      frames.push(formatFrameHex(frame));
    },
    async close() {},
  };
}

module.exports = {
  LonhandOutputDriver,
  createRecordingTransport,
  DEFAULT_MAX_PULSE_MS,
};
