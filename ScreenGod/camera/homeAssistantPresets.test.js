// Preset discovery and planning in camera/homeAssistantCameraControls.js -
// the Presets button on a camera tile, for a Tapo camera through Home
// Assistant. Fixtures are the shapes config/entity_registry/list and
// get_states hand back, trimmed from the venue's real JP 1 C212 on
// 2026-10-04: a live device whose "Move to Preset" select lists the Tapo
// app's two viewpoints, and the old registry entries tapo_control left behind
// when it renamed its entities, restored "unavailable" with no options.
// Nothing here touches a network.

const test = require("node:test");
const assert = require("node:assert/strict");

const { discoverCameraControls, planPresetCall } = require("./homeAssistantCameraControls.js");

function entity(entity_id, device_id, original_name, extra = {}) {
  return { entity_id, device_id, original_name, name: null, disabled_by: null, ...extra };
}

function state(entity_id, value, attributes = {}) {
  return { entity_id, state: value, attributes };
}

function tapoFixture({ platform = "tapo_control", presetState = "unknown", options = ["Viewpoint 1", "Viewpoint 2"] } = {}) {
  return {
    entityRegistry: [
      entity("camera.jp_1_hd_stream", "dev-live", "HD Stream", { platform }),
      entity("select.jp_1_patrol_mode", "dev-live", "Patrol Mode", { platform }),
      entity("select.jp_1_move_to_preset", "dev-live", "Move to Preset", { platform }),
      // The dead duplicate on the SAME device, as preferLive expects.
      entity("select.jp1_move_to_preset", "dev-live", "Move to Preset", { platform }),
    ],
    deviceRegistry: [{ id: "dev-live", name: "Tapo C212" }],
    states: [
      state("camera.jp_1_hd_stream", "idle"),
      state("select.jp_1_patrol_mode", "unknown", { options: ["on", "off"] }),
      state("select.jp_1_move_to_preset", presetState, { options }),
      state("select.jp1_move_to_preset", "unavailable", { options: [] }),
    ],
    entityId: "camera.jp_1_hd_stream",
  };
}

test("a Tapo camera's presets are the live Move to Preset select's options, not its dead duplicate's", async () => {
  const result = await discoverCameraControls(tapoFixture());
  assert.equal(result.ok, true);
  assert.deepEqual(result.presets, {
    entityId: "select.jp_1_move_to_preset",
    cameraEntityId: "camera.jp_1_hd_stream",
    names: ["Viewpoint 1", "Viewpoint 2"],
    unavailable: false,
    canSave: true,
    canDelete: true,
  });
});

test('a preset select reading "unknown" is normal - nothing has been chosen yet - and still lists its presets', async () => {
  const result = await discoverCameraControls(tapoFixture({ presetState: "unknown" }));
  assert.equal(result.presets.unavailable, false);
  assert.equal(result.presets.names.length, 2);
});

test("a camera whose only preset select is unavailable reports that, with no names", async () => {
  const fixture = tapoFixture();
  fixture.entityRegistry = fixture.entityRegistry.filter((e) => e.entity_id !== "select.jp_1_move_to_preset");
  const result = await discoverCameraControls(fixture);
  assert.equal(result.presets.entityId, "select.jp1_move_to_preset");
  assert.equal(result.presets.unavailable, true);
  assert.deepEqual(result.presets.names, []);
});

test("only a tapo_control camera is offered save and delete", async () => {
  const result = await discoverCameraControls(tapoFixture({ platform: "some_other_integration" }));
  assert.equal(result.presets.canSave, false);
  assert.equal(result.presets.canDelete, false);
  assert.deepEqual(result.presets.names, ["Viewpoint 1", "Viewpoint 2"]);
});

test("the patrol select is not mistaken for presets, and a camera without a preset select has none", async () => {
  const fixture = tapoFixture();
  fixture.entityRegistry = fixture.entityRegistry.filter((e) => !/move_to_preset/.test(e.entity_id));
  const result = await discoverCameraControls(fixture);
  assert.equal(result.presets, null);
});

test("the preset select does not turn up as a settings-panel control", async () => {
  const result = await discoverCameraControls(tapoFixture());
  assert.equal(result.controls.some((c) => /preset/.test(c.entityId)), false);
});

const presets = {
  entityId: "select.jp_1_move_to_preset",
  cameraEntityId: "camera.jp_1_hd_stream",
  names: ["Viewpoint 1", "Viewpoint 2"],
  unavailable: false,
  canSave: true,
  canDelete: true,
};

test("going to a preset chooses that option on the select", () => {
  assert.deepEqual(planPresetCall(presets, "goto", "Viewpoint 2"), {
    ok: true,
    calls: [{ domain: "select", service: "select_option", data: { entity_id: "select.jp_1_move_to_preset", option: "Viewpoint 2" } }],
  });
});

test("going to or deleting a name the camera does not list is refused", () => {
  for (const action of ["goto", "delete"]) {
    const plan = planPresetCall(presets, action, "Front door");
    assert.equal(plan.ok, false, action);
  }
});

test("saving calls tapo_control.save_preset on the CAMERA entity, with the cleaned name", () => {
  assert.deepEqual(planPresetCall(presets, "save", "  Safe close-up "), {
    ok: true,
    name: "Safe close-up",
    calls: [{ domain: "tapo_control", service: "save_preset", data: { entity_id: "camera.jp_1_hd_stream", name: "Safe close-up" } }],
  });
});

test("deleting calls tapo_control.delete_preset on the camera entity, by name", () => {
  assert.deepEqual(planPresetCall(presets, "delete", "Viewpoint 1"), {
    ok: true,
    calls: [{ domain: "tapo_control", service: "delete_preset", data: { entity_id: "camera.jp_1_hd_stream", preset: "Viewpoint 1" } }],
  });
});

test("a new name that is empty, too long, has odd characters or already exists is refused", () => {
  for (const name of ["", "   ", "x".repeat(33), "Door; reboot", "Viewpoint 1", null]) {
    assert.equal(planPresetCall(presets, "save", name).ok, false, JSON.stringify(name));
  }
});

test("save and delete are refused on a camera that cannot do them, but going to a preset still works", () => {
  const readOnly = { ...presets, canSave: false, canDelete: false };
  assert.equal(planPresetCall(readOnly, "save", "New").ok, false);
  assert.equal(planPresetCall(readOnly, "delete", "Viewpoint 1").ok, false);
  assert.equal(planPresetCall(readOnly, "goto", "Viewpoint 1").ok, true);
});

test("nothing is planned for unavailable presets, no presets, or an unknown action", () => {
  assert.equal(planPresetCall({ ...presets, unavailable: true }, "goto", "Viewpoint 1").ok, false);
  assert.equal(planPresetCall(null, "goto", "Viewpoint 1").ok, false);
  assert.equal(planPresetCall(presets, "rename", "Viewpoint 1").ok, false);
});
