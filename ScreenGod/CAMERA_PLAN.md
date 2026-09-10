# ScreenGod Camera Integration Plan
## Foscam + MediaMTX + Electron

## Goal

Integrate Foscam IP cameras directly into the ScreenGod Electron Game Master console.

The first production target is:

Foscam Camera  
→ RTSP  
→ MediaMTX  
→ WebRTC/WHEP  
→ ScreenGod Electron `<video>` elements

ScreenGod must manage MediaMTX automatically. The operator should not need to manually launch MediaMTX or open a separate camera application.

Camera video must **not** be proxied through ScreenGod's existing `localServer.js`, WebSocket server, or `displayHub.js`.

ScreenGod's existing IPC/WebSocket architecture should only be used for:

- camera configuration
- camera status
- start/stop/reload commands
- settings UI
- diagnostics

MediaMTX must carry the actual audio/video media.

---

# Development Rules for Claude Code

Work on **one camera phase at a time**.

At the end of every phase:

1. Start ScreenGod and verify that existing functionality still works.
2. Test the new camera functionality introduced by that phase.
3. Do not begin the next phase until the current acceptance criteria pass.
4. Update the Progress Log in this file.
5. Commit the phase separately.
6. Summarize:
   - files added
   - files changed
   - tests performed
   - problems found
   - remaining limitations

Do not perform unrelated refactoring.

Do not rewrite the existing Phase 1 HTTP/WebSocket infrastructure.

Do not expose MediaMTX to the LAN yet.

Use `127.0.0.1`, not `0.0.0.0`, for the first camera implementation.

Do not put Foscam usernames or passwords in Git.

Do not log complete RTSP URLs containing credentials.

Do not introduce FFmpeg transcoding unless testing proves it is required.

Keep the existing:

`app.disableHardwareAcceleration();`

until the camera performance phase. Do not remove it just to make camera playback faster without testing the reason it was originally added.

---

# Target Architecture

```text
Foscam Cameras
      |
      | RTSP
      |
      v
+--------------------+
|     MediaMTX       |
|                    |
| RTSP input         |
| WebRTC/WHEP output |
| Control API        |
+--------------------+
      |
      | WHEP
      | 127.0.0.1:8889
      |
      v
+-------------------------+
| ScreenGod Electron UI   |
|                         |
| Camera Grid             |
| Camera Expanded View    |
+-------------------------+

Electron Main Process
        |
        +-- cameraService.js
        |
        +-- starts MediaMTX
        +-- stops MediaMTX
        +-- writes config
        +-- monitors process
        +-- queries :9997 API
```

The existing ScreenGod architecture remains:

```text
ScreenGod IPC / WebSocket
        |
        +-- clues
        +-- timer
        +-- media controls
        +-- Home Assistant
        +-- camera configuration/status only
```

Camera streams themselves never enter this path.

---

# Foscam Assumptions

Support the standard Foscam RTSP format:

```text
rtsp://USERNAME:PASSWORD@CAMERA_IP:PORT/videoSub
rtsp://USERNAME:PASSWORD@CAMERA_IP:PORT/videoMain
```

Typical ports:

```text
88
554
```

Do not hardcode either port.

Every camera must have a configurable RTSP port.

Initial strategy:

```text
videoSub  -> Camera grid
videoMain -> Expanded camera view
```

`videoSub` should normally be used for continuous monitoring because several simultaneous high-resolution streams can consume significant CPU and network bandwidth.

`videoMain` should be optional and preferably opened only when the Game Master enlarges a camera.

If a Foscam model has different stream paths, allow the paths to be overridden in configuration.

Do not assume every Foscam model is identical.

---

# PHASE C0 — Baseline and Foscam RTSP Verification

## Objective

Verify the camera outside ScreenGod before writing integration code.

This separates camera/network problems from ScreenGod problems.

## Tasks

Document the test Foscam camera:

```text
Camera name:
Model:
IP address:
RTSP port:
Username:
Substream path:
Main stream path:
Video codec:
Resolution:
Frame rate:
```

Test manually using VLC:

```text
rtsp://USERNAME:PASSWORD@IP:PORT/videoSub
```

Then test:

```text
rtsp://USERNAME:PASSWORD@IP:PORT/videoMain
```

Confirm:

- videoSub works
- videoMain works
- authentication works
- correct RTSP port is known
- approximate stream resolution is known
- codec is known

Prefer H.264 for the first implementation.

If the camera is configured for H.265 and Electron playback fails later, first investigate whether Foscam can provide an H.264 stream before introducing transcoding.

## Security

Do not add the tested RTSP URL to:

- README.md
- Git
- PLAN.md
- console logs
- screenshots

Use placeholders in documentation.

## Acceptance Criteria

Phase C0 passes when the Foscam `videoSub` stream is successfully viewable outside ScreenGod.

## Commit

No code commit required unless documentation is updated.

---

# PHASE C1 — Add MediaMTX Runtime to ScreenGod

## Objective

ScreenGod automatically starts and stops MediaMTX.

No cameras are displayed yet.

## New Structure

Create:

```text
ScreenGod/
  camera/
    cameraService.js
    mediamtxProcess.js
    mediamtxConfig.js

  vendor/
    mediamtx/
      win-x64/
        mediamtx.exe
        VERSION
        LICENSE
```

Exact organization can vary slightly if there is a good reason, but camera runtime code must remain isolated from `main.js`.

## MediaMTX Version

Pin one MediaMTX version.

Do not download `latest` dynamically when ScreenGod starts.

Record the version in:

```text
vendor/mediamtx/win-x64/VERSION
```

ScreenGod must be able to operate without internet access.

## Binary Resolution

Development:

```text
__dirname/vendor/mediamtx/win-x64/mediamtx.exe
```

Packaged application:

```text
process.resourcesPath/mediamtx/mediamtx.exe
```

Create one helper that resolves this correctly.

Do not scatter packaged/dev path checks throughout the code.

## MediaMTX Configuration Location

Generated MediaMTX configuration must NOT be written into the application directory.

Use:

```text
app.getPath("userData")
```

Example:

```text
<userData>/mediamtx/mediamtx.yml
```

Create directories automatically if missing.

## Initial MediaMTX Configuration

Enable only what is required.

At minimum:

```text
Control API
WebRTC/WHEP
RTSP camera pulling
```

Bind management/WebRTC endpoints to loopback for this phase.

Expected endpoints:

```text
127.0.0.1:9997   MediaMTX Control API
127.0.0.1:8889   WebRTC/WHEP
127.0.0.1:8189   WebRTC ICE UDP
```

When constructing the actual YAML, use the configuration options belonging to the pinned MediaMTX version.

Do not blindly copy configuration from an unrelated version.

## Process Management

`mediamtxProcess.js` should own:

```text
start()
stop()
restart()
isRunning()
getPid()
```

Use Node `child_process.spawn()`.

Requirements:

- hide console window on Windows
- capture stdout/stderr
- identify expected vs unexpected exits
- prevent duplicate MediaMTX processes
- do not restart MediaMTX while ScreenGod is shutting down
- terminate MediaMTX during ScreenGod `before-quit`

Unexpected process exit should be logged.

Automatic restart can be added, but use capped/exponential restart behavior to avoid an infinite crash loop.

## main.js

Keep changes small.

Conceptually:

```javascript
cameraService = new CameraService(...);

app.whenReady().then(async () => {
    ...
    await cameraService.start();
    ...
});
```

On shutdown:

```javascript
app.on("before-quit", async () => {
    await cameraService.stop();
    ...
});
```

Do not place MediaMTX process implementation directly inside `main.js`.

## Health Check

Query:

```text
http://127.0.0.1:9997/v3/paths/list
```

A successful response proves MediaMTX started and the API is reachable.

## Acceptance Criteria

ScreenGod starts.

MediaMTX starts automatically.

Control API responds.

ScreenGod exits.

MediaMTX process disappears.

Restart ScreenGod and verify there is only one MediaMTX process.

Existing ScreenGod clue/timer/media functionality continues working.

## Suggested Commit

```text
feat(camera): add managed MediaMTX runtime
```

---

# PHASE C2 — First Foscam Camera Through MediaMTX

## Objective

Prove the complete transport chain before building the camera UI.

```text
Foscam
  -> RTSP
  -> MediaMTX
  -> WebRTC/WHEP
```

## Temporary Test Camera Configuration

Configure one MediaMTX path:

```text
camera-test-sub
```

Source:

```text
rtsp://USERNAME:PASSWORD@IP:PORT/videoSub
```

Use RTSP-over-TCP initially.

This tends to be more predictable for IP-camera traffic, especially on Wi-Fi networks.

## Required Test

With MediaMTX launched by ScreenGod, verify the stream independently:

```text
http://127.0.0.1:8889/camera-test-sub
```

Then verify WHEP is available:

```text
http://127.0.0.1:8889/camera-test-sub/whep
```

Do not proceed to ScreenGod UI until MediaMTX itself successfully receives the Foscam camera.

## Status

Use the MediaMTX Control API to verify whether the path is active.

Add basic camera service logging:

```text
[Camera] MediaMTX started
[Camera] camera-test-sub online
[Camera] camera-test-sub offline
```

Never print:

```text
rtsp://username:password@...
```

If URLs must appear in diagnostics, redact credentials:

```text
rtsp://***:***@192.168.1.50:88/videoSub
```

## Acceptance Criteria

Foscam `videoSub` is being pulled by MediaMTX.

MediaMTX browser test displays the camera.

WHEP endpoint exists.

Camera credentials do not appear in ScreenGod logs.

## Suggested Commit

```text
feat(camera): connect first Foscam stream through MediaMTX
```

---

# PHASE C3 — Persistent Camera Configuration

## Objective

Remove hardcoded camera information and introduce proper camera configuration.

## New Module

Create:

```text
camera/cameraConfigStore.js
```

Recommended configuration model:

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "cameras": [
    {
      "id": "entrance",
      "name": "Entrance",
      "enabled": true,
      "host": "192.168.1.50",
      "rtspPort": 88,
      "username": "camera-user",
      "encryptedPassword": "...",
      "subStreamPath": "videoSub",
      "mainStreamPath": "videoMain",
      "transport": "tcp",
      "roomId": null
    }
  ]
}
```

Do not store the complete RTSP URL.

Build it when generating MediaMTX configuration.

## ID Rules

Camera ID must be:

- unique
- stable
- URL safe
- lowercase
- usable as a MediaMTX path

Example:

```text
entrance
puzzle-room
exit-door
```

Changing the display name should not change the ID automatically.

## Password Storage

Use Electron `safeStorage` for camera passwords.

Only encrypted data should be persisted.

Use:

```text
safeStorage.isEncryptionAvailable()
safeStorage.encryptString()
safeStorage.decryptString()
```

Do not expose decrypted passwords to renderer JavaScript.

Decryption should happen only in the Electron main process when generating MediaMTX configuration.

## Generated MediaMTX Paths

For each enabled camera generate:

```text
cam-<id>-sub
cam-<id>-main
```

Example:

```text
cam-entrance-sub
cam-entrance-main
```

Substream:

```text
source = Foscam videoSub
```

Main stream:

```text
source = Foscam videoMain
```

Recommended behavior:

```text
sub stream:
    sourceOnDemand = false

main stream:
    sourceOnDemand = true
```

Reason:

The Game Master monitoring grid benefits from always-ready substreams.

The high-resolution main stream should only consume camera/network resources when somebody opens the larger view.

## Hot Reload

When camera configuration changes:

1. validate configuration
2. generate new MediaMTX YAML
3. write to temporary file
4. atomically replace active configuration
5. allow MediaMTX to hot reload

Do not restart MediaMTX unnecessarily for normal camera add/edit/delete operations.

If hot reload fails, report the failure to ScreenGod.

## Configuration Validation

Reject:

- duplicate camera IDs
- missing host
- invalid ports
- empty names
- invalid stream paths
- malformed IP/hostname
- unsupported transport value

Password may remain unchanged when editing an existing camera.

## Acceptance Criteria

Add two cameras to configuration.

Generated MediaMTX config contains both.

Passwords are not stored plaintext in ScreenGod's camera JSON.

Editing a camera updates MediaMTX.

Disabling a camera removes/disables its paths.

No application restart is required.

## Suggested Commit

```text
feat(camera): add persistent secure Foscam configuration
```

---

# PHASE C4 — Camera API for Electron and Browser Transport

## Objective

Expose camera functionality to the renderer without exposing credentials.

## New IPC Module

Create:

```text
ipc/cameraHandlers.js
```

Follow the architecture of:

```text
ipc/clueHandlers.js
ipc/mediaHandlers.js
ipc/haHandlers.js
```

Do not introduce a different IPC pattern.

## Renderer API

Add `cameraAPI` in `preload.js`.

Suggested API:

```javascript
window.cameraAPI.getCameras()
window.cameraAPI.getCameraStatus()
window.cameraAPI.saveCamera(camera)
window.cameraAPI.deleteCamera(id)
window.cameraAPI.testCamera(camera)
window.cameraAPI.getStreamInfo(id)
window.cameraAPI.restartService()
```

Do NOT provide:

```javascript
getCameraPassword()
getRtspUrlWithCredentials()
```

`getStreamInfo(id)` should return safe information such as:

```json
{
  "id": "entrance",
  "subWhepUrl": "http://127.0.0.1:8889/cam-entrance-sub/whep",
  "mainWhepUrl": "http://127.0.0.1:8889/cam-entrance-main/whep"
}
```

## Camera Status Model

Recommended:

```json
{
  "service": "online",
  "cameras": [
    {
      "id": "entrance",
      "state": "online",
      "lastError": null
    },
    {
      "id": "puzzle-room",
      "state": "offline",
      "lastError": "RTSP source unavailable"
    }
  ]
}
```

Renderer-facing states:

```text
disabled
connecting
online
offline
error
```

## Existing Web Transport Compatibility

ScreenGod has already introduced `webShim.js` and `server/localServer.js`.

Add camera invoke operations to the same abstraction where appropriate so the camera configuration architecture is not Electron-IPC-only.

However:

Camera video still goes DIRECTLY:

```text
Browser/Electron
     ->
MediaMTX WHEP
```

Never:

```text
Browser
  ->
localServer WebSocket
  ->
MediaMTX
```

## Security

When ScreenGod eventually exposes the web UI to LAN/Tailscale, camera administration and MediaMTX exposure will require additional authentication work.

That is explicitly out of scope for this phase.

MediaMTX remains localhost-only.

## Acceptance Criteria

Renderer can list cameras.

Renderer can retrieve safe WHEP URLs.

Renderer can display online/offline status.

No renderer API exposes Foscam credentials.

Existing `webShim.js` remains functional.

## Suggested Commit

```text
feat(camera): expose camera management API
```

---

# PHASE C5 — ScreenGod Camera Grid UI

## Objective

Integrate cameras into the existing Game Master console.

Do not redesign the entire ScreenGod UI.

The current left monitor area is approximately:

```text
550 x 310
```

Reuse that area.

## UI Design

Add two view selectors above the existing virtual screen:

```text
[ Display ] [ Cameras ]
```

Default:

```text
Display
```

Display view continues showing the existing:

```html
<video id="screen-video">
```

Camera view replaces only the content of the monitor area.

Conceptual HTML:

```text
virtual-screen-section
    |
    +-- monitor-tabs
    |
    +-- display-monitor-view
    |      |
    |      +-- existing screen-video
    |
    +-- camera-monitor-view
           |
           +-- camera-grid
```

Do not disturb the Music / Sound / Video controls below it.

## New Files

Create:

```text
control_section/cameras.js
styles/cameras.css
vendor/mediamtx/reader.js
```

Use the MediaMTX `reader.js` locally.

Do not use a CDN.

ScreenGod must remain fully functional offline.

## Camera Playback

Use proper `<video>` elements and WHEP.

Do not make iframe playback the final implementation.

Each camera tile should create a `MediaMTXWebRTCReader`.

Conceptually:

```javascript
new MediaMTXWebRTCReader({
    url: camera.subWhepUrl,

    onTrack: (event) => {
        video.srcObject = event.streams[0];
    },

    onError: (error) => {
        setCameraState("offline");
    }
});
```

Every reader must be closed when:

- camera tile is destroyed
- user leaves Cameras view, if the chosen design disconnects inactive views
- application closes
- camera configuration changes

Do not leak WebRTC readers.

## Camera Tile

Each tile shows:

```text
+-----------------------+
|                       |
|      LIVE VIDEO       |
|                       |
| Entrance        ● LIVE|
+-----------------------+
```

States:

```text
● Live
○ Connecting
● Offline
! Error
```

Avoid large overlays that obscure video.

## Audio

All grid cameras must begin muted.

Only one camera may be audible at a time.

Selecting audio for camera B must automatically mute camera A.

If the stream has no audio track, audio controls may be disabled.

Do not implement the Foscam standalone `/audio` RTSP path yet.

## Expanded View

Clicking a tile opens the expanded camera view.

Prefer:

```text
cam-<id>-main
```

for expanded view.

If no main stream is configured, reuse the substream.

Expanded view controls:

```text
Back
Camera name
Mute / Unmute
Connection state
```

A full OS-level fullscreen feature is optional for this phase.

## Reconnection

Implement a small wrapper around MediaMTX reader creation.

Suggested reconnect schedule:

```text
1 second
2 seconds
5 seconds
10 seconds
10 seconds...
```

When a camera reconnects:

```text
Offline
   ->
Connecting
   ->
Live
```

Closing a tile must cancel pending reconnect timers.

## Acceptance Criteria

Display/Cameras selector works.

Existing virtual screen still works.

One Foscam camera displays inside ScreenGod.

Multiple configured cameras display simultaneously.

Camera tiles correctly show offline cameras.

Clicking a camera opens expanded view.

Returning to grid does not leak readers.

All cameras start muted.

Only one camera can have audio enabled.

## Suggested Commit

```text
feat(camera): add Game Master camera grid
```

---

# PHASE C6 — Camera Settings UI

## Objective

Game Masters should not edit JSON or YAML.

## UI

Add a Camera Settings action to the appropriate ScreenGod menu.

Possible screen:

```text
Cameras

Name          Address          Status
---------------------------------------------
Entrance      192.168.1.50     Live
Puzzle Room   192.168.1.51     Live
Exit          192.168.1.52     Offline

[ Add Camera ]
```

Edit form:

```text
Camera Name
Camera IP / Hostname
RTSP Port
Username
Password

Substream Path    videoSub
Main Stream Path  videoMain

Transport         TCP

Enabled           Yes

[Test Connection]

[Cancel] [Save]
```

## Test Connection

`Test Connection` should run in Electron main process.

It must not reveal credentials to renderer.

Testing should prove that the configured RTSP source can be consumed.

Return:

```text
Success
```

or safe errors such as:

```text
Authentication failed
Connection refused
Connection timed out
Stream unavailable
MediaMTX unavailable
```

Do not return the full RTSP URL.

## Password Editing

Existing saved password should display conceptually as:

```text
••••••••
```

Leaving the password field unchanged retains the old password.

Never send the decrypted current password into the renderer.

## Save Flow

On save:

```text
validate
   ->
encrypt credentials
   ->
save camera config
   ->
regenerate MediaMTX config
   ->
MediaMTX hot reload
   ->
refresh status
```

## Acceptance Criteria

Camera can be added without editing files.

Camera can be edited.

Camera can be disabled.

Camera can be deleted.

Password remains protected.

Test Connection provides useful feedback.

Changes become active without restarting ScreenGod.

## Suggested Commit

```text
feat(camera): add camera configuration UI
```

---

# PHASE C7 — Reliability and Multi-Camera Performance

## Objective

Ensure camera monitoring is reliable enough for an escape-room Game Master console.

## Test Matrix

Test:

```text
1 camera
2 cameras
4 cameras
```

If the venue will use more than 4, also test the actual expected maximum.

Run each test for at least 30 minutes.

Observe:

```text
ScreenGod responsiveness
Electron CPU
MediaMTX CPU
RAM
camera latency
reconnections
Foscam stability
renderer errors
MediaMTX errors
```

## Foscam Grid Recommendation

Prefer substreams approximately in this range where the camera supports configuration:

```text
640x360 / 640x480 / similar
5-15 FPS
H.264
reasonable bitrate
```

Do not force these values in ScreenGod.

They are camera-side recommendations.

## RTSP Transport

Default Foscam camera source transport:

```text
TCP
```

If testing shows UDP performs better in the deployment environment, make transport configurable rather than changing it globally.

## Hardware Acceleration Investigation

The project currently has:

```javascript
app.disableHardwareAcceleration();
```

because hardware acceleration previously caused blank/white-window problems on remote or virtualized displays.

Do NOT simply remove this.

Run comparison tests:

### Test A

Current behavior:

```javascript
app.disableHardwareAcceleration();
```

Measure multi-camera CPU.

### Test B

Temporarily enable hardware acceleration on a separate test branch.

Verify:

- normal venue PC
- second display
- camera video
- virtual screen
- previous blank-window issue

Only change the production behavior if testing proves the old issue no longer occurs on supported deployment hardware.

If hardware acceleration improves camera performance but reintroduces rendering failures, keep it disabled and reduce camera substream resolution/frame rate instead.

## Codec Problems

If Foscam streams do not play correctly through WebRTC:

First:

1. identify codec
2. try H.264 camera configuration
3. check browser/Electron support
4. check MediaMTX logs

Only then investigate FFmpeg transcoding.

Transcoding every camera should be considered a fallback because it substantially increases CPU requirements and deployment complexity.

## Failure Recovery

Verify:

### Camera power loss

```text
Live
 ->
Offline
 ->
camera restored
 ->
Connecting
 ->
Live
```

No ScreenGod restart.

### Network interruption

Same behavior.

### MediaMTX crash

ScreenGod:

```text
detects process exit
marks camera service offline
restarts MediaMTX
restores streams
```

Use bounded restart/backoff logic.

### Invalid camera credentials

Only affected camera fails.

Other cameras remain operational.

## Acceptance Criteria

Four simultaneous Foscam substreams run reliably on target venue hardware.

ScreenGod remains responsive.

Camera recovery requires no application restart.

One broken camera does not affect others.

No runaway CPU, reconnect timers, WebRTC readers, or child processes are observed.

## Suggested Commit

```text
fix(camera): harden camera streaming and recovery
```

---

# PHASE C8 — Packaging and Offline Deployment

## Objective

Portable ScreenGod package contains everything required to operate cameras.

## electron-builder

Use `extraResources`.

Do not bundle `mediamtx.exe` inside `app.asar`.

Conceptually:

```json
{
  "build": {
    "extraResources": [
      {
        "from": "vendor/mediamtx/win-x64/mediamtx.exe",
        "to": "mediamtx/mediamtx.exe"
      },
      {
        "from": "vendor/mediamtx/win-x64/LICENSE",
        "to": "mediamtx/LICENSE"
      }
    ]
  }
}
```

Adapt to the actual pinned MediaMTX package layout.

## Offline Test

Build:

```text
Screen Human-vX.X.X-portable.exe
```

Move it to a clean/offline Windows VM.

Disconnect internet.

Verify:

```text
ScreenGod starts
MediaMTX starts
Foscam camera connects over LAN
Camera grid works
Expanded view works
ScreenGod exits cleanly
MediaMTX exits
```

There must be no:

```text
npm install
MediaMTX download
CDN request
browser download
external web dependency
```

at runtime.

## Windows Firewall

Initial MediaMTX services are localhost-only.

There should be no requirement to expose port 8889 or 9997 to the LAN for the local Electron camera feature.

Document any Windows firewall behavior discovered during testing.

## Acceptance Criteria

Portable build works on clean target machine.

Internet connection is not required.

MediaMTX binary is correctly located through `process.resourcesPath`.

No separate installation of MediaMTX is required.

## Suggested Commit

```text
build(camera): package MediaMTX with ScreenGod
```

---

# PHASE C9 — Prepare for Existing Multi-Room Roadmap

Do not implement full room support as part of the camera project.

ScreenGod already has a planned room abstraction in the main `PLAN.md`.

Camera code should simply avoid blocking that future work.

## Requirements

Camera configuration already includes:

```json
"roomId": null
```

Do not build logic around a permanent assumption that every camera belongs globally to the entire application.

When the main Room abstraction is eventually implemented, camera data can move toward:

```text
data/
  rooms/
    room-1/
      cameras.json

    room-2/
      cameras.json
```

or a shared camera registry with room mappings.

Do not perform that migration during the initial camera implementation.

## Future Architecture

Eventually:

```text
Room A
  Camera 1
  Camera 2
  Clues
  Timer
  Home Assistant links

Room B
  Camera 3
  Camera 4
  Clues
  Timer
  Home Assistant links
```

MediaMTX can remain one shared process.

Camera path names can remain globally unique.

---

# Expected Final File Structure

```text
ScreenGod/
│
├── camera/
│   ├── cameraService.js
│   ├── cameraConfigStore.js
│   ├── mediamtxConfig.js
│   └── mediamtxProcess.js
│
├── ipc/
│   ├── cameraHandlers.js
│   ├── clueHandlers.js
│   ├── haHandlers.js
│   └── mediaHandlers.js
│
├── control_section/
│   ├── cameras.js
│   ├── media.js
│   ├── timer.js
│   └── virtualscreen.js
│
├── styles/
│   ├── cameras.css
│   └── ...
│
├── vendor/
│   └── mediamtx/
│       ├── reader.js
│       └── win-x64/
│           ├── mediamtx.exe
│           ├── VERSION
│           └── LICENSE
│
├── main.js
├── preload.js
├── webShim.js
├── index.html
├── package.json
├── PLAN.md
└── CAMERA_PLAN.md
```

Exact names may change slightly if Claude finds a strong architectural reason, but responsibilities should remain separated.

---

# Definition of Done

Camera integration is considered production-ready when:

```text
✓ ScreenGod automatically starts MediaMTX

✓ ScreenGod automatically stops MediaMTX

✓ Foscam RTSP credentials are protected

✓ Foscam videoSub streams display in a camera grid

✓ videoMain can be used for expanded viewing

✓ Multiple Foscam cameras work simultaneously

✓ Offline cameras are clearly identified

✓ Cameras automatically reconnect

✓ MediaMTX crashes are recoverable

✓ One failing camera does not affect other cameras

✓ Existing clues/timer/media/HA functionality still works

✓ Camera streams never pass through ScreenGod WebSocket

✓ MediaMTX Control API is not exposed externally

✓ MediaMTX WebRTC is initially localhost-only

✓ Portable ScreenGod contains MediaMTX

✓ No runtime internet dependency exists

✓ Clean offline Windows deployment works
```

---

# Claude Code: First Instruction

Start with **Phase C0 and Phase C1 only**.

Before changing any files:

1. Read:
   - `main.js`
   - `preload.js`
   - `package.json`
   - `server/localServer.js`
   - `server/displayHub.js`
   - `webShim.js`
   - existing `PLAN.md`

2. Confirm how ScreenGod currently starts and shuts down services.

3. Do not modify camera UI yet.

4. Implement only:
   - MediaMTX binary organization
   - MediaMTX configuration generation
   - process start
   - process stop
   - health check
   - packaged/dev binary path resolution

5. Launch ScreenGod and verify existing features still render.

6. Report results and stop before Phase C2.

Do not continue automatically into later camera phases.

---

# Progress Log

Add entries below this line.

Each entry should contain:

```text
Date:
Phase:
Completed:
Files added:
Files changed:
Tests performed:
Issues:
Next:
Commit:
```

---

## 2026-08-28 — Phase C0 — COMPLETE

```text
Date:        2026-08-28
Phase:       C0 — Baseline and Foscam RTSP Verification
Completed:   Yes
```

**Verified test camera**

```text
Camera name:       Foscam_camera
Model:             MPS4010
IP address:        192.168.178.44
HTTP port:         88
HTTPS port:        443
RTSP port:         88
Substream path:    /videoSub
Main stream path:  /videoMain
Username:          <redacted — not stored in Git>
Password:          <redacted — not stored in Git>
```

**Verified RTSP URL format** (placeholders only)

```text
rtsp://USERNAME:PASSWORD@192.168.178.44:88/videoSub
rtsp://USERNAME:PASSWORD@192.168.178.44:88/videoMain
```

**Environment**

```text
Development machine: MacBook (Apple Silicon), 192.168.178.168/24
Production target:   Windows x64
```

**Tests performed**

- Camera reachable from the development MacBook over LAN.
- `/videoSub` played successfully in VLC.
- `/videoMain` played successfully in VLC.
- RTSP authentication confirmed working.
- RTSP port confirmed as `88` (not 554 on this model).

**Issues:** None.

**Security:** Real credentials were not written to this file, `PLAN.md`, `README.md`,
console logs, or Git. Only placeholders appear above.

**Next:** Phase C1 — add managed MediaMTX runtime (`darwin-arm64` for development,
`win-x64` for packaged production).

**Files added:** `CAMERA_PLAN.md` (this plan, imported into the repo).
**Files changed:** None.
**Commit:** `docs(camera): record Phase C0 Foscam RTSP verification`

---

## 2026-08-28 — Phase C1 — COMPLETE

```text
Date:        2026-08-28
Phase:       C1 — Add MediaMTX Runtime to ScreenGod
Completed:   Yes
```

**MediaMTX version pinned:** `v1.20.1` (recorded in `vendor/mediamtx/<target>/VERSION`).

Downloaded from the official releases, SHA-256 verified against the release
`checksums.sha256`:

```text
https://github.com/bluenviron/mediamtx/releases/download/v1.20.1/mediamtx_v1.20.1_darwin_arm64.tar.gz
https://github.com/bluenviron/mediamtx/releases/download/v1.20.1/mediamtx_v1.20.1_windows_amd64.zip
```

Two targets are vendored: `darwin-arm64` (this development machine) and
`win-x64` (production). The YAML that ScreenGod generates was written against
the reference `mediamtx.yml` shipped inside the v1.20.1 archive, not against
another version's docs.

**Files added**

```text
camera/mediamtxBinary.js    the ONE binary-path helper (dev vs packaged)
camera/mediamtxConfig.js    YAML generation, userData paths, URL redaction
camera/mediamtxProcess.js   spawn/stop/restart/isRunning/getPid, backoff, pid file
camera/cameraService.js     orchestration + Control API health check
vendor/mediamtx/darwin-arm64/{mediamtx, VERSION, LICENSE}
vendor/mediamtx/win-x64/{mediamtx.exe, VERSION, LICENSE}
```

**Files changed**

```text
main.js          construct CameraService, start it, stop it on quit
package.json     extraResources for the Windows binary; exclude vendor from asar
.gitattributes   mark the vendored executables as binary
CAMERA_PLAN.md   this entry
```

**Design notes**

- Binary resolution lives only in `mediamtxBinary.js`.
  Dev: `<ScreenGod>/vendor/mediamtx/<darwin-arm64|win-x64>/<binary>`.
  Packaged: `process.resourcesPath/mediamtx/<binary>` (flat, because
  electron-builder only copies the one platform being built).
- Config is generated into `<userData>/mediamtx/mediamtx.yml`, written
  atomically (temp + rename), never into the app directory.
- Enabled: Control API `127.0.0.1:9997`, WebRTC/WHEP `127.0.0.1:8889`,
  ICE UDP `127.0.0.1:8189`, RTSP `127.0.0.1:8554` (TCP only).
  Disabled: HLS, RTMP, SRT, MoQ, playback, metrics, pprof.
  `webrtcIPsFromInterfaces: false` + `webrtcAdditionalHosts: ["127.0.0.1"]`,
  so ICE candidates never advertise this machine's LAN addresses.
  `paths: {}` — zero cameras in C1.
- Duplicate prevention has two layers: `start()` is idempotent (and serialises
  concurrent calls) within a run, and a PID file under userData lets the next
  run detect and reap a MediaMTX orphaned by an unclean exit. The recorded PID
  is verified with `ps`/`tasklist` before anything is killed, so a reused PID
  can't cause an unrelated process to be terminated.
- Unexpected exits are distinguished from expected ones and restarted with a
  capped backoff (1s, 2s, 5s, 10s, 30s, then give up). Restarts are blocked
  once shutdown has begun.
- A missing/unsupported binary logs loudly and leaves the rest of ScreenGod
  fully functional — `cameraService.start()` never throws.
- `redactStreamUrl()` exists now so Phase C2 has no excuse to log a credentialed
  RTSP URL. No real URL was logged during this phase.

**Tests performed** (all on macOS 15 / Apple Silicon, Electron 34)

- Dev binary resolution → `vendor/mediamtx/darwin-arm64/mediamtx`, v1.20.1. Pass.
- Packaged `win32-x64` resolution → verified against a simulated
  `extraResources` layout on disk; resolves to
  `<resourcesPath>/mediamtx/mediamtx.exe`. Not executed on real Windows.
- Unsupported platform (`linux-x64`) and missing binary → both report a clear
  reason and `start()` still resolves. Pass.
- Generated YAML accepted by MediaMTX v1.20.1; `lsof` confirms listeners on
  `127.0.0.1` only (8554 TCP, 8889 TCP, 9997 TCP, 8189 UDP) and nothing on
  `0.0.0.0`. Pass.
- App start → MediaMTX spawns, one process. Pass.
- Health check → `curl http://127.0.0.1:9997/v3/paths/list` returns HTTP 200
  and `{"itemCount":0,"pageCount":0,"items":[]}`. Pass.
- Normal quit (Apple Event quit) → MediaMTX stopped, exit classified as
  expected, `pgrep -fl mediamtx` empty. Pass.
- Start → quit → start again → exactly one MediaMTX. Pass.
- `cameraService.start()` called twice, and three times concurrently → same
  PID every time, one process. Pass.
- Simulated MediaMTX crash (`kill -9` from outside) → logged as unexpected,
  restarted after 1000ms (attempt 1/5), Control API healthy again, one process.
  Pass.
- `kill -9` of Electron → MediaMTX IS orphaned (expected: nothing can run in a
  SIGKILLed process). Next app start detected the orphan by PID file, killed
  it, and started exactly one new instance. Pass.
- Regression: control panel and guest display served by `localServer` both
  render; sending a clue and adjusting/starting the timer from the control page
  updated the display page live via `displayHub`. Timer, clue send/clear,
  Remove Hint, Music/Sound/Video tabs and volume all present and functional.

**Issues found and fixed**

- Making the quit actually wait for teardown (needed so MediaMTX cannot be
  orphaned) exposed that `localServer.stop()` never settles while a browser tab
  holds an open HTTP/WS connection — `http.Server#close` waits for every
  connection to end. Before C1 the async `before-quit` listener was simply not
  awaited, so this was invisible. Each shutdown step now has a deadline
  (camera 10s, HA 5s, local server 5s) and the quit always proceeds. MediaMTX
  is stopped first, so it is never the step that gets cut short.
  `haClient.disconnect()` was also observed not to settle within 5s while the
  client was mid-reconnect; the same guard covers it. Neither underlying module
  was changed — out of scope for C1.

**Known limitations / not verified**

- Windows was not exercised at all: no packaged build, no `taskkill` path, no
  `windowsHide` behaviour, no firewall observation. `win-x64` is vendored and
  the resolution logic is verified by simulation only.
- Home Assistant could not be exercised (no HA instance reachable from this
  machine; the app logs the expected `ENOTFOUND homeassistant.local` and keeps
  retrying).
- A physical second display was not available, so `secondWindow` was verified
  through the served guest-display page rather than on real hardware.
- The virtual-screen capture feature cannot run in a browser tab
  (`getDisplayMedia` is blocked there); that is a pre-existing Phase 1 web
  transport limitation, unrelated to cameras.
- A SIGKILLed Electron still leaves MediaMTX running until the next ScreenGod
  start reaps it. This is inherent, not fixable from inside the killed process.
- The RTSP *server* listener is left enabled (loopback, TCP only) rather than
  disabled, so Phase C2's RTSP source pulling cannot be blocked by it. Whether
  `rtsp: false` would still permit source pulling was not tested; flip
  `RTSP_SERVER_ENABLED` in `mediamtxConfig.js` if the extra listener is unwanted.
- Repo size: the two vendored binaries add ~105 MB (darwin-arm64 ~51 MB,
  win-x64 ~53 MB) committed as normal Git objects. Git LFS was deliberately NOT
  set up. Worth a decision before this history grows further — e.g. dropping the
  darwin binary from Git and fetching it locally for development.

**Next:** Phase C2 — first Foscam camera through MediaMTX. NOT started.

**Commit:** `feat(camera): add managed MediaMTX runtime`
---

## 2026-08-28 — Phase C2 — COMPLETE

```text
Date:        2026-08-28
Phase:       C2 — First Foscam Camera Through MediaMTX
Completed:   Yes
```

**Objective met:** the full transport chain `Foscam -> RTSP -> MediaMTX -> WebRTC/WHEP`
is proven end to end, with real moving video, before any camera UI exists.

**Files added**

```text
camera/testCameraSource.js   TEMPORARY single-camera source, read from .env
```

**Files changed**

```text
camera/cameraService.js      configures camera paths; polls the Control API and
                             logs online/offline transitions
camera/mediamtxConfig.js     added redactCredentialsInText(); comments updated
                             now that `paths` is no longer always empty
camera/mediamtxProcess.js    MediaMTX's own stdout/stderr is redacted before it
                             reaches ScreenGod's log
.env.example                 documented the temporary FOSCAM_TEST_* variables
CAMERA_PLAN.md               this entry
```

**Credential handling**

- Credentials live only in `ScreenGod/.env`, which is gitignored. They reach the
  process through the existing `require("dotenv").config()` at the top of
  `main.js` — the same mechanism as `HA_HOST` / `HA_TOKEN`. No new loader.
- `testCameraSource.js` is the only place that assembles the credentialed RTSP
  URL. It hands it to `mediamtxConfig.writeConfig()` and, in the same return
  value, a pre-redacted copy (`redactedSource`) for everything that logs.
  `cameraService` never reads the credentialed form back out.
- Username and password are percent-encoded into the userinfo component, so
  Foscam passwords containing `@ : / ? #` still produce a URL MediaMTX parses.
- MediaMTX quotes source URLs back in some of its own error messages, so every
  line of its stdout/stderr now passes through `redactCredentialsInText()`
  before being printed. This closed a real leak path that C1 did not have.
- The generated `<userData>/mediamtx/mediamtx.yml` does contain the real URL.
  That is unavoidable — MediaMTX requires it — and that file lives outside the
  repository. It is never copied into the repo or logged.
- A missing or blank `.env` is a normal state: `readTestCamera()` reports
  `configured: false`, ScreenGod logs one clear line
  (`[Camera] No camera paths configured: ...`) and starts normally with no
  camera path. Nothing throws.

**MediaMTX path configuration**

```text
paths:
  camera-test-sub:
    source: "rtsp://***:***@192.168.178.44:88/videoSub"
    rtspTransport: "tcp"
    sourceOnDemand: false
```

Option names were confirmed against the running v1.20.1 binary rather than
guessed: `GET /v3/config/pathdefaults/get` lists `rtspTransport`, and the binary
carries the string
`parameter 'sourceProtocol' is deprecated and has been replaced with 'rtspTransport'`.
`sourceProtocol` was therefore NOT used. `sourceOnDemand: false` keeps the
substream continuously pulled, matching what C3 wants for grid substreams.

Only `videoSub` is configured. `videoMain` was deliberately left out — C2's
acceptance criteria do not require it, and adding a second always-on 1080p pull
is not free.

**Status logging**

`cameraService` polls `http://127.0.0.1:9997/v3/paths/list` every 3s and logs only
transitions, in the shape the plan asks for:

```text
[Camera] MediaMTX started (pid NNNNN).
[Camera] camera-test-sub online
[Camera] camera-test-sub offline
```

A path counts as online when the Control API reports `ready: true` **and** a
non-null `source`. If the Control API itself is briefly unreachable the cached
states are left untouched — an unreachable API is not evidence that a camera
went away, and a genuinely dead MediaMTX is already detected by
`mediamtxProcess`'s exit handling. The poll timer is `unref()`d and is cancelled
on `stop()`, `restart()` and the process exit hooks.

There is a 15s grace window after the monitor starts. MediaMTX begins dialling
the camera at the same instant polling begins, and an RTSP handshake is not
instant, so without it the very first poll reports "offline" for a camera that
is merely still connecting and every startup logs "offline" then "online". The
window only suppresses the *first* offline announcement for a path that has
never been online; a camera that is genuinely unreachable is still reported
offline once it expires (verified below).

**Tests performed**

- MediaMTX ingests the camera. `GET /v3/paths/list` reports
  `ready: true`, `online: true`, `source: {type: "rtspSource"}`,
  `tracks: ["H264","G711"]`, `bytesReceived` climbing (2,049,580 on first check).
  Pass.
- Generated config verified through the API: `GET /v3/config/paths/get/camera-test-sub`
  returns `rtspTransport: "tcp"`, `sourceOnDemand: false`. Pass.
- Browser playback at `http://127.0.0.1:8889/camera-test-sub` — real moving
  picture, not a black rectangle. `<video>` reached `readyState 4`, 1280x720,
  `currentTime` advancing; two canvas samples 1.5s apart differ, and the frame
  is not blank (luma mean ~85, range 2-255). Pass.
- WHEP endpoint. `OPTIONS /camera-test-sub/whep` -> `204` with
  `Accept-Post: application/sdp` (a non-existent path returns `500` instead, so
  the 204 is path-specific). A bare `GET` returns `405` by design. A real
  `POST` with a generated SDP offer returned `201 Created` plus a `Location`
  resource URL, and the resulting peer connection decoded frames. Pass.
- Codec. Negotiated `video/H264` `profile-level-id=42e01f` (constrained
  baseline, level 3.1), 1280x720, ~11 fps, `framesDecoded` advancing; audio
  `PCMU/8000` (Foscam G.711 mu-law). **No H.265** — no transcoding needed, and
  none was added. MediaMTX does remux to change H264 packetization-mode from 0
  to 1, which it does natively and cheaply.
- Offline/online transitions. The running path was pointed at an unreachable
  source via the Control API; `[Camera] camera-test-sub offline` appeared within
  one poll. Restarting ScreenGod regenerated the config from `.env` and
  `[Camera] camera-test-sub online` appeared again. Both directions proven.
  (The API patch is in-memory only — the on-disk YAML was confirmed untouched.)
- Camera unreachable from the very first poll (started with the host/port
  overridden to `127.0.0.1:1`): exactly one `camera-test-sub offline` after the
  grace window, and the redacted source logged the overridden address. The grace
  window delays a genuine offline, it does not suppress it. Pass.
- Clean startup logs a single `camera-test-sub online` with no spurious
  preceding `offline`. Pass.
- Blank credentials (username/password overridden to whitespace): ScreenGod
  started normally, logged
  `[Camera] No camera paths configured: ... FOSCAM_TEST_USERNAME, FOSCAM_TEST_PASSWORD`,
  MediaMTX came up with `itemCount: 0`, nothing threw. Pass.
- Credential leakage. Scanned the full `/tmp/screengod.log` and every repo file
  (excluding `.env`, `node_modules`, `vendor`, `data`) for the literal username,
  the literal password, and `rtsp://<userinfo>@`. Log: 0 username, 0 password,
  0 credentialed URLs, 1 correctly redacted `rtsp://***:***@` line. Repo: 0
  password anywhere; every `rtsp://...@` literal in the repo is a documentation
  placeholder (`USERNAME:PASSWORD`, `user:pass`, `username:password`) or the
  template expression in `testCameraSource.js`. The username string does appear
  twice in the repo, both times as a coincidental substring of ordinary English
  words in prose that predates this phase — not a credential.
- Regression. Control panel (`/index.html`) and guest display
  (`/secondWindow.html`) both render over `localServer`. Sending a custom clue
  and changing the timer on the control page propagated live to the display page
  (`60:00` -> `62:00`, clue text appeared) via `displayHub`. Pass.
- Shutdown. Graceful quit (Apple Event): MediaMTX received SIGTERM, exit
  classified as expected, `[Camera] MediaMTX stopped.`, `pgrep -fl mediamtx`
  empty. `pkill` of Electron: the SIGTERM exit hook's `killSync()` fired, again
  leaving no orphan. Pass.

**Issues**

- None blocking. MediaMTX's own error output was found to be capable of echoing
  a credentialed source URL back into ScreenGod's log; that is now redacted at
  the forwarding point rather than relied upon not to happen.

**Known limitations**

- The camera is configured from `.env`, not persisted configuration — by design,
  and explicitly temporary. `testCameraSource.js` is the single seam Phase C3
  replaces with `cameraConfigStore.js`; `cameraService._loadCameras()` is the
  only call site.
- One camera, one stream. No `videoMain`, no multi-camera, no hot reload — all
  Phase C3.
- No UI, no IPC, no preload changes — Phase C4/C5, untouched here.
- The known C1 shutdown behaviour persists: `haClient.disconnect()` and
  `localServer.stop()` both hit their 5s deadlines when a browser tab holds a
  connection open. Expected, documented in the C1 entry, not a new fault.
  MediaMTX is stopped first and is never the step that gets cut short.
- Windows still unexercised (no packaged build, no `taskkill` path).
- Substream is 1280x720 @ ~11fps, which is larger than the 640x360-ish the plan
  recommends for a multi-camera grid. Fine for one camera; worth revisiting
  camera-side at Phase C7 rather than in ScreenGod.

**Next:** Phase C3 — persistent secure camera configuration. NOT started.

**Commit:** `feat(camera): connect first Foscam stream through MediaMTX`

---

## 2026-08-28 — Phase C3 — COMPLETE

```text
Date:        2026-08-28
Phase:       C3 — Persistent Camera Configuration
Completed:   Yes
```

**Objective met:** the `.env`-based single test camera is gone. Cameras now live in a
persistent, validated, multi-camera store with OS-encrypted passwords, and adding,
editing, disabling or deleting a camera takes effect with **no ScreenGod restart and no
MediaMTX restart**.

**Files added**

```text
camera/cameraConfigStore.js   the persistent store: records, validation, ID rules,
                              safeStorage encryption, MediaMTX path generation,
                              one-time migration from the Phase C2 .env camera
```

**Files changed**

```text
camera/cameraService.js       loads cameras from the store instead of testCameraSource;
                              hot reload with Control-API verification; per-camera
                              status; watches the store file for external changes;
                              main-process saveCamera/deleteCamera/setCameraEnabled
camera/mediamtxConfig.js      added CONTROL_API_CONFIG_PATHS_LIST (/v3/config/paths/list)
main.js                       passes Electron `safeStorage` into CameraService
.env.example                  FOSCAM_TEST_* block removed and replaced with a pointer to
                              the store, plus a note about the one-time migration
CAMERA_PLAN.md                this entry
```

**Files deleted**

```text
camera/testCameraSource.js    the temporary Phase C2 seam, as planned
```

**Configuration store**

```text
<userData>/camera/cameras.json      (mode 0600, atomic temp+rename)

macOS:   ~/Library/Application Support/<app>/camera/cameras.json
Windows: %APPDATA%\<app>\camera\cameras.json
```

Never in the repository and never in `ScreenGod/data/`. Schema exactly as the plan
specifies — `schemaVersion`, top-level `enabled`, and per camera `id`, `name`, `enabled`,
`host`, `rtspPort`, `username`, `encryptedPassword`, `subStreamPath`, `mainStreamPath`,
`transport`, `roomId`. `roomId` is carried through and never acted on (Phase C9: don't
block the future room abstraction, don't build it either).

**The assembled RTSP URL is never stored.** It is built only inside
`buildMediaMtxPaths()`, on its way into the generated YAML. Verified: the store file
contains no `rtsp://` at all.

**Password storage**

- `safeStorage.encryptString()` on save; only base64 ciphertext is persisted.
- `safeStorage.decryptString()` is called in exactly ONE place —
  `CameraConfigStore.buildMediaMtxPaths()`, in the Electron main process, at YAML
  generation time.
- There is deliberately no `getCameraPassword()`, no `getRtspUrl()`, and no other
  accessor that could return plaintext. Phase C4 will expose an IPC API over this
  store and must have nothing dangerous to expose. `listCameras()` strips even the
  ciphertext and replaces it with a `hasPassword` boolean.
- **Encryption unavailable** (`isEncryptionAvailable() === false`): saving a password is
  refused with a clear error, one loud log line is emitted, and nothing is written.
  There is no plaintext fallback. The app keeps running.
- **Decryption failure** is per-camera: that camera generates no MediaMTX paths, is
  reported in state `error` with an actionable message, and every other camera is
  configured exactly as normal. Nothing throws.
- Worth recording for deployment: `safeStorage` is bound to the machine AND the user
  account (Keychain on macOS, DPAPI on Windows). A `cameras.json` copied to another
  computer will **not** decrypt — the password must be re-entered there. This matters
  for the Phase C8 portable Windows build: camera passwords cannot be shipped with it.

**ID rules**

Derived from the display name once, at creation time, then never changed:
lowercase, `[a-z0-9-]`, accents folded, reserved MediaMTX names rejected, collisions
resolved with `-2`, `-3`. Renaming a camera does not change its ID (verified live).

**Generated MediaMTX paths**

```text
cam-<id>-sub    source = subStreamPath   sourceOnDemand: false   rtspTransport: <transport>
cam-<id>-main   source = mainStreamPath  sourceOnDemand: true    rtspTransport: <transport>
```

`rtspTransport` is kept (v1.20.1 name; `sourceProtocol` is deprecated — verified in C2,
not regressed here). A disabled camera generates no paths at all. A camera with no main
stream path configured gets no `-main` path.

**Hot reload**

`reloadCameras()` → validate → regenerate YAML → write temp file → atomic rename → wait
for MediaMTX. MediaMTX is NOT restarted for add/edit/delete. The result is **verified,
not assumed**: ScreenGod polls `GET /v3/config/paths/list` and compares both the path
names and the **redacted** source of each path against what it just wrote, and reports a
failure if they do not converge within 8s. Comparing redacted sources means an edit that
changes only a source (a different stream path, host or port) is still proven to have
landed. MediaMTX's own `INF reloading configuration (file changed)` line was observed for
every change.

The camera store file is also watched (the directory is watched, since the store is
replaced by rename). An edit made anywhere — the future Phase C6 settings UI, or an
operator editing the JSON — reaches MediaMTX without restarting ScreenGod. Our own saves
suppress the watcher briefly so a save does not reload twice.

**Validation**

Rejected and unit-tested: duplicate IDs, missing/empty name, missing host, malformed IP
(`192.168.1.999`), malformed hostname, ports outside 1–65535, invalid stream paths,
unsupported transport, missing username, blank password on create. Editing may leave the
password unchanged via the sentinel `KEEP_EXISTING_PASSWORD`
(`"__SCREENGOD_KEEP_EXISTING_PASSWORD__"`) — a plain string so it survives an IPC/JSON
round trip, which is what Phase C6's "leave the field untouched" form needs.

**Migration from `.env`**

First run with no store present seeds one camera from `FOSCAM_TEST_*`, encrypting the
password. Observed:

```text
[Camera] Migrated the .env test camera into <userData>/camera/cameras.json as
         "Entrance" (id "entrance"). Its password is now encrypted with the
         operating-system keystore; the FOSCAM_TEST_* lines in .env can be removed.
```

Migration only runs when the store file does not exist, so it cannot resurrect a camera
the operator deleted. Confirmed on the second launch:
`No camera configuration migrated from .env: camera configuration already exists.`

**Tests performed** (macOS 15 / Apple Silicon, Electron 34, MediaMTX v1.20.1, one real
Foscam at `192.168.178.44:88`)

- 52 store unit tests (ID rules, every validation rejection, encrypt/decrypt round trip,
  edit-keeps-ID, edit-keeps-password, disabled-generates-no-paths, decryption failure,
  encryption unavailable, migration idempotence, corrupt-JSON recovery). All pass.
- 10 hot-reload-verification unit tests against a stub Control API: a reload MediaMTX
  never applied, and a source change it ignored, are both **detected and reported**, with
  no credentials in the failure message. Not assumed — explicitly exercised.
- Migration end to end. Real camera online as `cam-entrance-sub`. Pass.
- Playback at `http://127.0.0.1:8889/cam-entrance-sub`: `readyState 4`, 1280x720,
  `currentTime` advancing, 239 pixels changed between samples 1.5s apart, luma 0–255,
  mean 85 — real moving video, not a black rectangle. Pass.
- **Two cameras.** A second, deliberately unreachable camera (`192.168.178.99`, id
  `store-room`) was added — the user has only one physical camera, so this doubles as the
  broken-camera-isolation test. Generated config contained all four paths.
  `cam-entrance-sub` stayed online with `bytesReceived` climbing; `cam-store-room-sub`
  went offline after the grace window with a clear per-camera reason
  (`[RTSP source] dial tcp 192.168.178.99:88: connect: host is down`). Pass.
- **Broken-camera isolation, credential form.** `store-room`'s ciphertext was replaced
  with an undecryptable value (simulating a store copied from another machine).
  ScreenGod logged
  `Camera "Store Room" (store-room) is unavailable: The stored password could not be
  decrypted on this computer...`, generated no paths for it, and left Entrance completely
  untouched and still streaming. No crash. Pass.
- **No plaintext passwords.** The stored JSON was inspected without printing any value:
  `encryptedPassword` is 19 bytes of Chromium `v10` safeStorage ciphertext (42% printable
  ASCII), the file contains no `rtsp://` and no other password field, and the literal
  password from `.env` occurs 0 times in it. Pass.
- **Editing updates MediaMTX with no restart.** `subStreamPath` was changed
  `videoSub` → `videoMain`; `GET /v3/config/paths/list` showed the new source and the
  runtime path re-established with a fresh byte counter. A display-name change was also
  applied and correctly left the ID and both path names alone. Across nine consecutive
  configuration changes (add, corrupt, restore, rename, source change, revert, disable,
  re-enable, delete) **the MediaMTX PID stayed 76637 throughout** — hot reload, never a
  restart. Pass.
- **Disabling.** Disabling `store-room` removed both its paths from the Control API
  (config list 4 → 2, runtime list 4 → 2) with the PID unchanged; re-enabling restored
  them. Pass.
- **Main stream on demand.** Before any reader: `cam-entrance-main` present in config,
  `ready: false`, `bytesReceived: 0`, and MediaMTX had never logged a source start for it
  (0 occurrences). On opening a WHEP reader:
  `[path cam-entrance-main] [RTSP source] started on demand`, then
  `stream is available and online`, 2304x1536 video decoding. On closing the reader:
  `[RTSP source] stopped: not needed by anyone`. Full cycle proven. Pass.
- **Credential leak check.** `/tmp/screengod.log`: 0 occurrences of the literal username,
  0 of the literal password, 0 credentialed `scheme://...@` URLs, 34 correctly redacted
  `***:***@` URLs. Repo (57 tracked/untracked files, excluding `.env`, `node_modules`,
  `vendor`, `data`): 0 occurrences of the password; every `rtsp://...@` literal is a
  documentation placeholder or the template expression in the source. The username string
  appears twice, both times as a coincidental substring of ordinary English prose
  ("administration", "admin surface") that predates this phase — not a credential. The
  generated `<userData>/mediamtx/mediamtx.yml` does contain the real URL, which is
  unavoidable and outside the repository. `git status` confirmed `.env` is not staged.
  Pass.
- **Regression.** Control panel (`/index.html`) and guest display (`/secondWindow.html`)
  both render over `localServer`. Sending a custom clue and adjusting the timer on the
  control page propagated live to the display page (`60:00` → `62:00`, clue text
  appeared) via `displayHub`. Pass.
- **Clean run after deleting `testCameraSource.js`.** Restarted from the store alone with
  no `.env` camera involvement; `cam-entrance-sub online`, no missing-module errors. Pass.
- **Shutdown.** Graceful quit (Apple Event): MediaMTX stopped first, SIGTERM, exit
  classified as expected, `pgrep -fl mediamtx` empty, Electron gone. An earlier `pkill`
  also left no orphan. Pass.

**Issues**

- None blocking. Nothing had to be worked around.

**Known limitations**

- A display-name change produces no difference in the generated YAML, because the name is
  not a MediaMTX concept. It is verified through the store and through the ID/path names
  staying stable, not through the Control API. That is by design, not a gap.
- Only one physical camera exists, so the "two cameras" criterion was met with one real
  camera plus one deliberately unreachable one. Two *simultaneously streaming* Foscams
  have not been exercised; that belongs to Phase C7's performance matrix anyway.
- No UI, no IPC handlers, no `preload.js` changes — Phase C4/C5/C6, untouched here. The
  main-process methods `saveCamera()`, `deleteCamera()` and `setCameraEnabled()` exist and
  are what C4 should wrap; because there is no UI yet, the live tests drove the store file
  directly (atomic temp+rename, exactly as the store itself writes it) and let the store
  watcher carry the change through.
- `safeStorage` was only exercised on macOS/Keychain. Windows DPAPI is untested, as is
  the `isEncryptionAvailable() === false` path on real hardware (that branch was covered
  by unit test with an injected stub, not by a machine with no keystore).
- The Phase C1/C2 shutdown behaviour is unchanged: `haClient.disconnect()` and
  `localServer.stop()` can hit their 5s deadlines when a browser tab holds a connection
  open. MediaMTX is stopped first and is never the step that gets cut short.
- Windows still unexercised overall (no packaged build, no `taskkill` path).
- The user's `.env` was deliberately left untouched. The `FOSCAM_TEST_*` lines there are
  now inert — the store exists, so they are never read again — and can be deleted whenever
  the operator is satisfied with the migration.

**Next:** Phase C4 — camera API for Electron and browser transport. NOT started.

**Commit:** `feat(camera): add persistent secure Foscam configuration`

---

## 2026-08-28 — Phase C4 — COMPLETE

```text
Date:        2026-08-28
Phase:       C4 — Camera API for Electron and Browser Transport
Completed:   Yes
```

**Objective met:** the renderer can list cameras, read safe WHEP URLs, show per-camera
online/offline status, add/edit/delete cameras, test a connection and restart the camera
service — over **both** transports (Electron IPC and the Phase 1 HTTP/WS server) — and no
API on either transport can return a password, the stored ciphertext, or a credentialed
RTSP URL.

**Files added**

```text
ipc/cameraHandlers.js         the renderer-facing camera API: seven operations, the
                              credential-safe status model, the safeMessage() redaction
                              gate, and a self-contained RTSP DESCRIBE test client
```

**Files changed**

```text
preload.js                    exposes window.cameraAPI over contextBridge
webShim.js                    the same window.cameraAPI over the WS transport
server/localServer.js         seven camera invoke channels, delegating to the SAME
                              cameraHandlers functions the IPC path uses
main.js                       registers cameraHandlers; passes getCameraService into
                              startLocalServer
CAMERA_PLAN.md                this entry
```

Nothing under `camera/` was changed. C4 wraps the Phase C3 store and service exactly as
that phase intended; no camera module needed a new accessor to make this API possible.

**The API**

```text
window.cameraAPI.getCameras()            get-cameras
window.cameraAPI.getCameraStatus()       get-camera-status
window.cameraAPI.saveCamera(camera)      save-camera
window.cameraAPI.deleteCamera(id)        delete-camera
window.cameraAPI.testCamera(camera)      test-camera
window.cameraAPI.getStreamInfo(id)       get-camera-stream-info
window.cameraAPI.restartService()        restart-camera-service
```

Channel names are flat kebab-case like `get-clues` / `load-ha-links`, all
`ipcMain.handle` (every operation is request/response). `register(ipcMain, {
getCameraService })` takes a getter, for the same reason `haHandlers` takes
`getHaClient`. The bodies are exported plain functions taking the service as a
parameter, so `server/localServer.js` calls the same logic instead of duplicating it —
the arrangement `clueHandlers.getContainers` / `haHandlers.getHaEntities` already use.

There is deliberately **no** `getCameraPassword()`, no `getRtspUrlWithCredentials()`, and
nothing else under any name that could return one. `saveCamera()` and `testCamera()` accept
a plaintext password going *in* (that is what the Phase C6 form needs) and the
`KEEP_EXISTING_PASSWORD` sentinel — `"__SCREENGOD_KEEP_EXISTING_PASSWORD__"` — leaves the
stored password untouched. Verified: the stored ciphertext is byte-identical before and
after a sentinel edit.

**Status model**

```json
{"service": "online",
 "serviceError": null,
 "cameras": [{"id": "entrance", "name": "Entrance", "enabled": true,
              "state": "online", "lastError": null},
             {"id": "store-room", "name": "Store Room", "enabled": true,
              "state": "offline", "lastError": "RTSP source unavailable"}]}
```

`state` is exactly one of `disabled | connecting | online | offline | error`, and is
CameraService's existing `_cameraState()` — the same path monitor, the same 15s startup
grace window, no parallel state machine. Anything unrecognised degrades to `connecting`,
and a camera cannot be reported `online`/`offline` while MediaMTX itself is
`stopped`/`degraded`/`unavailable`: it becomes `error` carrying the service's reason,
because "connecting" forever would be a lie.

`lastError` is credential-free by construction. Every string leaving the module passes
through `safeMessage()`, which applies `redactStreamUrl()`, then
`redactCredentialsInText()`, then a deliberately greedy third sweep for any surviving
`://<anything>@`, and caps the length. A MediaMTX error quoting a source URL therefore
cannot carry credentials to a renderer even if a future MediaMTX phrases it differently.
MediaMTX exposes no per-path reason through the Control API, so a plain offline substream
reports the generic `RTSP source unavailable` — the specific cause stays in the log, which
is where the redaction already lives.

**getStreamInfo**

```json
{"id": "entrance", "name": "Entrance", "enabled": true,
 "subPathName": "cam-entrance-sub", "mainPathName": "cam-entrance-main",
 "subWhepUrl": "http://127.0.0.1:8889/cam-entrance-sub/whep",
 "mainWhepUrl": "http://127.0.0.1:8889/cam-entrance-main/whep"}
```

Built from the camera ID and `WEBRTC_BASE`, so it answers correctly even when MediaMTX is
not running. `null` for an unknown ID; `mainWhepUrl` is `null` for a camera with no main
stream.

**testCamera**

Runs entirely in the main process and speaks RTSP to the camera **directly** — a single
`DESCRIBE`, with digest (or basic) authentication if challenged, no `SETUP` and no `PLAY`.
That choice does two things at once: MediaMTX is never involved, so testing cannot disturb
a substream someone is watching, and the test works for a camera that has not been saved
yet, which is what Phase C6's "Test Connection" button needs.

Fixed, safe result strings — the URL, the username and the password are never part of a
result, and a socket error's own message is never echoed:

```text
Success | Authentication failed | Connection refused | Connection timed out |
Camera unreachable | Host not found | The camera closed the connection |
Stream unavailable | The camera did not answer as an RTSP device |
Camera settings are invalid | Enter the camera password before testing |
Camera service unavailable | Connection failed
```

For an existing camera tested with the sentinel (or with no password field at all), the
stored password is reached through `CameraConfigStore.buildMediaMtxPaths()` — the store's
**one** decryption point — rather than by adding a second one. A disabled camera generates
no paths, so `enabled` is flipped in memory only, for the duration of that synchronous
call, and restored in a `finally`; nothing is written to disk.

`MediaMTX unavailable` is listed in the plan as a possible result but is **not** produced:
the test bypasses MediaMTX entirely, which is precisely what makes it non-disruptive.

**Web transport**

The same seven channels are registered in `buildInvokeHandlers()` and call the same
`cameraHandlers` functions, so browser clients get identical replies. `webShim.js` builds
the identical `window.cameraAPI` on top of the existing WS invoke envelope, so a renderer
script cannot tell which transport it is on.

Camera **video** is deliberately absent from that path and must stay absent: WHEP goes
browser/Electron -> MediaMTX (127.0.0.1:8889) directly, never through `localServer`, the
WebSocket or `displayHub`. Only configuration, status and commands travel there.

**Tests performed** (macOS 15 / Apple Silicon, Electron 34, MediaMTX v1.20.1, one real
Foscam at `192.168.178.44:88`). Electron IPC was exercised in the real renderer over the
DevTools protocol (`--remote-debugging-port`), so every call went through the actual
`preload.js` contextBridge; the web transport was exercised in a browser tab on
`http://localhost:4173/index.html` through `webShim.js`.

- **getCameras** (both transports): one camera, `hasPassword: true`, and **no**
  `encryptedPassword`, no password field and no URL of any kind. Pass.
- **getStreamInfo("entrance")** (both transports): the two WHEP URLs exactly as specified
  above; `null` for an unknown ID. Pass.
- **getCameraStatus** (both transports): `service: "online"` with `entrance` `online` from
  the live service; after a second, unreachable camera was added it reported
  `offline / "RTSP source unavailable"` beside it. Only the five allowed states occurred.
  Pass.
- **saveCamera round trip.** A second camera (`192.168.178.99`, id `store-room`) was
  created from the renderer, appeared in `getCameras()`, and MediaMTX hot-reloaded to four
  paths with the PID unchanged. A sentinel edit renamed it and left the stored ciphertext
  byte-identical (SHA-256 of the base64 compared before and after). Blank password rejected
  with the "leave the field untouched" message; `192.168.1.999` rejected as an invalid
  host. Deleted afterwards; store and MediaMTX both back to `entrance` alone. A third
  camera was created and deleted over the **web** transport, and an isolated create/delete
  cycle over IPC verified `hotReloaded: true` in both directions. Pass.
- **testCamera.** Real camera with the stored password (sentinel, and with the password
  field omitted entirely): `Success` (RTSP 200). Wrong password against the real camera:
  `Authentication failed` (401). Unreachable saved camera: `Connection timed out`. Same
  host as an **unsaved** camera with a typed password: `Camera unreachable`. Loopback port
  with no listener: `Connection refused`. Real camera with a nonexistent stream path:
  `Stream unavailable` (404). No password for an unsaved camera:
  `Enter the camera password before testing`. Malformed host: the validation message. Pass.
- **testCamera does not disturb the live stream.** `cam-entrance-sub` stayed `ready: true`
  with `bytesReceived` climbing across the tests (12,473,162 -> 12,481,694), and the store
  was unchanged by any test. Pass.
- **restartService.** MediaMTX pid 89716 -> 90639, exactly one process, Control API back,
  `cam-entrance-sub` online again with a fresh byte counter, status `online` afterwards.
  Pass.
- **Credential-exposure audit.** From the real renderer: enumerated `window.cameraAPI`
  (`for..in` and `getOwnPropertyNames` — seven functions, nothing inherited, nothing
  hidden), called all of them across 14 probes including undefined/empty arguments and a
  deliberate echo attempt (`saveCamera({id:'entrance', password: <sentinel>})`), serialised
  every result and scanned the blob. Result: **0** occurrences of the real password, **0**
  of the store ciphertext, **0** `rtsp://` strings, **0** `scheme://userinfo@` URLs, and no
  `password`/`encryptedPassword` key anywhere. Statically: `decryptString` still has
  exactly **one** call site in the whole repository (`cameraConfigStore._decrypt`); the
  only credential-bearing values in `ipc/cameraHandlers.js` live in
  `prepareTestTarget`/`passwordFromStore`/`rtspDescribe`, none of which is exported, and
  `testCamera()` returns only a fixed string from the table above. `preload.js` and
  `webShim.js` contain no password, RTSP or credential handling at all. Pass.
  The camera **username** *is* returned by `getCameras()` — deliberate, unchanged from
  Phase C3's `listCameras()`, and required by the Phase C6 form. Passwords are not.
- **Credential leak check.** `/tmp/screengod.log`: 0 occurrences of the real username, 0 of
  the real password, 0 of the three throwaway test passwords, 0 credentialed
  `scheme://...@` URLs, 55 correctly redacted `***:***@` URLs. Repository (58 tracked and
  untracked files, excluding `.env`, `node_modules`, `vendor`, `data`): 0 password hits;
  all 17 `://...@` literals are documentation placeholders (`rtsp://USERNAME:PASSWORD@`),
  source templates, or npm's `git+ssh://git@`. The username string appears three times, all
  coincidental English prose ("administration", "admin surface") — including one in this
  phase's own new comment about camera administration. `git status` confirmed `.env` and
  `cameras.json` are not staged (`cameras.json` lives under `userData` and is not in the
  repository at all). Pass.
- **Regression.** Control panel and guest display both render over `localServer`; a clue
  and a timer change sent from the control page appeared live on the display page
  (`60:00` -> `62:00`, clue text shown) via `displayHub`, so `webShim.js` is unaffected. The
  real camera still streams: `http://127.0.0.1:8889/cam-entrance-sub` gave `readyState 4`,
  1280x720, `currentTime` advancing 4.723 -> 7.245 over 2.5s. The only console error on the
  control page is the pre-existing screen-capture permission denial in a plain browser tab.
  Pass.
- **Shutdown.** Graceful quit (Apple Event): MediaMTX stopped first, SIGTERM, "exited as
  expected", then HA and `localServer`, with **no** step hitting its deadline once the
  browser tabs were closed. `pgrep -fl mediamtx` empty, no Electron left. Pass.

**Issues**

- One transient hot-reload **verification** failure, observed only when three
  configuration changes were issued inside about one second (edit, delete, delete, from a
  single scripted batch): the first delete's verification gave up after its 8s window with
  `MediaMTX still has removed path(s): ...`, and MediaMTX's own
  `reloading configuration (file changed)` arrived immediately afterwards and applied the
  final state. The next verification passed and the configured paths were correct, so the
  change did land — the report was pessimistic, not the reload. This is Phase C3's
  verification timing meeting machine-speed edits, not a C4 defect; isolated create/edit/
  delete operations (what a UI produces) verified `hotReloaded: true` every time.

**Known limitations**

- **The web transport still has no authentication** (Phase 1 / PLAN.md Phase 4). These
  channels add camera *administration* — save, delete, test, restart — to what an
  unauthenticated client of `localServer` can do. Everything stays bound to `127.0.0.1`,
  MediaMTX stays loopback-only, and this phase does not widen any binding, but the risk
  grows with the surface: authentication must land **before** `localServer` is exposed to
  LAN or Tailscale, and that is explicitly out of scope here. Flagged in
  `server/localServer.js` beside the channels themselves.
- A page served to another machine could hold `window.cameraAPI` but could not play any
  video, because MediaMTX is loopback-only. Camera video for remote clients is a separate
  problem and is untouched.
- `testCamera()` tests the **substream** path only. A camera whose main stream is
  misconfigured still tests as `Success`.
- `testCamera()` needs a password: for a saved camera it uses the stored one, but if that
  password cannot be decrypted (a store copied from another machine) it reports the store's
  own actionable message rather than dialling.
- No UI, no `<video>` element, no settings form — Phases C5 and C6, untouched here.
- Only one physical camera exists, so the multi-camera assertions again used one real
  camera plus deliberately unreachable ones.
- Windows still unexercised.

**Next:** Phase C5 — ScreenGod camera grid UI. NOT started.

**Commit:** `feat(camera): expose camera management API`

---

## 2026-08-29 — Phase C5 — COMPLETE

```text
Date:        2026-08-29
Phase:       C5 — ScreenGod Camera Grid UI
Completed:   Yes
```

**Objective met:** the Game Master console's existing left monitor area now carries a
`[ Display ] [ Cameras ]` selector. `Display` still shows the untouched
`<video id="screen-video">`; `Cameras` replaces only that area with a grid of live camera
tiles playing real WHEP video in real `<video>` elements (no iframe), with per-tile state,
a single-audible audio rule, an expanded view that pulls `cam-<id>-main` on demand, and
reconnection with a 1s/2s/5s/10s/10s backoff. Every reader is closed on view switch, tile
destruction, configuration change and page unload — measured, not assumed.

**Files added**

```text
control_section/cameras.js    the camera view controller: CameraStream (one WHEP reader
                              bound to one <video>, with backoff reconnection and
                              watchdogs), the grid, the expanded view, the audio mutex
styles/cameras.css            monitor tab strip, monitor views, grid, tile, expanded view
vendor/mediamtx/reader.js     MediaMTX's own WebRTC/WHEP reader (MediaMTXWebRTCReader),
                              taken from the pinned v1.20.1 binary. Local file, no CDN.
```

**Files changed**

```text
index.html                    monitor-tabs / display-monitor-view / camera-monitor-view
                              inside the EXISTING .virtual-screen-section; the
                              <video id="screen-video"> element itself is byte-identical,
                              only re-parented. Loads cameras.css, reader.js, cameras.js.
server/localServer.js         serves vendor/mediamtx/reader.js as an EXACT whitelisted
                              path (not a new STATIC_ROOT_DIR — that would also expose the
                              MediaMTX binaries)
package.json                  re-includes vendor/mediamtx/reader.js in the electron-builder
                              "files" list, which otherwise excludes all of vendor/mediamtx
CAMERA_PLAN.md                this entry
```

Nothing under `camera/`, `ipc/cameraHandlers.js` or `preload.js` needed a change: the
Phase C4 API had everything this UI required.

**Where reader.js came from**

MediaMTX embeds its reader in the binary and serves it from the WebRTC server. It was
fetched from the running, pinned, vendored binary:

```text
curl -s -o vendor/mediamtx/reader.js http://127.0.0.1:8889/reader.js
```

That MediaMTX process is `vendor/mediamtx/darwin-arm64/mediamtx`, which reports `v1.20.1`
and matches `vendor/mediamtx/darwin-arm64/VERSION`. So the file is not a same-numbered
download from elsewhere — it is the byte stream the pinned binary itself serves. 676 lines,
SHA-256 `a802f229b803c33713d4c69c4cc0d480108a5bf384947aeee4aaf04268bf85c1`, ends with
`window.MediaMTXWebRTCReader = MediaMTXWebRTCReader;`. Unmodified.

**DOM structure**

```text
.virtual-screen-section              (unchanged 550x310, now a flex column)
   +-- .monitor-tabs                 [ Display ] [ Cameras ]
   +-- #display-monitor-view         .monitor-view
   |      +-- .virtual-screen
   |             +-- <video id="screen-video">      unchanged
   +-- #camera-monitor-view          .monitor-view .camera-monitor
          +-- #camera-grid           .camera-grid   -> .camera-tile*
          +-- #camera-expanded       Back / name / source / Mute / state + <video>
```

The tab elements are `.monitor-tab`, deliberately **not** `.tab`: `control_section/media.js`
binds a document-wide handler to every `.tab` for the Music/Sound/Video rows, and reusing
that class would have cross-wired the two tab strips. Verified: clicking Music/Sound/Video
leaves the monitor tabs untouched and vice versa.

Everything below the monitor area is untouched — `.media-section` still measures
550 x 87.5 at the same position. The monitor area loses 29px to the tab strip
(310 -> tabs 24 + gap 5 + view 271), which is the unavoidable cost of the selector the
phase asks for.

One CSS trap worth recording: `.monitor-view.hidden { display: none }` loses to an `#id`
selector. The camera view's flex-column layout is therefore
`.monitor-view.camera-monitor`, declared **before** the `.hidden` rule, so `.hidden` wins.
The first attempt used `#camera-monitor-view` and rendered both views at once.

**Reader lifecycle**

One `MediaMTXWebRTCReader` per `CameraStream`, one `CameraStream` per visible `<video>`.
Readers are created when a tile is built or the expanded view opens, and closed when:

```text
the tile is destroyed (configuration change -> full grid rebuild)
the user leaves the Cameras view          <- this design DISCONNECTS inactive views
the grid is replaced by the expanded view (and the expanded view by the grid)
the page unloads (pagehide)
```

Leaving Cameras for Display tears everything down; nothing streams behind the Display tab.
Opening a tile closes every grid reader first, so exactly one reader exists in the expanded
view. `close()` also clears the reconnect timer, the first-frame deadline and the stall
watchdog, and every reader/timer callback is fenced behind a per-stream generation counter,
so a callback from a superseded attempt cannot touch a destroyed tile.

`reader.js` has its **own** fixed 2s retry loop. It is deliberately not used: the first
`onError` closes the reader outright (which clears MediaMTX's internal restart timer) and
this file re-creates it on its own schedule. One retry mechanism, one live reader.

**Reconnection**

```text
1s -> 2s -> 5s -> 10s -> 10s ...   reset to 1s on the next successful frame
```

Two extra guards, because "connected" and "playing" are not the same thing: a 12s
first-frame deadline (a reader that negotiates but never delivers a frame is failed and
retried) and a stall watchdog (a `live` stream whose `currentTime` stops advancing for two
5s checks is failed and retried). The stall watchdog is what detects a camera that dies
while MediaMTX keeps the WHEP session open.

**Audio**

Every tile's `<video>` is created `muted`, and `hasAudio` comes from
`stream.getAudioTracks().length` so the control is disabled for a video-only stream.
A single module-level `audibleId` is the whole mechanism: `setAudible(id)` walks every tile
**and** the expanded view setting `muted = (thisId !== id)`, so one camera being audible is
a structural property, not something that has to be remembered at each call site. The
Foscam `/audio` RTSP path is not implemented (out of scope, as specified).

**Expanded view**

Prefers `mainWhepUrl`; falls back to `subWhepUrl` when the camera has no main stream, and
says so (`cam-<id>-sub (no main stream)`). Controls: Back, camera name, source path,
Mute/Unmute, connection state. No OS-level fullscreen this phase (optional).

**Tests performed** (macOS 15 / Apple Silicon, Electron 34, MediaMTX v1.20.1, one real
Foscam at `192.168.178.44:88`). Driven in the served browser page
(`http://localhost:4173/index.html`, `webShim.js` transport) and in the real Electron
renderer over the DevTools protocol (`--remote-debugging-port`), so both transports ran the
same code through their own API implementation.

- **Selector.** Default `Display`, existing virtual screen present and unchanged; `Cameras`
  swaps only the monitor area. `.media-section` geometry identical before and after. Pass.
- **The Foscam displays inside ScreenGod.** Beyond a screenshot: `readyState 4`,
  1280x720, `currentTime` advancing (12.055 -> 13.497 -> 15.055 over 3s), and three canvas
  samples of the live element differed from each other with `mean` luma ~84.5 and
  `min 3 / max 254` — a moving picture, not a black rectangle. Pass.
- **Multiple cameras simultaneously.** A second, deliberately unreachable camera
  (`192.168.178.99`, id `test-offline`) was added through `cameraAPI.saveCamera()`. Grid
  went to two columns (268px 268px), `Entrance` stayed `● Live` with `currentTime`
  advancing while `Test Offline` showed `● Offline` / "RTSP source unavailable". One broken
  camera did not disturb the working one. Pass.
- **Expanded view + on-demand main stream.** Before: `cam-entrance-main` `ready: false`,
  `bytesReceived: 0`, 0 readers. Clicking the tile: expanded view `● Live` at **2304x1536**,
  source label `cam-entrance-main`, and the Control API showed `ready: true`,
  **3,282,512 bytes**, 1 reader. After Back: `ready: false`, 0 readers, counter reset to 0.
  Same result in Electron. Pass.
- **Substream fallback.** A camera saved with no main stream expanded to
  `cam-test-offline-sub (no main stream)`, `● Live`, 1280x720. Pass.
- **No reader leaks — measured.** `RTCPeerConnection` was wrapped in the page to count
  constructions and `close()` calls, alongside the view's own live-`CameraStream` count and
  pending-timer count.
  *View switching, two cameras (one permanently offline, so its reconnect timer was always
  armed):* baseline before entering = 0 streams / 0 timers / 0 live PCs (220 created, 220
  closed). **12** Display<->Cameras round trips; after every single one: streams 0,
  timers 0, live PCs 0, grid children 0. End state 364 created / **364** closed / 0 live.
  *Expanded view:* **10** enter/leave cycles. Inside the expanded view every time: exactly
  1 stream, 0 tiles, 1 live PC, `● Live` at 2304 wide. Back to the grid every time: 2
  streams, 2 tiles, 1 live PC (the offline camera holds none between attempts). After
  finally leaving for Display: 0 streams, 0 timers, 0 live PCs, 580 created / **580**
  closed. Pass — created and closed are equal and the live count returns to the 0 baseline.
- **Reconnect and backoff.** With the second camera made live (see the note below), its
  RTSP source was pointed at a nonexistent path. The stall watchdog caught it 12s later and
  the state machine ran `live -> offline -> connecting -> offline -> ...` with the
  scheduled delays reported by the stream itself and confirmed by wall clock:

```text
attempt 1  delay 1000ms   observed 13128 -> 14134 ms   (1.006s)
attempt 2  delay 2000ms   observed 15129 -> 17135 ms   (2.006s)
attempt 3  delay 5000ms   observed 18126 -> 23134 ms   (5.008s)
attempt 4  delay 10000ms  observed 24127 -> 34131 ms   (10.004s)
attempt 5  delay 10000ms  (source restored at 41343ms)
           -> connecting 45138ms -> live 46125ms, attempt counter reset to 0
```

- **Closing a tile cancels pending timers.** The camera was broken again and, at the moment
  it sat `offline` with a 1s reconnect armed, the view was switched to Display. Immediately:
  0 streams, 0 timers. Then watched for 30s across six samples: streams 0, timers 0, and
  **0** new `MediaMTXWebRTCReader` constructions (counted with a wrapped constructor). No
  timer fired against the destroyed tile. Pass.
- **All cameras start muted / only one audible.** Two live cameras, both with a G.711 audio
  track. Initial: both `muted: true`, `audibleId: null`. Enable A: A `muted: false`,
  B `muted: true`. Enable B: **A automatically `muted: true`**, B `muted: false`. Toggle B
  off: both muted, `audibleId: null`. Pass.
- **Configuration change closes readers.** Deleting a camera while the grid was open
  rebuilt the grid from 2 tiles to 1 within one poll, with the removed camera's stream
  closed and the survivor still `● Live`. Pass.
- **Both transports.** Served page (`webShim.js`): live tile, `readyState 4`, 1280x720,
  muted, and `/vendor/mediamtx/reader.js` served `200` while
  `/vendor/mediamtx/darwin-arm64/mediamtx` correctly returned `404`. Electron renderer:
  both tiles `● Live` at 1280x720, two-column grid, expanded view on `cam-entrance-main` at
  2304x1536, and teardown to 0 streams / 0 timers on switching to Display. Pass.
- **Credential leak check.** `/tmp/screengod.log`: 0 occurrences of the camera username, 0
  of the camera password, 0 of the throwaway test password; 6 `scheme://user:pass@` shaped
  strings, **all 6** the redacted `***:***@` form and **0** non-redacted. Repository (66
  tracked + untracked files, `.env` excluded by `.gitignore`): 0 password hits; every
  `://...@` literal is a documentation placeholder or a source template. The username
  appears as a coincidental substring in five files (English prose such as
  "administration", plus the two MediaMTX binaries) — none of them a new C5 file.
  `git status` confirmed `.env` unstaged, and `cameras.json` lives under `userData` and is
  not in the repository at all. Pass.
- **Regression.** `+1` twice on the control window moved the guest display `60:00 -> 62:00`
  and a custom clue appeared on the display live; Remove Hint and Reset cleared both.
  Music/Sound/Video tab switching, the music mute button and the volume slider all still
  behave, and the two tab strips do not interfere in either direction. Pass.
- **Shutdown.** Graceful quit with the browser tabs closed: "Stopping camera service" ->
  `MediaMTX exited as expected (signal SIGTERM)` -> HA disconnect -> local server, with
  **no** step logging its deadline warning. `pgrep -fl mediamtx` and the Electron process
  both empty afterwards. Pass.

**Note on the second camera used for the audio and reconnect tests**

Only one physical camera exists. The unreachable `192.168.178.99` camera proves the offline
tile and the grid layout, but it cannot prove "enabling audio on B mutes A" or a
`offline -> connecting -> live` recovery, both of which need a *second live stream with
audio*. Rather than invent a second real camera or put the Foscam credentials anywhere new,
that test camera was temporarily repointed at MediaMTX's own loopback RTSP listener
(`127.0.0.1:8554`, stream path `cam-entrance-sub`) with a throwaway password. That is the
same physical camera arriving over a second, independently negotiated WHEP session — enough
to exercise the audio mutex and the reconnect path honestly, and it needed no real
credential. It was deleted afterwards; the store and MediaMTX are back to `entrance` alone.

**Issues**

- The first layout attempt scoped the camera view's `display: flex` to
  `#camera-monitor-view`, which outranks `.monitor-view.hidden` and left both monitor views
  stacked in the 550x310 box. Fixed by moving that rule to a class selector ordered before
  `.hidden`. Recorded because the same trap will catch the next `#id` layout rule added
  here.
- MediaMTX answers `POST /<path>/whep` with **404** for a path whose source is not
  connected. That is exactly how an offline camera is detected, but it also means an
  offline tile prints a `404` to the browser console on every reconnect attempt. Expected
  and harmless; there is no quieter WHEP-level signal to use instead.
- A camera whose RTSP source dies while MediaMTX keeps the WHEP session open takes ~12s to
  be marked offline (two 5s stall checks). The stall watchdog is what catches it at all —
  without it the tile would sit on a frozen frame reporting `● Live` indefinitely.

**Known limitations**

- Leaving the Cameras view disconnects every reader, so returning costs a fresh WHEP
  negotiation (about 1-2s to first frame). That is the deliberate trade: no background
  bandwidth, no chance of a leaked reader.
- Grid columns are chosen by camera count (1 / 2x2 / 3x3 / 4-wide) with no manual layout
  control, and tiles use `object-fit: cover`, so a tile whose aspect ratio differs from its
  cell is cropped. The expanded view uses `contain` and crops nothing.
- Only the substream is used in the grid; the main stream is only ever pulled by the
  expanded view. Multi-camera performance and hardware acceleration are Phase C7.
- `window.__screengodCameras` is exposed for introspection (stream count, states, pending
  timers). It is read-only and was what made the leak measurement above possible, but it is
  a debugging surface, not an API.
- No camera settings form — adding, editing and deleting a camera still needs
  `cameraAPI.saveCamera()` from a console. That is Phase C6.
- Only one physical camera exists (see the note above), and Windows is still unexercised.

**Next:** Phase C6 — Camera Settings UI. NOT started.

**Commit:** `feat(camera): add Game Master camera grid`

---

## 2026-08-29 — Phase C5 FOLLOW-UP — COMPLETE (layout only; C6 NOT started)

```text
Date:        2026-08-29
Phase:       C5 follow-up — size the camera grid for full-screen monitoring
Completed:   Yes
```

**Why.** C5 reused the existing 550x310 monitor box, as the plan asked. With the operator's
four real cameras that produced 268x133 tiles: a status indicator, not something you can
watch a room with. The operator's actual goal is to **replace the Foscam desktop
application entirely** — today the venue PC runs Foscam's 2x2 grid on the left half of a
**1920x1080** monitor and ScreenGod on the right half, and they want one window. This
follow-up only changes layout: no change to the reader lifecycle, the audio rule, the
reconnect schedule, the camera store, `camera/`, `ipc/`, `preload.js` or `displayHub.js`.

**Files changed**

```text
styles/cameras.css            new "full-screen monitoring layout" block, gated on
                              body.monitor-cameras; tile video switched cover -> contain
control_section/cameras.js    setView() toggles body.monitor-cameras;
                              applyGridColumns() also publishes --camera-shape
main.js                       packaged main window: right half of the screen -> whole work
                              area, plus minWidth/minHeight 1024x640
CAMERA_PLAN.md                this entry
```

**Files added:** none.

**The design**

One class on `<body>`, added only while `[ Cameras ]` is selected. With `[ Display ]`
selected **nothing** applies and the console keeps its exact previous geometry — measured at
1920x1080 and identical before and after: monitor box `550x310`, media row `550x88`, right
column `1340x408`, clue grid `626` tall, `#screen-video` `540x271` with its inline style
untouched. The expansion is opt-in and one click reverses it.

While `[ Cameras ]` is selected:

```text
width  = clamp(560px, 56vw, 1180px)          1075px on a 1920 screen
height = min( (width - 16px) * --camera-shape + 45px ,   <- derived from the grid shape
              100vh - 295px )                            <- floor for the clue grid
```

`--camera-shape` is `rows / columns * 9/16`, published by `applyGridColumns()`. Deriving the
height rather than stretching it is the point: the cells land on the camera's own 16:9, so
the picture is not letterboxed inside an over-tall cell, and the height the cameras do not
need stays with the clue grid. `.control-section` and `.clue-section` keep their original
flex rules — giving the monitor area a real height is enough to move the whole layout, so
there is one moving part rather than four. The right-hand column stacks from the top and the
timer is clamped to `clamp(140px, 22vh, 240px)` so it is not stretched over a 700px row.

Tile video is now `object-fit: contain` (C5 used `cover`). At monitoring size a cropped tile
throws away real field of view, and the four cameras will not all be the same model or aspect
ratio once they point at different rooms. In the 2x2 layout the cells are within a few pixels
of 16:9, so the letterbox costs almost nothing.

`main.js`: the **packaged** window used to open on the right half of the primary display
(`x = screenWidth/2, width = screenWidth/2`) precisely because Foscam owned the left half.
That is now the wrong default — a 960px window cannot show four monitoring-size tiles — so
the packaged window takes the whole work area, like dev mode already did. It is still a
normal movable/resizable window; `minWidth/minHeight` are set to the smallest size verified
usable (1024x640). **This is a visible behaviour change on the venue PC and is worth the
operator's attention.**

**Measured at 1920x1080** (served page, viewport emulated at exactly 1920x1080)

```text
monitor stage   1075 x 641          media row   1075 x 88
camera grid     1065 x 596          right col    815 x 738
tile cell        530 x 295          clue grid   1900 x 295
video box        528 x 293   picture 521 x 293   (4 tiles, 2x2)
```

That is 3.9x the picture area of C5's 268x133 tile, and comparable to what the Foscam app
gives on half of the same screen. No horizontal or vertical page overflow.

**Behaviour at other window sizes** (all measured, no overflow, all controls reachable)

```text
1920x1080  tiles 530x295     clue grid 295
1280x800   tiles 350x197     clue grid 208
1155x1041  tiles 313x173     clue grid 497   <- the dev machine's Electron window; the
                                                derived height hands 226px back to clues
1024x640   tiles 279x140     clue grid 166   <- packaged minimum size
800x450    tiles 272x54                      <- below the app's practical floor; the grid
                                                is squat but nothing is clipped, and
                                                `contain` keeps the picture proportioned
```

**Tests performed** (macOS 15 / Apple Silicon, Electron 34, MediaMTX v1.20.1, the operator's
four configured cameras, all currently pointed at the one physical Foscam. Driven in the
served page at `http://localhost:4173/index.html` with the viewport emulated at 1920x1080,
and in the real Electron renderer over the DevTools protocol.)

- **Four tiles at 1920x1080**, all `● Live`, cells `530x295`, picture `521x293`, four
  independent WHEP sessions in the MediaMTX log. Pass.
- **Genuinely live, not a frozen frame.** For each of the four: `readyState 4`, 1280x720,
  `currentTime` advancing across three samples (e.g. 4.98 -> 8.00 -> 11.04), and three
  canvas samples 2.5s apart with three different hashes, luma mean ~84.6, min 3 / max 253.
  Pass.
- **No reader leaks — measured, `RTCPeerConnection` wrapped to count construct vs close.**
  Served page: baseline at `Display` 0 streams / 0 timers / 0 live PCs. **12**
  Display<->Cameras round trips; inside Cameras every time 4 streams / 4 tiles / 4 live PCs,
  and after every single switch back 0 streams / 0 timers / 0 grid children / 0 live PCs.
  Then **10** expanded enter/leave cycles across all four cameras: inside, exactly 1 stream /
  0 tiles / 1 live PC every time; back to the grid, 4 / 4 / 4 every time. End of session:
  **620 created / 620 closed / 0 live / 0 streams / 0 timers**.
  Electron renderer, same protocol: 12 round trips -> **192 created / 192 closed / 0 live**;
  then 10 expanded cycles and the audio tests -> **424 created / 424 closed / 0 live** with
  0 streams and 0 timers on return to `Display`. Created equals closed on both transports.
  (Note: each `CameraStream` accounts for four `RTCPeerConnection` constructions — reader.js
  probes codec support with throwaway connections — and all of them are closed.)
- **Expanded view still pulls `cam-<id>-main` on demand.** Control API polled every 5s
  through the cycles: each of `cam-entrance-main`, `cam-camera-2-main`, `cam-camera-3-main`,
  `cam-camera-4-main` went `ready=False bytes=0` -> `ready=True` with millions of bytes and a
  reader -> back to `ready=False bytes=0` as the view closed. Expanded video reported
  **2304x1536** on all ten cycles, source label `cam-<id>-main`, state `● Live`. Pass.
- **Audio rules with four cameras.** All four start `muted: true`, `audibleId: null`, all
  four have a G.711 track. Enabling camera 1 leaves the other three muted; enabling camera 3
  (browser) / camera 4 (Electron) **automatically mutes the previously audible one**;
  toggling it off returns all four to muted with `audibleId: null`. Pass on both transports.
- **Existing controls, exercised in camera mode, not just looked at.** Timer `+1` twice
  `60:00 -> 62:00`, and the guest page at `secondWindow.html` showed `62:00`; a custom clue
  was sent and appeared on the guest page live; `Clear` emptied the box; `Remove Hint`
  cleared the guest clue; `Start` / `Stop` behaved (`Stop` put `ESCAPED!` on the guest
  display); `playPause` ran the clock `60:00 -> 59:57` and `reset` restored it;
  Music/Sound/Video tabs each showed the right row; the sound and video volume sliders
  responded; the music mute button toggled. The monitor tab strip was **unchanged** by every
  media-tab click and the camera view stayed selected — the `.monitor-tab` / `.tab`
  separation still holds. All four cameras stayed `live` throughout. Pass on both transports.
  (`Start` leaves the clock at `60:00` because `startGame()` waits for `video-ended`, and no
  intro video is configured on this machine — pre-existing, unrelated to this change.)
- **Display view.** Geometry byte-identical to before on both transports; `#screen-video`
  present, `540x271`, inline style untouched. Screenshots taken of both views at 1920x1080.
- **Performance, four simultaneous 720p substreams** (steady state, Cameras view, software
  decode — `app.disableHardwareAcceleration()` is still in place, C7 investigates it):

```text
Electron renderer   ~21%  of one core        (0.1% on the Display tab)
Electron GPU proc   ~12%                     (0%   on the Display tab)
Electron main        ~0.3%
MediaMTX             ~3.5%                   (~3% even on the Display tab: the four
                                              substreams are sourceOnDemand: false, so
                                              MediaMTX keeps pulling them)
```

  About 37% of a single core in total, roughly 4-5% of this 8-core machine; system idle
  stayed at 87%. Nothing alarming, but this is an M-series Mac and the venue PC is Windows
  x64 — four-up on that machine is still a C7 question, and hardware acceleration is the
  obvious lever if it is tight.
- **Both transports.** Served page (`webShim.js`) and the real Electron renderer both ran
  the full battery above.
- **Credential check.** `/tmp/screengod.log`: **0** occurrences of the `.env` username, **0**
  of the password, **0** of the store username; **0** credentialed `scheme://user:pass@` URLs
  and **8** correctly redacted `***:***@` ones. Repository (61 tracked + untracked files,
  `.env` excluded and confirmed gitignored): **0** password hits; the username appears as a
  coincidental substring in three pre-existing files only (`CAMERA_PLAN.md`, `PLAN.md`,
  `server/localServer.js` — all the English words "administration" / "admin surface"), and in
  **none** of the files this follow-up touched. Every `://...@` literal in the repo is a
  documentation placeholder, a source template, or already redacted.
- **Shutdown.** Graceful quit: MediaMTX stopped first, `pgrep -fl mediamtx` empty afterwards
  and no ScreenGod Electron process left.

**Issues**

- The first version stretched the monitor area to fill the available height instead of
  deriving it. On the 1920x1080 target that was fine (655px tall, 530x302 cells), but on the
  dev machine's taller, narrower Electron window (1155x1041 CSS px) it produced 315x288 cells
  holding a 315x177 picture — 38% of each tile was letterbox. Deriving the height from the
  width and the grid shape fixed it (400px stage, 313x173 cells, 307x173 picture) and gave
  the clue grid 226px back. Recorded because "fill the available space" is the intuitive
  choice here and it is the wrong one for fixed-aspect video.

**Known limitations**

- The four cameras are all pointed at the same physical Foscam (the operator's test fixture),
  so "four different rooms" is proven for four independent WHEP sessions and four independent
  MediaMTX paths, but every tile shows the same scene.
- Grid columns are still count-derived (1 / 2x2 / 3x3 / 4-wide) with no manual layout choice,
  and `--camera-shape` assumes 16:9 sources for the height derivation. A 4:3 camera still
  displays correctly (`contain`), it just letterboxes inside its cell.
- Below roughly 1000x640 the tiles stop being monitoring-size. Nothing breaks and no control
  becomes unreachable, but the grid is a preview again at that size.
- `Display` is still the default tab on startup. An operator replacing the Foscam app will
  probably want `Cameras` to be the default (and possibly remembered) — deliberately not
  changed here, since it is behaviour rather than layout.
- The screenshots at exactly 1920x1080 were taken in the served page with an emulated
  viewport; the Electron window on this machine is 1155x1041 CSS px and cannot be made
  1920x1080 here, so the Electron side was verified by measuring the renderer instead.
- The packaged-window change (right half -> whole work area) has not been exercised on a real
  packaged build or on Windows. Windows remains unexercised generally.
- Phase C6 (the camera settings form) was **not** started.

**Next:** Phase C6 — Camera Settings UI. NOT started.

**Commit:** `feat(camera): size camera grid for full-screen monitoring`

## 2026-08-29 — Phase C5 FOLLOW-UP 2 — COMPLETE (layout only; C6 NOT started)

```text
Date:        2026-08-29
Phase:       C5 follow-up 2 — full-height camera column, right-aligned clue section
Completed:   Yes
```

**Why.** The operator looked at follow-up 1 on the 1920x1080 venue PC and asked for two
things: *"The 4 cameras should fill up the whole left side, make the hint section below
align to the right same width as the timer part."* Layout only again — no change to the
reader lifecycle, the audio rule, the reconnect schedule, the camera store, `camera/`,
`ipc/`, `preload.js`, `displayHub.js` or the HA client.

**Files changed**

```text
styles/cameras.css            "full-screen monitoring layout" block rewritten: the camera
                              view now makes .app-section a two-column grid and turns
                              .control-section / .left-section / .right-section into
                              display:contents so their children can be placed directly
control_section/cameras.js    applyGridColumns() no longer publishes --camera-shape (the
                              grid, not a calc(), sizes the stage now)
CAMERA_PLAN.md                this entry
```

**Files added:** none. **index.html is unchanged** — nothing moved in the DOM, so there is
nothing for `setView()` to undo and the Display view cannot drift.

**Approach.** Still one hook: `body.monitor-cameras`. While it is on, `.app-section`
becomes `grid-template-columns: minmax(0,1fr) var(--console-width)` with seven rows; the
three pure wrappers become `display: contents`; the camera section is placed at
`grid-column 1 / grid-row 1 / -1` (the whole left side) and timer, Start/Stop, media,
clue box, Remove Hint, separator and clue grid stack down column 2. `--console-width` is
`clamp(360px, 42.5vw, 815px)`, which is exactly the 815px the right column already had at
1920, so the timer keeps its familiar size and the clue section matches it **by
construction** — same grid column — at every window size.

**Where the media controls went.** Right column, directly under Start/Stop. The left side
is cameras only now, so they had to move; this keeps the column in run-the-game order
(timer -> Start/Stop -> audio/video cues) and leaves the hint controls contiguous with the
clue tiles they feed, with the clue grid last as the only row that absorbs leftover height.

**Measured at 1920x1080 (Cameras selected)**

```text
.virtual-screen-section  x=10    y=10   w=1075  h=1060      <- whole left side
.camera-grid             x=15    y=50   w=1065  h=1016
.timer-section           x=1095  y=10   w=815   h=238
.btns-start-stop         x=1095  y=258  w=815   h=42
.media-section           x=1095  y=310  w=815   h=88
.custom-hint             x=1095  y=407  w=815   h=130
.remove-hint             x=1095  y=547  w=815   h=57
.separator-line          x=1095  y=614  w=815   h=7
.clue-section            x=1095  y=631  w=815   h=439       <- x and w match the timer
tiles                    530x505 each, picture 530x298
```

Display view at the same size, after the change: `.virtual-screen-section` 550x310,
`#screen-video` 540x271 with its inline style untouched, `.media-section` 550x88 back on
the left, `.right-section` 1340x408, `.clue-section` full width 1900x626, `.app-section`
back to `display: flex`. Identical to the pre-change values.

**Verification**

- **Four tiles genuinely live.** `readyState` 4 on all four, `currentTime` advanced ~3.34s
  over a 2.5s wall-clock window, and a 48x27 canvas sample hashed differently before/after
  on every tile.
- **Controls exercised.** Clue sent from the control page appeared on
  `secondWindow.html` live; `+1 +1 -1` and Play/Pause moved the timer to 61:00 and it
  counted down in sync on both windows; Remove Hint cleared the guest display; Music /
  Sound / Video tabs all switch rows (and do **not** disturb the monitor tabs — the
  `.monitor-tab` / `.tab` separation still holds); the volume slider dragged 50 -> 21;
  seven clue sections created in the 815px column scrolled (scrollHeight 1077 vs
  clientHeight 439), minimise/restore, the `+` clue popup, delete + confirm all worked,
  and every one was deleted again afterwards.
- **No reader leaks.** `RTCPeerConnection` wrapped and counted. Each `CameraStream` costs
  four constructions (reader.js probes codecs) and keeps one. 11 Display<->Cameras
  switches: 176 created / 176 closed / 0 open / 0 active streams back on Display. Then 6
  expand/collapse cycles plus 3 more instrumented ones: session total **388 created / 388
  closed / 0 open**, and the per-step trace returns to `open=4` on the grid, `open=1`
  expanded, `open=0` on Display every single time.
- **Expanded view.** Still pulls `cam-<id>-main` on demand: Control API showed
  `cam-entrance-main` ready=false / 0 bytes / 0 readers before, ready=true / 4,243,885
  bytes / 1 reader during (with all four sub paths at 0 readers), and back to ready=false /
  0 bytes / 0 readers after. Main stream is 2304x1536, so the taller stage genuinely helps
  here: 1063x984 box, 1063x709 picture.
- **Audio.** All four start muted; enabling camera-3 muted the rest, switching to camera-2
  moved it, clicking again returned all four to muted.
- **Both transports.** Served page and the real Electron renderer (driven over CDP)
  produced identical geometry at 1155x1041 and both showed four live tiles.
- **Smaller windows.** 1155x1041 -> console 491px, tiles 309x485, clue 491x414;
  1024x640 (main.js's enforced minimum) -> console 435px, tiles 271x285, clue 435x136.
  No document overflow at any of the three sizes and every control stayed reachable.
- **Shutdown.** Graceful quit: camera service stopped first, `MediaMTX exited as expected
  (signal SIGTERM)`, `pgrep -fl mediamtx` empty afterwards, no Electron process left.
- **Credential check.** Both run logs: **0** occurrences of the camera username, **0** of
  the password, **0** non-redacted `scheme://user:pass@` URLs and **8** correctly redacted
  `***:***@` ones. Repository (67 tracked + untracked files, `.env` excluded and confirmed
  gitignored): **0** password hits anywhere; the username appears only as a coincidental
  substring in files that already had it (`CAMERA_PLAN.md`, `PLAN.md`,
  `server/localServer.js` — the English word "admin..." — and the two MediaMTX binaries),
  and in **neither** file this change touched.

**Issues**

- The full-height column does **not** make the picture bigger, only the tile. The sub
  streams are 1280x720 and the column is 1075px wide, so each picture stays ~530x298 and
  the extra height shows as letterbox: 59% picture / 41% black per tile at 1920x1080, and
  a worse 36% / 64% on the dev machine's tall 1155x1041 window. This is the exact trade
  follow-up 1 avoided by deriving the stage height, and it is being re-accepted
  deliberately because the operator asked for the full left side. `contain` was kept:
  `cover` would fill the bars by cropping ~40% of the width off every camera, which is
  field of view an escape room cannot lose. If the bars ever bother the operator, the real
  lever is the console width — dropping `--console-width` to ~600px would give the cameras
  1290px and a 640x360 picture per tile (+45% area), at the cost of a narrower timer.

**Known limitations**

- All four cameras still point at the same physical Foscam (the operator's test fixture),
  so all four tiles show the same scene.
- The 1920x1080 measurements and screenshots come from the served page with an emulated
  viewport; the Electron window on this machine is 1155x1041 CSS px and cannot be made
  1920x1080 here, so the Electron side was verified by measuring the renderer over CDP.
- A real mouse-wheel scroll gesture over the clue column could not be driven in the
  Browser pane (the gesture timed out while the pane was hidden); scrolling was verified
  programmatically instead, plus `scrollHeight` vs `clientHeight`.
- Screen capture is blocked in the Browser pane, so the Display view's `#screen-video` is
  black in the served-page screenshot. Its geometry and inline style were measured and are
  unchanged.
- Windows and a packaged build remain unexercised.
- Phase C6 (the camera settings form) was **not** started.

**Next:** Phase C6 — Camera Settings UI. NOT started.

**Commit:** `feat(camera): full-height camera column and right-aligned clue section`

## 2026-08-29 — Phase C6 — COMPLETE

```text
Date:        2026-08-29
Phase:       C6 — Camera Settings UI
Completed:   Yes
```

**Objective met:** a Game Master can add, edit, disable and delete a camera from inside
ScreenGod — no JSON, no YAML, no restart. The password of a saved camera is shown as
`••••••••` and cannot be read back by anything in the renderer, and Test Connection runs
in the main process and answers with a fixed, credential-free string.

**Files added**

```text
control_section/cameraSettings.js   the settings screen: the Name/Address/Status list,
                                    the edit form, Test Connection, save/delete, and the
                                    4s status poll while it is open
styles/camera-settings.css          overlay, panel, list table and form
```

**Files changed**

```text
index.html                          the modal markup, the new <link>/<script>, and a
                                    compact "Cameras…" button in the camera control
                                    strip's header row
menu.js                             a Cameras -> Camera Settings item (Ctrl+Shift+C)
CAMERA_PLAN.md                      this entry
```

Nothing under `camera/`, `ipc/cameraHandlers.js`, `preload.js`, `webShim.js` or
`server/localServer.js` needed a change. Phase C4 built this API for exactly this form:
`saveCamera`, `deleteCamera` and `testCamera` already accept a plaintext password going
IN and return nothing that could carry one back. `window.cameraAPI` still enumerates the
same eight functions it did before this phase.

**A modal, not a second window**

The Home Assistant linker opens its own `BrowserWindow`. This does not, deliberately: a
BrowserWindow would have been Electron-only, and CAMERA_PLAN.md Phase C4 established that
the camera API must work over the WS transport too. Living inside `index.html` means the
served browser page gets the same screen from the same code, and there is no second
preload, no second HTML file to serve and no duplicated API.

It is reachable two ways:

```text
Electron   Cameras -> Camera Settings (Ctrl+Shift+C)
           -> mainWindow.webContents.send("open-camera-settings")
Both       the "Cameras…" button in the camera control strip
```

The menu route needed **no new API surface**: `electronAPI.onFromMain(channel, cb)` is
the generic renderer listener both `preload.js` and `webShim.js` already expose.

**Password editing**

```text
saved password       -> the field shows ••••••••   (a UI token; never sent anywhere)
field left untouched -> the `password` key is OMITTED from the saved record
new password typed   -> the plaintext travels renderer -> main, once, and is encrypted
```

Omitting the key is what `CameraConfigStore.updateCamera()` reads as "keep the stored
ciphertext", so the renderer never has to know the `KEEP_EXISTING_PASSWORD` sentinel and
that string does not appear in any renderer file. Focus clears the mask, blur puts it
back if nothing was typed, and closing the screen empties the field.

Verified by hashing the stored ciphertext: a rename with the password untouched left it
**byte-identical** (`80d3d142…` before and after), and typing a new one changed it.

**Save flow**

```text
validate (in the form, for immediate feedback — the store validates again in main)
   -> cameraAPI.saveCamera()
        -> encrypt -> write cameras.json -> regenerate mediamtx.yml -> hot reload
   -> refresh the list and the status
```

Only the first step is renderer-side; everything after it is one main-process call, which
is what keeps the plaintext out of every stage after encryption. The result line reports
what MediaMTX actually did — `Cameras reloaded - no restart needed.` is Phase C3's
Control-API-verified answer, not an assumption.

**Test Connection**

Straight to `cameraHandlers.testCamera()`, which speaks RTSP to the camera itself in the
main process. Observed against the real Foscam and against deliberately broken targets:

```text
Success                  real camera, stored password (field untouched)
Authentication failed    wrong password typed, and the throwaway-password test camera
Stream unavailable       real camera, nonexistent stream path
Connection timed out     192.168.178.99
Connection refused       127.0.0.1:9
"192.168.1.999" is not a valid IP address or hostname.   (main's own validation)
```

`MediaMTX unavailable` is listed in the plan but is still not produced, for the reason C4
recorded: the test bypasses MediaMTX entirely so it cannot disturb a stream someone is
watching.

**One field beyond the plan's list: HTTP Port**

Optional, and marked so. The store has carried `httpPort` since the pan/tilt work and it
is what PTZ dials on cameras that separate RTSP and CGI ports. Without the field it would
be JSON-only, which contradicts "a camera can be added without editing files".

**Tests performed** (macOS 15 / Apple Silicon, Electron 34, MediaMTX v1.20.1, the
operator's four configured cameras, all pointed at the one physical Foscam at
`192.168.178.44:88` — port checked with `nc` before trusting it. Driven in the served page
at `http://localhost:4173/index.html` (`webShim.js`) and in the real Electron renderer
over the DevTools protocol; the menu item was fired through its own click handler over the
main-process Node inspector.)

- **The list.** Four cameras with Name / Address (`192.168.178.44:88`) / Status, all
  `● Live`, repainting every 4s from `getCameraStatus()`. Pass.
- **Add, both transports.** `C6 Test` (browser) and `C6 Electron` (Electron), each with a
  throwaway password. Both appeared in the store encrypted, both hot-reloaded into
  MediaMTX, and the wall rebuilt itself to five tiles with the new one correctly
  `● Offline` (its throwaway password gets a 401 from the real camera). The camera saved
  with an empty Main Stream Path generated `cam-c6-test-sub` and **no** `-main` path; the
  one that kept `videoMain` generated both. Pass.
- **Edit.** Rename with the password untouched: ID unchanged, ciphertext unchanged, and
  Test Connection from that same untouched form returned `Authentication failed` — proof
  that main reached the STORED password without it ever entering the renderer. Pass.
- **Disable / re-enable / delete.** Disable removed both paths from the Control API,
  re-enable restored them, delete removed the camera from the store and the wall. Both
  transports. Pass.
- **No restart, at any point.** The MediaMTX PID stayed 48705 across the whole browser-side
  lifecycle and 51324 across the Electron-side one. Every change was a hot reload. Pass.
- **Validation.** An empty Add form reports all four missing-field errors at once and
  outlines the offending inputs. Pass.
- **Credential exposure, from the real renderer.** `window.cameraAPI` enumerated with
  `for..in` and `getOwnPropertyNames`: the same eight functions as before this phase,
  nothing added. The serialised results of `getCameras`, `getCameraStatus`,
  `getStreamInfo` and an echo attempt (`saveCamera({id:'entrance'})`) contain **0**
  `password`/`encryptedPassword` keys, **0** `rtsp://` strings and **0** `scheme://…@`
  URLs. With an edit form open, the only credential-shaped value in the DOM is the eight
  bullets. Pass.
- **Credential leak check.** `/tmp/screengod.log`: **0** occurrences of the real username,
  **0** of the real password, **0** of the four throwaway passwords used in these tests;
  35 `scheme://…@` URLs, **all 35** the redacted `***:***@` form. Repository (66 tracked +
  untracked files, `.env` excluded and confirmed gitignored): **0** password hits; the
  username appears only as a coincidental substring in four pre-existing files
  (`CAMERA_PLAN.md`, `PLAN.md`, `camera/foscamPtz.js`, `server/localServer.js`) and in
  **none** of the files this phase touched. `cameras.json` still contains no `rtsp://` and
  is still mode 0600. Pass.
- **No leaked pollers.** `setInterval`/`clearInterval` wrapped and counted across six
  open/close cycles: **6 created / 6 cleared**, the wall still 4 tiles / 4 streams, and
  the password field empty afterwards. Pass.
- **The console is unchanged.** At 1920x1080 with the settings screen closed: control strip
  still `150px`, header row still `22px`, PTZ pad still `84px` unsquashed, no document
  overflow. The `Cameras…` button is `79x21`. The modal fits at 1155x1041 (582px tall) and
  at 1024x640, the packaged minimum, where the panel is 563px, the form body scrolls
  inside itself and the buttons stay on screen. Pass.
- **Regression.** `+1` twice moved the guest display `60:00 -> 62:00`, a custom clue
  appeared on `secondWindow.html` live, Remove Hint and Reset cleared both, and the
  Music/Sound/Video tabs still switch rows. All four cameras stayed `readyState 4` at
  1280x720 throughout. Pass.
- **Shutdown.** Graceful quit: camera service stopped first, `MediaMTX exited as expected
  (signal SIGTERM)`, `pgrep -fl mediamtx` empty afterwards, no Electron process left. The
  HA and local-server 5s deadline warnings are the pre-existing Phase C1/C2 behaviour with
  a browser tab still connected. Pass.

**Issues**

- **Two saves inside one MediaMTX reload window can leave MediaMTX behind.** Observed once:
  a password change was saved and a disable was saved immediately after, both landing in
  the same second. The store and the generated `mediamtx.yml` were correct, but MediaMTX
  never logged `reloading configuration (file changed)` for the second write and kept
  `cam-c6-test-sub` alive (still retrying, still 401) until a later save rewrote the file.
  ScreenGod **reported** it — `Saved, but MediaMTX did not reload: MediaMTX still has
  removed path(s): cam-c6-test-sub (gave up after 8000ms)` — rather than claiming success.
  Repeated with the two saves spaced apart: both hot-reloaded correctly, paths removed,
  PID unchanged. This is Phase C3's reload/verification meeting UI-speed edits (Phase C4
  saw the same shape from a scripted batch), not something C6 introduced — but a form makes
  it far easier to hit, so the failure message now ends with "Save again to re-apply it."
  A proper fix belongs with the store's reload, not with this screen.

**Known limitations**

- The list has no per-row enable/disable toggle; `Enabled` lives in the edit form, which is
  where the plan puts it. Two clicks instead of one.
- `Test Connection` still tests the **substream** only, and still never returns
  `MediaMTX unavailable` — both inherited from Phase C4 and unchanged here.
- The encryption-unavailable and undecryptable-password paths surface through the same
  message area as any other store error, but were not exercised on real hardware in this
  phase (Phase C3 covered them by unit test).
- The Electron menu item was verified by firing the menu item's **own click handler** from
  the main process, not by a physical click on the native menu bar. The application menu
  itself reads `Cameras [Camera Settings (Ctrl+Shift+C)]`.
- Screen capture is blocked in the Browser pane, so the screenshots are of the served page;
  the Electron side was verified by measuring the renderer over CDP, as in Phase C5.
- All four cameras still point at the same physical Foscam, so "four different rooms" is
  still four independent sessions of one scene.
- **The web transport still has no authentication** (PLAN.md Phase 4). This phase does not
  widen any binding — everything stays on 127.0.0.1 — but it does put camera administration
  behind a button instead of behind a console command, which makes the missing auth easier
  to reach. It must land before `localServer` is exposed to LAN or Tailscale.
- Windows and a packaged build remain unexercised.

**Next:** Phase C7 — camera performance and hardware acceleration. NOT started.

**Commit:** `feat(camera): add camera configuration UI`

## 2026-08-30 — Phase C7 — PARTIALLY COMPLETE (4-camera case only; 2- and 1-camera soaks NOT run)

```text
Date:        2026-08-30
Phase:       C7 — Reliability and Multi-Camera Performance
Completed:   Partially — the 4-camera case passed; the venue hardware, the
             2- and 1-camera soaks, and the hardware-acceleration decision
             are all still open. See "Not run" and "Known limitations".
```

**Objective partly met:** two real defects were found and fixed — the Phase C6 double-save
bug, now root-caused rather than worked around, and a previously unknown WebRTC session
leak that was accumulating a reader per reconnect. Four cameras then ran for 30m37s with
four readers, four sessions, four ready paths and eight Electron processes, unchanged in
every sample. What C7 does **not** have is the venue PC, the 2- and 1-camera runs, or a
verdict on hardware acceleration.

**Files added**

```text
scripts/check-vendor.js             fails the build if the reader.js local patch is
                                    missing (wired in as npm "prebuild")
```

**Files changed**

```text
camera/cameraService.js             MIN_CONFIG_WRITE_INTERVAL_MS, lastConfigWriteAt,
                                    _writeConfigSpaced(), and a forced identical rewrite
                                    plus a second verification pass
                                    (HOT_RELOAD_RETRY_TIMEOUT_MS) when the first fails
vendor/mediamtx/reader.js           local patch: close() now deletes the WHEP session on
                                    the server, with keepalive, and nulls #pc,
                                    #restartTimeout, #offerData, #queuedCandidates
package.json                        "check:vendor" and "prebuild" scripts
CAMERA_PLAN.md                      this entry
```

**Root cause of the C6 double-save bug**

MediaMTX's config-file watcher **drops** a change arriving less than one second after the
change before it. It does not defer it: nothing later re-applies the file, so the running
config stays behind the config on disk indefinitely. Reproduced against the vendored
v1.20.1 binary in an isolated harness with its own config and API on 127.0.0.1:9998 —
two writes 200ms apart applied only the first; the same two writes 1.3s apart both
applied. That is exactly the C6 symptom, "two saves inside one reload window leave
MediaMTX behind".

```text
consecutive config writes are now spaced >= 1100ms   (the reload chain already
                                                      serialises them, so the cost is a
                                                      sub-second delay on the second of
                                                      two rapid saves, never a dropped one)
verification still fails                          ->  rewrite the identical config to
                                                      force a fresh watcher event, then
                                                      verify again for up to 5000ms
worst case before the operator is told             ~14.1s (8000 + 1100 + 5000)
```

C6 could only tell the operator "Save again to re-apply it". This does it for them, and
still reports rather than swallows a genuine failure.

**A second, previously unknown bug: leaked WebRTC sessions**

Upstream's `close()` closes the RTCPeerConnection but never deletes the WHEP session on
the server, while the internal error path `#handleError` does. MediaMTX therefore keeps
the session in state `read` and goes on packetising and sending to a peer that no longer
exists. `control_section/cameras.js` deliberately closes the reader on first error and
runs its own reconnect instead of reader.js's internal 2s retry, so **every ScreenGod
reconnect went through the leaking path**.

```text
before   12 live sessions for 4 cameras, each still sending ~88 KiB/s,
         17 minutes after the last of them was created — constant in all 24
         samples of pre-fix-baseline.csv, never decaying
after    4 sessions for 4 cameras; an excursion to 8 cleared itself back to 4
         within 45s (verify.csv 19:53:55-19:54:25), and soak4 held 4 readers /
         4 sessions in 114 of 114 samples across 28m21s
```

A plain `fetch()` is cancelled when the page goes away, which had been leaving 4 sessions
behind on a closed tab, so the DELETE is issued with `keepalive: true`.

**Tests performed** (macOS 15 / Apple Silicon, Electron 34, MediaMTX v1.20.1, the
operator's four configured cameras, all pointed at the one physical Foscam at
`192.168.178.44:88`. Sampled every 15s into CSV: Electron RSS per process class and
cumulative CPU, MediaMTX RSS and CPU, and the Control API's paths, readers and WebRTC
sessions.)

- **4-camera soak, 30m37s** (20:17:08-20:47:45, 123 samples, no gaps). One MediaMTX pid,
  one Electron main pid, `e_nproc` 8, Control API answered in 123/123 samples. Over the
  28m21s before the harness began reconfiguring: readers 4, sessions 4, ready paths 4/8
  in **every** sample. The 4 unready paths are the on-demand `-main` paths, as designed.
  Pass.
- **Memory shape.** Electron RSS 1186.5 -> 1197.4 MB, decelerating: +13.0 MB in the first
  5 minutes, +6.0 in the next 5, +1.3, then +0.7. 52 of 113 consecutive deltas are zero or
  negative; the median is +0.1 MB. The GPU process is flat (324.3 -> 324.9 MB, last-15-min
  slope 0.000 MB/min); the renderer grows only during warm-up; what still creeps is the
  main process, and 2.9 MB of that arrives in one discrete step at 25.1 minutes. MediaMTX
  RSS 61.1 -> 67.7 MB with 6.1 MB of it in the first 6 minutes and a last-15-min slope of
  +0.8 MB/hour. Warm-up then plateau — no leak signature. Pass, with the caveat under
  "Known limitations".
- **CPU stability.** Electron 31.9% of one core in the first half and 32.3% in the second;
  MediaMTX 4.5% in both, never outside 4.1-4.7% per sample. RTSP ingest steady at
  340 KiB/s. No runaway. Pass.
- **Failure recovery** (19:56:36-19:58:37, every mutation through the real save path,
  WS -> localServer -> cameraHandlers -> cameraService).

```text
camera unreachable   RTSP port 88 -> 8888   -> that camera offline
                                               ("RTSP source unavailable") within 30s,
                                               the other four still online
camera restored      port 8888 -> 88        -> online within 8s, sessions back to 5
                                               within 25s
bad credentials      one camera             -> only that camera offline; the other four
                                               online throughout
cleanup              delete the test camera -> the original four, all online
```

  No ScreenGod restart at any point. Pass.
- **Hardware acceleration, Test A vs Test B**, normalised for run length (the runs differ,
  492s vs 523s, so raw CPU-second totals are not comparable).

```text
                    Test A (disabled)   Test B (enabled)
Electron CPU              31.0%              15.6%      of one core, whole run
Electron CPU              31.1%              16.7%      last 5 minutes
MediaMTX CPU               4.1%               5.3%
combined, last 5 min      35.3%              22.3%
Electron RSS mean        764.2 MB           717.7 MB
GPU helper RSS mean      163.7 MB            72.9 MB
readers / sessions        4 / 4              4 / 4      throughout both runs
```

  Acceleration roughly halves Electron CPU and cuts GPU-process RSS by 91 MB. Both the
  console and the second window rendered with acceleration on, at 20:07 and again at
  20:16 (flat-colour detector: 923/934 and 207 unique colours, 0-1% near-white). **The
  verdict is nonetheless INCONCLUSIVE and production behaviour is UNCHANGED** — see
  "Issues". `main.js:37` still reads `app.disableHardwareAcceleration();` and the Test B
  branch has been deleted.
- **Post-fix session and reader counts.** Baseline 12 sessions / 12 readers for 4 cameras,
  constant across all 24 samples; after the fix, 4 / 4, with bounded excursions that clear
  themselves. Pass.

**Not run**

- **The 2-camera and 1-camera soaks.** `soakrun.sh` started both, but the host left the
  camera network partway through the 2-camera run — `/tmp/screengod.log` records
  `dial tcp 192.168.178.44:88: i/o timeout` and the sampler shows 33-minute gaps from host
  sleep — leaving 3m31s of usable 2-camera data and none at all for 1 camera. The app then
  shut down cleanly (`camera service stopped`, `MediaMTX exited as expected (signal
  SIGTERM)`, `local server stopped`); **there was no crash**. They are deliberately NOT
  being repeated on this Mac: the operator judged the scaling runs low-value here, since
  the number that matters is the venue PC's, and 4 cameras — the deployment case — is the
  one already covered. **The test matrix is therefore incomplete and C7 is recorded as
  PARTIALLY COMPLETE.**

**Issues**

- **Hardware acceleration is INCONCLUSIVE, not "safe to enable".** The CPU saving is real
  and large, but the reason `disableHardwareAcceleration()` exists is GPU compositor
  crashes on **remote-desktop and virtualized displays**, and these tests ran on a local
  native Apple Silicon display. That configuration cannot reproduce the failure condition,
  so "no blank window here" is a null result from a test that could not have failed. The
  plan's rule is explicit — change production behaviour only if testing proves the old
  issue no longer occurs on supported deployment hardware — so the call stays disabled and
  Test B must be repeated on the venue PC under its real display path.
- **The double-save fix has no preserved end-to-end verification.** The root cause was
  reproduced in isolation and the fix has been reviewed line by line, and five successive
  mutations during the recovery run all returned `reload ok: true`, which shows the 1100ms
  spacing does not break normal reloads. But no artefact records a post-fix run of the
  simultaneous edit+delete reproducer against the app, and the paired 200ms-vs-1.3s
  transcript survives only as the note in the `MIN_CONFIG_WRITE_INTERVAL_MS` comment.
  Re-run `race.js` in the next session that has the camera network and keep the output.
- **The session-leak fix has one uncovered case.** If `close()` runs while the WHEP POST is
  still in flight, `#sendOffer`'s `.then` assigns `#sessionUrl` afterwards with no state
  guard, `#setAnswer` throws "closed", and `#handleError` does nothing because the state is
  no longer "running" — so that session leaks. The window is one loopback round trip, but
  it is exactly the shape that leaks on a fast expand/collapse of a tile. Fix: delete and
  null the session in that `.then` when the state is no longer "running". Deliberately NOT
  applied, because it cannot be tested without the camera network.
- **The reader.js patch is in third-party code and the next MediaMTX bump will silently
  revert it.** `#sessionUrl` is a class-private field, so this cannot be fixed by
  subclassing, wrapping, or deleting the session from `control_section/cameras.js`; the
  alternatives (sniffing `window.fetch` for the WHEP `Location` header, or reaping stale
  sessions through the Control API) are more fragile than the patch and fail just as
  silently. The bug is upstream's — `close()` and `#handleError` disagree about session
  teardown, and WHEP has the client DELETE the resource — and should be reported to
  `bluenviron/mediamtx` along with the `keepalive`/pagehide point. `scripts/check-vendor.js`
  now guards the patch: it greps `reader.js` for the `ScreenGod local patch` marker and for
  `keepalive` and exits non-zero, and npm's `prebuild` hook runs it before
  `electron-builder`, so a build cannot ship an unpatched reader. Still outstanding, for
  C8: commit the pristine `reader.upstream.js` and a `.patch` file beside it so the next
  bump is a three-way diff rather than a guess.

**Known limitations**

- **30 minutes cannot rule out slow memory growth over a shift.** Session count, reader
  count, ready paths, process count, MediaMTX RSS and both CPU figures are flat with zero
  drift, which is what a leak of the kind this phase fixed would show. What remains is a
  small Electron RSS slope: +7.1 MB over the last 13.4 minutes, of which 4.3 MB is two
  adjacent discrete steps — so roughly 12 MB/hour excluding them and 32 MB/hour including
  them. If that is the tail of a plateau, an 8-hour shift ends where it is now; if it is
  linear, it ends 100-260 MB higher. Thirty minutes of a decelerating curve cannot separate
  those, and `ps` RSS is anyway blind to heap churn under the existing high-water mark. A
  multi-hour run on the venue PC is the only thing that settles it.
- **Nothing here was measured on the venue hardware.** Two of the five acceptance criteria
  are qualified by "on target venue hardware"; both are open. Windows and a packaged build
  remain unexercised.
- **MediaMTX crash recovery was not exercised in this phase.** The pid changes visible in
  the samples are config-driven restarts, not a kill test. The detect / mark offline /
  restart / bounded-backoff path is Phase C3 behaviour and was not re-verified here.
- **RTSP transport was not compared.** TCP sustained 340-347 KiB/s with 4/4 paths ready
  throughout, so the plan's UDP investigation was never triggered.
- **All four cameras still point at the same physical Foscam**, so "four rooms" remains
  four independent sessions of one scene, and network-interruption testing was stood in for
  by changing the RTSP port rather than by physically breaking the link.
- **The web transport still has no authentication** (PLAN.md Phase 4). Unchanged by this
  phase; still required before `localServer` is exposed to LAN or Tailscale.

**Next:** Phase C8 — Packaging and Offline Deployment. NOT started. Carry into it: the
pristine `reader.upstream.js` plus `.patch` file beside the vendored reader, the
multi-hour 4-camera soak on the venue PC, Test B repeated under the real display path, a
re-run of `race.js` with its output kept, and the uncovered in-flight-close case in
`reader.js`.

**Commit:** `fix(camera): harden camera streaming and recovery`

## 2026-08-30 — Phase C7 FOLLOW-UP — vendor patch made maintainable (C8 NOT started)

```text
Date:        2026-08-30
Phase:       C7 follow-up — reader.js patch provenance, and the in-flight-close case
Completed:   Yes (the code changes; the new hunk is UNTESTED — see below)
```

**Why.** The C7 entry above closed with two outstanding items against
`vendor/mediamtx/reader.js`: commit the pristine upstream file and a `.patch` beside it so
the next MediaMTX bump is a three-way diff rather than a guess, and the uncovered
in-flight-close case. Both are done now. Neither needs the camera network, which is why
they were pulled forward while C8 waits for the venue PC.

**Files added**

```text
vendor/mediamtx/reader.upstream.js  the pristine upstream v1.20.1 file, 676 lines,
                                    recovered verbatim from commit 398f1b6
vendor/mediamtx/PATCHES.md          what the patch fixes, why it cannot live in
                                    ScreenGod's own code, and the upgrade procedure
vendor/mediamtx/patches/0001-whep-delete-session-on-close.patch
                                    the diff between the two, 81 lines
vendor/mediamtx/patches/UPSTREAM-REPORT.md
                                    drafted bug report for bluenviron/mediamtx, NOT yet
                                    filed
```

**Files changed**

```text
vendor/mediamtx/reader.js           a second patch hunk in #sendOffer, for the
                                    in-flight-close case — UNTESTED
CAMERA_PLAN.md                      this entry
```

**The second hunk**

C7 found, but deliberately did not fix, this case: if `close()` runs while the WHEP `POST`
is still in flight, `#sessionUrl` is null at close time so `close()`'s DELETE has nothing
to delete, and `#sendOffer`'s `.then` then assigns `#sessionUrl` anyway with no state
guard. `#setAnswer` throws `"closed"`, `#handleError` does nothing because the state is no
longer `"running"`, and that session leaks exactly as the `close()` case did. The window is
one loopback round trip, but it is the shape a fast expand/collapse of a tile produces.

The guard deletes and nulls the session when the state is no longer `"running"` at the
moment the POST resolves. It is written in the same fire-and-forget shape as the existing
`close()` patch, so a failed DELETE cannot throw out of the promise chain.

**It is UNTESTED.** It was written away from the camera network and is marked as such in
the code, in `PATCHES.md`, and here. Verify it in the next session that has real cameras:
expand and collapse a tile rapidly and confirm the WebRTC session count returns to the
camera count.

**Tests performed**

- **The patch round-trips.** Stripped `reader.js` back to the pristine upstream file,
  ran `git apply --check` (clean), applied the patch, and diffed the result against the
  patched file: **byte-identical**. So the committed `.patch` genuinely reconstructs the
  working file from the committed upstream file — the property the whole arrangement
  depends on. Pass.
- **`reader.js` still parses** (`new Function(source)`) after the second hunk. Pass.
- **`npm run check:vendor` still passes** on the patched file. Pass.
- **The new files do not ship.** `package.json`'s `files` excludes
  `vendor/mediamtx${/*}` and then re-includes only `vendor/mediamtx/reader.js`, so
  `reader.upstream.js`, `PATCHES.md` and `patches/` stay out of the packaged app —
  provenance for the repository, not payload for the venue PC. Confirmed by reading the
  build config. Pass.

**Issues**

- **The new hunk has never been executed.** Nothing here was run against a camera; the
  checks above are structural (does it parse, does the patch reconstruct, does the guard
  still fire). Treat the in-flight-close case as unfixed until it is verified.
- **The upstream report is drafted but not filed.** `patches/UPSTREAM-REPORT.md` is ready
  to post at <https://github.com/bluenviron/mediamtx/issues>; the issue URL still needs to
  be pasted back into `PATCHES.md` once it exists.

**Known limitations**

- Everything in the C7 entry above still stands: no venue hardware, no 2- or 1-camera
  soak, hardware acceleration still INCONCLUSIVE and still disabled, and the double-save
  fix still without preserved end-to-end verification.
- GitHub warns on push that both MediaMTX binaries exceed its recommended 50 MB
  (`darwin-arm64/mediamtx` 51.37 MB, `win-x64/mediamtx.exe` 53.25 MB). Warnings only, the
  push succeeds. Git LFS would change how the venue machine clones the repo, so it is a
  C8 decision rather than a quick fix.

**Next:** Phase C8 — Packaging and Offline Deployment. NOT started, and it cannot start
from this Mac: building the Windows portable `.exe` needs Wine, which is not installed
here, and the acceptance criteria are all statements about a clean Windows machine. The
packaged-path logic C8 verifies already exists — `camera/mediamtxBinary.js` resolves
`<process.resourcesPath>/mediamtx/<binaryName>` and maps `win32-x64` to
`win-x64/mediamtx.exe` — and `package.json` already copies `mediamtx.exe`, `VERSION` and
`LICENSE` through `extraResources`. C8 is verification on the venue PC, not construction.

**Commit:** `build(camera): make the vendored reader patch survivable`

## 2026-09-09 — All rooms streamed at once, and camera streams on the network

```text
Date:        2026-09-09
Change:      MediaMTX now streams EVERY room's cameras, and can serve them to
             the LAN behind a password. Reverses the one-console-per-room
             assumption the camera work was built on.
Driver:      Flo confirmed the deployment: one server PC holding all rooms'
             data, a thin control PC per room, and all three rooms played
             simultaneously - "often will be".
```

**What changed and why**

The camera service resolved cameras through `getActiveRoom()` and built its path map from
that one room. Correct for one console per room; wrong here. With one server carrying
three concurrent games, two of the three control PCs would have watched a dead camera wall
while their games ran. `_loadCameras()` now walks every room and merges the path maps, and
any room's change triggers a live reload rather than only the active room's.

**A latent collision this exposed — found before it could bite**

Path names were `cam-<id>-sub`, with no room in them. Camera ids are only unique *within* a
room, and this plan's own ID examples are `entrance`, `exit-door` — names every room
reuses. Streaming all rooms at once would have put two rooms' `entrance` cameras on the
same MediaMTX path, one silently overwriting the other: no error, one room's wall quietly
showing another room's camera. Path names are now `cam-<roomId>-<id>-sub`.

Verified by creating a camera named "Entrance" in two rooms. Both generated the id
`entrance`, and the paths came out distinct — `cam-default-entrance-sub` and
`cam-pirate-ship-entrance-sub` — with all four paths present in one generated config.

**Camera streams can now leave the machine, and must be authenticated to**

`WEBRTC_BASE` was `127.0.0.1:8889`, so streams only ever worked on the machine running
MediaMTX. The control PCs and any remote operator need them.

- `CAMERA_STREAM_LAN=true` binds WebRTC to all interfaces. The Control API and the RTSP
  listener deliberately **stay on loopback** - only this process uses them.
- Exposure **requires** `CAMERA_STREAM_USER` / `CAMERA_STREAM_PASSWORD`.
  `mediamtxConfig.requireStreamAuth()` is enforced inside `writeConfig()`, so a
  network-bound config cannot reach disk without credentials. This is the same treatment
  `server/auth.js` gives the app's own LAN bind, and for a stronger reason: these paths
  carry live video **and microphone audio** of players in a locked room.
- Loopback keeps full anonymous access, so the app's own Control API calls and the server
  PC's windows are unaffected.
- The renderer rebuilds WHEP URLs against the host it actually loaded ScreenGod from
  (`control_section/cameras.js` → `resolveWhepUrl`), so one payload works on the server,
  across the LAN and over Tailscale without the server guessing which interface a client
  arrived on.

**Verified**

```text
LAN exposure with no password   config refused, MediaMTX never started
with a password                 WebRTC on 0.0.0.0:8889; API/RTSP still 127.0.0.1
anonymous from the LAN          HTTP 401
authenticated from the LAN      past auth (404 - no real camera behind the path)
anonymous from loopback         past auth (404) - server PC still trusted
both rooms' paths in one config yes, all four
```

**Known limitations**

- **The soak evidence no longer covers the deployment.** C7 measured 4 concurrent cameras
  for 30 minutes and left memory growth over a shift open. The real shape is now **12
  concurrent on one machine for a full shift** - three times as many, unmeasured, on
  hardware nobody has tested. This is the largest open risk in the system and it may
  change what the server PC needs to be. It also makes the hardware-acceleration question
  (still INCONCLUSIVE, still disabled) more pressing, not less.
- **Nothing here was tested against a real camera.** There are none on this machine. Path
  generation, config generation, binding and authentication are all verified; actual video
  and audio over the LAN are not.
- **Existing installs regenerate their paths.** Path names changed, so any bookmarked WHEP
  URL breaks. The config is generated on every start, so nothing needs migrating.
- **`webrtcAdditionalHosts` is empty when exposed**, relying on
  `webrtcIPsFromInterfaces: true` to enumerate real addresses. If ICE fails across subnets
  or over Tailscale, that is the first thing to look at.
## 2026-09-05 — Phase C8 — PARTIALLY COMPLETE (packaged and running on the venue PC; offline test NOT run)

```text
Date:        2026-09-05
Phase:       C8 — Packaging and Offline Deployment
Completed:   Partially — the portable build works and the cameras run from it
             on the venue PC, but the offline requirement, which is the
             phase's headline objective, was not exercised.
Performed:   By the operator, on Windows. Not reproducible from the
             development Mac (electron-builder needs Wine there, and it is not
             installed), which is why this phase waited.
```

**What was proven**

```text
the portable exe builds                     yes
it runs on the VENUE PC                     yes - target hardware, not a
                                            stand-in and not the build box
MediaMTX starts from the packaged app       yes, implied: the cameras would not
                                            stream if the binary had not been
                                            found and launched
the connected cameras work                  yes
Windows Firewall                            no prompt, nothing blocked
```

The firewall result is the one the plan explicitly asked to document, and it is
the expected one: MediaMTX's WebRTC and Control API listeners are bound to
127.0.0.1, so nothing needed opening to the LAN for the local camera feature.

The binary resolution is the interesting pass. `camera/mediamtxBinary.js`
resolves `<process.resourcesPath>/mediamtx/<binaryName>` in a packaged app and
maps `win32-x64` to `win-x64/mediamtx.exe`; that branch had existed since Phase
C1 and had never once been executed. Cameras streaming from the portable exe
means it resolved correctly on the first real attempt.

**What was NOT proven**

- **The offline requirement.** The machine was online for the test. C8's
  objective is that a portable package "contains everything required to operate
  cameras", and the acceptance criterion is that an internet connection is not
  required. Nothing here distinguishes "ships everything" from "quietly fetched
  something". The test that settles it is small and specific: disconnect the
  internet, leave the LAN up so the Foscam is still reachable, and run the exe
  again from a folder outside the repo. Until that is done C8 stays PARTIALLY
  COMPLETE.
- **A genuinely clean machine.** The venue PC is the right hardware, but this
  does not record whether it has ever had Node, npm or the repo on it. A
  machine that has built the project before can mask a packaging gap.
- **`npm run check:vendor` firing during the build.** The guard is wired as
  npm's `prebuild`, so it should have run before `electron-builder`. It was not
  observed either way. If the build succeeded, it passed - but that is
  inference, not an observation.

**Not run**

- The C7 carry-ins that need the venue PC are still outstanding and are now
  unblocked by having access to it: the multi-hour 4-camera soak, hardware
  acceleration Test B under the venue's real display path, the 1- and 2-camera
  soaks, and the double-save race reproducer with its output kept.

**Known limitations**

- Everything in the C7 entries above still stands.
- The web transport still has no authentication (PLAN.md Phase 4). Now that the
  app is running on the venue PC this matters more, not less: it is still bound
  to 127.0.0.1, and must stay that way until auth lands.

**Next:** finish C8 with the offline run, then Phase C9 — prepare for the
existing multi-room roadmap. The venue PC is now available, so the C7 soaks and
the hardware-acceleration decision should be taken at the same time.

**Commit:** `build(camera): package MediaMTX with ScreenGod`
