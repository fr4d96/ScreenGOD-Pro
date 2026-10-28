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
  store.addChannel({ id: "lock.bomb", channel: 4, kind: "lock", label: "BOMB" });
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
    const result = await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", ON_SITE);
    assert.equal(result.ok, true);
    assert.deepEqual(transports[0].frames, ["55 aa 00 03 00 02 04 09"]);
  });

  await t.test("a state that is neither on nor off is refused", async () => {
    const { room, service, transports } = makeContext();
    for (const bad of ["toggle", "ON", "", null, 1]) {
      const result = await relayHandlers.setRelayChannel(service, room, "lock.bomb", bad, ON_SITE);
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
    const result = await relayHandlers.setRelayChannel(null, room, "lock.bomb", "on", ON_SITE);
    assert.equal(result.ok, false);
    assert.match(result.error, /not running/);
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
    await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", REMOTE);
    const [entry] = auditLines();
    assert.equal(entry.origin, "remote");
    assert.equal(entry.client, "192.168.1.22");
    assert.equal(entry.role, "control");
    assert.equal(entry.actor, null);
    assert.equal(entry.frameHex, "55 aa 00 03 00 02 04 09");
  });

  await t.test("on-site and remote are distinguishable after the fact", async () => {
    const { room, service, auditLines } = makeContext();
    await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", ON_SITE);
    await relayHandlers.setRelayChannel(service, room, "lock.bomb", "off", REMOTE);
    const entries = auditLines();
    assert.deepEqual(entries.map((e) => e.origin), ["on-site", "remote"]);
    assert.deepEqual(entries.map((e) => e.outcome), ["sent", "sent"]);
  });
});

test("nothing that could rebuild a password travels outward", async (t) => {
  await t.test("status carries no secret", async () => {
    const { room, service } = makeContext();
    await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", ON_SITE);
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
    await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", REMOTE);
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
    await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", ON_SITE);
    assert.equal(transports[0].frames.at(-1), "55 aa 00 03 00 02 04 09");

    const saved = await relayHandlers.saveRelayChannel(service, room, {
      id: "lock.bomb",
      channel: 9,
      kind: "lock",
      label: "BOMB",
    });
    assert.equal(saved.ok, true);

    await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", ON_SITE);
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
    assert.equal((await relayHandlers.deleteRelayChannel(service, room, "lock.bomb")).ok, true);
    const result = await relayHandlers.setRelayChannel(service, room, "lock.bomb", "on", ON_SITE);
    assert.equal(result.ok, false);
  });

  await t.test("test-connection says what it does and does not prove", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.testRelayConnection(service, room);
    assert.equal(result.ok, true);
    assert.match(result.note, /does not prove/);
  });
});

// ---------------------------------------------------------------------------
// A second board per room
// ---------------------------------------------------------------------------

test("saving and removing the second board", async (t) => {
  const BOARD2 = { name: "Vault board", host: "192.168.1.51", port: 8899 };

  await t.test("saveRelayBoard with boardNumber 2 stores board 2 and leaves board 1 alone", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.saveRelayBoard(service, room, { ...BOARD2, password: "pw-two" }, 2);
    assert.equal(result.ok, true);
    assert.equal(result.board.name, "Vault board");

    const status = relayHandlers.getRelayStatus(service, room);
    assert.equal(status.board.name, BOARD.name);
    assert.equal(status.board2.host, BOARD2.host);
    assert.equal(status.hasPassword2, true);
    assert.equal(JSON.stringify(status).includes("pw-two"), false);
  });

  await t.test("the default board number is 1", async () => {
    const { room, service } = makeContext();
    await relayHandlers.saveRelayBoard(service, room, { ...BOARD, name: "Renamed" });
    const status = relayHandlers.getRelayStatus(service, room);
    assert.equal(status.board.name, "Renamed");
    assert.equal(status.board2, null);
  });

  await t.test("an invalid second board is refused with messages", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.saveRelayBoard(service, room, { ...BOARD2, host: "999.9.9.9" }, 2);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  });

  await t.test("a channel can be saved on board 2 only once board 2 exists", async () => {
    const { room, service } = makeContext();
    const channel = { id: "lock.vault", channel: 4, kind: "lock", board: 2 };
    assert.equal((await relayHandlers.saveRelayChannel(service, room, channel)).ok, false);
    await relayHandlers.saveRelayBoard(service, room, BOARD2, 2);
    // Channel 4 is taken on board 1 (lock.bomb) but free on board 2.
    assert.equal((await relayHandlers.saveRelayChannel(service, room, channel)).ok, true);
  });

  await t.test("removeRelayBoard is refused while a channel uses board 2, with a clear message", async () => {
    const { room, service } = makeContext();
    await relayHandlers.saveRelayBoard(service, room, BOARD2, 2);
    await relayHandlers.saveRelayChannel(service, room, { id: "lock.vault", channel: 1, kind: "lock", board: 2 });

    const refused = await relayHandlers.removeRelayBoard(service, room, 2);
    assert.equal(refused.ok, false);
    assert.match(refused.errors[0], /lock\.vault/);

    await relayHandlers.deleteRelayChannel(service, room, "lock.vault");
    assert.equal((await relayHandlers.removeRelayBoard(service, room, 2)).ok, true);
    assert.equal(relayHandlers.getRelayStatus(service, room).board2, null);
  });

  await t.test("board 1 cannot be removed", async () => {
    const { room, service } = makeContext();
    const result = await relayHandlers.removeRelayBoard(service, room, 1);
    assert.equal(result.ok, false);
    assert.equal(relayHandlers.getRelayStatus(service, room).board.name, BOARD.name);
  });

  await t.test("a missing service is a message for the new calls too", async () => {
    const { room } = makeContext();
    assert.equal((await relayHandlers.removeRelayBoard(null, room, 2)).ok, false);
    assert.equal((await relayHandlers.saveRelayBoard(null, room, BOARD2, 2)).ok, false);
  });

  await t.test("a command to a board-2 channel reaches the second board's transport", async () => {
    const { room, service, transports } = makeContext();
    await relayHandlers.saveRelayBoard(service, room, { ...BOARD2, password: "pw-two" }, 2);
    await relayHandlers.saveRelayChannel(service, room, { id: "lock.vault", channel: 4, kind: "lock", board: 2 });
    const result = await relayHandlers.setRelayChannel(service, room, "lock.vault", "on", ON_SITE);
    assert.equal(result.ok, true);
    assert.equal(transports.length, 1);
    // Channel 4 exists on both boards (lock.bomb is board 1's); the audit says which one was driven.
    const entry = service.readAudit(room, 5).find((e) => e.semanticChannel === "lock.vault");
    assert.equal(entry.board, 2);
  });
});
