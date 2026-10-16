// The speaker_delay_ms field of resolveMediaConfig(), in ipc/mediaHandlers.js.
//
// WHY THIS FILE EXISTS
//   A wrong value here is silent - there is no error, it would just leave
//   every room's intro out of sync with an AirPlay speaker. Worse, a NaN
//   would reach the display client's setTimeout(), which fires immediately
//   on NaN rather than waiting - so the one case this suite insists on is
//   Number.isInteger() actually being true for every input, not just
//   "truthy" or "not obviously broken".

const test = require("node:test");
const assert = require("node:assert/strict");

const { resolveMediaConfig } = require("../ipc/mediaHandlers.js");

// resolvePath is only exercised for wallpaper/music/sound/video, none of
// which this suite cares about, so identity is enough.
const resolvePath = (p) => p;

/** A fake room whose loadConfig() returns exactly the config under test. */
function fakeRoom(config) {
  return { loadConfig: () => config };
}

test("no speaker_delay_ms in config yields 0", () => {
  const result = resolveMediaConfig(resolvePath, fakeRoom({}));
  assert.equal(result.speaker_delay_ms, 0);
  assert.equal(Number.isInteger(result.speaker_delay_ms), true);
});

test("a plain number comes through unchanged", () => {
  const result = resolveMediaConfig(resolvePath, fakeRoom({ speaker_delay_ms: 2000 }));
  assert.equal(result.speaker_delay_ms, 2000);
});

test("a negative number clamps to 0", () => {
  const result = resolveMediaConfig(resolvePath, fakeRoom({ speaker_delay_ms: -500 }));
  assert.equal(result.speaker_delay_ms, 0);
});

test("a number above 10000 clamps to 10000", () => {
  const result = resolveMediaConfig(resolvePath, fakeRoom({ speaker_delay_ms: 999999 }));
  assert.equal(result.speaker_delay_ms, 10000);
});

test("the infinities clamp rather than escaping as a number", () => {
  // typeof Infinity is "number" and it is not NaN, so it walks straight past
  // the type guard - the clamp is the only thing standing between it and a
  // setTimeout() on the display client.
  const high = resolveMediaConfig(resolvePath, fakeRoom({ speaker_delay_ms: Infinity }));
  assert.equal(high.speaker_delay_ms, 10000);
  assert.equal(Number.isInteger(high.speaker_delay_ms), true);

  const low = resolveMediaConfig(resolvePath, fakeRoom({ speaker_delay_ms: -Infinity }));
  assert.equal(low.speaker_delay_ms, 0);
  assert.equal(Number.isInteger(low.speaker_delay_ms), true);
});

test("non-number values yield 0, never NaN", () => {
  for (const bad of ["2000", null, NaN]) {
    const result = resolveMediaConfig(resolvePath, fakeRoom({ speaker_delay_ms: bad }));
    assert.equal(result.speaker_delay_ms, 0);
    assert.equal(Number.isInteger(result.speaker_delay_ms), true);
  }
});

test("a float is rounded to an integer", () => {
  const result = resolveMediaConfig(resolvePath, fakeRoom({ speaker_delay_ms: 1999.6 }));
  assert.equal(result.speaker_delay_ms, 2000);
  assert.equal(Number.isInteger(result.speaker_delay_ms), true);
});

test("thunder_delay_ms is clamped to -3000..10000 and never NaN", () => {
  const read = (v) => resolveMediaConfig(resolvePath, fakeRoom({ thunder_delay_ms: v })).thunder_delay_ms;
  assert.equal(read(undefined), 0);
  assert.equal(read(250), 250);
  assert.equal(read(-500), -500);
  assert.equal(read(-99999), -3000);
  assert.equal(read(99999), 10000);
  assert.equal(read(-Infinity), -3000);
  assert.equal(read(Infinity), 10000);
  for (const bad of ["200", null, NaN]) assert.equal(read(bad), 0);
});
