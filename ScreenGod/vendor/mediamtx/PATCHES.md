# Local patches to vendored MediaMTX files

`reader.js` is upstream MediaMTX code (bundled with v1.20.1) and ScreenGod carries a
local patch against it. **A MediaMTX upgrade will silently revert that patch** unless the
procedure below is followed.

Three files exist for this reason:

```text
reader.js                                  the patched file the app actually loads
reader.upstream.js                         the pristine upstream v1.20.1 file
patches/0001-whep-delete-session-on-close.patch    the diff between them
```

`npm run check:vendor` (wired in as npm's `prebuild`, so it runs before
`electron-builder`) fails the build if the patch markers are missing from `reader.js`.
That check is the backstop — it turns a silent revert into a build failure. Do not delete
it.

## What the patch fixes

**The bug.** Upstream's `close()` closes the `RTCPeerConnection` but never deletes the
WHEP session on the server, while the internal error path `#handleError` does. MediaMTX
keeps the session in state `read` and goes on packetising and sending the stream to a peer
that no longer exists, so every reconnect leaves one more reader behind.

Observed during Phase C7: **12 live sessions for 4 cameras, each still sending
~88 KiB/s, 17 minutes after the last of them was created** — constant across every
sample, never decaying. After the patch: 4 readers and 4 sessions held in 114 of 114
samples across 28m21s.

It hits ScreenGod especially hard because `control_section/cameras.js` deliberately closes
the reader on first error and runs its own reconnect instead of reader.js's internal 2s
retry, so **every** ScreenGod reconnect went through the leaking `close()` path and never
through `#handleError`.

**The fix.** `close()` now issues the session `DELETE` — the same thing `#handleError`
already did — with `keepalive: true`, because a plain `fetch()` is cancelled when the page
goes away, which had been leaving 4 sessions behind on a closed tab. It also nulls `#pc`,
`#restartTimeout`, `#offerData` and `#queuedCandidates`.

A second hunk in `#sendOffer` covers the case where `close()` runs while the WHEP `POST`
is still in flight. **That hunk is UNTESTED** — it was written away from the camera
network. Verify it before trusting it.

## Why it cannot live in ScreenGod's own code

`#sessionUrl` is a class-private field. Private fields are scoped to the class body, so it
is unreachable from a subclass, from a wrapper, and from `control_section/cameras.js`.
The alternatives were considered and are worse:

- Sniffing `window.fetch` for the WHEP `POST`'s `Location` header and deleting from
  ScreenGod's own close path — couples ScreenGod to reader.js's internal HTTP shape and
  breaks on a vendor bump *just as silently*, with more code.
- Reaping stale sessions through the MediaMTX Control API — a cleanup daemon, not a fix,
  and it cannot tell a stale session from a live one: they all come from `127.0.0.1` on
  the same paths.
- Writing ScreenGod's own WHEP client — more surface, and it would still need this exact
  `DELETE`.

## Upstream

The bug is upstream's: `close()` and `#handleError` disagree about session teardown, and
WHEP (RFC 9725) has the client `DELETE` the session resource to terminate. It should be
reported to <https://github.com/bluenviron/mediamtx>, covering both the asymmetry and the
`keepalive`/pagehide point. A draft report is in
`patches/UPSTREAM-REPORT.md`.

```text
Upstream issue: (not yet filed — add the URL here once it is)
```

## Procedure for a MediaMTX upgrade

1. Replace **both** `reader.js` and `reader.upstream.js` with the new upstream file.
2. Check whether upstream has fixed the bug. If `close()` now deletes the session, **drop
   the patch**: delete `patches/0001-whep-delete-session-on-close.patch`, delete the
   marker requirement from `scripts/check-vendor.js`, and record it in `CAMERA_PLAN.md`.
3. Otherwise re-apply the patch, from the repository root:

   ```bash
   git apply ScreenGod/vendor/mediamtx/patches/0001-whep-delete-session-on-close.patch
   ```

   If it no longer applies cleanly, diff the new `reader.upstream.js` against the old one
   to see what moved, port the two hunks by hand, and regenerate the patch file.
4. Regenerate the patch so it is a diff against the *new* upstream:

   ```bash
   git diff -- ScreenGod/vendor/mediamtx/reader.js > \
     ScreenGod/vendor/mediamtx/patches/0001-whep-delete-session-on-close.patch
   ```

5. Confirm the guard passes:

   ```bash
   npm run check:vendor
   ```

6. Verify against real cameras that session count returns to the camera count after
   closing the wall — the observable this whole patch exists to protect.
