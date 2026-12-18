# 🎄 Secret Santa

A blind-draw Secret Santa for friends. Nobody needs an account: everyone uses a private link.
The organizer plays too and **never sees who drew whom**.

Free hosting: **Render** (web service, free plan) + **Neon** (Postgres, free plan).

---

## Part 1 – Put it online (about 15 minutes, phone is enough)

### Step 1 · Create the free database on Neon
1. Go to **neon.tech**, sign up, and create a project (any name, the default region is fine).
2. On the project page, open **Connect** (connection details) and **copy the connection string**. It looks like
   `postgresql://user:password@ep-xxxx.neon.tech/neondb?sslmode=require`.
3. Keep it somewhere safe: it is a password. You do **not** need to create any tables, the app creates them itself.

### Step 2 · Put the code on GitHub
1. On github.com create a **private** repository (no README).
2. Upload the project files. On a phone the website can't upload folders, so do it folder by folder:
   - **Add file → Upload files**: upload `package.json`, `package-lock.json`, `render.yaml`, `README.md`, `.gitignore`.
   - **Add file → Create new file**, name it `server/.gitkeep`, commit. Open the `server` folder, **Add file → Upload files**, upload all the files from `server/`.
   - Same for `public` and `public/js`.
   - (The `test/` folder is optional and not needed to run the app.)
3. Check that `server`, `public`, `package.json` are visible at the root of the repository.

### Step 3 · Create the web service on Render
1. On render.com: **New → Web Service**, connect your GitHub repository.
2. Settings: **Language** Node · **Root Directory** empty · **Build Command** `npm install` · **Start Command** `npm start` · **Instance type: Free**.
3. **Environment Variables** → add:
   - `DATABASE_URL` = the Neon connection string from step 1
   - `CREATE_CODE` = the **site code**, a code of your choice (optional but recommended: without it anyone who finds your URL can create events)
4. (Optional) Advanced → **Health Check Path** = `/healthz`.
5. Click **Deploy**. When it says "Live", open the `https://….onrender.com` address.

### Step 4 · Test before inviting anyone
Create a test event, add 3 people, generate links, open one link on your phone, draw, then delete the test event.

### Good to know about the free plans
- Render's free web service **goes to sleep** when nobody visits for a while. The first visit afterwards can take up to a minute
  (the pages show a "waking up" message and retry by themselves). Open your site yourself a minute before you send the links.
- Your data is in Neon, not on Render, so a sleep, restart or redeploy **does not lose anything**.
- Free-plan limits change; check the current limits on Render's and Neon's pricing pages.

---

## Part 2 – Run an event

Three different secrets are involved, with three different names:

| Name | Who sets it | What it does |
|---|---|---|
| **Site code** | You (the `CREATE_CODE` variable on Render) | Only people who know it can create events on your site. Optional. |
| **Admin password** | The organizer, when creating the event | Needed, together with the secret admin link, to open the admin page. |
| **Secret code** | Each participant, when they draw | Needed each time they reopen their link to see their result. |

1. **Create the event** on the home page: title, optional message or date (it is shown on every page of the event),
   your own name and an **admin password** (6+ characters). You land on your admin page, already signed in.
   **Bookmark that link and remember the password**: there is no password recovery. You can change the password later on the admin page.
2. **Add participants** – one by one ("Add someone"), or **Import from a CSV file**:
   - One column: `name`. A header row is optional. (Other columns such as email or phone are ignored and never stored.)
   - Commas or semicolons, UTF-8 (accents and emojis are fine). Max 1 MB / 200 people. "Download CSV template" gives an example.
   - You get a **preview**: empty names, duplicates and skipped rows are highlighted. Fix names, remove rows, then confirm.
   - Names must be unique (case-insensitive). Two Alexes? Use a suffix: "Alex R.", "Alex M.".
3. **(Optional) Exclusions** – pairs who must not draw each other (couples). Works both ways.
   If exclusions make a valid draw impossible, you get an error right away.
4. **Generate links** (needs at least 3 people). Each person gets a unique, unguessable link.
   Use **Copy** or **Share via WhatsApp** next to each name, or **Export links as CSV** (name, link).
5. **Watch the progress counter** (e.g. 7/12 drawn). Results are never shown. You draw with your own link (top of the page).

### What participants do
Open their link, see "Hi [name]! Ready to draw your Secret Santa match?", **choose a secret code** (4+ characters, typed twice) and tap **Draw my name**.
When they reopen the link later, they must type their secret code to see the result again. After 5 wrong codes the link is locked for 15 minutes.

### Good to know
- **Participants can be edited or removed until the first person draws.** Then the list and exclusions are locked.
- **Lost or leaked link?** "Reset link" creates a new link and kills the old one. The person's secret code and result do not change.
- **Forgot the secret code?** "Reset code" (shown once the person has drawn) removes the code. The result does not change, and the person
  chooses a new code the next time they open their link. Limit to know: whoever opens that link first chooses the new code,
  so send the link only to the person, and the organizer holding the links should not open them.
- **Each person draws once.** Re-opening the link never draws again.
- **Admin sessions** last 7 days on a device. Use **Sign out** on a shared computer. 5 wrong admin passwords lock sign-in for 15 minutes.
- **Events from the first version** have no admin password: the first visit to their admin link asks you to set one.
- **Delete event** (bottom of the admin page) erases the event and everything in it.
- Send links **individually** (WhatsApp/SMS). Even if a link leaks, nobody can see the result without that person's secret code.

## How the draw stays fair
- When the first person clicks, the server computes one complete random assignment where nobody gets themselves
  and no excluded pair is matched, saves it, and locks the list. Each person only *reveals* their own entry when they click.
  So nobody can ever be left with only themselves ("last person problem").
- All rules are enforced on the server inside one database transaction that locks the event, and again by database constraints
  (no self-assignment, one giver per receiver, unique names). Simultaneous clicks cannot produce duplicates, even across several servers.
- The admin API and pages never read or return assignments. Server logs never contain links, codes, passwords or results.
- Secret codes and the admin password are stored only as salted scrypt hashes. Admin sessions use a random cookie (HttpOnly, SameSite=Strict, Secure on https) of which only a hash is stored.
- The assignment *is* stored in the database. Anyone who opens the database directly (for example in Neon's SQL editor) could read it – don't, if you want to stay surprised.

---

## Developer notes
- Node 18+, Express, `pg`. Run locally: `DATABASE_URL=postgres://… npm start` (port from `PORT`, default 5000).
- Environment variables: `DATABASE_URL` (required), `CREATE_CODE` (optional), `PUBLIC_URL` (optional, defaults to Render's own URL for exported links),
  `TRUST_PROXY` (default 1), `SCRYPT_COST` (default 16384, leave it alone), `PGPOOL_MAX` (default 5), `DATABASE_SSL` (`disable` or `no-verify`, only for unusual setups; SSL is on by default except for localhost).
- Tables are created automatically at startup. A database created by the first version is upgraded in place (budget, email, phone and "gift bought" columns dropped, code/password columns added); the upgrade only runs when needed and never blocks a running instance.
- Tests: `TEST_DATABASE_URL=postgres://… npm test` (about 62 tests; each run uses a temporary schema that is dropped afterwards, so a throw-away database or a separate Neon project/branch is recommended).
  They cover the draw, secret codes and lockouts, admin password and sessions, the migration from the first version, exclusions, CSV, locking, rate limits, and concurrent draws including two server processes on one database.
- Rate limits (per IP, in memory – fine for the single free instance): draw 20/min, unknown links 40 per 10 min, event creation 15/hour.
- `GET /healthz` returns 200 when the database answers.
