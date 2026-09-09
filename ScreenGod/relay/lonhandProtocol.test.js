// Ported from packages/shared/src/hardware/lonhand-protocol.test.ts.
// vitest -> node:test. Run with:  npm test
//
// These tests pin the ENCODING, which is a hypothesis until the Phase R2 bench
// test. They prove the implementation matches what was reverse-engineered -
// never that the board agrees. When the bench says otherwise, change the
// constants and these expectations together, in one commit.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  RELAY_MAX_CHANNEL,
  RelayProtocolError,
  assertRelayChannel,
  relayChecksum,
  encodeRelayFrame,
  decodeRelayFrame,
  formatFrameHex,
  encodeRelayHandshake,
} = require("./lonhandProtocol.js");

test("frame encoding", async (t) => {
  await t.test("emits the documented frame layout", () => {
    assert.equal(formatFrameHex(encodeRelayFrame(1, "on")), "55 aa 00 03 00 02 01 06");
    assert.equal(formatFrameHex(encodeRelayFrame(1, "off")), "55 aa 00 03 00 01 01 05");
  });

  await t.test("uses 0x02 for ON and 0x01 for OFF", () => {
    assert.equal(encodeRelayFrame(5, "on")[5], 0x02);
    assert.equal(encodeRelayFrame(5, "off")[5], 0x01);
  });

  await t.test("places the channel number verbatim in the channel byte", () => {
    for (let ch = 1; ch <= RELAY_MAX_CHANNEL; ch += 1) {
      assert.equal(encodeRelayFrame(ch, "on")[6], ch);
    }
  });

  await t.test("encodes all 16 channels in both states with a valid checksum", () => {
    for (let ch = 1; ch <= RELAY_MAX_CHANNEL; ch += 1) {
      for (const state of ["on", "off"]) {
        const frame = encodeRelayFrame(ch, state);
        assert.equal(frame.length, 8);
        assert.deepEqual(decodeRelayFrame(frame), { channel: ch, state });
      }
    }
  });

  await t.test("rejects a state that is neither on nor off", () => {
    assert.throws(() => encodeRelayFrame(1, "toggle"), RelayProtocolError);
  });
});

test("checksum", async (t) => {
  await t.test("is the sum of bytes 2..6 masked to one byte", () => {
    const frame = encodeRelayFrame(3, "on");
    const expected = (frame[2] + frame[3] + frame[4] + frame[5] + frame[6]) & 0xff;
    assert.equal(frame[7], expected);
  });

  // The whole reason the zero-indexed reading was chosen over the one-indexed
  // one. If this test ever passes trivially, the checksum is not a checksum.
  await t.test("differs between channels - otherwise it is not a checksum", () => {
    const seen = new Set();
    for (let ch = 1; ch <= RELAY_MAX_CHANNEL; ch += 1) {
      seen.add(encodeRelayFrame(ch, "on")[7]);
    }
    assert.equal(seen.size, RELAY_MAX_CHANNEL);
  });

  await t.test("differs between ON and OFF on the same channel", () => {
    assert.notEqual(encodeRelayFrame(7, "on")[7], encodeRelayFrame(7, "off")[7]);
  });

  await t.test("never exceeds one byte", () => {
    for (let ch = 1; ch <= RELAY_MAX_CHANNEL; ch += 1) {
      for (const state of ["on", "off"]) {
        const checksum = encodeRelayFrame(ch, state)[7];
        assert.ok(checksum >= 0 && checksum <= 0xff);
      }
    }
  });

  await t.test("refuses to checksum a frame that is too short", () => {
    assert.throws(() => relayChecksum([0x55, 0xaa, 0x00]), RelayProtocolError);
  });
});

test("channel range validation", async (t) => {
  await t.test("rejects out-of-range, non-integer and nonsense channels", () => {
    for (const bad of [0, 17, -1, 1.5, NaN, Infinity, "1", null, undefined]) {
      assert.throws(() => assertRelayChannel(bad), RelayProtocolError, `expected ${bad} to throw`);
    }
  });

  await t.test("accepts the boundaries", () => {
    assert.doesNotThrow(() => assertRelayChannel(1));
    assert.doesNotThrow(() => assertRelayChannel(16));
  });
});

test("decoding", async (t) => {
  await t.test("rejects a frame of the wrong length", () => {
    assert.throws(() => decodeRelayFrame([0x55, 0xaa]), RelayProtocolError);
  });

  await t.test("rejects a bad header", () => {
    const frame = Array.from(encodeRelayFrame(1, "on"));
    frame[0] = 0x56;
    assert.throws(() => decodeRelayFrame(frame), RelayProtocolError);
  });

  await t.test("rejects an unknown state byte", () => {
    const frame = Array.from(encodeRelayFrame(1, "on"));
    frame[5] = 0x09;
    assert.throws(() => decodeRelayFrame(frame), RelayProtocolError);
  });

  await t.test("rejects a corrupted checksum", () => {
    const frame = Array.from(encodeRelayFrame(1, "on"));
    frame[7] = (frame[7] + 1) & 0xff;
    assert.throws(() => decodeRelayFrame(frame), RelayProtocolError);
  });

  await t.test("round-trips every frame it encodes", () => {
    for (let ch = 1; ch <= RELAY_MAX_CHANNEL; ch += 1) {
      const decoded = decodeRelayFrame(encodeRelayFrame(ch, "off"));
      assert.deepEqual(decoded, { channel: ch, state: "off" });
    }
  });
});

test("miscellany", async (t) => {
  await t.test("formats frames as readable hex for the audit log", () => {
    assert.equal(formatFrameHex([0x00, 0x0f, 0xff]), "00 0f ff");
  });

  await t.test("terminates the plaintext handshake with CRLF", () => {
    assert.deepEqual(
      Array.from(encodeRelayHandshake("hunter2")),
      Array.from(new TextEncoder().encode("hunter2\r\n")),
    );
  });
});
