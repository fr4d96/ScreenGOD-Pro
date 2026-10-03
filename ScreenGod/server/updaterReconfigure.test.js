// Pins the Update tab's settings form: reconfigure() re-points the updater
// without a restart, and testSettings() checks draft details without storing
// them. Separate from updater.test.js so that file keeps to the updater's own
// release logic.
const test = require("node:test");
const assert = require("node:assert");

const updater = require("./updater.js");

function release(tag) {
  return {
    tag_name: tag,
    assets: [{ name: updater.SERVER_ASSET_NAME, url: "https://api.github.com/x", size: 1 }],
  };
}

// Answers per repo; records which repo and token each request used.
function fakeGitHub(byRepo) {
  const calls = [];
  const fetchImpl = async (url, { headers }) => {
    const repo = url.match(/repos\/(.+)\/releases/)[1];
    calls.push({ repo, auth: headers.Authorization || null });
    const tag = byRepo[repo];
    if (!tag) return { status: 404, ok: false };
    return { status: 200, ok: true, json: async () => release(tag) };
  };
  return { fetchImpl, calls };
}

function setUp(github) {
  updater.resetForTests();
  updater.configure({
    repo: "",
    token: "",
    currentVersion: "1.0.0",
    sessions: { getActiveSession: () => null, getPendingFinish: () => null },
    fetchImpl: github.fetchImpl,
  });
}

test("testSettings checks the draft repo and token and stores nothing", async (t) => {
  const github = fakeGitHub({ "venue/app": "v2.0.0" });
  setUp(github);
  t.after(() => updater.resetForTests());

  const result = await updater.testSettings({ repo: "venue/app", token: "draft" });
  assert.deepStrictEqual(result, { success: true, version: "2.0.0" });
  assert.deepStrictEqual(github.calls, [{ repo: "venue/app", auth: "Bearer draft" }]);
  assert.strictEqual(updater.getStatus().configured, false, "the running config is untouched");
});

test("testSettings explains a missing release instead of throwing", async (t) => {
  setUp(fakeGitHub({}));
  t.after(() => updater.resetForTests());
  const result = await updater.testSettings({ repo: "venue/missing", token: "" });
  assert.strictEqual(result.success, false);
  assert.match(result.error, /No published release/);
});

test("reconfigure to a new repo drops the old repo's answer and checks the new one", async (t) => {
  const github = fakeGitHub({ "old/app": "v9.9.9", "new/app": "v1.5.0" });
  setUp(github);
  t.after(() => updater.resetForTests());

  await updater.reconfigure({ repo: "old/app", token: "", pollMinutes: 10 });
  await updater.checkNow();
  assert.strictEqual(updater.getStatus().latest.version, "9.9.9");

  await updater.reconfigure({ repo: "new/app", token: "t", pollMinutes: 10 });
  await updater.checkNow();
  const status = updater.getStatus();
  assert.strictEqual(status.repo, "new/app");
  assert.strictEqual(status.latest.version, "1.5.0");
  assert.strictEqual(github.calls.at(-1).auth, "Bearer t");
});

test("reconfigure waits out a check already in flight, so the new repo is still checked", async (t) => {
  let release1;
  const calls = [];
  const fetchImpl = async (url) => {
    const repo = url.match(/repos\/(.+)\/releases/)[1];
    calls.push(repo);
    if (repo === "slow/app") await new Promise((r) => (release1 = r));
    return { status: 200, ok: true, json: async () => release(repo === "slow/app" ? "v3.0.0" : "v1.1.0") };
  };
  setUp({ fetchImpl });
  t.after(() => updater.resetForTests());

  updater.configure({ repo: "slow/app" });
  const slow = updater.checkNow();
  const switching = updater.reconfigure({ repo: "fast/app", token: "", pollMinutes: 10 });
  release1();
  await slow;
  await switching;
  await updater.checkNow();

  assert.ok(calls.includes("fast/app"), "the new repo was asked");
  assert.strictEqual(updater.getStatus().latest.version, "1.1.0");
});

test("an empty repo turns checking off", async (t) => {
  const github = fakeGitHub({ "venue/app": "v2.0.0" });
  setUp(github);
  t.after(() => updater.resetForTests());
  await updater.reconfigure({ repo: "venue/app", token: "", pollMinutes: 10 });
  await updater.reconfigure({ repo: "", token: "", pollMinutes: 10 });
  const status = updater.getStatus();
  assert.strictEqual(status.configured, false);
  assert.strictEqual(status.latest, null);
});
