// The camera channels that would otherwise reach the network, answered from
// the fake camera service instead.
//
// ipc/cameraHandlers.js resolves PTZ, image controls, presets, stream URLs and
// connection tests by dialling the camera itself (Foscam CGI, RTSP) or Home
// Assistant. In demo mode server/localServer.js lays THESE handlers over those
// channels (see buildInvokeHandlers), so none of that code is reachable from a
// page. Anything else camera-related (the list, status, reorder, recording)
// keeps using the real handler, which only talks to the fake service.

const SIMULATED_PRESETS = ["Door", "Table", "Shelf"];

function findCamera(getCameraService, room, id) {
  const service = getCameraService ? getCameraService() : null;
  if (!service || !room) return null;
  const wanted = typeof id === "string" ? id.trim().toLowerCase() : "";
  return service.getCameras(room).find((camera) => camera.id === wanted) || null;
}

function buildDemoCameraChannels({ getCameraService }) {
  const known = (room, id) => {
    const camera = findCamera(getCameraService, room, id);
    if (!camera) return { error: "That camera no longer exists." };
    if (!camera.enabled) return { error: "That camera is disabled." };
    return { camera };
  };

  // Pan, tilt, zoom and image controls all succeed and change nothing: the
  // picture is simulated.
  const accept = async (room, id) => {
    const found = known(room, id);
    return found.error ? { ok: false, error: found.error } : { ok: true };
  };

  return {
    "get-camera-stream-info": async (room, id) => {
      const camera = findCamera(getCameraService, room, id);
      if (!camera) return null;
      return {
        id: camera.id,
        name: camera.name,
        enabled: !!camera.enabled,
        subPathName: "simulated",
        mainPathName: null,
        webrtcPort: null,
        streamAuth: null,
        subWhepUrl: null,
        mainWhepUrl: null,
        // Drawn by the page itself; see SimulatedCameraReader in
        // control_section/cameraStream.js.
        streamKind: "simulated",
        simulated: true,
        source: "mediamtx",
      };
    },
    "list-ha-cameras": async () => ({ ok: true, cameras: [] }),
    "camera-webrtc-offer": async () => ({ ok: false, error: "Home Assistant cameras are not available in the demo." }),
    "camera-webrtc-close": async () => ({ ok: true }),
    "test-camera": async () => ({ ok: true, code: "success", message: "Success (simulated camera)" }),
    "camera-ptz": accept,
    "camera-control": accept,
    "camera-control-state": async (room, id) => {
      const found = known(room, id);
      if (found.error) return { ok: false, error: found.error };
      return {
        ok: true,
        supported: { presets: true },
        values: {},
        presets: SIMULATED_PRESETS.slice(),
        cruiseMaps: [],
        cruiseFallback: false,
        errors: {},
      };
    },
    "camera-settings-list": async () => ({ ok: true, deviceName: "Simulated camera", controls: [] }),
    "camera-setting-set": accept,
    "camera-presets-list": async (room, id) => {
      const found = known(room, id);
      if (found.error) return { ok: false, error: found.error, names: [] };
      return { ok: true, supported: true, names: SIMULATED_PRESETS.slice(), canSave: false, canDelete: false };
    },
    "camera-preset": accept,
  };
}

module.exports = { buildDemoCameraChannels, SIMULATED_PRESETS };
