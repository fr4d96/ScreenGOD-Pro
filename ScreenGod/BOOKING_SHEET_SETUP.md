# Booking Sheet Setup — Google service account

What this gets you: ScreenGod reads the day's bookings from your sign-in sheet, so the
Start Game dialog offers a dropdown instead of the GM typing a team name.

**The sheet stays private.** A service account is a robot Google account that can see
*only* what you explicitly share with it — not your Drive, not your other sheets, not
anything else in the venue's Google account. That is the whole reason for this route
rather than publishing the sheet to the web, which would put customer names and contact
details on a public URL forever.

**Time:** about 10 minutes, once. You never have to repeat it.

**One caveat before you start:** Google changes the Cloud Console layout regularly. The
buttons below are named as they are at the time of writing; if a label has moved, the
sequence is still right — create project → enable API → create service account → make a
key → share the sheet with it.

---

## 1. Create a Google Cloud project

1. Go to **https://console.cloud.google.com** and sign in with the Google account that
   owns the sign-in sheet (or one that can be given access to it).
2. At the top of the page, click the **project picker** — the dropdown next to the
   "Google Cloud" logo showing the current project name.
3. Click **New Project** (top right of the dialog).
4. Name it something recognisable — `ScreenGod` will do. Leave Organisation/Location as
   whatever it defaults to.
5. Click **Create**, then wait a few seconds and make sure the project picker now shows
   your new project. Everything below happens *inside* this project.

## 2. Turn on the Sheets API

1. In the left sidebar: **APIs & Services → Library**.
   (If the sidebar is hidden, the ☰ button top left opens it.)
2. Search for **Google Sheets API** and click the result.
3. Click **Enable**.

That's it — no configuration, no billing. Reading a sheet is free at any volume you will
ever hit.

## 3. Create the service account

1. Left sidebar: **APIs & Services → Credentials**.
2. Click **+ Create Credentials** at the top → **Service account**.
3. **Service account name:** `screengod-bookings`. The ID fills in automatically.
4. Click **Create and Continue**.
5. **"Grant this service account access to project"** — click **Continue** and skip it.
   This is the step people over-do: the account needs **no project roles at all**. Its
   only access comes from you sharing one sheet with it in step 5.
6. **"Grant users access to this service account"** — skip it too. Click **Done**.

## 4. Download the key file

1. You should now be back on the Credentials page, with `screengod-bookings` listed
   under **Service Accounts**. Click its name.
2. Open the **Keys** tab.
3. **Add Key → Create new key**.
4. Choose **JSON** and click **Create**.
5. A `.json` file downloads immediately. **This is the only copy** — Google will not show
   it again.

**Treat this file like a password.** Anyone holding it can read every sheet the service
account has been shared with. Do not email it, do not put it in the repo, do not put it
in a shared Drive folder.

If it ever leaks: come back to this Keys tab, delete that key, and create a new one. The
old one stops working immediately and nothing else needs changing.

## 5. Share the sheet with the service account

1. Still on the service account page, copy its **email address**. It looks like:

   ```
   screengod-bookings@screengod-123456.iam.gserviceaccount.com
   ```

2. Open your sign-in sheet in Google Sheets.
3. Click **Share** (top right).
4. Paste the service account email into the "Add people and groups" box.
5. Set the role to **Viewer** — ScreenGod only ever reads, never writes.
6. **Untick "Notify people"** (there is no inbox to notify).
7. Click **Share**.

**If this step fails** with something about sharing outside your organisation, the venue's
Google Workspace has external sharing locked down. Two ways out: ask whoever administers
the Workspace to allow it for this sheet, or keep the sign-in sheet in a personal Google
account instead. Nothing else in the setup changes.

## 6. Collect the two values ScreenGod needs

**Sheet ID** — from the sheet's URL. Given:

```
https://docs.google.com/spreadsheets/d/1AbC_dEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0
```

the ID is the long middle part:

```
1AbC_dEfGhIjKlMnOpQrStUvWxYz0123456789
```

**Tab name** — the tab along the bottom of the sheet, exactly as spelled, e.g.
`Bookings` or `Sign In`. Case and spaces matter.

## 7. Put the key somewhere ScreenGod can find it

Rename the downloaded file to `booking-sheet-key.json` and put it in the app's user-data
folder — the same private, outside-the-repo location the camera passwords already use:

| | |
|---|---|
| **Windows** (the venue machine) | `%APPDATA%\Screen Human\booking-sheet-key.json` |
| **macOS** (dev) | `~/Library/Application Support/Screen Human/booking-sheet-key.json` |

Paste `%APPDATA%` straight into the Windows Explorer address bar and it will resolve.

Deliberately **not** in `data/` — that folder gets copied around when rooms are moved
between machines, and a credential should not travel with room content.

Then add to `ScreenGod/.env`:

```
BOOKING_SHEET_ID=1AbC_dEfGhIjKlMnOpQrStUvWxYz0123456789
BOOKING_SHEET_TAB=Bookings
```

`.env` is gitignored, so these do not reach the repository.

---

## What happens if any of this is missing or broken

By design, **nothing that stops a game starting.** The Start dialog falls back to exactly
what it does today: type a name, or leave it blank and get the slot time. The booking
dropdown simply does not appear, and the reason is logged.

That is a hard rule from `PLAN.md` — on-site operation must work with zero internet
dependency, and remote access is additive, never a requirement. A Google outage, an
expired key, a dead uplink, or someone renaming the sheet tab must all be an inconvenience
and never a stoppage.

## What I still need from you before building the reader

The **column layout** of the sheet:

- which column holds the **booking time**, and in what format (`14:30`, `2:30 PM`, a full
  timestamp?)
- which column holds the **team or party name**
- which column holds the **party size**, if any
- whether it is **one tab per day**, or one sheet with a **date column**
- whether row 1 is a **header row**

I would rather build the parser around your real sheet than guess a shape and have it
break the first time it meets live data. A screenshot of the top few rows is enough.
