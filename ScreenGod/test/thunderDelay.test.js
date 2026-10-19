// The Thunder light delay: runThunder holds each flash back by the room's
// thunder_delay_ms, read afresh at every clap, and save-volumes stores it.

const test = require("node:test");
const assert = require("node:assert/strict");

const { runThunder } = require("../ipc/lightHandlers.js");
const { THUNDER_CLAP_SECONDS } = require("../ipc/thunderCues.js");

function setup(config) {
  const timers = [];
  const room = { id: "t", loadConfig: () => config };
  const record = {
    startedAt: 0,
    callMs: 0,
    stopped: false,
    now: () => 0,
    sleep: async () => {},
    setTimer: (fn, ms) => {
      timers.push(ms);
      return 1;
    },
  };
  return { room, record, timers };
}

test("a thunder delay holds the first flash back by that many ms", () => {
  const base = setup({});
  runThunder({}, base.room, "light.x", { leadMs: 400 }, base.record);
  const delayed = setup({ thunder_delay_ms: 1500 });
  runThunder({}, delayed.room, "light.x", { leadMs: 400 }, delayed.record);
  const early = setup({ thunder_delay_ms: -200 });
  runThunder({}, early.room, "light.x", { leadMs: 400 }, early.record);
  // Waits are floored at 0, so compare only where the clap is far enough in.
  assert.ok(THUNDER_CLAP_SECONDS[0] * 1000 > 3000);
  assert.equal(delayed.timers[0] - base.timers[0], 1500);
  assert.equal(early.timers[0] - base.timers[0], -200);
});

test("the delay is read again for each clap", async () => {
  const config = { thunder_delay_ms: 0 };
  const { room, record, timers } = setup(config);
  let fire;
  record.setTimer = (fn, ms) => {
    timers.push(ms);
    fire = fn;
    return 1;
  };
  runThunder({ callService: async () => {} }, room, "light.x", { leadMs: 0 }, record);
  config.thunder_delay_ms = 2000; // saved while the storm runs
  record.stopped = false;
  record.snapshot = { state: "off" };
  fire(); // schedules the next clap before flashing
  record.stopped = true;
  const gap = THUNDER_CLAP_SECONDS[1] * 1000 - THUNDER_CLAP_SECONDS[0] * 1000;
  assert.equal(timers[1] - timers[0], gap + 2000);
});

// The Special Effects page's gear saves the delay on its own; the room's
// volume levels must survive that.
test("saving only the thunder delay leaves the volume levels alone", () => {
  const { buildEventHandlers } = require("../server/localServer.js");
  const displayHub = require("../server/displayHub.js");
  let config = { volume_music: 40, volume_sound: 70, volume_video: 90 };
  const room = {
    id: "t",
    loadConfig: () => ({ ...config }),
    saveConfig: (next) => {
      config = { ...next };
    },
    updateConfig: (key, value) => {
      config = { ...config, [key]: value };
    },
  };
  const original = displayHub.toControl;
  const sent = [];
  displayHub.toControl = (channel, data) => sent.push([channel, data]);
  try {
    buildEventHandlers()["save-volumes"]({ thunder_delay_ms: 250 }, { room });
  } finally {
    displayHub.toControl = original;
  }
  assert.deepEqual(config, { volume_music: 40, volume_sound: 70, volume_video: 90, thunder_delay_ms: 250 });
  assert.deepEqual(sent, [["thunder-delay-changed", 250]]);
});
