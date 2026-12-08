# Deployment Guide

This app has a **dynamic Node/Express backend** with a **once-daily Figma sync**, plus
a Vite/React frontend. The backend and sync are **stateful and long-running**, so they
run on **Render** as a single web service — this is the canonical production target.
The same service serves the built static frontend (`dist/`) and the `/api` routes.

Two ways to run the sync on Render:

- **Always-on instance (paid, or free with the §6.5 keep-warm ping) — resident schedule.**
  Leave `RESIDENT_SYNC` unset. The process fetches each file once per sync day (08:00 UTC
  rollover) and checks hourly for anything a restart or failure missed. No external
  scheduler needed.
- **Free instance that sleeps — external cron.** Set `RESIDENT_SYNC=off` and have a free
  scheduler (cron-job.org) call `GET /api/sync` (§6). Add the §6.5 ping if you also want
  to avoid cold starts; it uses ~744 of the 750 free instance-hours per month, so it only
  works if this is the **only** free web service in the workspace.

> **Serverless note:** the backend cannot run on a serverless host — the sync is
> long-running and the per-user activity cache lives in process memory. If you ever host
> the static frontend separately, point `VITE_API_URL` at the Render origin; the
> supported setup is the single Render service above.

Throughout this guide, `https://<your-service>.onrender.com/` stands in for the URL Render
assigns your web service.

---

## 1. Render setup

Render Dashboard → **New → Web Service** → connect your fork of this repo.

- **Runtime:** Node
- **Build command:** `npm run build` (produces `dist/`, which the server serves statically)
- **Start command:** `npm start` (runs `node server.js`)
- Node listens on `process.env.PORT` (Render injects this) and falls back to `3001` locally.

### Environment variables to set in Render

Set every variable below in the Render service (**Environment** tab). Names are fixed by
`ARCHITECTURE_SPEC.md` — **do not rename**. Values are secrets; set them in the Render
dashboard, never commit them.

| Variable | Purpose / production value shape |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_KEY` | Supabase service-role key (server-side only) |
| `FIGMA_CLIENT_ID` | Figma OAuth app client id |
| `FIGMA_CLIENT_SECRET` | Figma OAuth app client secret |
| `FIGMA_OAUTH_REDIRECT_URI` | `https://<your-service>.onrender.com/api/oauth/callback` (must match the Figma app) |
| `APP_URL` | Public origin the app is served from, e.g. `https://example.com` (or the Render URL). Used for CORS, cookie `Secure` detection, and the post-OAuth redirect. |
| `SESSION_SECRET` | Long random string used to sign the `ft_session` JWT. Generate with `openssl rand -hex 32`. **Never reuse the dev placeholder.** |
| `TOKEN_ENCRYPTION_KEY` | Random string (≥32 chars) used to encrypt Figma OAuth tokens at rest (AES-256-GCM). The server **refuses to start** without it. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Use a **different** value than dev, and **do not rotate it casually** — changing it makes already-encrypted tokens undecryptable (affected users must re-auth). |
| `CRON_SECRET` | Shared secret that authorizes the cron-triggered sync endpoints. Generate with `openssl rand -hex 32`. Required whenever sync is driven by an external scheduler (see §6). |
| `RESIDENT_SYNC` | Set to `off` when an external cron drives sync (§6). Leave unset to use the in-process daily schedule, which then runs only when `APP_URL` is https. |

Do **not** set `DEV_LOGIN` in production. It unlocks `GET /api/oauth/dev-login`, a
localhost-only bypass of Figma OAuth; the endpoint is already gated to non-HTTPS hosts,
but leave the var unset (or `0`) on Render regardless.

Frontend build-time variables (must be present at build time — set them in Render too):

| Variable | Purpose |
| --- | --- |
| `VITE_API_URL` | API origin the browser calls. If frontend and backend share the Render origin (the default single-service setup), leave this empty (relative `/api`); set it only if the frontend is served from a different origin. |
| `VITE_CONTACT_EMAIL` | Contact address rendered on the legal pages and in the footer. Unset leaves those links empty. |

> `VITE_*` values are compiled into the public JS bundle — treat every one of them as
> world-readable and never put a secret behind that prefix.

> Reminder: `.env` is git-ignored and local-only — `.env.example` lists the variable names
> with placeholder values. Production secrets live exclusively in Render (and Supabase).
> Do not paste real secret values into this file.

### Free-instance note

Render's **free** web service spins down after ~15 min of inactivity, so the first
request after idle is slow (cold start) and the in-process schedule can't fire. Either
keep the instance awake, or drive sync via external cron (§6). To avoid cold starts on the free tier, ping `/health` every
10 min (§6.5) — that consumes nearly the whole 750 instance-hour monthly allowance, so
keep this as your only free web service. Otherwise let it sleep; the frontend tells
users a first load may take a moment.

---

## 2. Figma OAuth app configuration

1. In the Figma developer settings, open your OAuth app (the one whose client id/secret
   are set above).
2. Register the **callback / redirect URL** exactly as:

   ```
   https://<your-service>.onrender.com/api/oauth/callback
   ```

   This must byte-for-byte match `FIGMA_OAUTH_REDIRECT_URI` in Render. Add a second
   redirect for local dev if Figma allows multiple: `http://localhost:5173/api/oauth/callback`.
3. **Publish the OAuth app.** An unpublished Figma OAuth app only works for members of the
   owning team. To let arbitrary (non-team) users log in, the app **must be published**.

---

## 3. Supabase schema

`schema.sql` is the single source of truth for the database. It is idempotent
(`CREATE TABLE IF NOT EXISTS`, etc.).

1. Open the Supabase project → **SQL Editor**.
2. Paste the contents of `schema.sql` and run it. This provisions the multi-account
   schema: `users` (with `profile_slug`, `public_enabled`, encrypted token columns),
   `figma_files` (owned per-user via `owner_user_id`, `UNIQUE(owner_user_id, file_key)`),
   `file_versions`, and `daily_activity`.
3. For an **existing** database, re-running `schema.sql` only adds what's missing; it does
   not drop existing columns or data.
4. Verify the tables/constraints exist, then (re)deploy the Render service.

(Alternatively, with `psql`: `psql "$SUPABASE_DB_URL" -f schema.sql`.)

---

## 4. Optional: custom domain

Everything is served from one origin, so this is a single custom domain and needs no
DNS split. The Render URL works as-is if you don't want one.

### In Render
1. Service → **Settings → Custom Domains → Add Custom Domain**.
2. Add your domain (`example.com`); note the CNAME / A-record target Render shows.

### In your DNS provider
3. **Apex / root** (`example.com`): apex records can't be a plain CNAME. Use your
   provider's ALIAS/ANAME/flattened-CNAME to the Render target, or the A record Render
   provides. (For a `www.` or other subdomain, a plain `CNAME` is fine.)
4. Wait for DNS propagation; Render provisions TLS certificates automatically once the
   records resolve.

### After DNS resolves
5. Set `APP_URL=https://example.com` in Render.
6. Update `FIGMA_OAUTH_REDIRECT_URI` to the same origin and re-verify it matches the
   Figma app registration.

---

## 5. Post-deploy smoke test

- Visit the origin logged out → the sign-in page renders with a Connect Figma button.
- Complete OAuth → lands on `/studio`, `ft_session` cookie set (httpOnly, Secure, SameSite=Lax).
- `GET /api/user/me` returns the logged-in user (not 401).
- Confirm sync is running: after 08:00 UTC the logs show `[sync] Daily sync: N file(s) due`
  followed by `[sync] Done.` With an external cron (§6), its calls return `200` or `202`.

---

## 6. Free-tier sync via external cron ($0, once a day)

The in-process schedule needs an awake host. On Render's **free** instance the process
spins down when idle, so drive sync with a **free external scheduler** instead.

**How it works:** with `RESIDENT_SYNC=off` the process just serves HTTP and idles; an
external cron hits `GET /api/sync`, protected by `CRON_SECRET` (`protectCron` in
`backend/routes/api.js`). The call waits up to 20s, then answers `200` (done), `202`
(still running) or `500` (a run failed; if it failed after its caller was answered, the
next call reports it). Files that have failed for over 2 days don't count as a failure.
It is idempotent: each file is fetched at most once per sync day, so extra calls cost one
small query. `/api/sync/incremental` is the same endpoint under its older URL.

### 6.1 Configure the free Render instance
On the Render service from §1, additionally set:
- `RESIDENT_SYNC=off`
- `CRON_SECRET=<output of `openssl rand -hex 32`>`

Note the service URL (`https://<your-service>.onrender.com`).

### 6.2 Schedule the sync (cron-job.org, free)
1. Create an account at https://cron-job.org → **Create cronjob**.
2. **URL:** `https://<your-service>.onrender.com/api/sync`
3. **Schedule:** daily at 08:05 UTC, plus one or two later runs (e.g. 08:20 and 12:30) to
   finish anything the first one missed: a free instance can be put to sleep mid-run, and
   failed files become retryable after 4 hours.
4. **Request headers:** add `Authorization: Bearer <your CRON_SECRET>`. This is the only
   accepted form; a `?key=` query param is rejected because URLs end up in access logs.

GitHub Actions `schedule:` works too, but its minimum is ~5 min and runs are often
delayed under load — cron-job.org is more punctual for this.

### 6.3 Cold starts without a keep-warm ping
If you skip §6.5, the instance sleeps between visits. The
first request after idle (whoever sends it — cron or a user) pays Render's cold-start
cost, roughly tens of seconds. The frontend's initial session check (`App.tsx`) shows a
"waking up the server" message if that first load runs long, so this reads as expected
behavior rather than a broken app.

### 6.4 Verify
- `curl -s -H "Authorization: Bearer $CRON_SECRET" https://<your-service>.onrender.com/api/sync`
  → `{"ok":true}`. Without the header → `401 Unauthorized`.
- Confirm the cron-job.org execution history shows `200` or `202` responses, and turn on
  its failure notifications.

> Security note: `protectCron` fails closed. With no `CRON_SECRET` set, the sync
> endpoints return `401` rather than running — so `CRON_SECRET` must be set on any
> deploy where an external scheduler drives sync, otherwise sync silently stops.

### 6.5 Keep-warm ping (optional, avoids cold starts)
Add a second cron-job.org job:
- **URL:** `https://<your-service>.onrender.com/health` (public, returns `ok`, no DB or
  Figma calls, no auth header needed)
- **Schedule:** every 10 minutes (must be under Render's ~15 min idle timeout)
- Enable failure notifications.

Cost: ~4,300 trivial requests/month, but the instance is up ~24/7 ≈ 744 of the 750 free
instance-hours. A second free web service in the same workspace would exhaust the cap
mid-month and get suspended. If that's a concern, use a paid Starter instance instead.
