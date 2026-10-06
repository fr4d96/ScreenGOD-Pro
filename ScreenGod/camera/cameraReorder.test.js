// A dragged camera tile jumped back to where it was.
//
// The store saved the new order, but getCameraStatus() answers from the
// service's in-memory camera list, which only a reload refreshed - and a
// reorder deliberately skips the reload. The next poll reported the old order
// and the wall moved the tile back. These tests pin the in-memory list to the
// saved order, and keep other rooms' cameras where they were.

const test = require("node:test");
const assert = require("node:assert/strict");

const { CameraService } = require("./cameraService.js");

function fakeService(cameras, storeResult) {
  const service = Object.create(CameraService.prototype);
  service.cameras = cameras;
  service.suppressStoreWatchUntil = 0;
  service.storeFor = () => ({ reorderCameras: () => storeResult });
  return service;
}

const ids = (service) => service.cameras.map((c) => `${c.roomId}/${c.id}`);

test("a reorder reaches the status list without a reload", () => {
  const service = fakeService(
    [
      { id: "a", roomId: "jp" },
      { id: "b", roomId: "jp" },
      { id: "c", roomId: "jp" },
    ],
    { ok: true, order: ["c", "a", "b"] }
  );

  const result = service.reorderCameras({ id: "jp" }, ["c", "a", "b"]);

  assert.equal(result.ok, true);
  assert.deepEqual(ids(service), ["jp/c", "jp/a", "jp/b"]);
});

test("other rooms' cameras keep their place, even with the same ids", () => {
  const service = fakeService(
    [
      { id: "a", roomId: "gh" },
      { id: "a", roomId: "jp" },
      { id: "x", roomId: "pow" },
      { id: "b", roomId: "jp" },
      { id: "b", roomId: "gh" },
    ],
    { ok: true, order: ["b", "a"] }
  );

  service.reorderCameras({ id: "jp" }, ["b", "a"]);

  assert.deepEqual(ids(service), ["gh/a", "jp/b", "pow/x", "jp/a", "gh/b"]);
});

test("a refused reorder leaves the status list alone", () => {
  const cameras = [
    { id: "a", roomId: "jp" },
    { id: "b", roomId: "jp" },
  ];
  const service = fakeService(cameras, { ok: false, errors: ["nope"] });

  const result = service.reorderCameras({ id: "jp" }, ["b", "a"]);

  assert.equal(result.ok, false);
  assert.equal(service.cameras, cameras);
});
