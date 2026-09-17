// Tests for the HTTP-to-UART status query path - see lonhandStatus.js for why
// this is a second, independent control path from lonhandProtocol.js's
// binary `55 aa` frames.
//
// The live sample decoded below ("INIT::22222122223") was captured from the
// board's own web page on 2026-09-17 - it is ground truth, not a guess, and
// pins the bit order and mode-slicing against a real reply rather than only
// against hand-built fixtures.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  STATUS_QUERY_VALUE,
  STATUS_OUTPUT_CHANNEL_COUNT,
  RelayProtocolError,
  statusQueryPath,
  outputsFromMask,
  parseStatusResponse,
} = require("./lonhandStatus.js");

test("statusQueryPath", async (t) => {
  await t.test("builds the documented read query for a numeric nonce", () => {
    assert.equal(
      statusQueryPath(12345),
      "/httpapi.json?&sndtime=12345&CMD=UART_WRITE&UWHEXVAL=0",
    );
  });

  await t.test("builds the documented read query for a string nonce", () => {
    assert.equal(
      statusQueryPath("0.987654321"),
      "/httpapi.json?&sndtime=0.987654321&CMD=UART_WRITE&UWHEXVAL=0",
    );
  });

  await t.test("always uses UWHEXVAL=0 - a read, never a write", () => {
    assert.match(statusQueryPath(1), /UWHEXVAL=0$/);
    assert.equal(STATUS_QUERY_VALUE, "0");
  });

  await t.test("rejects a non-finite or empty nonce", () => {
    for (const bad of [NaN, Infinity, -Infinity, "", null, undefined, {}, []]) {
      assert.throws(() => statusQueryPath(bad), RelayProtocolError, `expected ${String(bad)} to throw`);
    }
  });
});

test("outputsFromMask", async (t) => {
  await t.test("mask 0 is all channels off", () => {
    const outputs = outputsFromMask(0);
    for (let ch = 1; ch <= STATUS_OUTPUT_CHANNEL_COUNT; ch += 1) {
      assert.equal(outputs[ch], "off");
    }
  });

  await t.test("mask 255 (0b11111111) is all channels on", () => {
    const outputs = outputsFromMask(255);
    for (let ch = 1; ch <= STATUS_OUTPUT_CHANNEL_COUNT; ch += 1) {
      assert.equal(outputs[ch], "on");
    }
  });

  await t.test("bit 0 is channel 1, LSB first", () => {
    assert.deepEqual(outputsFromMask(0b00000001), {
      1: "on", 2: "off", 3: "off", 4: "off", 5: "off", 6: "off", 7: "off", 8: "off",
    });
    assert.deepEqual(outputsFromMask(0b10000000), {
      1: "off", 2: "off", 3: "off", 4: "off", 5: "off", 6: "off", 7: "off", 8: "on",
    });
  });

  await t.test("the captured live sample's mask (223) decodes to channel 6 off, rest on", () => {
    // 223 = 0b11011111 - bit 5 (channel 6) is the only clear bit.
    assert.deepEqual(outputsFromMask(223), {
      1: "on", 2: "on", 3: "on", 4: "on", 5: "on", 6: "off", 7: "on", 8: "on",
    });
  });

  await t.test("high bits (inputs, not outputs) are ignored - still exactly 8 keys", () => {
    const outputs = outputsFromMask(511); // 0b111111111 - bit 8 set, beyond the outputs
    assert.equal(Object.keys(outputs).length, STATUS_OUTPUT_CHANNEL_COUNT);
    for (let ch = 1; ch <= STATUS_OUTPUT_CHANNEL_COUNT; ch += 1) {
      assert.equal(outputs[ch], "on");
    }
    assert.equal(outputs[9], undefined);
  });

  await t.test("rejects a negative or non-integer mask", () => {
    for (const bad of [-1, 1.5, NaN, Infinity, "255", null, undefined]) {
      assert.throws(() => outputsFromMask(bad), RelayProtocolError, `expected ${String(bad)} to throw`);
    }
  });
});

test("parseStatusResponse", async (t) => {
  await t.test("decodes the exact live-captured sample", () => {
    const result = parseStatusResponse("INIT::22222122223");
    assert.deepEqual(result.modes, [2, 2, 2, 2, 2, 1, 2, 2]);
    assert.equal(result.mask, 223);
    assert.deepEqual(result.outputs, {
      1: "on", 2: "on", 3: "on", 4: "on", 5: "on", 6: "off", 7: "on", 8: "on",
    });
  });

  await t.test("returns a frozen result", () => {
    const result = parseStatusResponse("INIT::22222122223");
    assert.ok(Object.isFrozen(result));
    assert.ok(Object.isFrozen(result.modes));
    assert.ok(Object.isFrozen(result.outputs));
    // Outside strict mode, assigning to a frozen property is a silent no-op
    // rather than a thrown TypeError - assert the value held instead.
    result.mask = 0;
    assert.equal(result.mask, 223);
  });

  await t.test("all-off mask (0) round-trips through the full response", () => {
    const result = parseStatusResponse("INIT::111111110");
    assert.deepEqual(result.modes, [1, 1, 1, 1, 1, 1, 1, 1]);
    assert.equal(result.mask, 0);
    for (let ch = 1; ch <= STATUS_OUTPUT_CHANNEL_COUNT; ch += 1) {
      assert.equal(result.outputs[ch], "off");
    }
  });

  await t.test("all-on mask (255) round-trips through the full response", () => {
    const result = parseStatusResponse("INIT::44444444255");
    assert.deepEqual(result.modes, [4, 4, 4, 4, 4, 4, 4, 4]);
    assert.equal(result.mask, 255);
    for (let ch = 1; ch <= STATUS_OUTPUT_CHANNEL_COUNT; ch += 1) {
      assert.equal(result.outputs[ch], "on");
    }
  });

  await t.test("rejects a non-string response", () => {
    for (const bad of [null, undefined, 123, {}, []]) {
      assert.throws(() => parseStatusResponse(bad), RelayProtocolError, `expected ${String(bad)} to throw`);
    }
  });

  await t.test("rejects a response missing the INIT:: prefix", () => {
    assert.throws(() => parseStatusResponse("22222122223"), RelayProtocolError);
    assert.throws(() => parseStatusResponse("init::22222122223"), RelayProtocolError);
  });

  await t.test("rejects a response with fewer than 8 mode digits", () => {
    assert.throws(() => parseStatusResponse("INIT::2222212"), RelayProtocolError);
  });

  await t.test("rejects a mode digit outside 1-4", () => {
    assert.throws(() => parseStatusResponse("INIT::22222922223"), RelayProtocolError);
    assert.throws(() => parseStatusResponse("INIT::22222022223"), RelayProtocolError);
  });

  await t.test("rejects a response with no mask section at all", () => {
    assert.throws(() => parseStatusResponse("INIT::22222122"), RelayProtocolError);
  });

  await t.test("rejects a mask section with no digits to parse", () => {
    assert.throws(() => parseStatusResponse("INIT::22222122abc"), RelayProtocolError);
  });
});
