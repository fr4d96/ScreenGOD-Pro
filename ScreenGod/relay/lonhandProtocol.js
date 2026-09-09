// LonHand / USR-R16-T wire protocol.
//
// Ported from the Escape Quest repo's packages/shared/src/hardware/
// lonhand-protocol.ts. TypeScript -> CommonJS; the encoding and every constant
// are unchanged.
//
//   TCP, port 8899 (some firmware/configs use 30000)
//   On connect:  send  password + "\r\n"        <- plaintext, no real auth
//   Command:     55 AA 00 03 00 [STATE] [CHANNEL] [CHECKSUM]
//                STATE   0x02 = ON, 0x01 = OFF
//                CHANNEL 1-16
//                CHECKSUM sum of bytes 2-6
//
// TWO THINGS TO KNOW BEFORE DEPENDING ON THIS
//
// 1. It is WRITE-ONLY. There is no status read. A resolved send() proves a
//    frame left this machine's socket and nothing more. It never proves a door
//    moved, a light came on, or that the board was even powered. Anything a
//    human reads as device state must come from a sensor, not from here.
//
// 2. It is UNVERIFIED against the venue's boards. This encoding is the openHAB
//    community's reverse-engineering, not vendor documentation. Worse, the
//    vendor's own Windows app addresses boards by MAC address, which hints at a
//    UDP layer this file knows nothing about. See RELAY_PLAN.md. Treat every
//    constant below as a hypothesis with unit tests, not as fact, until the
//    Phase R2 bench test says otherwise.

const LOG_PREFIX = "[Relay]";

// `55 AA 00 03 00` - fixed preamble on every command frame.
const RELAY_FRAME_HEADER = Object.freeze([0x55, 0xaa, 0x00, 0x03, 0x00]);

// Header (5) + state (1) + channel (1) + checksum (1).
const RELAY_FRAME_LENGTH = 8;

// Byte offsets, zero-indexed.
const RELAY_STATE_OFFSET = 5;
const RELAY_CHANNEL_OFFSET = 6;
const RELAY_CHECKSUM_OFFSET = 7;

// "CHECKSUM sum of bytes 2-6", read as zero-indexed offsets 2..6 inclusive -
// i.e. `0x00 + 0x03 + 0x00 + STATE + CHANNEL`, masked to one byte.
//
// The alternative reading (one-indexed) would sum `AA 00 03 00 STATE` and
// exclude the channel entirely, making every channel's frame checksum
// identical. A checksum that cannot tell channel 1 from channel 16 is not a
// checksum, so the zero-indexed reading is the only coherent one. This remains
// an inference from an ambiguous sentence - confirm it on the bench, and if the
// board disagrees, fix RELAY_CHECKSUM_RANGE and the tests together.
const RELAY_CHECKSUM_RANGE = Object.freeze({ start: 2, endInclusive: 6 });

const RELAY_STATE_BYTE = Object.freeze({
  on: 0x02,
  off: 0x01,
});

const RELAY_MIN_CHANNEL = 1;
const RELAY_MAX_CHANNEL = 16;

// Candidate ports, in the order the Phase R2 probe should try them.
const RELAY_CANDIDATE_PORTS = Object.freeze([8899, 30000]);

class RelayProtocolError extends RangeError {
  constructor(message) {
    super(message);
    this.name = "RelayProtocolError";
  }
}

// Throws unless `channel` is an integer in 1..16.
function assertRelayChannel(channel) {
  if (!Number.isInteger(channel) || channel < RELAY_MIN_CHANNEL || channel > RELAY_MAX_CHANNEL) {
    throw new RelayProtocolError(
      `Relay channel must be an integer in ${RELAY_MIN_CHANNEL}..${RELAY_MAX_CHANNEL}, received ${String(channel)}`,
    );
  }
}

// Sum of offsets 2..6 inclusive, masked to a single byte.
function relayChecksum(bytes) {
  let sum = 0;
  for (let i = RELAY_CHECKSUM_RANGE.start; i <= RELAY_CHECKSUM_RANGE.endInclusive; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) {
      throw new RelayProtocolError(
        `Cannot checksum: frame is ${bytes.length} bytes, needs at least ${RELAY_CHECKSUM_RANGE.endInclusive + 1}`,
      );
    }
    sum += byte;
  }
  return sum & 0xff;
}

// Build one command frame. Pure - no I/O, no connection, safe in unit tests.
function encodeRelayFrame(channel, state) {
  assertRelayChannel(channel);
  const stateByte = RELAY_STATE_BYTE[state];
  if (stateByte === undefined) {
    throw new RelayProtocolError(`Relay state must be "on" or "off", received ${String(state)}`);
  }
  const frame = new Uint8Array(RELAY_FRAME_LENGTH);
  frame.set(RELAY_FRAME_HEADER, 0);
  frame[RELAY_STATE_OFFSET] = stateByte;
  frame[RELAY_CHANNEL_OFFSET] = channel;
  frame[RELAY_CHECKSUM_OFFSET] = relayChecksum(frame);
  return frame;
}

// Inverse of encodeRelayFrame. Used by the tests and by the bench tooling, so
// that a frame captured off the wire from the vendor's own app can be checked
// against what we would have sent.
function decodeRelayFrame(frame) {
  if (frame.length !== RELAY_FRAME_LENGTH) {
    throw new RelayProtocolError(
      `Expected a ${RELAY_FRAME_LENGTH}-byte frame, received ${frame.length}`,
    );
  }
  for (const [i, expected] of RELAY_FRAME_HEADER.entries()) {
    if (frame[i] !== expected) {
      throw new RelayProtocolError(
        `Bad header at offset ${i}: expected 0x${expected.toString(16)}, got 0x${(frame[i] ?? 0).toString(16)}`,
      );
    }
  }
  const stateByte = frame[RELAY_STATE_OFFSET];
  const state = Object.keys(RELAY_STATE_BYTE).find((key) => RELAY_STATE_BYTE[key] === stateByte);
  if (state === undefined) {
    throw new RelayProtocolError(`Unknown state byte 0x${(stateByte ?? 0).toString(16)}`);
  }
  const channel = frame[RELAY_CHANNEL_OFFSET] ?? -1;
  assertRelayChannel(channel);
  const checksum = relayChecksum(frame);
  if (frame[RELAY_CHECKSUM_OFFSET] !== checksum) {
    throw new RelayProtocolError(
      `Checksum mismatch: frame says 0x${(frame[RELAY_CHECKSUM_OFFSET] ?? 0).toString(16)}, computed 0x${checksum.toString(16)}`,
    );
  }
  return { channel, state };
}

// `55 aa 00 03 00 02 01 06` - for the relay audit log, which must be readable
// by a human reconstructing what happened during a game.
function formatFrameHex(frame) {
  return Array.from(frame, (b) => b.toString(16).padStart(2, "0")).join(" ");
}

// The plaintext handshake the board expects immediately after connect.
function encodeRelayHandshake(password) {
  return new TextEncoder().encode(`${password}\r\n`);
}

module.exports = {
  LOG_PREFIX,
  RELAY_FRAME_HEADER,
  RELAY_FRAME_LENGTH,
  RELAY_STATE_OFFSET,
  RELAY_CHANNEL_OFFSET,
  RELAY_CHECKSUM_OFFSET,
  RELAY_CHECKSUM_RANGE,
  RELAY_STATE_BYTE,
  RELAY_MIN_CHANNEL,
  RELAY_MAX_CHANNEL,
  RELAY_CANDIDATE_PORTS,
  RelayProtocolError,
  assertRelayChannel,
  relayChecksum,
  encodeRelayFrame,
  decodeRelayFrame,
  formatFrameHex,
  encodeRelayHandshake,
};
