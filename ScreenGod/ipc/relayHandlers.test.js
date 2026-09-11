// Phase R5 handler tests. Run with:  npm test
//
// These drive a real RelayService over a recording transport, so what they
// assert on is what would have reached the board - and what would have reached
// the audit log, which is most of the point of this layer.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const relayHandlers = require("./relayHandlers.js");
const { RelayService, AUDIT_FILENAME } = require("../relay/relayService.js");
const { RelayConfigStore } = require("../relay/relayConfigStore.js");
const { createRecordingTransport } = require("../relay/lonhandDriver.js");

const BOARD = { name: "PoW Room 2", host: "192.168.1.50", port: 8899 };

// What localServer builds from the socket. Never from client arguments.
const ON_SITE = { origin: "on-site", client: "127.0.0.1", role: "control" };
const REMOTE = { origin: "remote", client: "192.168.1.22", role: "control" };

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`enc:${text}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
  };
}

function makeContext() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ipc-"));
  const folderPath = path.join(dir, "rooms", "pow2");
  fs.mkdirSync(folderPath, { recursive: true });
  const room = {
    id: "pow2",
    folderPath,
    ensureFolder: () => {
      fs.mkdirSync(folderPath, { recursive: true });
      return folderPath;
    },
  };

  const safeStorage = fakeSafeStorage();
  const store = new RelayConfigStore({ userDataPath: dir, safeStorage, room });
  store.setBoard({ ...BOARD, password: "hunter2" });
  store.addChannel({ id: "prop.bomb", channel: 4, kind: "prop", label: "BOMB" });
  store.addChannel({ id: "lock.piano-door", channel: 3, kind: "lock", label: "Piano Door" });
  store.addChannel({ id: "door.exit.maglock", channel: 2, kind: "door" });

  const transports = [];
  const service = new RelayService({
    userDataPath: dir,
    safeStorage,
    createTransport: () => {
      const recorder = createRecordingTransport();
      transports.push(recorder);
      return recorder;
    },
    probe: async () => ({ ok: true, ms: 2 }),
  });

  // Folded and chronological. Two lines land on disk per frame - the intent and
  // the outcome - and readAudit collapses them into one resolved entry each.
  const auditLines = () => [...service.readAudit(room, 200)].reverse();

  // The raw file, for the assertions that are about what actually got written.
  const auditRaw = () => {
    const file = path.join(folderPath, AUDIT_FILENAME);
    if (!fs.existsSync(file)) return "";
    return fs.readFileSync(file, "utf8");
  };

  return { dir, room, service, store, transports, auditLines, auditRaw };
}

test("commands", async (t) => {
  await t.test("a set reaches the board", async () => {
    const { room, service, transports } = makeContext();
    const result = await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", ON_SITE);
    assert.equal(result.ok, true);
    assert.deepEqual(transports[0].frames, ["55 aa 00 03 00 02 04 09"]);
  });

  await t.test("a state that is neither on nor off is refused", async () => {
    const { room, service, transports } = makeContext();
    for (const bad of ["toggle", "ON", "", null, 1]) {
      const result = await relayHandlers.setRelayChannel(service, room, "prop.bomb", bad, ON_SITE);
      assert.equal(result.ok, false, `${JSON.stringify(bad)} should be refused`);
    }
    assert.equal(transports.length, 0);
  });

  await t.test("an unsigned door is refused here too", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.setRelayChannel(service, room, "door.exit.maglock", "off", ON_SITE);
    assert.equal(result.ok, false);
    assert.match(result.error, /signed off/);
  });

  await t.test("a missing service is a message, not a crash", async () => {
    const { room } = makeContext();
    const result = await relayHandlers.setRelayChannel(null, room, "prop.bomb", "on", ON_SITE);
    assert.equal(result.ok, false);
    assert.match(result.error, /not running/);
  });
});

test("pulse is clamped by policy, not only by the driver", async (t) => {
  await t.test("a pulse within the limit runs", async () => {
    const { room, service, transports } = makeContext();
    const result = await relayHandlers.pulseRelayChannel(service, room, "prop.bomb", 200, ON_SITE);
    assert.equal(result.ok, true);
    assert.equal(transports[0].frames.length, 2);
  });

  // Refused, not silently shortened: a caller asking for 30s has misunderstood
  // something and quietly giving them 5 hides it.
  await t.test("a pulse over the limit is refused, not trimmed", async () => {
    const { room, service, transports } = makeContext();
    const result = await relayHandlers.pulseRelayChannel(service, room, "prop.bomb", 30000, REMOTE);
    assert.equal(result.ok, false);
    assert.match(result.error, /exceeds the 5000ms limit/);
    assert.equal(transports.length, 0, "nothing was sent");
  });

  await t.test("the limit is well below the driver's own backstop", () => {
    assert.ok(relayHandlers.MAX_PULSE_MS < 30000);
  });

  await t.test("a nonsense duration falls back to the default", async () => {
    const { room, service } = makeContext();
    for (const bad of [0, -5, NaN, "abc", null, undefined]) {
      const result = await relayHandlers.pulseRelayChannel(service, room, "prop.bomb", bad, ON_SITE);
      assert.equal(result.ok, true, `${JSON.stringify(bad)} should fall back`);
    }
  });
});

test("origin is the server's word, not the client's", async (t) => {
  await t.test("anything that is not exactly on-site becomes remote", () => {
    assert.equal(relayHandlers.sanitiseContext({ origin: "on-site" }).origin, "on-site");
    for (const forged of ["ON-SITE", "onsite", "local", "trusted", "", null, undefined, 1, {}]) {
      assert.equal(
        relayHandlers.sanitiseContext({ origin: forged }).origin,
        "remote",
        `${JSON.stringify(forged)} must not pass as on-site`,
      );
    }
  });

  await t.test("actor stays null - there are no user identities to claim", () => {
    assert.equal(relayHandlers.sanitiseContext({}).actor, null);
  });

  await t.test("free text is bounded so a log line cannot be flooded", () => {
    const ctx = relayHandlers.sanitiseContext({
      origin: "remote",
      client: "x".repeat(500),
      role: "y".repeat(500),
      reason: "z".repeat(500),
    });
    assert.equal(ctx.client.length, 64);
    assert.equal(ctx.role.length, 32);
    assert.equal(ctx.reason.length, 200);
  });

  await t.test("the audit line records where the command came from", async () => {
    const { room, service, auditLines } = makeContext();
    await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", REMOTE);
    const [entry] = auditLines();
    assert.equal(entry.origin, "remote");
    assert.equal(entry.client, "192.168.1.22");
    assert.equal(entry.role, "control");
    assert.equal(entry.actor, null);
    assert.equal(entry.frameHex, "55 aa 00 03 00 02 04 09");
  });

  await t.test("on-site and remote are distinguishable after the fact", async () => {
    const { room, service, auditLines } = makeContext();
    await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", ON_SITE);
    await relayHandlers.setRelayChannel(service, room, "prop.bomb", "off", REMOTE);
    const entries = auditLines();
    assert.deepEqual(entries.map((e) => e.origin), ["on-site", "remote"]);
    assert.deepEqual(entries.map((e) => e.outcome), ["sent", "sent"]);
  });
});

test("nothing that could rebuild a password travels outward", async (t) => {
  await t.test("status carries no secret", async () => {
    const { room, service } = makeContext();
    await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", ON_SITE);
    const serialised = JSON.stringify(relayHandlers.getRelayStatus(service, room));
    assert.equal(serialised.includes("hunter2"), false);
    assert.equal(serialised.includes("enc:"), false);
  });

  await t.test("status reports whether a password exists, not what it is", () => {
    const { room, service } = makeContext();
    const status = relayHandlers.getRelayStatus(service, room);
    assert.equal(status.hasPassword, true);
    assert.equal(status.board.password, undefined);
  });

  await t.test("the audit log carries no secret", async () => {
    const { room, service, auditRaw } = makeContext();
    await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", REMOTE);
    assert.equal(auditRaw().includes("hunter2"), false);
  });

  await t.test("a credentialed URL in an error is scrubbed", () => {
    assert.match(relayHandlers.safeMessage("failed at rtsp://user:pw@host/x"), /<redacted>@/);
    assert.equal(relayHandlers.safeMessage("failed at rtsp://user:pw@host/x").includes("pw"), false);
  });
});

test("configuration", async (t) => {
  await t.test("saving a channel updates what the board is sent", async () => {
    const { room, service, transports } = makeContext();
    await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", ON_SITE);
    assert.equal(transports[0].frames.at(-1), "55 aa 00 03 00 02 04 09");

    const saved = await relayHandlers.saveRelayChannel(service, room, {
      id: "prop.bomb",
      channel: 9,
      kind: "prop",
      label: "BOMB",
    });
    assert.equal(saved.ok, true);

    await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", ON_SITE);
    assert.equal(transports.at(-1).frames.at(-1), "55 aa 00 03 00 02 09 0e", "the driver was rebuilt");
  });

  await t.test("an invalid channel comes back with readable errors", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.saveRelayChannel(service, room, { id: "nodots", channel: 99 });
    assert.equal(result.ok, false);
    assert.ok(result.errors.length >= 1);
    assert.equal(typeof result.errors[0], "string");
  });

  await t.test("a channel with no kind is refused, doors being real here", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.saveRelayChannel(service, room, { id: "exit.main", channel: 7 });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /kind is required/);
  });

  await t.test("deleting a channel makes it unfireable", async () => {
    const { room, service } = makeContext();
    assert.equal((await relayHandlers.deleteRelayChannel(service, room, "prop.bomb")).ok, true);
    const result = await relayHandlers.setRelayChannel(service, room, "prop.bomb", "on", ON_SITE);
    assert.equal(result.ok, false);
  });

  await t.test("test-connection says what it does and does not prove", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.testRelayConnection(service, room);
    assert.equal(result.ok, true);
    assert.match(result.note, /does not prove/);
  });
});
