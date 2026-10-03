// Pins how the stream login lands in MediaMTX's YAML. Typed into the Settings
// tab, a password can hold anything YAML treats as syntax - "#" starts a
// comment, ": " starts a mapping - so both values are written quoted, and must
// come back out exactly as typed.
const test = require("node:test");
const assert = require("node:assert/strict");

const mediamtxConfig = require("./mediamtxConfig.js");

function authLines(user, pass) {
  mediamtxConfig.configureStreamAccess({ lanExposed: true, user, pass });
  const yaml = mediamtxConfig.buildConfigYaml({ paths: {} });
  return yaml.split("\n").filter((line) => /^\s+(- user|pass): /.test(line));
}

test.afterEach(() => mediamtxConfig.configureStreamAccess({ lanExposed: false }));

test("a password with YAML syntax in it is quoted, not cut short", () => {
  const pass = 'ab#cd: "ef\\gh';
  const lines = authLines("viewer", pass);
  const passLine = lines.find((line) => line.trim().startsWith("pass:"));
  const written = JSON.parse(passLine.trim().slice("pass: ".length));
  assert.equal(written, pass);
});

test("the user is quoted too", () => {
  const lines = authLines("viewer", "longenough");
  assert.ok(lines.some((line) => line.trim() === '- user: "viewer"'));
});

test("exposure without a password still refuses to write a config", () => {
  mediamtxConfig.configureStreamAccess({ lanExposed: true, user: "viewer", pass: null });
  assert.throws(() => mediamtxConfig.writeConfig("/nonexistent"), /without a password/);
});
