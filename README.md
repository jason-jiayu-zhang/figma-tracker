# Fimanu — Figma Activity Tracker V3

GitHub-style activity tracker and embed studio for Figma files. Users log in with **Figma OAuth**, choose which files to track, and style embeddable widgets in **Studio** (`/studio`). A background sync service pulls file metadata, version history, comments, and dev resources into Supabase, and users can publish read-only embeds (heatmaps, streak badges, and file breakdowns) under a URL-safe public handle (`profile_slug`).

## Features

- **Studio & Embeddable Widgets**: Style and export three widget types for READMEs, Notion pages, or portfolios:
  - **Activity Heatmap**: GitHub-style contribution calendar with preset themes (Fimanu, GitHub, Figma, Custom).
  - **Streak Badge**: Current day streak or edit count badge available as an iframe or server-rendered SVG (`/api/public/:slug/badge.svg`).
  - **File Volume Breakdown**: Visual breakdown of version activity across tracked files.
- **Multi-Account OAuth**: Log in with Figma OAuth; every user sees and tracks only their own files, with a toggle between **My changes** (`mode=individual`) and **All changes** (`mode=all`).
- **Multi-File Management**: Track multiple Figma files simultaneously, filter widgets by specific files, or archive/unarchive files from the Files page (`/files`) without losing history.
- **Rich Activity & Insights**: Syncs version labels, descriptions, designer attribution, file comments (`file_comments:read`), and dev resources (`file_dev_resources:read`) and computes streaks and activity totals.
- **Opt-In Public Sharing**: Publishing is off by default and controlled in Settings (`/settings`) via `public_enabled` and a custom `profile_slug`.
- **Once-Daily Syncing**: Each file is fetched once a day, by an in-process schedule or an external cron (`RESIDENT_SYNC=off`). Widgets show complete days only, so today's edits appear after the next sync.
- **Encrypted Tokens**: Figma OAuth access and refresh tokens are encrypted at rest (AES-256-GCM) and refreshed automatically before expiry.

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 7, React Router 8, Tailwind CSS v4 (`@tailwindcss/vite`), Lucide React, `react-colorful`, `date-fns`, `axios`, `posthog-js`, `react-helmet-async`.
- **Backend**: Node.js, Express, `node-cron`, `jsonwebtoken`, `cookie-parser`, `cors`.
- **Database**: Supabase (PostgreSQL).
- **APIs**: Figma REST API (OAuth2, Current User, File Metadata, Version History, Comments, Dev Resources).

## Setup

### 1. Prerequisites

- A [Supabase](https://supabase.com/) project (run `schema.sql` in the SQL Editor).
- A [Figma OAuth app](https://www.figma.com/developers/api#oauth2) (client id + secret, with redirect URI `http://localhost:5173/api/oauth/callback` for local dev).
- Node.js installed locally.

### 2. Environment Variables

Copy `.env.example` to `.env` in the root directory and fill in your values:

```env
PORT=3001

# Supabase — service_role key, server-side only (never expose to the browser)
SUPABASE_URL=https://your-project-ref.supabase.co
SUPABASE_SERVICE_KEY=your_supabase_service_role_key

# Figma OAuth app
FIGMA_CLIENT_ID=your_figma_client_id
FIGMA_CLIENT_SECRET=your_figma_client_secret
FIGMA_OAUTH_REDIRECT_URI=http://localhost:5173/api/oauth/callback

# Public origin the app is served from (used for CORS, cookie Secure detection, and post-OAuth redirect)
APP_URL=http://localhost:5173

# Secrets — generate each with: openssl rand -hex 32
# TOKEN_ENCRYPTION_KEY must be >=32 chars; the server refuses to start without it
SESSION_SECRET=replace_me_with_a_random_32_byte_hex_string
TOKEN_ENCRYPTION_KEY=replace_me_with_a_random_32_byte_hex_string

# Authorizes cron-driven sync endpoints (/api/sync, /api/sync/incremental)
CRON_SECRET=

# In-process daily sync: `on`, `off`, or empty for on only when APP_URL is https. Keep it off
# locally if you share the production database
RESIDENT_SYNC=

# Local dev only: unlocks GET /api/oauth/dev-login to bypass Figma OAuth on localhost
DEV_LOGIN=1

# Frontend build-time vars (Vite)
VITE_API_URL=
VITE_CONTACT_EMAIL=you@example.com
```

Note: `.env.development` sets `VITE_IS_APP=1` in local `vite dev` so app routes (`/studio`, `/files`, `/settings`, `/onboard`) are served directly on `localhost:5173`. See `DEPLOYMENT.md` for the full production setup on Render.

### 3. Installation & Development

```bash
# Install dependencies
npm install

# Start both backend (Express on :3001) and frontend (Vite on :5173) concurrently
npm run dev

# Run backend unit tests
npm test
```

The application will be available at `http://localhost:5173` (Vite dev server, which proxies `/api` to `http://localhost:3001`). You can also run Vite with `MOCK_API=1` to preview the UI using mock API responses (`vite.mock.ts`) without a backend or Figma login.

## Project Structure

- `backend/`: Backend services, API routes, and workers.
  - `routes/`: Express routers (`api.js` for sync/data/public/badge endpoints, `oauth.js` for Figma OAuth + dev-login, `user.js` for session user, file tracking/archiving, and profile settings).
  - `syncService.js`: Once-daily version, comment, and dev-resource syncing with per-owner OAuth token refresh.
  - `activityStore.js`: Per-owner copy of synced history, kept in memory, re-read only when it changed, and used by every data route.
  - `figmaService.js`: Figma REST API client and pagination handling.
  - `supabaseClient.js`: Supabase service client and `ft_session` JWT cookie helpers.
  - `tokenCrypto.js`: AES-256-GCM encryption/decryption for stored OAuth tokens.
  - `badgeFont.js`: Embedded Urbanist WOFF2 subsets for server-rendered SVG badges.
  - `lib/streaks.js`: Activity streak calculation logic (with tests in `streaks.test.js`).
  - `lib/syncWindow.js`: Sync-day boundaries, retry and skip rules (with tests in `syncWindow.test.js`).
  - `lib/throttle.js`: Per-account limit on user-triggered history imports (with tests in `throttle.test.js`).
  - `workers/onboardingWorker.js`: Background event worker for seeding initial files after OAuth callback.
- `src/`: React + TypeScript frontend application.
  - `pages/`:
    - `Studio.tsx`: Full-screen widget editor for styling and publishing Heatmaps, Streak Badges, and File Breakdowns (`/studio`).
    - `EmbedWidget.tsx`: Public standalone/iframe renderer for published widgets (`/embed-widget`).
    - `Files.tsx`: Tracked and archived file management (`/files`).
    - `Settings.tsx`: Public handle (`profile_slug`), publishing toggle, and account disconnect (`/settings`).
    - `Onboard.tsx`: Post-OAuth onboarding and initial file selection (`/onboard`).
    - `Landing.tsx`: Marketing landing and sign-in page (`/`).
    - `About.tsx`, `Docs.tsx`, `Privacy.tsx`, `Terms.tsx`: Public documentation and legal pages.
  - `components/`: `TopNav.tsx`, `Heatmap.tsx`, `FileVolumeBreakdown.tsx`, `embedControls.tsx`, `AddFileModal.tsx`, `Footer.tsx`, `LegalLayout.tsx`, `Seo.tsx`, and shared UI primitives (`ui.tsx`).
  - `useFigmaData.ts`, `useEmbedSettings.ts`, `useStreakSettings.ts`, `useBreakdownSettings.ts`: Hooks for data fetching and persisted widget customization.
- `server.js`: Express entry point — serves the built frontend (`dist/`), `/health`, and `/api`, and runs the resident sync schedule in deployments (or with `RESIDENT_SYNC=on`).
- `schema.sql`: Idempotent PostgreSQL schema for Supabase (`users`, `oauth_states`, `teams`, `figma_files`, `file_versions`, `file_comments`, `dev_resources`, `sync_sessions`, `daily_activity`).

## Sync Logic

- **Once a Day**: A sync day starts at 08:00 UTC (midnight PST / 1am PDT). Each file is fetched once per sync day: metadata first, then only versions newer than those stored. Version history is skipped entirely for files that weren't touched.
- **Complete Days Only**: Every data route stops at the last calendar day (in the viewer's timezone) that had fully ended when the sync day began. Today is never shown. If a file fails to sync, its owner's widgets hold at the last day that is complete for all of their files, for up to 2 days.
- **Idempotent Trigger**: `GET /api/sync` (authorized with `CRON_SECRET`) syncs whatever is still due and does nothing otherwise, so it is safe to call at any frequency. It answers `200` when done, `202` when still running, and `500` when a run failed. Failed files are retried every 4 hours; interrupted backfills resume from `sync_cursor`.
- **New Files**: Adding a file imports its history in the background without touching files that are already synced, limited to one import per account at a time with a 60s cooldown.

## License

Released under the MIT License. See `LICENSE` for the full text.
