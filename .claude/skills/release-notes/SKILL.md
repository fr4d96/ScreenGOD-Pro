---
name: release-notes
description: "Turn a range of commits into notes a non-technical person can read — what changed, what they will notice, what they have to do about it. Use straight after /release-pending, and whenever the user asks for release notes, a changelog, a summary of the commits, what shipped, what to tell the staff, or says the commit messages are too technical or do not explain enough."
license: MIT
---

# Notes a person can actually read

A commit message is written for whoever touches the code next. These notes are
for whoever runs the venue on Friday night. Those are different readers and they
need different sentences, so this is a translation job, not a reformatting one.

Pairs with `/release-pending`. That skill answers **what is pending**; this one
answers **how to say it**. Run it after, and reuse the range it established
rather than working it out again.

Run every step. Step 3 is the one that does most of the work.

## 1. Settle the range first

If `/release-pending` just ran, the range is already decided — `release..main`.
Use it and skip the rest of this step.

Otherwise pick from what the user asked:

```bash
git describe --tags --abbrev=0            # the last published version
git log --oneline <tag>..HEAD             # everything since it shipped
git log --oneline v1.8.9..v2.0.0          # one version to another
git log --oneline --since='1 week ago'    # "what have we done lately"
```

Then confirm the range actually contains something:

```bash
git diff --stat <range>
```

A commit can sit in `git log` while its content is already on the other side —
cherry-picked, squashed, or merged by another route. `/release-pending` explains
this trap at length. **Writing a note about work that is already live is the
worst failure this skill has**, because it is the one nobody catches until an
operator goes looking for a change that shipped a month ago.

## 2. Read the bodies, never just the subjects

```bash
git log <range> --no-merges --format='%h%n%s%n%b%n---END---'
```

This repo writes long commit bodies — twenty-odd lines is normal. The subject is
a label; the body is where the consequence lives. A subject like
`fix(cameras): dragging the camera wall no longer asks for the admin password`
tells you a symptom. The body tells you who hit it and when, which is the part
worth passing on.

Where a body is thin, look at what the commit touched before you write about it:

```bash
git show --stat <hash>
```

## 3. Throw out everything the venue would never notice

**First, read the version-bump commit before you drop it.** `ScreenGOD: X.Y.Z`
commits in this repo *sometimes* carry a long body that is already the release
notes, in roughly the right voice, written by whoever decided the bump mattered.

Whether there is one tracks the bump. A major or minor usually has twenty-odd
lines worth reading; a patch bump usually has nothing but the attribution line.
Check once, and if it is empty **move on immediately** — do not go looking for
a body on each bump in a range that contains four of them.

```bash
git log <range> --format='%h %s' | grep -E '^\S+ ScreenGOD: '
git show --no-patch --format='%b' <that hash>
```

Use it as a draft to check your own work against, **not** as the answer. It is
written at bump time and can claim work that shipped in an earlier version — see
the stale-claim check below. Then drop the commit itself from the list.

Most of the rest of the log is not news. Drop, without mentioning them:

- merge commits
- `docs:`, `chore:`, `test:`, `style:`, `refactor:`
- `build:` — **unless** it changes the installed file names, the installer, or
  how an update arrives, which the venue's firewall rule and startup shortcut
  both depend on

Then two judgement calls that cut deeper than the prefixes do:

- **If the only thing that changed is what a developer sees, it is not a note.**
- **A fix for a bug that never reached the venue is not a note.** It cancels out
  the unreleased change that caused it. Mentioning it invents a problem the
  reader never had.
- **But a hazard that was live and never fired is still a note** — a lock that
  *could* have been left open is worth one line, even if nobody hit it. The test
  is whether the danger existed at the venue, not whether anyone noticed it.

**The stale-claim check.** A commit sitting inside a correct range can still
describe work the venue already has — content reaches a branch by cherry-pick,
squash or a second merge route, so the same change can appear twice under two
hashes. Before writing up anything presented as this release's headline:

```bash
git log --oneline --all --grep='<a distinctive phrase from the subject>'
git diff --quiet <previous tag> <range end> -- <the file it touched> \
  && echo "already shipped - not a note" || echo "genuinely new"
```

Do this for the claims in the version-bump body especially, since those are
written from memory. A feature announced twice is how an operator learns to stop
reading the notes.

Say the count you dropped, once, at the end. Never list them.

## 4. Write each survivor as three answers

For every change that survived, answer in this order and stop:

1. **What is different now** — in the words of the thing on screen or in the room.
2. **What you will notice** — the moment it shows up in a normal night's work.
3. **What you need to do** — usually nothing. Then write `Nothing.` and move on.
   If the commit does not actually say whether an action is needed, do not guess
   your way to `Nothing.` Write what you know and flag the gap to the user; a
   wrong `Nothing.` is the one line in these notes that can cost someone a night.

Translate as you go. The left column is what the commit says; the right column
is what goes in the notes:

| Commit says | Notes say |
|---|---|
| endpoint, route, API call | the button, the page |
| state, flag, boolean | what the screen is showing |
| IPC, handler, listener, event | *nothing — delete the sentence* |
| refactor, tidy-up, clean-up | *nothing — it is not a note* |
| regression | it broke, and now it is fixed |
| persist, serialise | remembered, saved |
| `.env`, `package.json`, config | the settings file |
| race condition, timing issue | it sometimes happened, sometimes did not |

Use the venue's own names for things: the **Rooms page**, a **room console**,
the **players' screen**, the **camera wall**, the **kiosk PC**. Relay channels
are **locks and doors** — never "channels", and never "props", which no longer
exist.

**No file paths, no function names, no commit hashes, no branch names.** Keep
hashes in your working list so you can check yourself; keep them out of the prose.

**But name anything the reader has to touch.** The ban is on developer nouns,
not on precision. If a note asks someone to repoint a startup shortcut, install
something, or find a setting, the exact name of the thing they must click —
`ScreenGOD-room.exe`, the desktop shortcut, the settings file — *is* the note.
Vagueness there is a worse failure than jargon. An instruction the reader cannot
carry out is not a simpler instruction, it is a useless one.

## 5. Group by where a person meets it

Not by commit type. By the place in the building where the change shows up:

- Cameras
- Music and sound
- The room console
- The players' screen
- Locks and doors
- Clues and languages
- Installing and updating

Drop the empty groups. Lead with whichever group holds the change an operator is
most likely to walk into. A group with one item does not need a heading — just
say the sentence.

Some changes have two homes — a lock that behaves differently, read from the
console, belongs to both. **Put it where the reader first meets it**, which is
the room it happens in, not the screen it is read from. Never write it twice.

## 6. Shape of the finished thing

**Headline** — one sentence saying what this release is for. Not a list.

**Before you run it** — anything requiring a human action *before* it helps:
a password to re-enter, a camera to re-pair, credentials to rotate, a first run
that generates its own admin password. If there is nothing, leave the section
out entirely rather than writing "nothing required".

**The groups**, from step 5.

**Still rough** — anything known to be half-done. Honest here is cheaper than
a phone call later.

## 7. Where the notes end up

Default to putting them in the reply and nothing else.

Ask before writing them anywhere durable — a file, a `CHANGELOG`, a GitHub
Release body. Publishing is the user's call, not this skill's.

If they are going into a GitHub Release, keep the markdown flat: `##` headings
and `-` bullets only. No tables, no code blocks, no nested lists — the release
page renders them badly and people read it on a phone.

## Notes

- **Length is the test.** A venue release is three to eight lines of notes. If it
  runs past one screen, step 3 was too generous.
- **Cut in this order** when a busy range overruns: first every `Nothing.`, which
  is only worth writing when it answers a question the reader would otherwise
  ask; then the second sentence of any item whose first sentence already names
  the symptom; then merge two items in one group into one line. **Never cut an
  action** — anything under "Before you run it" survives at full length, even if
  the rest of the notes shrink to a sentence.
- **A quiet release is allowed to be quiet.** Ten commits can be one real line,
  and often are. Never pad to reach three. Say what changed, say the rest was
  housekeeping, stop — a short note that is true gets read, and it teaches the
  reader that a long one matters.
- If a commit's body contradicts its subject, trust the body. The subject was
  written first.
- Two commits fixing the same thing are one note. So are a feature and the three
  commits that finished it.
- **If you cannot say what a change does without naming a file, you have not
  understood it yet.** Read the diff until you can.
- Never invent a consequence. If the diff genuinely shows no operator-facing
  effect, that change belonged in step 3.
- Version numbers are worth stating once, in the headline. Operators use them
  when they ring up about something.
