const test = require("node:test");
const assert = require("node:assert");

const foscam = require("./foscamPtz.js");

// What these tests are for.
//
// The camera itself cannot be in a test, so what is worth pinning down is not
// "does the MPS4010 accept setWdrMode" - the device answers that at runtime,
// via readControlState() - but the two properties that must hold whatever the
// device says:
//
//   1. a renderer can never reach the camera with a command or an argument of
//      its own choosing, and
//   2. the password never appears anywhere except the URL it has to be in.
//
// Everything below is one of those two, or the reply parsing that the console's
// capability probing rests on.

const DEVICE = {
  host: "10.0.0.5",
  port: 88,
  username: "admin",
  password: "p@ss:word/with?specials#",
};

// --- the command allowlist -------------------------------------------------

test("only declared movement actions are known", () => {
  assert.ok(foscam.isKnownAction("up"));
  assert.ok(foscam.isKnownAction("cruise-vertical"));

  assert.ok(!foscam.isKnownAction("ptzMoveUp"), "raw CGI names are not actions");
  assert.ok(!foscam.isKnownAction("__proto__"), "prototype keys are not actions");
  assert.ok(!foscam.isKnownAction("constructor"));
  assert.ok(!foscam.isKnownAction(""));
  assert.ok(!foscam.isKnownAction(null));
});

test("only declared control actions are known", () => {
  assert.ok(foscam.isKnownControl("mirror"));
  assert.ok(foscam.isKnownControl("preset-goto"));

  assert.ok(!foscam.isKnownControl("setWdrMode"), "raw CGI names are not actions");
  assert.ok(!foscam.isKnownControl("__proto__"));
  assert.ok(!foscam.isKnownControl("toString"));
});

test("every control declares a capability that has a matching read", () => {
  for (const [action, spec] of Object.entries(foscam.CONTROL_COMMANDS)) {
    assert.ok(spec.capability, `${action} declares no capability`);
    assert.ok(
      foscam.CONTROL_READS[spec.capability],
      `${action} claims capability "${spec.capability}" with no read to probe it`
    );
  }
});

test("every control is either a single command or a sequence, never neither", () => {
  for (const [action, spec] of Object.entries(foscam.CONTROL_COMMANDS)) {
    const hasOne = typeof spec.cmd === "string" && spec.cmd.length > 0;
    const hasSteps = Array.isArray(spec.steps) && spec.steps.length > 0;
    assert.ok(hasOne !== hasSteps, `${action} must declare exactly one of cmd/steps`);
  }
});

// --- argument shapes -------------------------------------------------------

test("bool01 accepts the several ways a checkbox arrives, and nothing else", () => {
  const { bool01 } = foscam.VALUE_KINDS;
  for (const truthy of [true, 1, "1", "true"]) assert.strictEqual(bool01(truthy), "1");
  for (const falsy of [false, 0, "0", "false"]) assert.strictEqual(bool01(falsy), "0");

  for (const bad of ["yes", "", null, undefined, 2, "1; rm -rf /", {}]) {
    assert.strictEqual(bool01(bad), null, `${JSON.stringify(bad)} must be refused`);
  }
});

test("volume takes 0-100 integers and refuses anything outside, rather than clamping", () => {
  const { volume } = foscam.VALUE_KINDS;
  assert.strictEqual(volume(0), "0");
  assert.strictEqual(volume(100), "100");
  assert.strictEqual(volume("42"), "42");

  // A slider that sends nonsense is a bug worth surfacing, not one worth hiding.
  for (const bad of [-1, 101, 1.5, NaN, "", null, "50; reboot"]) {
    assert.strictEqual(volume(bad), null, `${JSON.stringify(bad)} must be refused`);
  }
});

test("preset names allow what an operator types and refuse what breaks a query", () => {
  const { presetName } = foscam.VALUE_KINDS;
  assert.strictEqual(presetName("TopMost"), "TopMost");
  assert.strictEqual(presetName("  Front Door  "), "Front Door");
  assert.strictEqual(presetName("cam_1-a"), "cam_1-a");

  for (const bad of [
    "",
    "   ",
    null,
    "x".repeat(33),
    "a&cmd=rebootSystem",
    "a?b",
    "a#b",
    "a/b",
    "<script>",
    "naïve", // outside the set the Foscam clients themselves accept
  ]) {
    assert.strictEqual(presetName(bad), null, `${JSON.stringify(bad)} must be refused`);
  }
});

// --- URL building ----------------------------------------------------------

test("buildUrl percent-encodes credentials so specials cannot break out of the query", () => {
  const url = foscam.buildUrl({ ...DEVICE, cmd: "getDevInfo" });

  assert.ok(url.startsWith("http://10.0.0.5:88/cgi-bin/CGIProxy.fcgi?"));
  assert.ok(url.includes("cmd=getDevInfo"));
  // The raw password must not appear - only its encoded form.
  assert.ok(!url.includes(DEVICE.password), "raw password must not appear unencoded");
  assert.ok(url.includes(encodeURIComponent(DEVICE.password)));
  // Nothing in the password may be read as another parameter.
  assert.strictEqual(url.split("&").length, 3, "password specials must not add parameters");
});

test("buildUrl encodes parameter names and values too", () => {
  const url = foscam.buildUrl({
    ...DEVICE,
    cmd: "ptzGotoPresetPoint",
    params: { name: "Front Door" },
  });
  assert.ok(url.includes("name=Front%20Door"));
});

test("a refused argument never reaches the device", async () => {
  // No HTTP server here on purpose: if the guard leaks, the request would be
  // attempted and fail with a connection error instead of a validation one.
  const result = await foscam.sendControlCommand({
    ...DEVICE,
    action: "prompt-volume",
    value: 999,
  });
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /not valid/i);
});

test("an unknown action never reaches the device", async () => {
  const result = await foscam.sendControlCommand({ ...DEVICE, action: "rebootSystem" });
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /unknown/i);
});

// --- reply parsing ---------------------------------------------------------

test("parseResult reads the CGI result code", () => {
  assert.strictEqual(foscam.parseResult("<CGI_Result><result>0</result></CGI_Result>"), "0");
  assert.strictEqual(foscam.parseResult("<CGI_Result><result>-2</result></CGI_Result>"), "-2");
  assert.strictEqual(foscam.parseResult("nonsense"), null);
});

test("readField pulls a flat field out of a reply", () => {
  const body =
    "<CGI_Result><result>0</result><isMirror>1</isMirror><isFlip>0</isFlip></CGI_Result>";
  assert.strictEqual(foscam.readField(body, "isMirror"), "1");
  assert.strictEqual(foscam.readField(body, "isFlip"), "0");
  assert.strictEqual(foscam.readField(body, "missing"), null);
});

test("parsePresetList reads the points and does not trust cnt", () => {
  // cnt disagrees with reality on purpose - the points are the truth.
  const body =
    "<CGI_Result><result>0</result><cnt>9</cnt>" +
    "<point0>TopMost</point0><point1>Door</point1><point2></point2>" +
    "</CGI_Result>";
  assert.deepStrictEqual(foscam.parsePresetList(body), ["TopMost", "Door"]);
});

test("parseCruiseList reads the maps the camera offers", () => {
  // Confirmed against the venue's cameras: their own web UI starts a cruise
  // with ptzStartCruise&mapName=<one of these>, not with a patrol command.
  const body =
    "<CGI_Result><result>0</result><cnt>2</cnt>" +
    "<map0>Vertical</map0><map1>Horizontal</map1></CGI_Result>";
  assert.deepStrictEqual(foscam.parseCruiseList(body), ["Vertical", "Horizontal"]);
  assert.deepStrictEqual(foscam.parseCruiseList("<CGI_Result><cnt>0</cnt></CGI_Result>"), []);
});

test("the two list parsers do not read each other's entries", () => {
  const presets = "<CGI_Result><point0>Door</point0></CGI_Result>";
  const maps = "<CGI_Result><map0>Vertical</map0></CGI_Result>";
  assert.deepStrictEqual(foscam.parseCruiseList(presets), []);
  assert.deepStrictEqual(foscam.parsePresetList(maps), []);
});

test("parsePresetList de-duplicates and survives an empty list", () => {
  const dupes =
    "<CGI_Result><point0>Door</point0><point1>Door</point1></CGI_Result>";
  assert.deepStrictEqual(foscam.parsePresetList(dupes), ["Door"]);
  assert.deepStrictEqual(foscam.parsePresetList("<CGI_Result><cnt>0</cnt></CGI_Result>"), []);
  assert.deepStrictEqual(foscam.parsePresetList(""), []);
});

// --- credential handling ---------------------------------------------------

test("a device with no password is refused before any request is built", async () => {
  const result = await foscam.sendPtzCommand({
    host: "10.0.0.5",
    port: 88,
    username: "admin",
    password: "",
    action: "up",
  });
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /no stored address or credentials/i);
});

// --- capability probing, against a stand-in for the camera ------------------
//
// readControlState() is the piece the whole console rests on: it decides which
// controls are drawn live and which are drawn switched off. A real device
// cannot be in a test, but the SHAPE of what it does with a device's answers
// can be, so this runs it against a fake CGI server that answers the way a
// Foscam does.

const http = require("node:http");

// Replies keyed by the cmd= a request carries. `null` means "answer -6", which
// is how a Foscam says it does not have that feature.
function fakeCamera(replies) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const cmd = url.searchParams.get("cmd");
    server.seen.push({
      cmd,
      params: Object.fromEntries(url.searchParams.entries()),
    });

    const body = Object.prototype.hasOwnProperty.call(replies, cmd)
      ? replies[cmd]
      : null;

    res.writeHead(200, { "Content-Type": "text/xml" });
    res.end(
      body === null
        ? "<CGI_Result><result>-6</result></CGI_Result>"
        : `<CGI_Result><result>0</result>${body}</CGI_Result>`
    );
  });
  server.seen = [];
  return server;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("readControlState keeps same-named fields from different reads apart", async (t) => {
  // Both of these answer with a field called <mode>. Flattening them would make
  // one silently overwrite the other, and the symptom would be a WDR checkbox
  // that quietly mirrors the night-vision setting.
  const server = fakeCamera({
    getMirrorAndFlipSetting: "<isMirror>1</isMirror><isFlip>0</isFlip>",
    getWdrMode: "<mode>1</mode>",
    getInfraLedConfig: "<mode>0</mode>",
    getSpeakerVolume: "<volume>70</volume>",
    getPTZPresetPointList: "<cnt>2</cnt><point0>TopMost</point0><point1>Door</point1>",
    getPTZCruiseMapList: "<cnt>2</cnt><map0>Vertical</map0><map1>Horizontal</map1>",
  });
  const port = await listen(server);
  t.after(() => server.close());

  const state = await foscam.readControlState({
    host: "127.0.0.1",
    port,
    username: "admin",
    password: "secret",
  });

  assert.strictEqual(state.values.wdr.mode, "1", "WDR keeps its own mode");
  assert.strictEqual(state.values.infraLed.mode, "0", "night vision keeps its own mode");
  assert.strictEqual(state.values.mirrorFlip.isMirror, "1");
  assert.strictEqual(state.values.mirrorFlip.isFlip, "0");
  assert.strictEqual(state.values.promptVolume.volume, "70");
  assert.deepStrictEqual(state.presets, ["TopMost", "Door"]);
  assert.deepStrictEqual(state.cruiseMaps, ["Vertical", "Horizontal"]);
  assert.strictEqual(state.cruiseFallback, false, "a camera that lists its own patterns is not overridden");

  for (const capability of foscam.CAPABILITIES) {
    assert.strictEqual(state.supported[capability], true, `${capability} should be supported`);
  }
});

test("a camera missing a feature reports it unsupported without failing the rest", async (t) => {
  // This model has mirror/flip and presets but no WDR and no speaker - the
  // situation CAMERA_PLAN.md warns about when it says models differ.
  const server = fakeCamera({
    getMirrorAndFlipSetting: "<isMirror>0</isMirror><isFlip>1</isFlip>",
    getInfraLedConfig: "<mode>2</mode>",
    getPTZPresetPointList: "<cnt>0</cnt>",
    // getWdrMode and getSpeakerVolume fall through to -6.
  });
  const port = await listen(server);
  t.after(() => server.close());

  const state = await foscam.readControlState({
    host: "127.0.0.1",
    port,
    username: "admin",
    password: "secret",
  });

  assert.strictEqual(state.supported.wdr, false);
  assert.strictEqual(state.supported.promptVolume, false);
  assert.strictEqual(state.supported.mirrorFlip, true);
  assert.strictEqual(state.supported.infraLed, true);
  assert.strictEqual(state.values.mirrorFlip.isFlip, "1");
  assert.deepStrictEqual(state.presets, []);
  // Cruise is the deliberate exception. This camera will not LIST its patterns,
  // but the start/stop commands are separate and confirmed working, so the
  // control stays offered with Foscam's standard names and says they are ours.
  assert.strictEqual(state.supported.cruise, true);
  assert.strictEqual(state.cruiseFallback, true);
  assert.deepStrictEqual(state.cruiseMaps, foscam.CRUISE_DEFAULT_MAPS);

  // "Not supported" is a fact about the camera, not a fault, so it is not
  // reported as an error an operator should act on.
  assert.strictEqual(state.errors.wdr, undefined);
});

test("night vision On claims manual mode before lighting the lamp", async (t) => {
  const server = fakeCamera({ setInfraLedConfig: "", openInfraLed: "" });
  const port = await listen(server);
  t.after(() => server.close());

  const result = await foscam.sendControlCommand({
    host: "127.0.0.1",
    port,
    username: "admin",
    password: "secret",
    action: "night-on",
  });

  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(
    server.seen.map((entry) => entry.cmd),
    ["setInfraLedConfig", "openInfraLed"],
    "order matters: the camera would override us at the next light change"
  );
  assert.strictEqual(server.seen[0].params.mode, "1", "manual mode, not auto");
});

test("a sequence stops at the first refusal instead of half-applying", async (t) => {
  // Manual mode is accepted, lighting the lamp is not.
  const server = fakeCamera({ setInfraLedConfig: "" });
  const port = await listen(server);
  t.after(() => server.close());

  const result = await foscam.sendControlCommand({
    host: "127.0.0.1",
    port,
    username: "admin",
    password: "secret",
    action: "night-on",
  });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.unsupported, true);
  assert.deepStrictEqual(server.seen.map((entry) => entry.cmd), [
    "setInfraLedConfig",
    "openInfraLed",
  ]);
});

test("a control's value reaches the device as its declared parameter", async (t) => {
  const server = fakeCamera({ setSpeakerVolume: "" });
  const port = await listen(server);
  t.after(() => server.close());

  const result = await foscam.sendControlCommand({
    host: "127.0.0.1",
    port,
    username: "admin",
    password: "secret",
    action: "prompt-volume",
    value: "35",
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(server.seen[0].cmd, "setSpeakerVolume");
  assert.strictEqual(server.seen[0].params.volume, "35");
});
