# Break-test findings — 2026-08-27

Adversarial testing of the Phase 2 multi-room build (commit `9ed05a8`), driven
directly against the WebSocket/HTTP server rather than through the UI.

**Both P1 items are fixed** (2026-08-27, commit below); P2 and P3 remain open.
Tick items off as they are done, and keep the
"What held up" section — it records what has already been proven so it does not
get re-tested from scratch.

Related: [PLAN.md](PLAN.md) is the source of truth for the phased work. These
findings mostly gate **Phase 4** (LAN rollout), because almost all of them are
harmless while the server is bound to `127.0.0.1` and become real the moment it
is not.

Severity key: **P1** fix before Phase 4 · **P2** fix soon · **P3** tidy-up.

---

## P1 — Symlink escape in the media route  ✅ FIXED

- [x] Fixed — `containedRealPath()` in `server/localServer.js`

`server/localServer.js` → `resolveMediaFile()` guards with a **string** check
(`resolved.startsWith(room.folderPath + path.sep)`), which does not resolve
symlinks. A symlink inside a room folder is followed, serving a file from
outside it.

**Reproduced:**

```bash
ln -s /etc/hosts data/rooms/<room>/leak.json
curl http://localhost:4173/media/<room>/leak.json     # HTTP 200, contents of /etc/hosts
```

**Why it matters:** harmless today (loopback only, and a local user could read
that file anyway). It stops being harmless in Phase 4, which binds the LAN
*initially without authentication* — any file readable by the app user becomes
fetchable. Room folders are exactly where operators drop files, and the Phase 2
migration copies whatever was at the data root, symlinks included.

**Fixed by** `containedRealPath(roomFolder, candidate)`: keeps the lexical
check, then `fs.realpathSync()` on **both** sides and re-compares, returning
null on escape, missing file, broken symlink or permission error.

**A second instance of the same bug was found while fixing this** — and it was
worse. `get-thumbnail-path` fed a client-supplied path straight to sharp with no
containment at all:

```
get-thumbnail-path("/media/<room>/../../../outside-secret.png")
  -> read an image from OUTSIDE the room folder
  -> wrote a downscaled copy INTO <room>/thumbnails/
  -> returned "/media/<room>/thumbnails/outside-secret.png", which then served (HTTP 200)
```

That is arbitrary image exfiltration for any file the app user can read, plus a
(bounded) write into the room folder. `mediaUrlToAbsolute()` now goes through
the same `containedRealPath()` and returns null, and the handler rejects with a
warning instead of calling sharp.

**Verified after the fix:** symlink to `/etc/hosts` → **HTTP 404** (was 200 with
file contents); the thumbnail traversal → **null** (was a servable URL); a
legitimate file in the room still serves **HTTP 200**.

---

## P1 — `timer-command` payload is unvalidated; a client can corrupt a room's clock  ✅ FIXED

- [x] Fixed — `parseAdjustment()` / `clampClock()` in `server/roomTimer.js`

`server/roomTimer.js` → `command()` does `state.totalSeconds += payload.seconds`
with no type or range check, so a string **concatenates**.

**Reproduced** (single WS event, no auth needed):

```json
{"type":"event","channel":"timer-command","data":{"action":"add","seconds":"abc"}}
```

- `totalSeconds` becomes the string `"1000000000003600abc"`
- `timeString` becomes `NaN:NaN` — shown on the **guest display** and every
  control page, until someone hits reset
- `{"action":"add","seconds":1e15}` gives `16666666666726:40`

**Why it matters:** any buggy or hostile client can wedge a live game's clock,
and admitting remote clients is the entire point of Phase 5. `isRed` also stops
working, since `NaN < 0` is false.

**Fixed by** `parseAdjustment()`: requires an actual finite `number` (no
coercion — `null`, `true`, `{}`, `"abc"` are all rejected rather than turned
into a surprise), truncates to whole seconds, and **rejects** anything beyond
±24 h. Rejecting rather than clamping was deliberate: the first attempt clamped,
which turned `1e15` into a perfectly finite but equally absurd 25-hour clock on
the guest display. `clampClock()` then runs after every mutation as a backstop,
so the room can never hold a non-finite `totalSeconds`.

**Verified after the fix:** `"abc"`, `1e15`, `null`, `true`, `{}`, `NaN`,
`Infinity`, `-1e9` and `86401` all leave the clock untouched at `60:00`; `86400`
(the boundary) is accepted; and normal `±60`/`±120`/`reset` are unaffected.

---

## P2 — Filesystem errors leak absolute paths and break the response contract

- [ ] Fixed

`create-clue-file` in `server/localServer.js` calls `fs.writeFileSync` with no
try/catch and without ensuring the room folder exists.

**Reproduced:**

```
create-clue-file(room, "x".repeat(300))   -> ENAMETOOLONG ... '/Users/<user>/.../data/rooms/default/xxx.json'
create-clue-file(<room whose folder was deleted>, "x.json") -> ENOENT ... full absolute path
```

Every other failure in that module returns `{success: false, error}`; these
throw, so the reply is `ok: false` with a **filesystem path** in the message. A
client checking `result.success` gets `undefined`.

**Fix:** `target.ensureFolder()` before writing; wrap in try/catch; return
`{success: false, error: "<short message>"}` without the path. Audit the other
handlers for the same pattern.

---

## P3 — `create-clue-file ".."` creates a hidden file

- [ ] Fixed

The name check only rejects `/` and `\`. `".."` becomes `"...json"` — a valid
filename that is **invisible to plain `ls`** (leading dot) — and is then
assigned as the room's clue file.

**Fix:** reject names that are `.`/`..`, start with a dot, or are not a plain
`<name>.json`.

---

## P3 — Windows-reserved names are accepted as room ids

- [ ] Fixed

`create-room "con"` produced `data/rooms/con/`. On Windows — which the venue
runs — `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9` and `LPT1`–`LPT9` are reserved
device names and cannot be used as file or folder names.

**Fix:** reject those ids (case-insensitively, with or without an extension) in
`isValidRoomId()` in `server/room.js`, and apply the same check to clue file
names.

---

## Deferred — noted, not defects today

- **Room names are free text.** `<script>x</script>` is accepted as a name.
  Every render path checked uses `textContent`, so this is **not** XSS today,
  but it should be validated/escaped before untrusted clients exist.
- **`control_section/secondWindow.js` sets clue text via `innerHTML`** (to
  support `<br>`). Operator-authored today; becomes a genuine XSS surface once
  remote clients can send clues. Phase 5 should sanitise or switch to a safe
  line-break rendering.
- **Long room names** truncate the id to 64 chars but store the full name.
  Cosmetic.

---

## What held up

Proven working — do not re-test these from scratch:

- **Room-id traversal is safe.** `"../../etc"` slugifies to `etc` and stays
  inside `rooms/`. `".."` and `"!!!"` are rejected outright.
- **Room targeting is validated.** `room=../default` and unknown room ids are
  rejected on both invokes and events. An empty room falls back to the active
  room (intended Phase 1 compatibility).
- **`assign-clue-file`** rejects path separators, absolute paths, and files that
  are not in the room folder.
- **Malformed input does not take the server down** — non-JSON frames, `{`,
  missing `channel`/`id`, unknown channels, and events with no payload were all
  survived; the server answered normally afterwards.
- **No timer interval leak.** 50 rapid `start` commands produced exactly ~2
  seconds of elapsed time over 2 seconds — the guard in `startInterval()` holds.
- **No client-set leak.** 100 concurrent clients (control/display/preview),
  abruptly `terminate()`d rather than closed cleanly, returned the room's client
  counts to baseline.
- **Large payloads.** A 2 MB clue was absorbed without incident.
- **Static allowlist holds.** `/package.json` and `/.env` still 404, as do
  encoded traversal attempts against `/media/`.

---

## Re-running these tests

Scripts were ad-hoc Node clients using the project's own `ws`:

```bash
cd ScreenGod
NODE_PATH="$PWD/node_modules" node <script>.js
```

They connect to `ws://127.0.0.1:4173/ws?role=control`, send `invoke`/`event`
envelopes, and read replies. **Testing mutates real room data** — it created
junk rooms and rewrote `default`'s config. All of it was cleaned up afterwards,
but prefer a throwaway room, and check `git status` plus `data/rooms/` when
finished.


---

## New: upload endpoint is a Phase 4 blocker

- [ ] Gated behind authentication before the LAN bind

`POST /upload/<roomId>` was added so media can be added from the admin page and
the clue-image picker (a native file dialog cannot work for a remote operator —
there is no file picker on the server PC). It writes into the room's folder.

While the server is bound to `127.0.0.1` this is harmless. **The moment Phase 4
binds the LAN without authentication, it is an unauthenticated remote
file-write on the venue's server PC** — strictly worse than the read bugs fixed
above. It must ship behind the control-role auth that Phase 4 already requires.

Controls already in place (verified):

| Attempt | Result |
|---|---|
| `../escape.png`, `dir/photo.png`, `..\win.png` | 400 — any name carrying a path is rejected outright, not silently stripped |
| `evil.html`, `evil.js`, `no-extension` | 400 — extension allowlist (media + `.json` only) |
| `config.json`, `ha-links.json` | 400 — cannot clobber a room's bookkeeping |
| `.hidden.png` | 400 — no hidden files |
| `con.png`, `NUL.mp4` | 400 — Windows reserved stems |
| 200-char name | 400 — length cap |
| duplicate name | 409 with `exists: true`, or auto-renamed in `onExists=rename` |
| unknown room | 404 |
| oversize | 413 — 512 MB cap, enforced on both `Content-Length` and the actual stream |

The extension allowlist is the security-critical one: room folders are served
from `/media/` **on the same origin as the control page**, so an uploaded
`.html`/`.js` would be stored XSS with a path to controlling every room.

Uploads stream to a `.part` temp file and are renamed on success, so an aborted
upload cannot leave a half-written file that looks usable, and the final path is
re-checked with `containedRealPath()`.
