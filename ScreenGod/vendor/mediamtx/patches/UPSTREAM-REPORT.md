# Draft bug report for bluenviron/mediamtx

Not yet filed. Post at <https://github.com/bluenviron/mediamtx/issues>, then record the
issue URL in `../PATCHES.md`.

Everything below the line is the report body.

---

**Title:** `MediaMTXWebRTCReader.close()` does not delete the WHEP session, leaking a
reader per reconnect

### Description

In the bundled WebRTC reader (`reader.js`, v1.20.1), `close()` and the internal
`#handleError()` disagree about session teardown:

- `#handleError()` deletes the WHEP session resource on the server before restarting.
- `close()` closes the `RTCPeerConnection` but never deletes the session.

Because `close()` is the method an application calls to deliberately stop a reader, a
client that manages its own reconnection — closing the reader on error and creating a new
one — leaks one server-side session per reconnect. MediaMTX keeps each orphaned session in
state `read` and goes on packetising and sending the stream to a peer that no longer
exists.

### Impact

Observed in an application showing four camera tiles, each with its own reader, where the
application closes a reader on first error and runs its own reconnect rather than relying
on the reader's internal 2s retry:

- **12 live sessions for 4 cameras**, visible in `/v3/webrtcsessions/list`.
- Each orphaned session still sending **~88 KiB/s**.
- Still present **17 minutes** after the last of them was created; the count never decayed.

The wasted egress and packetisation scale with reconnect count, so a long-running display
degrades over hours rather than failing outright — which makes it easy to miss.

### Second, related defect: the DELETE does not survive page teardown

Issuing the session `DELETE` with a plain `fetch()` is not sufficient during `pagehide`:
the browser cancels in-flight requests when the page goes away, so simply closing the tab
left four sessions behind in our testing. The request needs `keepalive: true`:

```js
fetch(sessionUrl, { method: "DELETE", keepalive: true });
```

This applies to `#handleError()`'s existing DELETE as well, not only to the one missing
from `close()`.

### Suggested fix

In `close()`, delete the session resource as `#handleError()` already does, fire-and-forget
so a failed DELETE cannot throw out of `close()`:

```js
if (this.#sessionUrl !== null) {
  const sessionUrl = this.#sessionUrl;
  this.#sessionUrl = null;
  fetch(sessionUrl, { method: "DELETE", keepalive: true }).catch(() => {});
}
```

### Third case: close() during an in-flight offer

If `close()` runs while the WHEP `POST` in `#sendOffer()` is still in flight,
`#sessionUrl` is `null` at close time, so there is nothing for `close()` to delete — and
`#sendOffer()`'s `.then` then assigns `#sessionUrl` unconditionally, with no state guard
before the assignment. `#setAnswer()` throws `"closed"`, `#handleError()` does nothing
because the state is no longer `"running"`, and that session leaks too.

The window is one round trip, but it is exactly what a user rapidly opening and closing a
stream produces. A state check after the assignment in `#sendOffer()`'s `.then` closes it.

### Spec note

RFC 9725 (WHEP) has the client terminate a session by sending `DELETE` to the resource
returned in the `Location` header of the `POST` response, which is what makes the current
`close()` behaviour a protocol-level omission rather than only a resource-usage issue.

### Environment

- MediaMTX v1.20.1, bundled `reader.js`
- Electron 34 renderer (Chromium) and the same code in a normal browser tab
- Four RTSP substream paths ingested from a single IP camera, read over WebRTC/WHEP from
  `127.0.0.1`
