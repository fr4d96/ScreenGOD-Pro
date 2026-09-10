// Phase R4 service tests. Run with:  npm test
//
// NO TEST HERE OPENS A SOCKET. The transport and the reachability probe are
// both injected, and the service drives the real LonhandOutputDriver over a
// recording transport - so what these assert on is the frames that would have
// gone down the wire.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { RelayService, AUDIT_FILENAME } = require("./relayService.js");
const { RelayConfigStore } = require("./relayConfigStore.js");
const { createRecordingTransport } = require("./lonhandDriver.js");

const BOARD = { name: "PoW Room 2", host: "192.168.1.50", port: 8899 };

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`enc:${text}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
  };
}

function makeRoom(rootDir, id) {
  const folderPath = path.join(rootDir, "rooms", id);
  fs.mkdirSync(folderPath, { recursive: true });
  return {
    id,
    folderPath,
    ensureFolder() {
      fs.mkdirSync(folderPath, { recursive: true });
      return folderPath;
    },
  };
}

// A configured room, plus a service whose transports are recorders.
function makeContext({ channels = null, probe = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-svc-"));
  const safeStorage = fakeSafeStorage();
  const room = makeRoom(dir, "pow2");

  const store = new RelayConfigStore({ userDataPath: dir, safeStorage, room });
  store.setBoard({ ...BOARD, password: "hunter2" });
  for (const channel of channels || [
    { id: "prop.bomb", channel: 4, kind: "prop", label: "BOMB" },
    { id: "lock.piano-door", channel: 3, kind: "lock", label: "Piano Door" },
    { id: "door.exit.maglock", channel: 2, kind: "door" },
  ]) {
    const added = store.addChannel(channel);
    assert.equal(added.ok, true, `fixture channel ${channel.id}: ${(added.errors || []).join(" ")}`);
  }

  // One recorder per room, handed out by the injected factory so tests can
  // read back exactly what was sent.
  const transports = new Map();
  const service = new RelayService({
    userDataPath: dir,
    safeStorage,
    createTransport: ({ host, port, password }) => {
      const recorder = createRecordingTransport();
      recorder.builtWith = { host, port, password };
      recorder.closed = false;
      const close = recorder.close.bind(recorder);
      recorder.close = async () => {
        recorder.closed = true;
        return close();
      };
      transports.set(`${host}:${port}`, recorder);
      return recorder;
    },
    probe: probe || (async () => ({ ok: true, ms: 3 })),
  });

  return { dir, room, service, transports, store };
}

test("commands", async (t) => {
  await t.test("a prop sends the frame the driver would send", async () => {
    const { room, service, transports } = makeContext();
    const result = await service.setOutput(room, "prop.bomb", "on", { actor: "ana", origin: "on-site" });
    assert.equal(result.ok, true);
    assert.deepEqual(transports.get("192.168.1.50:8899").frames, ["55 aa 00 03 00 02 04 09"]);
  });

  await t.test("a pulse ends off, and says so", async () => {
    const { room, service, transports } = makeContext();
    const result = await service.pulseOutput(room, "prop.bomb", 20, {});
    assert.equal(result.ok, true);
    assert.equal(result.state, "off");
    assert.deepEqual(transports.get("192.168.1.50:8899").frames, [
      "55 aa 00 03 00 02 04 09",
      "55 aa 00 03 00 01 04 08",
    ]);
  });

  await t.test("a maglock is set and held, not pulsed", async () => {
    const { room, service, transports } = makeContext();
    await service.setOutput(room, "lock.piano-door", "on", {});
    await service.setOutput(room, "lock.piano-door", "off", {});
    assert.deepEqual(transports.get("192.168.1.50:8899").frames, [
      "55 aa 00 03 00 02 03 08",
      "55 aa 00 03 00 01 03 07",
    ]);
  });

  await t.test("the board password reaches the transport and nothing else", async () => {
    const { room, service, transports } = makeContext();
    await service.setOutput(room, "prop.bomb", "on", {});
    assert.equal(transports.get("192.168.1.50:8899").builtWith.password, "hunter2");
    assert.equal(JSON.stringify(service.getStatus(room)).includes("hunter2"), false);
  });
});

test("the gate is enforced by the service, not only by the UI", async (t) => {
  await t.test("an unsigned door is refused and no frame is sent", async () => {
    const { room, service, transports } = makeContext();
    const result = await service.setOutput(room, "door.exit.maglock", "off", {});
    assert.equal(result.ok, false);
    assert.match(result.error, /has not been signed off/);
    assert.equal(transports.size, 0, "no transport was even built");
  });

  await t.test("a signed-off door is allowed", async () => {
    const { room, service, store } = makeContext();
    store.updateChannel("door.exit.maglock", { signedOff: true });
    await service.invalidate(room.id);
    const result = await service.setOutput(room, "door.exit.maglock", "off", {});
    assert.equal(result.ok, true);
  });

  await t.test("an unknown channel is refused", async () => {
    const { room, service } = makeContext();
    const result = await service.setOutput(room, "prop.nope", "on", {});
    assert.equal(result.ok, false);
  });
});

test("commanded state is a memory, not a reading", async (t) => {
  await t.test("starts unknown for every channel", () => {
    const { room, service } = makeContext();
    for (const channel of service.getStatus(room).channels) {
      assert.equal(channel.commandedState, "unknown");
      assert.equal(channel.commandedAt, null);
    }
  });

  await t.test("records what was sent, with a time", async () => {
    const { room, service } = makeContext();
    await service.setOutput(room, "lock.piano-door", "on", {});
    const channel = service.getStatus(room).channels.find((c) => c.id === "lock.piano-door");
    assert.equal(channel.commandedState, "on");
    assert.ok(channel.commandedAt);
  });

  // The important one: a failed send tells us nothing about what the board did.
  await t.test("a failed send makes the channel unknown, not stale", async () => {
    const { room, service } = makeContext();
    await service.setOutput(room, "lock.piano-door", "on", {});

    const cached = service.drivers.get(room.id);
    cached.transport.send = async () => {
      throw new Error("EHOSTUNREACH");
    };

    const result = await service.setOutput(room, "lock.piano-door", "off", {});
    assert.equal(result.ok, false);
    const channel = service.getStatus(room).channels.find((c) => c.id === "lock.piano-door");
    assert.equal(channel.commandedState, "unknown", 'not left showing "on"');
  });

  await t.test("nothing anywhere calls it a state the board reported", () => {
    const { room, service } = makeContext();
    const status = service.getStatus(room);
    for (const channel of status.channels) {
      assert.equal(channel.state, undefined, "there is no bare `state` field to misread");
      assert.ok("commandedState" in channel);
    }
  });
});

test("rooms are independent", async (t) => {
  await t.test("one room's dead board does not affect another", async () => {
    const { dir, room, service, store } = makeContext();

    const other = makeRoom(dir, "jackpot");
    const otherStore = new RelayConfigStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), room: other });
    otherStore.setBoard({ name: "Jackpot Room 3", host: "192.168.1.51", port: 8899, password: "pw" });
    otherStore.addChannel({ id: "prop.dare", channel: 5, kind: "prop" });

    // Break only pow2's board.
    await service.setOutput(room, "prop.bomb", "on", {});
    service.drivers.get(room.id).transport.send = async () => {
      throw new Error("EHOSTUNREACH");
    };

    assert.equal((await service.setOutput(room, "prop.bomb", "off", {})).ok, false);
    assert.equal((await service.setOutput(other, "prop.dare", "on", {})).ok, true);
  });

  await t.test("each room gets its own driver and its own transport", async () => {
    const { dir, room, service, transports } = makeContext();
    const other = makeRoom(dir, "jackpot");
    const otherStore = new RelayConfigStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), room: other });
    otherStore.setBoard({ name: "Jackpot Room 3", host: "192.168.1.51", port: 8899, password: "pw" });
    otherStore.addChannel({ id: "prop.dare", channel: 5, kind: "prop" });

    await service.setOutput(room, "prop.bomb", "on", {});
    await service.setOutput(other, "prop.dare", "on", {});
    assert.equal(transports.size, 2);
  });
});

test("the driver is cached, so commands stay serialised", async (t) => {
  await t.test("repeated commands reuse one driver", async () => {
    const { room, service, transports } = makeContext();
    await service.setOutput(room, "prop.bomb", "on", {});
    const first = service.drivers.get(room.id).driver;
    await service.setOutput(room, "prop.bomb", "off", {});
    assert.equal(service.drivers.get(room.id).driver, first);
    assert.equal(transports.size, 1, "one transport, not one per command");
  });

  // Without the shared lock a pulse's off-frame could be overtaken.
  await t.test("a concurrent command cannot interleave with a pulse", async () => {
    const { room, service, transports } = makeContext();
    const pulse = service.pulseOutput(room, "prop.bomb", 10, {});
    const other = service.setOutput(room, "lock.piano-door", "on", {});
    await Promise.all([pulse, other]);
    assert.deepEqual(transports.get("192.168.1.50:8899").frames, [
      "55 aa 00 03 00 02 04 09",
      "55 aa 00 03 00 01 04 08",
      "55 aa 00 03 00 02 03 08",
    ]);
  });

  await t.test("invalidate drops the driver and closes its transport", async () => {
    const { room, service } = makeContext();
    await service.setOutput(room, "prop.bomb", "on", {});
    const transport = service.drivers.get(room.id).transport;
    await service.invalidate(room.id);
    assert.equal(transport.closed, true);
    assert.equal(service.drivers.has(room.id), false);
  });

  await t.test("a config change is picked up after invalidate", async () => {
    const { room, service, store, transports } = makeContext();
    await service.setOutput(room, "prop.bomb", "on", {});
    store.updateChannel("prop.bomb", { channel: 9 });
    await service.invalidate(room.id);
    await service.setOutput(room, "prop.bomb", "on", {});
    assert.equal(transports.get("192.168.1.50:8899").frames.at(-1), "55 aa 00 03 00 02 09 0e");
  });
});

test("the audit log", async (t) => {
  await t.test("in the room's own folder, folded to one entry per frame", async () => {
    const { room, service } = requireAudit();
    await service.setOutput(room, "prop.bomb", "on", { actor: "ana", origin: "remote", reason: "team stuck" });

    // Two lines land on disk - the intent and the outcome...
    const raw = fs.readFileSync(path.join(room.folderPath, AUDIT_FILENAME), "utf8").trim().split("\n");
    assert.equal(raw.length, 2);

    // ...and a reader sees one entry, carrying how it turned out.
    const entries = service.readAudit(room);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, "sent");
    assert.equal(entries[0].semanticChannel, "prop.bomb");
    assert.equal(entries[0].physicalChannel, 4);
    assert.equal(entries[0].state, "on");
    assert.equal(entries[0].frameHex, "55 aa 00 03 00 02 04 09");
    assert.equal(entries[0].actor, "ana");
    assert.equal(entries[0].origin, "remote");
    assert.equal(entries[0].reason, "team stuck");
  });

  await t.test("a pulse reads back as two frames, each resolved", async () => {
    const { room, service } = requireAudit();
    await service.pulseOutput(room, "prop.bomb", 10, { actor: "ana" });
    const entries = service.readAudit(room);
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((e) => e.outcome), ["sent", "sent"]);
    // Newest first.
    assert.deepEqual(entries.map((e) => e.state), ["off", "on"]);
  });

  // The gap this replaced. A command that never reached the board used to be
  // indistinguishable in the log from one that did.
  await t.test("a failed command reads back as failed, with the reason", async () => {
    const { room, service } = requireAudit();
    await service.setOutput(room, "prop.bomb", "on", {});
    service.drivers.get(room.id).transport.send = async () => {
      throw new Error("EHOSTUNREACH");
    };
    await service.setOutput(room, "prop.bomb", "off", {});

    const entries = service.readAudit(room);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].outcome, "failed", "newest first");
    assert.match(entries[0].error, /EHOSTUNREACH/);
    assert.equal(entries[1].outcome, "sent");
  });

  // ScreenGod stopped between writing the intent and learning the outcome.
  // Unknown is the honest reading; it must not fold away or look like success.
  await t.test("an unresolved intent survives as pending", async () => {
    const { room, service } = requireAudit();
    fs.writeFileSync(
      path.join(room.folderPath, AUDIT_FILENAME),
      `${JSON.stringify({ id: "abc", outcome: "pending", semanticChannel: "prop.bomb", state: "on", at: new Date().toISOString() })}\n`,
    );
    const entries = service.readAudit(room);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, "pending");
  });

  await t.test("a half-written last line does not break the read", async () => {
    const { room, service } = requireAudit();
    await service.setOutput(room, "prop.bomb", "on", {});
    fs.appendFileSync(path.join(room.folderPath, AUDIT_FILENAME), '{"id":"trunc","outc');
    const entries = service.readAudit(room);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].outcome, "sent");
  });

  await t.test("the board password never reaches the log", async () => {
    const { room, service } = requireAudit();
    await service.setOutput(room, "prop.bomb", "on", { actor: "ana" });
    const raw = fs.readFileSync(path.join(room.folderPath, AUDIT_FILENAME), "utf8");
    assert.equal(raw.includes("hunter2"), false);
  });

  function requireAudit() {
    return makeContext();
  }
});

test("applying resting states", async (t) => {
  function stocked() {
    const ctx = makeContext({
      channels: [
        { id: "prop.bomb", channel: 4, kind: "prop", label: "BOMB" },
        { id: "lock.piano-door", channel: 3, kind: "lock", label: "Piano Door" },
        { id: "lock.small-box", channel: 7, kind: "lock", label: "Small Box" },
        { id: "door.exit.maglock", channel: 2, kind: "door" },
      ],
    });
    return ctx;
  }

  await t.test("locks every held channel that is still unknown", async () => {
    const { room, service, transports } = stocked();
    await service.applyRestingStates(room, {});
    // ch3 and ch7 on. Nothing else.
    assert.deepEqual(transports.get("192.168.1.50:8899").frames, [
      "55 aa 00 03 00 02 03 08",
      "55 aa 00 03 00 02 07 0c",
    ]);
  });

  // The whole reason this is safe to run when a screen opens.
  await t.test("leaves a channel already commanded this session alone", async () => {
    const { room, service, transports } = stocked();
    await service.setOutput(room, "lock.piano-door", "off", {});
    transports.get("192.168.1.50:8899").frames.length = 0;

    const applied = await service.applyRestingStates(room, {});
    assert.deepEqual(transports.get("192.168.1.50:8899").frames, ["55 aa 00 03 00 02 07 0c"], "only the untouched one");
    assert.match(
      applied.find((e) => e.channel === "lock.piano-door").skipped,
      /already commanded/,
    );
  });

  await t.test("never fires a prop - that would set the room off", async () => {
    const { room, service, transports } = stocked();
    await service.applyRestingStates(room, {});
    const channelBytes = transports.get("192.168.1.50:8899").frames.map((h) => h.split(" ")[6]);
    assert.equal(channelBytes.includes("04"), false);
  });

  // An unsigned door cannot be driven at all, so it cannot be locked either.
  await t.test("skips a gated door with its reason, and does not fail", async () => {
    const { room, service } = stocked();
    const applied = await service.applyRestingStates(room, {});
    const door = applied.find((e) => e.channel === "door.exit.maglock");
    assert.match(door.skipped, /signed off/);
  });

  await t.test("onlyUnknown false re-asserts everything", async () => {
    const { room, service, transports } = stocked();
    await service.setOutput(room, "lock.piano-door", "off", {});
    transports.get("192.168.1.50:8899").frames.length = 0;
    await service.applyRestingStates(room, {}, { onlyUnknown: false });
    assert.equal(transports.get("192.168.1.50:8899").frames.length, 2);
  });
});

test("commanded state survives a restart", async (t) => {
  // A second service over the same room folder is what a restart looks like:
  // fresh process, empty memory, same audit log on disk.
  function restart(ctx) {
    return new RelayService({
      userDataPath: ctx.dir,
      safeStorage: fakeSafeStorage(),
      createTransport: () => createRecordingTransport(),
      probe: async () => ({ ok: true, ms: 1 }),
    });
  }

  await t.test("a released cabinet is still released after a restart", async () => {
    const ctx = makeContext();
    await ctx.service.setOutput(ctx.room, "lock.piano-door", "off", {});

    const after = restart(ctx);
    const channel = after.getStatus(ctx.room).channels.find((c) => c.id === "lock.piano-door");
    assert.equal(channel.commandedState, "off", "not unknown");
  });

  // The actual fix. Before this, a restart made everything unknown and the
  // lock sweep then re-locked a cabinet the team had already opened.
  await t.test("the lock sweep no longer re-locks what a team opened", async () => {
    const ctx = makeContext();
    await ctx.service.setOutput(ctx.room, "lock.piano-door", "off", {});

    const after = restart(ctx);
    const applied = await after.applyRestingStates(ctx.room, {});
    const piano = applied.find((e) => e.channel === "lock.piano-door");
    assert.match(piano.skipped, /already commanded/, "left alone across the restart");
  });

  await t.test("the board's own word wins over what we asked for", async () => {
    const ctx = makeContext();
    // A transport that acknowledges the OPPOSITE of the request. Contrived,
    // but it proves which of the two is recorded.
    ctx.service.createTransport = () => ({
      async send() {
        return { channel: 3, state: "off" };
      },
      async close() {},
    });
    await ctx.service.setOutput(ctx.room, "lock.piano-door", "on", {});

    const after = restart(ctx);
    const channel = after.getStatus(ctx.room).channels.find((c) => c.id === "lock.piano-door");
    assert.equal(channel.commandedState, "off", "the board said off, so off is remembered");
  });

  await t.test("a failed command is remembered as unknown, not as its last success", async () => {
    const ctx = makeContext();
    await ctx.service.setOutput(ctx.room, "lock.piano-door", "on", {});
    ctx.service.drivers.get(ctx.room.id).transport.send = async () => {
      throw new Error("EHOSTUNREACH");
    };
    await ctx.service.setOutput(ctx.room, "lock.piano-door", "off", {});

    const after = restart(ctx);
    const channel = after.getStatus(ctx.room).channels.find((c) => c.id === "lock.piano-door");
    assert.equal(channel.commandedState, "unknown");
  });

  await t.test("an unresolved intent is unknown too, not silently skipped", async () => {
    const ctx = makeContext();
    await ctx.service.setOutput(ctx.room, "lock.piano-door", "on", {});
    // A crash between the intent and the outcome leaves a bare pending line.
    fs.appendFileSync(
      path.join(ctx.room.folderPath, AUDIT_FILENAME),
      `${JSON.stringify({ id: "crash", outcome: "pending", semanticChannel: "lock.piano-door", state: "off", at: new Date().toISOString() })}\n`,
    );

    const after = restart(ctx);
    const channel = after.getStatus(ctx.room).channels.find((c) => c.id === "lock.piano-door");
    assert.equal(channel.commandedState, "unknown", "an older confident entry must not stand");
  });

  await t.test("a room with no audit yet starts honestly unknown", () => {
    const ctx = makeContext();
    const channel = ctx.service.getStatus(ctx.room).channels.find((c) => c.id === "lock.piano-door");
    assert.equal(channel.commandedState, "unknown");
  });

  await t.test("the audit is read once per room, not once per call", () => {
    const ctx = makeContext();
    const after = restart(ctx);
    let reads = 0;
    const real = after.readAudit.bind(after);
    after.readAudit = (...args) => {
      reads += 1;
      return real(...args);
    };
    after.getStatus(ctx.room);
    after.getStatus(ctx.room);
    after.getStatus(ctx.room);
    assert.equal(reads, 1);
  });
});

test("reachability is not health", async (t) => {
  await t.test("a successful probe refuses to claim more than it knows", async () => {
    const { room, service } = makeContext({ probe: async () => ({ ok: true, ms: 4 }) });
    const result = await service.testConnection(room);
    assert.equal(result.ok, true);
    assert.match(result.note, /does not prove/);
  });

  await t.test("a failed probe reports the failure", async () => {
    const { room, service } = makeContext({ probe: async () => ({ ok: false, error: "ECONNREFUSED", ms: 1 }) });
    const result = await service.testConnection(room);
    assert.equal(result.ok, false);
    assert.equal(result.error, "ECONNREFUSED");
  });

  await t.test("probing does not send a relay frame", async () => {
    const { room, service, transports } = makeContext();
    await service.testConnection(room);
    assert.equal(transports.size, 0);
  });
});

// R4's defining constraint: it does nothing unless asked.
test("the service acts only when asked", async (t) => {
  await t.test("constructing it sends nothing and builds nothing", () => {
    const { service, transports } = makeContext();
    assert.equal(transports.size, 0);
    assert.equal(service.drivers.size, 0);
  });

  await t.test("reading status sends nothing", () => {
    const { room, service, transports } = makeContext();
    service.getStatus(room);
    assert.equal(transports.size, 0, "a read must never build a transport or send a frame");
  });

  // The rule is NOT "no resting states" - applyRestingStates now exists,
  // because Fred asked the relay screen to establish a known board as it
  // opens, and a human opening a screen is a human acting.
  //
  // The rule is that nothing here acts on its own: no timer, no app-start
  // hook, nothing driven by the game clock. Those are still R7's, and this is
  // what should stop them arriving early.
  await t.test("it has no timer or game-lifecycle behaviour", () => {
    const { service } = makeContext();
    for (const forbidden of ["onGameStart", "onGameEnd", "onReset", "start", "tick", "schedule"]) {
      assert.equal(typeof service[forbidden], "undefined", `${forbidden} belongs to R7, not R4`);
    }
  });

  await t.test("applyRestingStates exists, and only a caller can run it", () => {
    const { service } = makeContext();
    assert.equal(typeof service.applyRestingStates, "function");
  });

  await t.test("close releases every room's transport", async () => {
    const { room, service } = makeContext();
    await service.setOutput(room, "prop.bomb", "on", {});
    const transport = service.drivers.get(room.id).transport;
    await service.close();
    assert.equal(transport.closed, true);
    assert.equal(service.drivers.size, 0);
  });
});
