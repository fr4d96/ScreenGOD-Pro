---
name: release-pending
description: "Show what is on main waiting to be promoted to release, and what shipping it would take. Use whenever the user asks what is pending, unreleased, not yet in release, waiting to go to the venue, what a release would contain, or whether main and release have diverged."
license: MIT
---

# What is waiting to go into release

`main` is where work lands. `release` is the promotion target — pushing to it
builds the venue's exes and publishes a GitHub Release. This answers "what
would the venue get if I promoted right now, and what does promoting take".

Run every step. Step 2 is the one that stops the answer being wrong.

## 1. The commits main has that release does not

```bash
git fetch -q origin
git log --oneline --no-merges origin/release..main
```

Merges are hidden because they add no content of their own. Add `--graph` and
drop `--no-merges` only if the shape of the history matters.

## 2. The changes that are ACTUALLY pending

```bash
git diff --stat origin/release..main
```

**These two questions have different answers and the second is the true one.**

`git log origin/release..main` lists commits by *ancestry* — "is this exact
commit an ancestor of release". `git diff origin/release..main` compares the
two *trees*. A
commit can be missing from release's ancestry while its content is already
there, because it reached release by another route: a cherry-pick, a squash,
a PR merged into release directly, or a branch rebuilt from the same work.

This is not hypothetical in this repo. On 2026-09-17, `git log` showed four
commits pending, two of them a large console/CSS rework — and `git diff`
showed those files were byte-identical between the branches. The console work
was already live at the venue. Reporting it as pending would have been wrong.

The reverse trap is `git branch --no-merged`, which also answers the ancestry
question: a branch whose content reached release by another route shows as
unmerged forever while containing nothing release lacks.

**So: if a file appears in `git log`'s commits but not in `git diff --stat`,
that work is already released.** Say so rather than listing it as pending.

To confirm a specific file either way:

```bash
git diff --quiet origin/release main -- <path> && echo "already in release" || echo "pending"
```

## 3. Turn it into something a person can act on

For each pending change, say what it does for whoever runs the venue, not what
it does to the code. Group by area, and call out anything that changes
behaviour an operator would notice — a screen that looks different, a thing
that used to happen automatically and now does not. Those need telling, not
just shipping.

Read the commit bodies; this repo writes them at length and they usually
explain the operational consequence better than the diff does.

```bash
git log origin/release..main --no-merges --format='%h %s%n%b'
```

## 4. What promoting would take

Two facts that decide whether it can ship at all.

**A push to `release` without a version bump fails.** `.github/workflows/release.yml`
refuses to overwrite a tag that exists:

> `v1.8.5 is already published. Bump "version" in ScreenGod/package.json before pushing to release.`

It fails fast — about 35 seconds against roughly 4 minutes for a real build —
and it fails *after* the push, leaving `release` looking broken until someone
notices. So the merge and the bump are one operation, not two.

```bash
node -p "require('./ScreenGod/package.json').version"    # on main
git log --oneline -1 origin/release                      # what is published now
```

Report the current version and propose the next one. A new published artifact
or a behaviour change earns a minor bump; a fix earns a patch. The commit title
is `ScreenGOD: X.Y.Z` — never `chore: X.Y.Z`, whatever older history shows.

**Promotion is `git push origin main:release`**, as `release.yml`'s own header
says. Do not promote unless the user asks — it publishes to the venue.

## 5. Report

Lead with the count of *actually* pending changes, not the commit count, and
say plainly if they differ. Then each change in a line or two, then the version
decision, then what the venue would notice.

If nothing is pending, say `release` is up to date with `main` and stop.

Then hand over to `/release-notes`. This skill decides *what* is pending;
that one turns the same `origin/release..main` range into notes the venue can read.
Reuse the range you just established rather than making it work it out again.
Skip the handover only when nothing is pending — there is nothing to write up.

## Notes

- The working tree may be on any branch, and often has uncommitted work. Every
  command here reads refs only — none of them need a checkout, and none should
  be turned into one.
- Compare against `origin/release`, never the local `release` branch. Promotion
  is a push, so it moves `origin/release` and leaves the local branch wherever
  it was last checked out — weeks behind is normal, and then already-shipped
  work reads as pending. `git fetch` refreshes `origin/*` only. `main` stays
  local on purpose: `git push origin main:release` ships the local branch.
- Uncommitted changes and stashes are in no branch at all, so they cannot be
  released. Worth mentioning if the user seems to expect them in the build.
