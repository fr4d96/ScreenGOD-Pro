# Relay (LonHand) integration plan

Bringing the LonHand relay boards into ScreenGod, so the game master stops
alt-tabbing to "LonHand for Windows V1.2.4" mid-game.

Structured like CAMERA_PLAN.md: phases, each one landable on its own.

## What the venue actually has

Corrected 2026-09-09 from a photograph of the live LonHand Windows app on the
venue PC. This supersedes the assumptions in the older Escape Quest repo's
`docs/relay-map.md`, which were written before anyone had seen the app.

### THREE boards, one per room - not one shared board

| Device name in app | MAC | State when photographed |
|---|---|---|
| Gold Heist | D8-B0-4C-B3-67-E8 | Disconnected |
| PoW Room 2 | D8-B0-4C-C6-8E-60 | Disconnected |
| Jackpot Room 3 | D8-B0-4C-B3-78-97 | Disconnected (reachable at 192.168.178.48 on 2026-09-10) |

The old relay-map.md said "16 channels are shared across every room - one board
is a single point of failure for the whole venue". That is WRONG, and wrong in
the reassuring direction: a board failure takes out one room, not three. It
also settles the capacity question that document left open, and it means board
identity belongs in the ROOM's folder, which is exactly where ScreenGod already
puts per-room device config (see camera/cameraConfigStore.js).

All three read "Disconnected" in the photo, and the app header reads
"Unlogged". Unknown whether that is because the boards were off, the venue
network was not reachable from that PC at that moment, or the app must be
logged in before it connects. Settle on site - do not assume the boards are
dead.

### Channel names, read off the app's Output column

For the selected device (PoW Room 2, highlighted). Photograph shows six before
the list scrolls:

  Horse Heads, Card Readers, Piano Door, BOMB, Pedastal [sic], DARE

These are LABELS ONLY. The photo does NOT show channel numbers, and list order
in the vendor app is display order, which may have been reordered or renamed by
whoever set it up. **Do not infer that Horse Heads is channel 1.** The number
for each name has to be read out of the app's edit view or confirmed by firing
a channel on the bench.

"Piano Door" is a CABINET MAGLOCK - corrected by Fred, 2026-09-10. It is a
magnetic lock holding a cabinet shut, driven by the relay board. Not a piano
lid, and not a door a player walks through.

That distinction does two separate jobs, and they should not be confused:

**For safety, it is not a door.** No human passes through a cabinet, so it
carries no egress or Building Code weight and the gate at the foot of this file
does not apply to it. But it is no longer true that the venue has no egress
doors on these boards - see below. Piano Door is simply not one of them.

**For behaviour, it is not a prop either.** This is the part that matters to
the code. Every other channel seen so far is momentary - fire it, something
happens, done. A maglock is *held*: energised continuously for the whole game
to keep the cabinet shut, then de-energised to open it. Which means:

  * It is driven with `setOutput`, not `pulseOutput`. The driver's 30-second
    pulse cap is irrelevant to it - and must not be "fixed" by someone who
    assumes a maglock needs a long pulse.
  * It has a RESTING STATE, which nothing else here does. At game start and at
    reset, something has to energise it. A prop that nobody fires is simply a
    prop that did not fire; a lock that nobody energises is an open cabinet.
  * A power cut opens it. Maglocks hold only while powered, so a blip on the
    board frees the cabinet and it stays free until re-energised. Harmless for
    safety, but it can hand a team a puzzle's contents early, and nothing in
    software will notice - the protocol is write-only.

Hence `kind: "lock"` and `restingState` in the config store, and hence the
requirement on R4 below: the service must re-assert every lock's resting state
at game start, because the board cannot be asked what state it is in.

Naming: a lock is `lock.piano-door`, not `prop.piano-door`.

Each output row in the vendor app carries a clock icon and a padlock icon
alongside its power button, so the board (or at least the app) supports timed /
momentary firing per channel. That matches `pulseOutput` in the ported driver.

### Protocol probe: there is no status read. 2026-09-10

Authorised by Fred, no game running, probed against Jackpot Room 3. Conclusion
first: **the board cannot be asked what state it is in.** openHAB's note - "Any
status-read command exists? *expected: no*" - is correct.

#### The frame format, now fully understood

    55 aa | LEN(2) | PAYLOAD(LEN) | SUM        request
    aa 55 | LEN(2) | PAYLOAD(LEN) | SUM        response

`SUM` is the sum of the LEN bytes and the payload. That single rule reproduces
every known frame exactly, which is what made a systematic probe possible - the
old "checksum of bytes 2..6" reading was a special case of it for a 3-byte
payload, and the response's "2..7" was the same rule for a 4-byte one.

The switch payload is `[00] [STATE] [CHANNEL]`, so the byte that looked like
part of a fixed preamble is a COMMAND CODE, and `00` is "switch".

#### What the probe found

| Sent | Response | Reading |
|---|---|---|
| single-byte payload, cmd 0x01-0x08 | silence | unknown commands are ignored |
| empty payload | silence | same |
| cmd 0x01-0x04, switch-shaped | `...ff 00` | `0xff` is an error marker |
| state 0x00 | `...ff 00` | invalid state, same marker |
| **state 0x03** | switch-shaped ack, ch1 went on -> off | **almost certainly TOGGLE** |
| **state 0x04** | `00 84 00`, IDENTICAL for all 8 channels | **ALL OFF - it drops every relay on the board.** Identical for all 8 because it is not a per-channel command. NOT a constant, NOT a read. See the 2026-09-17 correction. |
| state 0xff | silence | |
| channel 0x00 | `00 00 00` | a different error shape |

> **Do not send state 0x04 to a board.** The row above originally read
> "accepted, ignores the channel, returns a constant. Not a read." That was
> wrong, and on 2026-09-17 it was acted on and unlocked a whole room. Every
> state byte in this table other than 0x01 and 0x02 should be treated as a
> write until proven otherwise, and probed only on a bench board with nothing
> wired to it.

Two things worth keeping:

**"NO" is purely an authentication rejection.** Before the handshake the board
answers NO to everything. After it, an unrecognised command draws SILENCE
instead. So a NO means "you are not logged in", never "that command was
malformed" - which is the opposite of how the code first read it.

**State 0x03 looks like toggle.** Deliberately NOT adopted: this system always
knows which state it wants, and "set to on" is unambiguous where "flip it" is
only correct if your idea of the current state is right. Toggle is the command
for a UI that has no memory. Ours has one.

#### What this means for the refresh button

It stays as it is - a read of ScreenGod's own record, which since the
acknowledgement work carries what the BOARD said when each channel was last
commanded. There is no better available.

The closest thing to a genuine read is to RE-ASSERT: send each channel the
state you believe it is in and read the acknowledgement. That does not tell you
what the board was doing beforehand, but it does guarantee that afterwards the
board and ScreenGod agree - which for a maglock is the thing that actually
matters. The lock sweep already does exactly this.

Only a sensor closes the remaining gap, and that is the same reed switch the
door rules have been waiting on since the beginning.

#### Side effect, and how it was cleared

The state-0x03 probe toggled channel 1 - 4 Disks Door - from locked to
released, out of band, so ScreenGod's memory disagreed with the board. Cleared
immediately by re-asserting every channel to its resting state through the
app's own path, so the audit records it and the memory matches. All eight
confirmed locked afterwards.

That is worth noting as a hazard of probing at all: a protocol experiment
changes real hardware, and the record of what changed lives outside the system
that is meant to know.

### Channel map: Gold Heist

Read off the vendor app's Output column, 2026-09-10, and configured into
`data/rooms/default/relay.json` - Gold Heist is the `default` room.

Board: **192.168.178.123**, MAC **D8-B0-4C-B3-67-EB**, answers "OK" to the
handshake. Port 8899 open, 30000 closed, port 80 the same Ralink config page.

| Ch | Vendor label | Configured as | kind | Notes |
|---:|---|---|---|---|
| 1 | ChestTop | `lock.chest-top` | lock | |
| 2 | Vault Door | `door.vault` | door | gated |
| 3 | *(shows only "3")* | `unknown.channel-3` | door, **disabled** | never named by whoever set the board up |
| 4 | Desk drawer | `lock.desk-drawer` | lock | |
| 5 | Keys box | `lock.keys-box` | lock | |
| 6 | Bookshelf | `lock.bookshelf` | lock | **see below** |
| 7 | ChestSide | `lock.chest-side` | lock | |
| 8 | Exit | `door.exit` | door | gated. Almost certainly the egress door |

The five locks were asserted and **confirmed by the board**. The three gated
channels were skipped, as designed.

#### Channel 3 has no name

The vendor app shows "3" where every other row has a label, so nobody ever
named it. It is configured **disabled AND typed as a door**, which means two
separate deliberate acts are needed before it can be driven: enable it, then
sign it off. That is the right amount of friction for a channel whose purpose
nobody knows - it may be unused, or it may be wired to something that was never
written down.

#### Bookshelf is the row to check

Classified `lock`, because "Bookshelf" names furniture rather than a passage.
But a bookshelf that swings open into another room is a standard escape-room
build, and if this one does, it is a door and belongs behind the gate. Worth
thirty seconds of looking.

The same reasoning put Vault Door and Exit behind the gate: both name something
a person goes through.

#### The MAC was misread from the photograph. Again.

Transcribed as D8-B0-4C-B3-67-**E8**; ARP says D8-B0-4C-B3-67-**EB**. That is
**two out of two** boards where the photograph's last byte was wrong - Jackpot
was ...78-94 for ...78-97.

**PoW Room 2's D8-B0-4C-C6-8E-60 should now be treated as wrong until ARP says
otherwise.** Two for two is not a coincidence; it is a legible limit of reading
hex off a photographed screen. Get that one from the LonHand app directly, or
from `scripts/relay-bench.js arp` once the board has been talked to.

#### Channel numbers are still inferred

Nothing on this board has been fired to confirm which physical channel a label
sits on. The order is taken from the vendor app's list, and on Jackpot that
order proved right for channel 1 - the only row anywhere that has been
confirmed by watching something move. Everything else, on both boards, is a
well-supported inference.

### Channel map: Jackpot Room 3

Read off the vendor app's Output column, 2026-09-10, and configured into
`data/rooms/jackpot/relay.json`. That file is gitignored - it is venue runtime
state, like camera config - so this table is the version-controlled record.

| Ch | Vendor label | Configured as | kind | Number | Kind |
|---:|---|---|---|---|---|
| 1 | 4 Disks Door | `door.4-disks` | door | **CONFIRMED** | **CONFIRMED** |
| 2 | Map/Kitchen | `door.map-kitchen` | door | inferred | **GUESSED** |
| 3 | Star/Moon | `lock.star-moon` | lock | inferred | assumed |
| 4 | 5 Switches | `lock.5-switches` | lock | inferred | assumed |
| 5 | Mirror | `lock.mirror` | lock | inferred | assumed |
| 6 | Safe Room Do... | `door.safe-room` | door | inferred | from the name |
| 7 | Safe | `lock.safe` | lock | inferred | assumed |
| 8 | Main Ent/Exi... | `door.main-entrance-exit` | door | inferred | from the name |

#### What is actually established, and what is not

**Channel 1 is the only confirmed row, in both columns.** It was fired from
this repo and Fred heard it click, and he has confirmed it is a door.

**Every other channel number is inferred from list order.** The vendor app's
Output column is a display order, not a guarantee. It is a well-supported
inference rather than a pure guess - channel 1 sits first in the list and is
confirmed - but one board being reordered by whoever set it up would break the
whole table. A sweep confirms it; nothing else does.

The consequence of a wrong number differs by kind, which is why the doors being
gated matters: a wrong number on a door cannot fire at all, while a wrong
number on a lock releases the wrong cabinet.

**Two labels were truncated in the app** - "Safe Room Do" and "Main Ent/Exi" -
and have been expanded to the obvious readings. Confirm them.

#### The classifications, and how much to trust each

  * **`door.4-disks`** - Fred confirmed it is a door.
  * **`door.main-entrance-exit`** - almost certainly the venue's egress door,
    and therefore the single most safety-relevant channel on this board. It is
    gated, and it should be the first row filled in below.
  * **`door.safe-room`** - named as a door; a safe ROOM is somewhere a person
    stands, so treated as one.
  * **`door.map-kitchen`** - **the least confident row here.** "Map/Kitchen"
    reads like a doorway between two areas, but Piano Door on another board
    turned out to be a cabinet, so the word proves nothing at this venue.
    Classified as a door DELIBERATELY, because being wrong that way costs a
    settings edit while being wrong the other way unlocks a door with no
    sign-off. Change it to `lock` once somebody has looked at it.
  * **`lock.*`** - Star/Moon, 5 Switches, Mirror and Safe are assumed to be
    held maglocks on cabinets and props, matching every other channel seen at
    this venue. Each is a Lock/Release toggle; there is no Fire control any
    more (see the 2026-09-14 note).

**Nothing on channels 2-8 has been fired.** Only channel 1 was authorised, and
only channel 1 has been switched.

### SOLVED. The protocol works, and the board acknowledges. 2026-09-10

Channel 1 on Jackpot Room 3, switched from this machine and confirmed by the
board itself. The full exchange:

    connect
    -> "<password>\r\n"                          CRLF specifically
    <- "OK"
    -> 55 aa 00 03 00 02 01 06                   ch1 ON
    <- aa 55 00 04 00 82 01 01 88                board: ch1 is on
    -> 55 aa 00 03 00 01 01 05                   ch1 OFF
    <- aa 55 00 04 00 81 01 00 86                board: ch1 is off

**The request encoding was right all along.** openHAB's reverse-engineering,
including the ambiguous checksum, is correct: sum of bytes 2..6, the
zero-indexed reading. The frames this repo has been generating since the port
are byte-for-byte what the board wants. What was missing was the handshake and,
far more importantly, the fact that anyone was listening.

#### The handshake is exact

`password\r\n` and nothing else. Verified against a real board: the same
password with a bare LF is answered **NO**, and with no terminator at all is
answered **NO**. Only CRLF is answered **OK**. Sending the
password and the frame in a single write is also answered NO, so the board
wants them as separate reads - which is the coalescing hazard this plan flagged
after the loopback test, now confirmed as real and load-bearing.

#### The response format

    aa 55 00 04 00 [0x80|STATE] [CHANNEL] [RESULTING STATE] [CHECKSUM]

  * `aa 55` is the request header reversed.
  * Byte 5 is `0x80` OR'd with the state byte we asked for, so it says which
    command is being acknowledged rather than what happened.
  * Byte 7 is the resulting state in a DIFFERENT alphabet from the request:
    1 = on, 0 = off, not the request's 0x02/0x01.
  * The checksum is the sum of bytes 2..7 - one byte wider than the request's
    2..6. Verified against both observed frames.

#### What this changes

**A command can now be confirmed.** The board reports the channel it acted on
and the state it believes that channel is in. Outcomes gained a fourth value,
`confirmed`, above `sent` - which survives for a transport that acknowledges
nothing. An acknowledgement naming a DIFFERENT channel is treated as a failure:
it means the frame or the board is not what we think, and accepting it quietly
would make the log actively misleading.

**It does NOT change the door rules.** An acknowledgement proves the board
received a command, understood it, and believes a channel changed. It is not
proof a relay physically moved, that a maglock released, or that a door opened.
A board reporting channel 3 off cannot tell you the cabinet swung open. Every
rule in the safety gate stands, and the reason is unchanged: there are no
sensors.

### THE BOARDS ARE NOT WRITE-ONLY. They answer. 2026-09-10

The single most important thing learned so far, and it contradicts a premise
written into every file in `relay/`.

Fred fired channel 1 on Jackpot Room 3. Nothing clicked. The bench tool
reported success, because our transport wrote the frame and never looked at the
socket again. It turns out the board had been answering all along:

    connect, send NOTHING            -> (no reply)
    plain text "hello"               -> 4e 4f   "NO"
    a single 0x00 byte               -> 4e 4f   "NO"
    a well-formed frame for ch1      -> 4e 4f   "NO"
    a frame with a corrupt checksum  -> 4e 4f   "NO"
    only the 5-byte header           -> 4e 4f   "NO"

**Every input draws "NO". Connecting silently draws nothing**, so this is a
response to input, not a banner.

#### What follows

**1. The transport was lying.** `relay/lonhandTcp.js` resolved as soon as the
write completed and never read the socket, so a board actively refusing every
command was reported to the operator as a successful send. That is exactly the
false confidence the rest of this feature exists to prevent, sitting in the one
file that touches hardware. Fixed: it now reads the reply and treats "NO" as a
failure with an actionable message.

**2. "Write-only" is wrong, and it is written everywhere.** Comments in
`lonhandProtocol.js`, `lonhandDriver.js`, `relayService.js`, `relayHandlers.js`
and the panel all state that the board never acknowledges anything. That was
inherited from openHAB's notes and is false for these boards. The UI rules it
justified are still right for a different reason - a reply proves the board
ACCEPTED a command, never that a relay physically moved or that a door opened -
but the stated reason has to change, and honestly.

**3. A blanket refusal points at authentication.** The vendor app showed
"Unlogged"; the board's web UI wants HTTP Basic credentials; and the board
refuses a perfectly well-formed frame exactly as it refuses the text "hello".
The likeliest reading is that nothing is accepted until the board is
authenticated. **The board password is now the blocking unknown.**

**4. An empty password was actively harmful.** `encodeRelayHandshake("")`
produces a bare CRLF - two junk bytes written ahead of every frame. Harmless if
the board parses commands, actively wrong if 8899 is a transparent serial
bridge, which a Ralink module's usually is. The transport now sends no
handshake at all when there is no password.

**5. Still unknown: what acceptance looks like.** "NO" is a refusal. Whether a
board that accepts a command replies "OK", replies nothing, or something else
cannot be learned without the password. Until then, treating "no refusal within
the grace window" as success is the best available reading, and the code says
so rather than pretending it is confirmation.

### A board answered. 192.168.178.48, 2026-09-10

The first contact with real hardware. Fred supplied the address; everything
below was measured from this Mac, read-only. Nothing has been switched.

| Fact | Value |
|---|---|
| Address | 192.168.178.48 |
| MAC (from ARP) | D8-B0-4C-B3-78-97 |
| TCP 80 | OPEN - `Server: Ralink HTTPD`, HTTP Basic auth, realm "DEVICE" |
| TCP 8899 | **OPEN** |
| TCP 30000 | closed (ECONNREFUSED) |
| Web page | `/indexen.html`, 401 without credentials |
| Board clock | reports 2017-05-10 - no NTP, so its own timestamps are useless |

**Port 8899 being open is the first real support for the whole protocol
assumption.** It is the port openHAB's USR-R16-T reverse-engineering names, and
something is listening on it. That is not proof it speaks our 8-byte frames -
only a fire test on an LED settles that - but the alternative worry, that these
boards are UDP-only and the TCP transport is useless, is now much less likely.
30000 being closed also settles which of the two candidate ports to use.

**The board is on the CAMERA subnet.** 192.168.178.x is where the Foscams live
(.40, .41, .42). Worth knowing for the LAN work: relay control and camera video
share a network segment.

**The web UI is a separate management interface, not the control path.** Ralink
HTTPD with Basic auth is the vendor's configuration page. Do not build against
it: it is unauthenticated-by-password only, it is not what the LonHand app uses
for switching, and driving a relay by scraping an HTML form would be a worse
dependency than the documented frame format.

#### It is Jackpot Room 3

The MAC read D8-B0-4C-B3-78-97, which did not match the ...78-94 recorded for
Jackpot Room 3. Confirmed by Fred, 2026-09-10: **the photograph was transcribed
wrong. The last byte is 97.** There is no fourth board; the venue has three, as
the vendor app shows.

    Gold Heist       D8-B0-4C-B3-67-E8
    PoW Room 2       D8-B0-4C-C6-8E-60
    Jackpot Room 3   D8-B0-4C-B3-78-97   at 192.168.178.48

Worth keeping in mind for the two MACs still unverified: they were read off a
photograph of a screen, one of them was wrong, and nothing has yet confirmed
the other two. Read them from the LonHand app itself when convenient rather
than trusting this table.

The tool change stands regardless. `scripts/relay-bench.js arp` reported "none
of the three boards is in this machine's ARP cache" while Jackpot sat there
answering on 8899, because it could only find MACs it had already been told
about. It now also reports anything sharing the vendor prefix. A discovery
command that can only find what it already knows is not a discovery command.

### How the vendor app's power button actually behaves

Described by Fred, 2026-09-10, watching the real app:

  * The power icon is a **toggle**, not a momentary fire button.
  * Lit: the relay is ON, the maglock is **energised**, the thing is **LOCKED**.
  * Press once - the icon goes **grey**, the relay is OFF, the maglock releases,
    and the piano door or the box **opens**.
  * Press again - it relocks.

Three things follow, and each one lands on a different phase.

**1. The polarity is settled: energise-to-lock.** ON means locked, OFF means
open. That is what `restingState: "on"` on a `lock` channel already encodes, so
the store's default is right - but it is a WIRING fact, now observed rather than
assumed, and it belongs in the channel table once the bench run confirms it per
channel. A channel wired the other way would need `restingState: "off"`.

**2. Locks are common here, not exceptional.** Piano Door is one of several -
Fred also describes a small box with maglocks behaving identically. So `kind:
"lock"` is going to be a large share of the channel map, not a special case
bolted on for one cabinet.

**3. The vendor app is tracking state it cannot actually read.** Green versus
grey is not the board reporting in - the protocol is write-only and the board
never reports anything. It is the app remembering what it last SENT. Which is
fine, and is genuinely what a GM needs to operate a toggle, but it is worth
being clear-eyed that the colour is a memory, not a measurement. If the board
loses power, the app goes on showing green over an unlocked cabinet.

> Contradicted 2026-09-17. Fred pressed refresh in the vendor Control app and it
> showed the true state of the board. Whatever it uses to do that, this paragraph
> is not a safe thing to rely on. See the 2026-09-17 correction below.

### The boards latch. Closing the software does not drop the relays.

Tested by Fred, 2026-09-10: with the LonHand Windows app **closed**, the
maglocks stay energised and stay locked.

That is worth writing down, because it settles a question the code was hedging
against and it changes what the risk actually is.

**What it means.** The board holds its own relay state. It does not need a
client connected to keep a channel closed - the software sends a command, the
board latches it, and it stays latched until something tells it otherwise or
the board loses power. The controlling program is a remote control, not a
life-support machine.

**What it validates.** The "hit and run" transport in `relay/lonhandTcp.js` -
connect, send, close, one connection per command - is the right shape. There is
no reason to hold a socket open, and holding one would only create the
one-client contention the bench sign-off worries about.

**What it does NOT mean.** The resting-state requirement on R4 still stands,
but the thing it protects against is narrower than first written. Closing
ScreenGod is now known to be safe. Losing power to the BOARD is not - a maglock
holds only while energised, so a blip drops it, and because the protocol is
write-only nothing in software can notice. Re-asserting resting states at game
start is cheap insurance against a board that rebooted since the last game.

### The protocol assumption is shakier than the driver admits

The ported driver assumes: TCP to a known host:port, plaintext password, then
8-byte frames. That came from the openHAB community's USR-R16-T
reverse-engineering, not from vendor documentation, and nobody has yet watched
it work against these boards.

The photograph raises a specific doubt. The vendor app addresses boards by
**MAC address**, not by IP. That strongly implies a UDP discovery or control
layer that our TCP-only transport knows nothing about. Two possibilities:

  1. The app broadcasts to discover each board's IP, then talks TCP. Our
     transport works once it is told the IP.
  2. The app does everything over UDP. Our transport does not work at all.

This is cheap to settle and expensive to guess wrong about: run Wireshark on
the venue PC, press one button in the LonHand app, read the capture. Until that
happens the TCP transport is a hypothesis. The driver is built against a
swappable transport seam precisely so that finding out it is UDP costs one new
file and no changes to game logic.

MAC prefix D8-B0-4C is worth an IEEE OUI lookup on site; it may name the actual
board vendor and lead to real documentation.

### If the frames are sent but the LED does not blink

Verified 2026-09-09 against a fake board on loopback: the bench tool and the
TCP transport put exactly the right bytes on the wire -

    connection 1:  68 75 6e 74 65 72 32 0d 0a        "hunter2\r\n"
                   55 aa 00 03 00 02 03 08           ch3 ON
    connection 2:  68 75 6e 74 65 72 32 0d 0a 55 aa 00 03 00 01 03 07

Note connection 2: the handshake and the frame arrived COALESCED into a single
17-byte TCP segment, because the transport writes both back-to-back without
waiting for anything in between. Connection 1 happened to deliver them as two
segments. Which one you get is down to timing, not intent.

That is fine if the board reads a byte stream. It is NOT fine if the firmware
expects to read the password, process it, and then read a command - some
serial-to-ethernet firmware does exactly that. So if the bench test reaches the
board cleanly and the LED still does not blink, this is the first suspect, not
the checksum. The fix is a short delay or a drain between the two writes in
relay/lonhandTcp.js.

The second thing to notice is that a single pulse opens TWO connections, one
per frame. That is the intended "hit and run" pattern, but it does mean the
board sees a connect/disconnect for every single relay command.

## Phases

Each phase is landable on its own and leaves the app working. The order is not
arbitrary: R3 has a hard dependency on R2, because a config store whose channel
numbers are guesses is worse than no config store at all.

### R1 - Port the driver. DONE

`relay/lonhandProtocol.js`, `relay/lonhandDriver.js`, `relay/lonhandTcp.js`,
plus tests. 44 cases under `node --test`, no new dependency, no socket opened in
any test. Drives nothing; nothing in `main.js` reaches it.

### R2 - Bench and capture tool. RUN, AND THE PROTOCOL IS PROVEN

`scripts/relay-bench.js`. Runs on the venue PC with plain Node - no Electron,
no install. Verified end to end against a fake board on loopback.

**This phase is not finished until it has been run at the venue.** It answers
the three questions everything downstream depends on:

  1. What IP is each board on? (`arp`)
  2. Do they speak TCP, and on which port? (`probe`, else `discover`/`listen`)
  3. Is the frame encoding right? (`fire` on an LED, then `sweep`)

**Done when:** the channel table earlier in this file is filled in for all three
boards, and an LED has blinked in response to `fire`.

**The protocol half is DONE.** 2026-09-10: channel 1 on Jackpot Room 3 clicked
audibly in response to `fire`, and the board acknowledged both frames. The
encoding, the checksum, the handshake and the response format are all settled -
see below. What remains of R2 is only the mapping: which channel does what, on
each of the three boards.

**If it says UDP instead:** write `relay/lonhandUdp.js` against the same
transport shape (`send(frame)`, `close()`) and pass it where the TCP one goes.
Nothing else in this plan changes. That is what the transport seam is for.

### R3 - Config store. DONE (not yet populated)

`relay/relayConfigStore.js`, modelled directly on `camera/cameraConfigStore.js`
- same split, same reasons, same security posture.

    data/rooms/<roomId>/relay.json        board identity + channel map
    <userData>/relay/credentials.json     board password, encrypted, by room

Identity travels with the room folder so a room stays copyable between machines.
The password does not, because safeStorage ciphertext is bound to one machine
and account - a copied room must arrive DEFINED and NEEDING A PASSWORD, which is
visible and fixable, rather than silently failing to authenticate.

`relay.json` shape:

    {
      "schemaVersion": 1,
      "enabled": true,
      "board": { "name": "PoW Room 2", "mac": "D8-B0-4C-C6-8E-60",
                 "host": "192.168.x.x", "port": 8899 },
      "channels": {
        "lock.horse-heads": { "channel": 1, "kind": "lock", "label": "Horse Heads" },
        "lock.piano-door":  { "channel": 3, "kind": "lock", "label": "Piano Door",
                             "restingState": "on" }
      }
    }

`kind` is `lock` or `door`, and it is not decoration.

**There is no `prop` kind any more** - Fred, 2026-09-14: the venue has no
momentary props, every non-door channel is a held maglock. A stored
`kind: "prop"` loads as a lock (`prop.x` becomes `lock.x`, resting on) and
`relay.json` is rewritten; a `door.*` id stored as a prop is still dropped.

  * `door` is the safety-relevant one: `canFire()` refuses a door that has not
    been signed off, and no configuration gets past that.
  * `lock` means "held, not fired": it has a `restingState` the service must
    re-assert at game start, and the UI shows it as held rather than as a
    button that does something once.

`restingState` is the RELAY state, not the semantic one - for a maglock wired
to energise-to-lock, resting is `"on"`. Which way round it goes depends on the
NO/NC wiring, so it is recorded per channel rather than inferred.

Two things learned the hard way elsewhere in this app apply here:

  * **Give the board a static DHCP reservation.** The channel map is useless if
    the host address moves. Record the MAC in config so a moved board can be
    re-found with `relay-bench.js arp` rather than guessed at.
  * **No `getPassword()`, no `getBoardUrl()`, no accessor of any name that
    could return one.** The store exists so that the IPC layer above it has
    nothing dangerous to expose. The password is decrypted in the main process
    only, at the moment a transport is constructed.

**Done when:** a room's board and channels round-trip through the store, a
password survives a restart, and a room folder copied to another machine
reports "needs password" instead of failing silently.

All three are covered by `relay/relayConfigStore.test.js` (32 cases), along
with the gate itself: an unsigned door refuses to fire however well configured,
and a hand-edited door disguised as a prop is dropped when the file loads.

**No room has a relay.json yet, and none should get one until R2 has run.**
The store is ready; the channel numbers to put in it are still unknown.

### R4 - Relay service. DONE

`relay/relayService.js`. Owns one driver per room, built lazily from the store,
and is the only thing that constructs a transport.

Responsibilities:

  * one driver per room, so a board that is down cannot stall another room
  * `withContext()` per session, so every command records actor and origin
  * an audit sink - one line per command, appended to a per-room file
  * a reachability check, which is a TCP connect and nothing more
  * track LAST COMMANDED STATE per channel, so a toggle can be rendered. It is
    a memory of what was sent, never a reading, and every layer above must keep
    calling it that.

#### Explicitly NOT in R4

Fred's call, 2026-09-10, and the right one: **the relay service does not touch
anything else in ScreenGod yet.** It is a standalone way to drive a board, and
nothing more.

That means no coupling to:

  * the game timer or `server/roomTimer.js`
  * game start, game end or reset
  * clues, `automation/`, or Home Assistant
  * anything that fires a channel on its own

Nothing in R4 sends a command unless a human asked for it. There is no
automatic behaviour of any kind - no startup assertion, no relocking, no
scheduled anything.

> **Superseded 2026-09-12, on Fred's ask.** ScreenGod now asserts every room's
> resting states once at app start (`relay/startupAssert.js`), so a restart
> leaves the rooms in a known state rather than whatever the boards were
> latched to. It is still the only automatic caller: no timer, no game clock.
> `RELAY_ASSERT_ON_STARTUP=false` restores the behaviour described here.

An earlier draft had R4 re-asserting every lock's resting state at game start.
That has moved to R7, where game-lifecycle integration belongs. It was the
wrong phase for it: it would have made the relay service depend on the timer
and the game state machine before the relay service had ever driven a real
board, which is a lot of coupling to build on top of an unproven protocol.

`restingState` stays in the config store, because it is a true fact about a
channel - a cabinet maglock does have a state it rests in. Nothing reads it
until R7. The store exposes `restingStates()` for that day; today it has no
callers, deliberately.

**Reachability is not health.** The protocol is write-only: connecting proves a
socket opened. It does not prove the board is listening to us, that the frames
are understood, or that a relay moved. The service must never report a channel
as `on`. Only `sent`, with a timestamp.

**Done when:** two rooms' boards can be driven independently, one being
unplugged degrades only its own room, and nothing anywhere in ScreenGod calls
into the relay service except a human pressing something.

All three are covered by `relay/relayService.test.js` (35 cases), which drives
the real driver over a recording transport and never opens a socket. Including
the negative one: a test asserts the service has no `assertRestingStates`,
`onGameStart`, `onReset`, `start` or `tick` of any kind, so wiring lifecycle
behaviour in here fails a test rather than passing review.

Still wired to nothing. `main.js` does not construct a RelayService - that is
R5, along with the IPC surface that would give a renderer a way to reach it.

### R5 - IPC and web parity. DONE (not yet exercised in the app)

`ipc/relayHandlers.js`, following `ipc/cameraHandlers.js` and
`ipc/clueHandlers.js`: export plain functions that TAKE THE SERVICE as a
parameter rather than closing over a getter, so `server/localServer.js` can call
exactly the same logic for web clients instead of duplicating it.

Surface: `getRelayConfig`, `saveRelayConfig`, `testConnection`,
`fireChannel`, `getRelayStatus`. (`pulseChannel` was removed 2026-09-14 - a
pulse ends off, which would leave a held maglock unlocked.)

Authorisation is the real work here, and it is heavier than the camera
equivalent. A camera endpoint leaks video. A relay endpoint moves things in a
room with people in it.

  * `ACCESS_TOKEN` gates it exactly as it gates the rest of the LAN surface.
  * Every command is stamped `on-site` or `remote` from the request's origin,
    not from anything the client sends, and that stamp reaches the audit line.
  * Pulse durations were clamped server-side for this. That whole route is
    gone: `relay-pulse` / `relayHandlers.pulseRelayChannel`, with its 5s
    MAX_PULSE_MS clamp, was removed 2026-09-14 - a pulse ends off, which would
    leave a held maglock unlocked. Only `relay-set` reaches a channel over the
    network now. The driver's `pulseOutput` and its 30s cap remain for the
    bench tool's `fire` command, which talks to the driver directly.
  * Nothing that identifies or echoes the board password may travel outward,
    and every error string is scrubbed on the way out, as `safeMessage()`
    already does for cameras.

**Done when:** the same relay call works from the Electron window and from a
LAN control page, with the audit line distinguishing them.

Covered by `ipc/relayHandlers.test.js` (27 cases), including the forging one: a
context whose origin is anything but exactly "on-site" is recorded as remote.

One finding worth keeping. The obvious provenance signal in localServer.js was
already there - `local=1` - and it is WRONG for this. It is a query parameter,
so any browser can set it. It is fine for its actual job (deciding where venue
audio plays) and useless as a security signal. Relay commands use
`auth.isLoopback(req)` on the socket's real address instead, which is why
`isLoopback` is now exported.

The commands that switch a relay (`relay-set`, `relay-prepare`) live in their
own dispatch table, because the ordinary one calls `handler(room, ...args)` and
cannot tell a handler who is asking. (`relay-pulse` was in it too until it was
removed 2026-09-14.) Reads and configuration stay in the ordinary table.

**Not yet exercised in the running app.** The handler layer is tested; the
localServer wiring, the webShim surface and main.js construction are not
covered by automated tests and want a real launch.

### R6 - GM control UI. DONE

`control_section/relay.js` and a stylesheet, alongside `cameras.js` and
`timer.js`.

  * Channels grouped and labelled from config, not hardcoded.
  * **Every channel is a Lock/Release toggle - there is no Fire button any
    more (since retired - see the 2026-09-14 note).** It renders the way the
    vendor app does - a two-state control the GM can see the position of -
    because a GM operating a toggle has to know which way it is currently
    thrown.
  * The toggle shows LAST COMMANDED state and says so. "Locked - as sent 19:42"
    is honest and just as usable; a bare "LOCKED" is a claim the board never
    made. Never ON, never OPEN, never a colour standing in for a fact. The
    board cannot tell us, so the UI must not imply it can. `DoorDisplayState`
    in the Escape Quest repo exists for exactly this distinction.
  * After a ScreenGod restart the commanded state is UNKNOWN, and it shows as
    unknown rather than guessing. The GM relocks or the next game start does.
  * `door`-kind channels are visually distinct. They do NOT confirm before
    firing - removed on Fred's call, 2026-09-10. The moment a GM most needs a
    door released is the moment a dialog is worst, and a trained operator
    pressing a labelled door control has already decided. Friction between an
    operator and an egress door is not a safety feature. The check that stands
    is the sign-off gate: a deliberate configuration act, made once, in front
    of the register and after the power-cut drill.
  * The audit trail is visible to the GM, because "did that fire?" is the
    question they will actually have mid-game.

**Done when:** a GM can run a game without opening the LonHand app.

Built as a modal in index.html, for the reason camera settings is one:
`window.relayAPI` is identical over both transports, so the served browser page
gets the same screen from the same code. Reachable from the "Relays" button
beside Cameras and Documents.

The wording and grouping rules live in `control_section/relayFormat.js` and are
tested (26 cases) - including a test that no state string can contain "is
open", "is locked", "OPEN" or "CLOSED". The DOM half is thin on purpose,
because this project has no browser test runner.

#### R6b - the settings screen. DONE

`control_section/relaySettings.js`, its own modal reached from "Configure" in
the relay panel, matching how the camera wall and camera settings are separate
screens. Board address and password, plus the channel map.

The password follows the camera precedent exactly: a saved one shows a fixed
mask, the mask is never sent, and leaving the field untouched omits the key
entirely so the stored ciphertext is kept.

Sign-off is here, and it is the only place a door channel can be made drivable.
Ticking it asks a confirmation that names what must ALREADY have happened - the
register filled in, the power-cut drill passed, a physical release that bypasses
everything. The gate exists to force that question, not to be impossible: a gate
nobody can open just gets worked around in a text editor, which is worse.

Verified end to end against a real save, then cleaned up: identity landed in
`data/rooms/default/relay.json` with no password anywhere in it, the ciphertext
landed in `<userData>/relay/credentials.json` at 0600, and a MAC typed as
`d8:b0:4c:c6:8e:60` came back normalised to `D8-B0-4C-C6-8E-60`. Every
validation path was exercised through the form: a duplicate physical channel, a
name with no namespace, and a door typed as a prop were each refused with the
store's own message.

### Audit outcomes. FIXED

The gap this replaced: the driver wrote its audit line BEFORE handing the frame
to the transport, so a command that never reached the board appeared in the log
looking exactly like one that did.

Now two lines are written per frame, sharing an `id`:

    { id, outcome: "pending", ... }   before the transport runs
    { id, outcome: "sent", ... }      after it succeeds
    { id, outcome: "failed", error }  after it throws

`RelayConfigStore` is untouched; the folding happens in
`RelayService.readAudit()`, which collapses them to one resolved entry per
frame - last line for an id wins, in command order.

Why two lines rather than one written afterwards: a line written only on
success disappears entirely if the process dies mid-send, and the audit's whole
job is the rare bad case. A "pending" with no resolution is therefore
meaningful rather than corrupt - ScreenGod stopped between writing the intent
and learning the outcome - and the panel renders it as `unknown`, in its own
colour, never rounded to either of the others.

**"sent" still does not mean a relay moved.** It means the bytes left this
machine. Nothing in this system can ever know more than that, and no wording in
the panel may suggest otherwise. What changed is only that "we could not open a
socket" is now distinguishable from "the bytes left", which it was not before.

An entry with no `outcome` at all - written before this existed - reads as
unknown rather than as success. Tested.

#### R6c - the relay strip. DONE

One row across the very bottom of the console, one power control per channel,
so a GM can lock or release anything without opening a panel - the shape the
vendor app's Output column had, in the console the GM already watches.

Spans both grid columns as `.app-section`'s second row, the same shape
`.camera-panel` already uses to pin its control strip to the bottom edge. A
room with no board configured gets no strip at all rather than an empty bar
stealing height from the camera wall.

Three icon states, and only three: **locked** (bright), **released** (dimmed,
because an open cabinet is a solved puzzle rather than an alarm) and
**unknown** (amber - the only state where the icon is not telling you
anything). The honest wording lives in the tooltip, where there is room for it.

Pressing a channel whose state is unknown LOCKS it rather than releasing it.
With nothing known, "put it back where it belongs" is the safer reading of a
press, and releasing something by accident is the worse of the two mistakes.

It shares `relayFormat.js` with the Relays panel, so the two cannot drift on
what a state is called or which way a lock rests.

**The strip runs the lock sweep on page load too.** Fred's call, made twice -
first for the Relays panel, then for load. So a console that has just started
brings the board to a known state without anyone pressing anything.

The consequence, recorded because it is the consequence rather than the
intent: after a ScreenGod restart the service's memory of what it commanded is
empty, so every held channel reads unknown and every one of them is locked -
the venue's main entrance/exit included. A restart mid-game closes a team's
opened cabinets again.

The `onlyUnknown` guard still does real work. It makes the sweep idempotent
across clients: the first page to load locks the unknowns, and every other
control PC, Electron window and browser tab that loads afterwards finds nothing
unknown left and sends nothing. Without it, four clients loading would mean
four rounds of relay commands to the same board.

**That restart-mid-game behaviour is fixed.** The service now rebuilds its
commanded memory from the audit log on first use for a room, so "unknown" means
what it says rather than "we restarted".

There is no second file to keep in step: the audit is already a durable,
append-only record of every command and how it turned out, so replaying it IS
the memory. Newest entry per channel wins; the board's own reported state beats
what we asked for; and a failed or unresolved entry lands as unknown rather
than being skipped, because skipping would leave an older and more confident
entry standing.

Proved end to end against the real board: Safe was released, ScreenGod was
restarted, and on load the strip showed Safe still released with everything
else locked - and the sweep sent **zero** commands, where before the fix it
would have sent eight and re-locked the Safe.

**What it still cannot survive, and no version of this could:** the board
losing power while ScreenGod is down. Maglocks hold only while energised, so a
blip drops them, and this memory would then report "locked" for a cabinet
sitting open. The board has no uptime to read and no sensor to contradict us.
The honest summary is that this remembers what WE did, not what happened - and
the only thing that would close that gap is a reed switch.

### R7 - Game logic and automation

The first phase where the relay is allowed to act on its own, and the first
where it is wired to anything else in ScreenGod. Everything before this is
driven by a human pressing something.

The actual payoff. `automation/` already drives Home Assistant; the relay
becomes a second actuator behind the same idea, so a clue being solved can
fire a channel without a human pressing anything.

This is also where relay commands start appearing in the room's event history,
which is what the leaderboard and staff-insight work downstream wants.

**Resting states land here**, moved from R4. At GAME START and at RESET, assert
every lock's resting state: the board cannot be asked what state a channel is
in, so the only way to know a cabinet is locked is to have just told it to be.
The boards latch, so closing ScreenGod is safe (tested) - but a board that lost
power since the last game is sitting there unlocked, and nothing in software
can see it. `RelayConfigStore.restingStates()` already returns exactly what
needs asserting.

**Not at app start.** This is the easy mistake and it is worth stating plainly:
if ScreenGod asserts resting states when it launches, then restarting the app
mid-game RELOCKS every cabinet a team has already opened, silently undoing
their progress. Resting states belong to the lifecycle of a GAME, not of a
process. That distinction is the whole reason this waited for a phase that
knows what a game is.

### R8 - Retire the vendor app

Fred's intent, stated 2026-09-10: **once ScreenGod can drive the relays, the
LonHand app stops being used.** No prolonged side-by-side period. That is a
reasonable goal and it removes the contention worry entirely - two programs
cannot fight over a channel if only one of them is ever open.

It does raise the bar on the phases before it, though, and the bar is simply
stated: **ScreenGod must do everything a GM currently opens the LonHand app to
do, before the LonHand app stops being opened.** Enumerate that from the vendor
app's own screen rather than from memory - every named channel on all three
boards, plus whatever the timer and padlock icons on each row actually do.

**Keep it installed regardless.** Not as part of the daily workflow, but as the
fallback that is known to work. It is the only other way to reach a board, it
costs nothing to leave on the machine, and the night to discover ScreenGod
cannot reach a board is not the night to also discover the fallback was
uninstalled. Retiring a program from a workflow and deleting it are different
decisions.

### R9 - Doors people walk through. ON THE CRITICAL PATH

**Confirmed by Fred, 2026-09-10: some of the maglocks on these boards hold
doors that people walk through.** Earlier entries in this file said otherwise.
They were wrong, and everything they implied is withdrawn.

This is not an optional late phase any more, and the reason is R8. If a GM
currently opens the LonHand app to unlock an exit door - at the end of a game,
or when a team needs out early - then ScreenGod cannot replace that app until
ScreenGod can unlock that door. **R9 blocks R8.**

#### What the hardware already gets right

Energise-to-lock, observed on the vendor app's toggle: the relay is ON to hold
the door shut, OFF to release it. So loss of power to the board **unlocks**. A
tripped breaker, an unplugged board or a dead PSU all open the door. That is
the correct direction, and it is the single most important property here.

#### What software cannot fix, and must not pretend to

The boards latch. A ScreenGod crash, a frozen PC or a network drop leaves every
door exactly as it was - which is to say, **locked**. Software failure does not
release anything.

So the thing that actually keeps people safe is not in this repository. It is
the physical release on each door - push-bar, break-glass, or mechanical
override - that bypasses the PC, the board and the network entirely. The code
below is a convenience on top of that, and is to be built as if it will fail,
because one day it will.

Three rules carried over unchanged, and they gate the code:

  1. **Software is never the only way out.** Every locked door needs a physical
     release that bypasses all of this.
  2. **Maglocks fail open.** Loss of power equals unlocked. Already true here -
     confirm it per door rather than assuming it generalises.
  3. **Never display door state you cannot read.** The protocol is write-only.
     The UI says UNLOCK SENT. It does not say OPEN, and no colour stands in for
     a fact, until a reed switch exists to sense it.

#### What has to happen, in order

1. **Identify them.** Which channels, on which boards, are doors a person
   passes through? The bench sweep (R2) plus a walk of each room. Until a
   channel is known to be a door it must not be configured as a lock by
   default - an unknown channel is unknown, not safe.
2. **Fill in the door register below.** Every row, every column.
3. **Run the power-cut drill.** Cut power to the board mid-game and confirm
   every door opens. Test the failure, not the success.
4. **Then, and only then, sign off** the channel - `signedOff: true` - which is
   what `canFire()` is waiting for. Until that flag is set the store refuses
   the channel and no amount of correct-looking configuration gets past it.

This ordering is the whole point of the gate. It is not paperwork: it exists so
that the first time software unlocks a door, somebody has already proved what
happens when the software is not there.

#### Door register

Nothing in ScreenGod may drive a door until its row is complete. Confirm with
your building consent authority - in New Zealand this is a Building Code matter
(means of escape) with FENZ involvement. Nothing here is legal advice.

| # | Room | Door | Board | Ch | NO/NC | Power-loss state | Physical release | Release location | Release tested | Reed fitted | Signage | Signed off |
|---:|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | | | | | | | | | | | | |
| 2 | | | | | | | | | | | | |
| 3 | | | | | | | | | | | | |
| 4 | | | | | | | | | | | | |
| 5 | | | | | | | | | | | | |

**Every row's power-loss state must read `unlocked`.** Any other value is a
wiring defect to be fixed in the wiring, never worked around in software.

#### Failure drills

Performed, not reasoned about. Repeat after any significant change.

| Drill | Expected | Date | By | Result |
|---|---|---|---|---|
| Cut power to the board mid-game | **Every door opens** | | | |
| Kill ScreenGod mid-game | Doors stay as they were; physical release still works | | | |
| Unplug the board's network mid-game | Same | | | |
| Physical release on each door, from inside | Door opens with no power and no PC | | | |

### State 0x04 is ALL OFF. It is not a status read. 2026-09-17

Fred asked why ScreenGod shows `unknown` after a restart when the vendor Control
app knows the true state after a refresh. Working from the probe table above, the
0x04 row looked like a whole-board status read that had been misfiled as a
constant: it ignored the channel, it returned a well-formed checksummed reply
where unknown commands drew silence and malformed ones drew `ff 00`, and its
`0x84` carried the same acknowledgement bit a switch ack uses. A read-only probe
tool was written on that reading, refusing 0x01 and 0x02 as the only states the
table said could move a relay.

Fred turned every channel ON in the vendor app, ran the probe against Gold Heist
(192.168.178.123), and every channel went OFF.

**0x04 is ALL OFF.** It ignores the channel field because it addresses the whole
board. Its reply `00 84 00` has a 3-byte payload with no channel field at all -
unlike a switch ack's 4 bytes - and the trailing `00` is the resulting state, not
a bitmask. The board's own web page at `/indexen.html` carries **All OFF** and
**All ON** buttons; that is what this command drives, and the screenshot showing
those buttons had been in hand for two days before anyone connected them to it.

On maglocks, off is unpowered is unlocked. For as long as that frame took to
land, every lock and door on the Gold Heist board was released.

Three things to carry forward:

**The missing channel field was read backwards.** A reply with nowhere to put a
channel was taken as evidence of a board-wide *answer*. It was a board-wide
*command*. The same structural clue fitted both readings and only the hoped-for
one was considered.

**"Not a read" in a probe table is not a safety claim.** The table recorded what
came back on the wire. It did not record whether anyone watched the relays while
it was sent. Those are different observations and this document did not
distinguish them.

**There is still no confirmed status read on TCP 8899** - but the vendor app
plainly manages it, so the question is open, not closed. The next step is the
capture this document proposed and never performed: Wireshark on the venue PC,
filter `tcp.port == 8899`, press refresh in the Control app. Observation, not
guesswork, and nothing sent. No further opcode probing against a board with
anything wired to it.

Answered the same afternoon, and not where anyone was looking. See below.

### The status read exists. It is on port 80. 2026-09-17

Not on 8899. The September probe was right about the port it tested and wrong
only in concluding the board could not be asked at all.

#### How it was found

By reading the board's own web page, not by trying things on it. `view-source:`
on `http://<board>/indexen.html` - the page a browser had been authenticated to
all along - and the answer is in the last twenty lines of it:

    function send(str) {
      cmd = "httpapi.json?&sndtime=" + Math.random();
      cmd += "&";
      cmd +="CMD=UART_WRITE&UWHEXVAL=";
      cmd += str;
      createRequest(cmd,sendContents);
    }
      send("0");
    timerid=window.setInterval('send("0")',1500);

That is the whole mechanism. The page asks once on load and then every 1500ms,
which is why it shows a true picture without anyone pressing anything.

**The method mattered more than the result.** Reading the page's JavaScript is
safe; guessing URLs would not have been. On this hardware the state-changing
actions are plain GETs - `send("17")` is All OFF and it is a GET - so trying
candidate URLs to see which returns state is exactly the mistake made with
opcodes that morning, wearing different clothes.

#### The second control path

The board runs two independent ways in, and they speak different languages:

| Path | Port | Vocabulary |
|---|---|---|
| Command socket | 8899 | the `55 aa` binary frames in lonhandProtocol.js |
| HTTP-to-UART bridge | 80 | single hex values via `CMD=UART_WRITE&UWHEXVAL=` |

On the bridge: **`0` reads**, `1`-`8` switch that channel, `17` is All OFF, `18`
is All ON. Only `0` may ever be sent from ScreenGod, and lonhandStatus.js is
written so nothing else can be.

#### The wire format

    GET /httpapi.json?&sndtime=<nonce>&CMD=UART_WRITE&UWHEXVAL=0

A live reply from Gold Heist, 2026-09-17:

    INIT::22222122223

| Part | Meaning |
|---|---|
| chars 0-5 | the literal prefix `INIT::` |
| chars 6-13 | the working mode of inputs IN-1..IN-8, one digit each |
| chars 14+ | a DECIMAL integer, the state bitmask |

Decoded from the page's own `AllUpdateColor()`: `(0x0001<<i) & mask`, so **bit 0
is channel 1, LSB first, and a set bit means ON**. Bits 8 and above carry the
inputs, with the colours inverted and disabled pins greyed. For the sample
above: modes `22222122`, mask `223` = `0b11011111`, so channels 1-5, 7 and 8 on
and **channel 6 off** - Bookshelf, sitting released, which is what it was.

**The decode was cross-checked against something already known.** Those mode
digits say IN-6 is Mode 1 and the other seven are Mode 2, which is exactly what
the vendor app's own screen had shown days earlier. A parser that independently
reproduces a fact you already had is a parser worth trusting.

#### What it still does not give

The coil, not the door. A set bit means a relay is energised. It cannot tell you
a cabinet swung open, and the rule at lonhandProtocol.js lines 33-37 is unchanged
by any of this: anything a human reads as the state of a DOOR must still come
from a sensor, and there are still no sensors.

#### Authentication

HTTP Basic, realm "DEVICE". In practice the same device password as the 8899
handshake - ScreenGod reuses the stored board password and it works on both Gold
Heist and Jackpot. That is an observation, not a guarantee; a board that 401s
while its commands still work is that assumption breaking, and the fix is a
second field in the config store rather than a workaround.

Worth recording plainly: the board speaks **plain HTTP with no TLS**, so those
credentials cross the LAN base64-encoded and effectively in the clear. Base64 is
encoding, not encryption. The board password stops a guest idly clicking All
OFF; it is not a control against anyone already on the network.

#### What was built on it

  * `relay/lonhandStatus.js` - the query and the parser, pure and tested.
  * `relay/lonhandHttp.js` - the transport, written so a credential cannot reach
    an error string.
  * `RelayService.readBoardState()` and an `observed` cache, reported as
    `observedState` - a SEPARATE field from `commandedState` all the way to the
    renderer, never overwriting it. They disagree for real reasons and the
    disagreement is the useful part.
  * `applyRestingStates()` deliberately does NOT consult it. A power blip reads
    as "every maglock is off", and feeding that in would make a restart re-lock
    every door a team had earned.

#### What changed in behaviour

Startup and opening the relay panel now READ instead of asserting resting
states. Opening a console is a look, not an action, and the old behaviour fired
relays as a side effect of an app launch.

The cost, stated rather than buried: ScreenGod no longer establishes "everything
is locked" after a restart. A lock left released stays released. That was judged
the better trade because the panel now SHOWS it - visible truth in place of an
invisible corrective - and the startup log names every channel it finds off.

Pressing a channel now reads before deciding, so a lock someone released from
the vendor app is not toggled the wrong way, and chases the board afterwards
until it confirms rather than waiting for a manual refresh.

## Safety gate

Carried over from the Escape Quest repo, unchanged in force:

  * A sent frame is NEVER evidence a door moved. The protocol is write-only.
    The UI may say UNLOCK SENT and may not say OPEN until a sensor exists.
  * Maglocks fail open. Loss of power equals unlocked.
  * Never send an undocumented state byte to a board in a room. 0x03 is toggle
    and 0x04 is ALL OFF; both move relays. Probe on a bench board only.
  * Software is never the only way out.

Non-door channels - lights, magnets, a bomb prop, a pedestal - carry none of this
weight. They are the sensible place for this integration to start, and they are
most of the list above.
