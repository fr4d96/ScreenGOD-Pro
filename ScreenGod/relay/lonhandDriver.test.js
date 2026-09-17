// Ported from packages/shared/src/hardware/lonhand-driver.test.ts.
// vitest -> node:test. Run with:  npm test
//
// NO TEST IN THIS FILE OPENS A SOCKET. Every driver here is handed the
// recording transport; lonhandTcp.js is never constructed.

const test = require("node:test");
const assert = require("node:assert/strict");

const { LonhandOutputDriver, createRecordingTransport } = require("./lonhandDriver.js");
const { RelayProtocolError } = require("./lonhandProtocol.js");

// The PoW Room 2 names read off the vendor app, with channel numbers INVENTED
// for the test. The real numbers are unknown until the Phase R2 bench test -
// see RELAY_PLAN.md. Nothing here should be copied into a room config.
const CHANNELS = {
  "lock.horse-heads": 1,
  "lock.card-readers": 2,
  "lock.piano-door": 3,
  "lock.bomb": 4,
  "lock.pedestal": 5,
};

function makeDriver(overrides = {}) {
  const transport = overrides.transport ?? createRecordingTransport();
  const driver = new LonhandOutputDriver({
    transport,
    channels: CHANNELS,
    sleep: async () => {},
    ...overrides,
  });
  return { driver, transport };
}

test("LonhandOutputDriver", async (t) => {
  await t.test("sends a well-formed frame for a semantic channel", async () => {
    const { driver, transport } = makeDriver();
    await driver.setOutput("lock.horse-heads", "on");
    assert.deepEqual(transport.frames, ["55 aa 00 03 00 02 01 06"]);
  });

  await t.test("maps every configured semantic channel to its physical channel", async () => {
    const { driver, transport } = makeDriver();
    for (const name of Object.keys(CHANNELS)) {
      await driver.setOutput(name, "on");
    }
    const channelBytes = transport.frames.map((hex) => Number.parseInt(hex.split(" ")[6], 16));
    assert.deepEqual(channelBytes, Object.values(CHANNELS));
  });

  await t.test("accepts a bare channel number for bench testing", async () => {
    const { driver, transport } = makeDriver();
    await driver.setOutput("7", "on");
    assert.equal(Number.parseInt(transport.frames[0].split(" ")[6], 16), 7);
  });

  await t.test("refuses an unmapped semantic channel instead of guessing", async () => {
    const { driver, transport } = makeDriver();
    await assert.rejects(() => driver.setOutput("door.vault.maglock", "on"), RelayProtocolError);
    assert.deepEqual(transport.frames, []);
  });

  await t.test("refuses a bare channel outside 1..16", async () => {
    const { driver } = makeDriver();
    await assert.rejects(() => driver.setOutput("17", "on"), RelayProtocolError);
    await assert.rejects(() => driver.setOutput("0", "on"), RelayProtocolError);
  });

  await t.test("pulses on then off", async () => {
    const { driver, transport } = makeDriver();
    await driver.pulseOutput("lock.bomb", 250);
    assert.deepEqual(transport.frames, ["55 aa 00 03 00 02 04 09", "55 aa 00 03 00 01 04 08"]);
  });

  await t.test("waits the requested duration between on and off", async () => {
    const waits = [];
    const { driver } = makeDriver({
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await driver.pulseOutput("lock.bomb", 750);
    assert.deepEqual(waits, [750]);
  });

  // A crash mid-pulse must not leave a channel energised.
  await t.test("still sends the off frame if the wait rejects", async () => {
    const { driver, transport } = makeDriver({
      sleep: async () => {
        throw new Error("interrupted");
      },
    });
    await assert.rejects(() => driver.pulseOutput("lock.bomb", 100), /interrupted/);
    assert.deepEqual(transport.frames, ["55 aa 00 03 00 02 04 09", "55 aa 00 03 00 01 04 08"]);
  });

  await t.test("refuses a pulse longer than the safety limit", async () => {
    const { driver, transport } = makeDriver();
    await assert.rejects(() => driver.pulseOutput("lock.bomb", 30001), RelayProtocolError);
    assert.deepEqual(transport.frames, []);
  });

  await t.test("refuses a non-positive or nonsense pulse", async () => {
    const { driver } = makeDriver();
    for (const bad of [0, -1, NaN, Infinity]) {
      await assert.rejects(() => driver.pulseOutput("lock.bomb", bad), RelayProtocolError);
    }
  });

  // Only one client may hold a board's connection, so a pulse must not be
  // interleaved with another command's frames.
  await t.test("serialises concurrent commands - one client, one connection", async () => {
    const transport = createRecordingTransport();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const driver = new LonhandOutputDriver({
      transport,
      channels: CHANNELS,
      sleep: () => gate,
    });

    const pulse = driver.pulseOutput("lock.horse-heads", 100);
    const other = driver.setOutput("lock.bomb", "on");
    release();
    await Promise.all([pulse, other]);

    assert.deepEqual(transport.frames, [
      "55 aa 00 03 00 02 01 06", // horse-heads on
      "55 aa 00 03 00 01 01 05", // horse-heads off - not interleaved
      "55 aa 00 03 00 02 04 09", // bomb on
    ]);
  });
});

test("relay audit log", async (t) => {
  await t.test("records every command with the frame actually sent", async () => {
    const entries = [];
    const { driver } = makeDriver({
      audit: (e) => entries.push(e),
      now: () => new Date("2026-09-09T18:53:19.000Z"),
    });
    await driver.setOutput("lock.piano-door", "on");

    // Two lines per frame: the intent, then how it turned out.
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((e) => e.outcome), ["pending", "sent"]);
    assert.equal(entries[0].id, entries[1].id, "they share an id so they fold");

    const { id, outcome, boardState, ...record } = entries[1];
    assert.equal(boardState, null, "the recording transport acknowledges nothing");
    assert.deepEqual(record, {
      semanticChannel: "lock.piano-door",
      physicalChannel: 3,
      state: "on",
      frameHex: "55 aa 00 03 00 02 03 08",
      at: "2026-09-09T18:53:19.000Z",
    });
  });

  // The gap this replaced: a command that never reached the board used to look
  // identical in the log to one that did.
  await t.test("a failed send is recorded as failed, with the reason", async () => {
    const entries = [];
    const { driver } = makeDriver({
      audit: (e) => entries.push(e),
      transport: {
        async send() {
          throw new Error("EHOSTUNREACH");
        },
        async close() {},
      },
    });

    await assert.rejects(() => driver.setOutput("lock.bomb", "on"));
    assert.deepEqual(entries.map((e) => e.outcome), ["pending", "failed"]);
    assert.match(entries[1].error, /EHOSTUNREACH/);
    assert.equal(entries[1].id, entries[0].id);
  });

  await t.test("a pulse records both frames, each with its own outcome", async () => {
    const entries = [];
    const { driver } = makeDriver({ audit: (e) => entries.push(e) });
    await driver.pulseOutput("lock.bomb", 10);
    assert.deepEqual(entries.map((e) => e.outcome), ["pending", "sent", "pending", "sent"]);
    assert.deepEqual(entries.map((e) => e.state), ["on", "on", "off", "off"]);
    assert.notEqual(entries[0].id, entries[2].id, "the two frames are distinguishable");
  });

  // A crash between the two writes leaves a pending with no resolution. That
  // is honestly unknown rather than corrupt, and must not be read as success.
  await t.test("an interrupted send leaves only the pending line", async () => {
    const entries = [];
    const { driver } = makeDriver({
      audit: (e) => entries.push(e),
      transport: {
        send: () => new Promise(() => {}), // never settles
        async close() {},
      },
    });
    driver.setOutput("lock.bomb", "on");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(entries.map((e) => e.outcome), ["pending"]);
  });

  await t.test("stamps actor and origin from the command context", async () => {
    const entries = [];
    const { driver } = makeDriver({ audit: (e) => entries.push(e) });
    const session = driver.withContext({ actor: "ana", origin: "remote", reason: "team stuck" });
    await session.setOutput("lock.bomb", "on");
    // Both lines carry the context, so either one stands on its own.
    for (const entry of entries) {
      assert.equal(entry.actor, "ana");
      assert.equal(entry.origin, "remote");
      assert.equal(entry.reason, "team stuck");
    }
  });

  await t.test("shares one command queue between contexts", async () => {
    const transport = createRecordingTransport();
    const { driver } = makeDriver({ transport });
    const a = driver.withContext({ actor: "a" });
    const b = driver.withContext({ actor: "b" });
    await Promise.all([a.pulseOutput("lock.horse-heads", 10), b.setOutput("lock.bomb", "on")]);
    assert.deepEqual(transport.frames, [
      "55 aa 00 03 00 02 01 06",
      "55 aa 00 03 00 01 01 05",
      "55 aa 00 03 00 02 04 09",
    ]);
  });
});

test("acknowledgements", async (t) => {
  // A real board answers with the channel and the state it now believes it is
  // in. The recording transport does not, which is why "sent" still exists.
  function acking(ack) {
    return {
      frames: [],
      async send(frame) {
        this.frames.push(frame);
        return ack;
      },
      async close() {},
    };
  }

  await t.test("an acknowledged command is recorded as confirmed", async () => {
    const entries = [];
    const { driver } = makeDriver({
      transport: acking({ channel: 4, state: "on" }),
      audit: (e) => entries.push(e),
    });
    await driver.setOutput("lock.bomb", "on");
    assert.deepEqual(entries.map((e) => e.outcome), ["pending", "confirmed"]);
    assert.equal(entries[1].boardState, "on");
  });

  await t.test("a transport that acknowledges nothing still reads as sent", async () => {
    const entries = [];
    const { driver } = makeDriver({ audit: (e) => entries.push(e) });
    await driver.setOutput("lock.bomb", "on");
    assert.deepEqual(entries.map((e) => e.outcome), ["pending", "sent"]);
    assert.equal(entries[1].boardState, null);
  });

  // An ack for a different channel means the frame or the board is not what we
  // think, and accepting it quietly would make the log actively misleading.
  await t.test("an acknowledgement for the wrong channel is a failure", async () => {
    const entries = [];
    const { driver } = makeDriver({
      transport: acking({ channel: 9, state: "on" }),
      audit: (e) => entries.push(e),
    });
    await assert.rejects(() => driver.setOutput("lock.bomb", "on"), /acknowledged channel 9/);
    assert.deepEqual(entries.map((e) => e.outcome), ["pending", "failed"]);
  });
});

test("what an acknowledgement still does not prove", async (t) => {
  // The board answering is not the board having a sensor. It reports what it
  // believes it did; nothing here can know a relay moved or a door opened.
  await t.test("exposes no way to read board state", () => {
    const { driver } = makeDriver();
    for (const forbidden of ["readOutput", "getState", "getOutput", "isOn", "status"]) {
      assert.equal(typeof driver[forbidden], "undefined", `${forbidden} must not exist`);
    }
  });

  await t.test("surfaces a transport failure rather than silently succeeding", async () => {
    const { driver } = makeDriver({
      transport: {
        async send() {
          throw new Error("EHOSTUNREACH");
        },
        async close() {},
      },
    });
    await assert.rejects(() => driver.setOutput("lock.bomb", "on"), /EHOSTUNREACH/);
  });

  await t.test("closes the transport", async () => {
    let closed = false;
    const { driver } = makeDriver({
      transport: {
        async send() {},
        async close() {
          closed = true;
        },
      },
    });
    await driver.close();
    assert.equal(closed, true);
  });
});
