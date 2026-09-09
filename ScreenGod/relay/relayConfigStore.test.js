// Phase R3 store tests. Run with:  npm test
//
// No Electron here: safeStorage is injected, which is the whole reason the
// store takes it as a constructor argument rather than requiring "electron".
// The fake below behaves like the real one in the ways that matter - it can be
// unavailable, and its ciphertext can fail to decrypt on "another machine".

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  RelayConfigStore,
  KEEP_EXISTING_PASSWORD,
  normalizeMac,
  validateBoard,
  validateChannel,
  getRoomStorePath,
} = require("./relayConfigStore.js");

const BOARD = { name: "PoW Room 2", host: "192.168.1.50", port: 8899, mac: "D8-B0-4C-C6-8E-60" };

// Stands in for Electron's safeStorage. `available` and `machineKey` are the
// two behaviours the store has to cope with: no Keychain, and ciphertext that
// came from a different machine.
function fakeSafeStorage({ available = true, machineKey = "machine-a" } = {}) {
  return {
    available,
    machineKey,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString(text) {
      return Buffer.from(`${this.machineKey}:${text}`, "utf8");
    },
    decryptString(buf) {
      const raw = buf.toString("utf8");
      const prefix = `${this.machineKey}:`;
      if (!raw.startsWith(prefix)) throw new Error("decrypt failed");
      return raw.slice(prefix.length);
    },
  };
}

function makeContext(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-store-"));
  const roomFolder = path.join(dir, "rooms", "pow2");
  fs.mkdirSync(roomFolder, { recursive: true });
  const room = {
    id: "pow2",
    folderPath: roomFolder,
    ensureFolder() {
      fs.mkdirSync(roomFolder, { recursive: true });
      return roomFolder;
    },
  };
  const safeStorage = overrides.safeStorage ?? fakeSafeStorage();
  const store = new RelayConfigStore({ userDataPath: dir, safeStorage, room });
  return { dir, room, safeStorage, store, roomFolder };
}

test("validation", async (t) => {
  await t.test("a board needs a name and a reachable-looking host", () => {
    assert.equal(validateBoard(BOARD).ok, true);
    assert.equal(validateBoard({ ...BOARD, name: "" }).ok, false);
    assert.equal(validateBoard({ ...BOARD, host: "" }).ok, false);
    assert.equal(validateBoard({ ...BOARD, host: "999.1.1.1" }).ok, false);
    assert.equal(validateBoard({ ...BOARD, port: 70000 }).ok, false);
  });

  await t.test("MAC addresses normalise to the form the vendor app shows", () => {
    assert.equal(normalizeMac("d8:b0:4c:c6:8e:60"), "D8-B0-4C-C6-8E-60");
    assert.equal(normalizeMac("d8b04cc68e60"), "D8-B0-4C-C6-8E-60");
    assert.equal(normalizeMac("D8-B0-4C-C6-8E-60"), "D8-B0-4C-C6-8E-60");
    assert.equal(normalizeMac("not a mac"), null);
  });

  await t.test("channel ids must be dotted and lowercase", () => {
    assert.equal(validateChannel({ id: "prop.horse-heads", channel: 1, kind: "prop" }).ok, true);
    assert.equal(validateChannel({ id: "door.entrance.maglock", channel: 1, kind: "door" }).ok, true);
    assert.equal(validateChannel({ id: "horseheads", channel: 1, kind: "prop" }).ok, false, "no namespace");
    assert.equal(validateChannel({ id: "prop horse", channel: 1, kind: "prop" }).ok, false, "space");
    assert.equal(validateChannel({ id: "prop.horse!", channel: 1, kind: "prop" }).ok, false, "punctuation");

    // Case is normalised on the way in rather than rejected, matching how the
    // camera store treats ids.
    const mixed = validateChannel({ id: "Prop.Horse", channel: 1, kind: "prop" });
    assert.equal(mixed.ok, true);
    assert.equal(mixed.channel.id, "prop.horse");
  });

  await t.test("channel numbers are bounded by the protocol's 1..16", () => {
    assert.equal(validateChannel({ id: "prop.a", channel: 1, kind: "prop" }).ok, true);
    assert.equal(validateChannel({ id: "prop.a", channel: 16, kind: "prop" }).ok, true);
    assert.equal(validateChannel({ id: "prop.a", channel: 0, kind: "prop" }).ok, false);
    assert.equal(validateChannel({ id: "prop.a", channel: 17, kind: "prop" }).ok, false);
    assert.equal(validateChannel({ id: "prop.a", channel: 2.5, kind: "prop" }).ok, false);
  });

  // The rule that stops a door being relabelled into an ordinary output.
  await t.test('a "door." channel cannot be typed as a prop', () => {
    const bad = validateChannel({ id: "door.vault.maglock", channel: 4, kind: "prop" });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(" "), /must be "door"/);

    const good = validateChannel({ id: "door.vault.maglock", channel: 4, kind: "door" });
    assert.equal(good.ok, true);
    assert.equal(good.channel.signedOff, false, "doors start unsigned");
  });

  // Piano Door is a cabinet maglock: held, not fired, and not an egress door.
  await t.test("Piano Door is a lock - held, and not a door", () => {
    const result = validateChannel({ id: "lock.piano-door", channel: 3, kind: "lock", label: "Piano Door" });
    assert.equal(result.ok, true);
    assert.equal(result.channel.kind, "lock");
    assert.equal(result.channel.restingState, "on", "a maglock is energised to stay shut");
    assert.equal(result.channel.signedOff, false, "signoff is a door concept and does not gate a lock");
  });

  // The venue has doors people walk through, so "prop" is no longer a safe
  // thing to assume about a channel nobody classified.
  await t.test("kind is required - an unclassified channel is not a prop", () => {
    const bare = validateChannel({ id: "exit.main", channel: 9 });
    assert.equal(bare.ok, false);
    assert.match(bare.errors.join(" "), /kind is required/);

    const empty = validateChannel({ id: "exit.main", channel: 9, kind: "" });
    assert.equal(empty.ok, false);

    const nonsense = validateChannel({ id: "exit.main", channel: 9, kind: "gadget" });
    assert.equal(nonsense.ok, false);
  });

  // A badly-named door is the case the "door.*" rule cannot catch, so this is
  // the one that has to be caught by making the question unavoidable.
  await t.test("a door not named as one still has to be declared", () => {
    const declared = validateChannel({ id: "exit.main", channel: 9, kind: "door" });
    assert.equal(declared.ok, true);
    assert.equal(declared.channel.kind, "door");
    assert.equal(declared.channel.signedOff, false, "and it starts unsigned");
  });

  await t.test('a "lock." channel cannot be typed as a prop', () => {
    const bad = validateChannel({ id: "lock.piano-door", channel: 3, kind: "prop" });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(" "), /must be "lock"/);
  });

  await t.test("props rest off, locks and doors rest on by default", () => {
    assert.equal(validateChannel({ id: "prop.bomb", channel: 4, kind: "prop" }).channel.restingState, "off");
    assert.equal(validateChannel({ id: "lock.a", channel: 5, kind: "lock" }).channel.restingState, "on");
    assert.equal(validateChannel({ id: "door.a", channel: 6, kind: "door" }).channel.restingState, "on");
  });

  // Which relay state means "locked" is an NO/NC wiring fact, so it is
  // recorded rather than inferred.
  await t.test("a lock wired the other way round can rest off", () => {
    const result = validateChannel({ id: "lock.inverted", channel: 7, kind: "lock", restingState: "off" });
    assert.equal(result.ok, true);
    assert.equal(result.channel.restingState, "off");
  });

  await t.test("a prop that rests on is a mistyped lock, and is refused", () => {
    const bad = validateChannel({ id: "prop.thing", channel: 8, kind: "prop", restingState: "on" });
    assert.equal(bad.ok, false);
    assert.match(bad.errors.join(" "), /should have kind "lock"/);
  });
});

test("persistence", async (t) => {
  await t.test("board and channels round-trip through disk", () => {
    const { store, dir, room } = makeContext();
    assert.equal(store.setBoard(BOARD).ok, true);
    assert.equal(store.addChannel({ id: "prop.horse-heads", channel: 1, kind: "prop", label: "Horse Heads" }).ok, true);
    assert.equal(store.addChannel({ id: "prop.bomb", channel: 4, kind: "prop", label: "BOMB" }).ok, true);

    const reopened = new RelayConfigStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), room });
    assert.equal(reopened.getBoard().host, "192.168.1.50");
    assert.equal(reopened.getBoard().mac, "D8-B0-4C-C6-8E-60");
    assert.deepEqual(
      reopened.listChannels().map((c) => c.id),
      ["prop.horse-heads", "prop.bomb"],
    );
  });

  await t.test("the identity file lands in the room folder, not userData", () => {
    const { store, roomFolder } = makeContext();
    store.setBoard(BOARD);
    assert.ok(fs.existsSync(getRoomStorePath(roomFolder)));
  });

  // The property the whole split exists for.
  await t.test("no password is ever written into the room folder", () => {
    const { store, roomFolder } = makeContext();
    store.setBoard({ ...BOARD, password: "s3cret-board-pw" });
    const onDisk = fs.readFileSync(getRoomStorePath(roomFolder), "utf8");
    assert.equal(onDisk.includes("s3cret-board-pw"), false);
    assert.equal(onDisk.includes("password"), false);
  });

  await t.test("two names cannot share one physical channel", () => {
    const { store } = makeContext();
    store.setBoard(BOARD);
    assert.equal(store.addChannel({ id: "prop.a", channel: 5, kind: "prop" }).ok, true);
    const clash = store.addChannel({ id: "prop.b", channel: 5, kind: "prop" });
    assert.equal(clash.ok, false);
    assert.match(clash.errors.join(" "), /already used by "prop\.a"/);
  });

  await t.test("unreadable JSON is moved aside, not overwritten", () => {
    const { store, dir, room, roomFolder } = makeContext();
    store.setBoard(BOARD);
    fs.writeFileSync(getRoomStorePath(roomFolder), "{ not json");

    const reopened = new RelayConfigStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), room });
    assert.equal(reopened.getBoard(), null, "starts empty rather than refusing to run");
    const salvaged = fs.readdirSync(roomFolder).filter((f) => f.includes(".invalid-"));
    assert.equal(salvaged.length, 1, "the unparseable file was preserved");
  });

  await t.test("a hand-edited door disguised as a prop is dropped on load", () => {
    const { dir, room, roomFolder } = makeContext();
    fs.writeFileSync(
      getRoomStorePath(roomFolder),
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        board: BOARD,
        channels: [
          { id: "door.vault.maglock", channel: 2, kind: "prop" },
          { id: "prop.bomb", channel: 4, kind: "prop" },
        ],
      }),
    );
    const store = new RelayConfigStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), room });
    assert.deepEqual(
      store.listChannels().map((c) => c.id),
      ["prop.bomb"],
      "the smuggled door did not survive the load",
    );
  });
});

test("credentials", async (t) => {
  await t.test("a password survives a restart and is never returned", () => {
    const { store, dir, room } = makeContext();
    store.setBoard({ ...BOARD, password: "hunter2" });
    assert.equal(store.hasPassword(), true);

    const reopened = new RelayConfigStore({ userDataPath: dir, safeStorage: fakeSafeStorage(), room });
    assert.equal(reopened.hasPassword(), true);
    assert.equal(reopened.buildDriverOptions().options.password, "hunter2");
    assert.equal(reopened.getBoard().password, undefined, "getBoard never carries a secret");
  });

  await t.test("the keep-existing sentinel leaves the stored password alone", () => {
    const { store } = makeContext();
    store.setBoard({ ...BOARD, password: "hunter2" });
    store.setBoard({ ...BOARD, name: "Renamed", password: KEEP_EXISTING_PASSWORD });
    assert.equal(store.getBoard().name, "Renamed");
    assert.equal(store.buildDriverOptions().options.password, "hunter2");
  });

  await t.test("an empty password clears it", () => {
    const { store } = makeContext();
    store.setBoard({ ...BOARD, password: "hunter2" });
    store.setPassword("");
    assert.equal(store.hasPassword(), false);
  });

  // The copied-room case the split is designed to make visible.
  await t.test("a room copied to another machine reports a missing password", () => {
    const { store, roomFolder } = makeContext();
    store.setBoard({ ...BOARD, password: "hunter2" });

    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-other-"));
    const otherRoom = path.join(otherDir, "rooms", "pow2");
    fs.mkdirSync(otherRoom, { recursive: true });
    fs.copyFileSync(getRoomStorePath(roomFolder), getRoomStorePath(otherRoom));

    const elsewhere = new RelayConfigStore({
      userDataPath: otherDir,
      safeStorage: fakeSafeStorage(),
      room: { id: "pow2", folderPath: otherRoom, ensureFolder: () => otherRoom },
    });

    assert.equal(elsewhere.getBoard().host, "192.168.1.50", "the board still arrived defined");
    const built = elsewhere.buildDriverOptions();
    assert.equal(built.ok, false);
    assert.match(built.error, /No password is stored/);
  });

  await t.test("ciphertext from another machine fails with an actionable message", () => {
    const { store, dir, room } = makeContext();
    store.setBoard({ ...BOARD, password: "hunter2" });

    const elsewhere = new RelayConfigStore({
      userDataPath: dir,
      safeStorage: fakeSafeStorage({ machineKey: "machine-b" }),
      room,
    });
    const built = elsewhere.buildDriverOptions();
    assert.equal(built.ok, false);
    assert.match(built.error, /encrypted per machine and user account/);
  });

  // Storing it in the clear would be worse than not storing it.
  await t.test("refuses to save a password when encryption is unavailable", () => {
    const { store, roomFolder } = makeContext({ safeStorage: fakeSafeStorage({ available: false }) });
    const result = store.setBoard({ ...BOARD, password: "hunter2" });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /has not been saved/);
    assert.equal(store.hasPassword(), false);

    // The board itself IS saved. An unavailable Keychain is a reason to refuse
    // the secret, not a reason to throw away the operator's typing.
    const onDisk = fs.readFileSync(getRoomStorePath(roomFolder), "utf8");
    assert.equal(onDisk.includes("hunter2"), false, "nothing in the clear");
    assert.match(onDisk, /192\.168\.1\.50/, "board identity survived");
    assert.equal(store.getBoard().host, "192.168.1.50");
  });
});

test("the safety gate", async (t) => {
  function gated() {
    const ctx = makeContext();
    ctx.store.setBoard({ ...BOARD, password: "pw" });
    ctx.store.addChannel({ id: "prop.bomb", channel: 4, kind: "prop", label: "BOMB" });
    ctx.store.addChannel({ id: "prop.off", channel: 6, kind: "prop", enabled: false });
    ctx.store.addChannel({ id: "door.vault.maglock", channel: 2, kind: "door" });
    ctx.store.addChannel({ id: "lock.piano-door", channel: 3, kind: "lock", label: "Piano Door" });
    return ctx.store;
  }

  await t.test("a prop fires", () => {
    assert.equal(gated().canFire("prop.bomb").ok, true);
  });

  await t.test("an unknown channel does not", () => {
    const result = gated().canFire("prop.nope");
    assert.equal(result.ok, false);
    assert.match(result.reason, /No channel/);
  });

  await t.test("a disabled channel does not", () => {
    assert.equal(gated().canFire("prop.off").ok, false);
  });

  await t.test("an unsigned door does not, however well configured", () => {
    const result = gated().canFire("door.vault.maglock");
    assert.equal(result.ok, false);
    assert.match(result.reason, /has not been signed off/);
  });

  await t.test("a signed-off door does", () => {
    const store = gated();
    store.updateChannel("door.vault.maglock", { signedOff: true });
    assert.equal(store.canFire("door.vault.maglock").ok, true);
  });

  await t.test("nothing fires when the board is disabled for the room", () => {
    const store = gated();
    store.setServiceEnabled(false);
    assert.equal(store.canFire("prop.bomb").ok, false);
  });

  await t.test("the driver's channel map omits disabled channels", () => {
    const map = gated().channelMap();
    assert.deepEqual(map, { "prop.bomb": 4, "door.vault.maglock": 2, "lock.piano-door": 3 });
    assert.equal(map["prop.off"], undefined, "a disabled channel is unresolvable, not merely unclickable");
  });

  // A cabinet maglock is not an egress door and is not gated.
  await t.test("a lock fires without any sign-off", () => {
    assert.equal(gated().canFire("lock.piano-door").ok, true);
  });
});

test("resting states", async (t) => {
  function stocked() {
    const ctx = makeContext();
    ctx.store.setBoard(BOARD);
    ctx.store.addChannel({ id: "prop.bomb", channel: 4, kind: "prop" });
    ctx.store.addChannel({ id: "lock.piano-door", channel: 3, kind: "lock" });
    ctx.store.addChannel({ id: "lock.spare", channel: 7, kind: "lock", enabled: false });
    return ctx.store;
  }

  // What R4 re-asserts at game start. The board cannot be asked what state it
  // holds, so the only way to know the cabinet is shut is to have just said so.
  await t.test("only held channels have one, and only enabled ones", () => {
    assert.deepEqual(stocked().restingStates(), { "lock.piano-door": "on" });
  });

  await t.test("a prop is never re-asserted - that would fire the room at game start", () => {
    assert.equal(stocked().restingStates()["prop.bomb"], undefined);
  });
});

test("nothing dangerous is exposed", async (t) => {
  // Same tripwire as the driver's write-only test: if someone adds one of
  // these, they have to delete this test and explain why.
  await t.test("there is no password accessor of any name", () => {
    const { store } = makeContext();
    for (const forbidden of ["getPassword", "getBoardPassword", "password", "getBoardUrl", "getCredentials"]) {
      assert.equal(typeof store[forbidden], "undefined", `${forbidden} must not exist`);
    }
  });

  await t.test("listChannels hands out copies, not the live records", () => {
    const { store } = makeContext();
    store.setBoard(BOARD);
    store.addChannel({ id: "prop.bomb", channel: 4, kind: "prop" });
    const channels = store.listChannels();
    channels[0].channel = 99;
    assert.equal(store.getChannel("prop.bomb").channel, 4);
  });
});
