// Pretend relay boards for demo mode.
//
// relay/relayService.js already takes its transport, status reader and
// reachability probe as constructor arguments, so the demo builds the REAL
// RelayService - same audit log, same canFire() door gate, same commanded
// memory - and hands it fakes in place of relay/lonhandTcp.js,
// relay/lonhandHttp.js and the TCP probe. Those three are the only files that
// touch the network; none of them is constructed here.
//
// A fake board is just a map of channel -> "on" | "off". Commands go through
// the real frame encoder and decoder, so the audit log carries real frames.
//
// Passwords: the real store refuses to build a driver without a stored board
// password. The demo has none (and reads no credentials), so DemoRelayConfigStore
// reports a fixed one.

const { RelayService } = require("../relay/relayService.js");
const { RelayConfigStore } = require("../relay/relayConfigStore.js");
const { decodeRelayFrame } = require("../relay/lonhandProtocol.js");

class DemoRelayConfigStore extends RelayConfigStore {
  hasPassword() {
    return true;
  }

  _decrypt() {
    return { ok: true, password: "demo" };
  }
}

// host:port -> Map(channel number -> "on" | "off")
class FakeBoards {
  constructor() {
    this.boards = new Map();
  }

  key(host, port) {
    return `${host}:${port}`;
  }

  board(host, port) {
    const key = this.key(host, port);
    if (!this.boards.has(key)) this.boards.set(key, new Map());
    return this.boards.get(key);
  }

  createTransport({ host, port }) {
    const board = this.board(host, port);
    return {
      async send(frame) {
        const { channel, state } = decodeRelayFrame(frame);
        board.set(channel, state);
        return { channel, state, echoedState: state };
      },
      async close() {},
    };
  }

  createStatusReader({ host, port }) {
    // The real reader asks port 80; the fake board is keyed by its command
    // port, which the service does not pass here, so look it up by host.
    const find = () => {
      for (const [key, board] of this.boards) if (key.startsWith(`${host}:`)) return board;
      return new Map();
    };
    return {
      async read() {
        const board = find();
        const outputs = {};
        let mask = 0;
        for (let channel = 1; channel <= 8; channel += 1) {
          const on = board.get(channel) === "on";
          outputs[channel] = on ? "on" : "off";
          if (on) mask |= 1 << (channel - 1);
        }
        return { ok: true, modes: [2, 2, 2, 2, 2, 2, 2, 2], mask, outputs, raw: "demo", ms: 1 };
      },
    };
  }

  async probe() {
    return { ok: true, ms: 1 };
  }
}

class DemoRelayService extends RelayService {
  constructor(options = {}) {
    const boards = new FakeBoards();
    super({
      ...options,
      createTransport: (opts) => boards.createTransport(opts),
      createStatusReader: (opts) => boards.createStatusReader(opts),
      probe: () => boards.probe(),
    });
    this.fakeBoards = boards;
    this.isFake = true;
  }

  // The base class builds a RelayConfigStore it cannot be told to replace.
  storeFor(room) {
    if (!room) throw new Error("RelayService needs a room.");
    const existing = this.stores.get(room.id);
    if (existing) return existing;
    const store = new DemoRelayConfigStore({
      userDataPath: this.userDataPath,
      safeStorage: this.safeStorage,
      room,
    });
    store.ensureLoaded();
    this.stores.set(room.id, store);
    this.primeBoards(store);
    return store;
  }

  // A real board latches whatever it was last told. The pretend one starts in
  // each channel's resting state, so a lock reads "locked" before anyone has
  // touched it.
  primeBoards(store) {
    for (const number of [1, 2]) {
      const board = store.getBoard(number);
      if (!board) continue;
      const state = this.fakeBoards.board(board.host, board.port);
      for (const channel of store.listChannels()) {
        if (channel.board === number && !state.has(channel.channel)) {
          state.set(channel.channel, channel.restingState);
        }
      }
    }
  }
}

module.exports = { DemoRelayService, DemoRelayConfigStore, FakeBoards };
