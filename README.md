# Fimanu — Figma Activity Tracker V3

GitHub-style activity tracker and embed studio for Figma files. Users log in with **Figma OAuth**, choose which files to track, and style embeddable widgets in **Studio** (`/studio`). A background sync service pulls file metadata, version history, comments, and dev resources into Supabase, and users can publish read-only embeds (heatmaps, streak badges, and file breakdowns) under a URL-safe public handle (`profile_slug`).

## Features

- **Studio & Embeddable Widgets**: Style and export three widget types for READMEs, Notion pages, or portfolios:
  - **Activity Heatmap**: GitHub-style contribution calendar with preset themes (Fimanu, GitHub, Figma, Custom).
  - **Streak Badge**: Current day streak or edit count badge available as an iframe or server-rendered SVG (`/api/public/:slug/badge.svg`).
  - **File Volume Breakdown**: Visual breakdown of version activity across tracked files.
- **Multi-Account OAuth**: Log in with Figma OAuth; every user sees and tracks only their own files, with a toggle between **My changes** (`mode=individual`) and **All changes** (`mode=all`).
- **Multi-File Management**: Track multiple Figma files simultaneously, filter widgets by specific files, or archive/unarchive files from the Files page (`/files`) without losing history.
- **Rich Activity & Insights**: Syncs version labels, descriptions, designer attribution, file comments (`file_comments:read`), and dev resources (`file_dev_resources:read`) to compute streaks, velocity, and activity insights.
- **Opt-In Public Sharing**: Publishing is off by default and controlled in Settings (`/settings`) via `public_enabled` and a custom `profile_slug`.
- **Adaptive, Cron, or Webhook Syncing**: Runs an in-process adaptive sync loop by default, or can be driven by an external cron (`RESIDENT_SYNC=off`) and Figma Webhooks v2 (`POST /api/webhook`).
- **Encrypted Tokens**: Figma OAuth access and refresh tokens are encrypted at rest (AES-256-GCM) and refreshed automatically before expiry.

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 7, React Router 8, Tailwind CSS v4 (`@tailwindcss/vite`), Lucide React, `react-colorful`, `date-fns`, `axios`, `posthog-js`, `react-helmet-async`.
- **Backend**: Node.js, Express, `node-cron`, `jsonwebtoken`, `cookie-parser`, `cors`.
- **Database**: Supabase (PostgreSQL).
- **APIs**: Figma REST API (OAuth2, Current User, File Metadata, Version History, Comments, Dev Resources, Webhooks v2).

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

# Must match the passcode used when creating the Figma webhook subscription (POST /api/webhook)
FIGMA_WEBHOOK_PASSCODE=

# Set to `off` when an external scheduler drives sync instead of the in-process loop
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
  - `routes/`: Express routers (`api.js` for sync/data/public/badge/webhook endpoints, `oauth.js` for Figma OAuth + dev-login, `user.js` for session user, file tracking/archiving, and profile settings).
  - `syncService.js`: Full and incremental page-based version, comment, and dev-resource syncing with per-owner OAuth token refresh.
  - `figmaService.js`: Figma REST API client and pagination handling.
  - `supabaseClient.js`: Supabase service client and `ft_session` JWT cookie helpers.
  - `tokenCrypto.js`: AES-256-GCM encryption/decryption for stored OAuth tokens.
  - `badgeFont.js`: Embedded Urbanist WOFF2 subsets for server-rendered SVG badges.
  - `lib/streaks.js`: Activity streak calculation logic (with tests in `streaks.test.js`).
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
  - `useFigmaData.ts`, `useEmbedSettings.ts`, `useStreakSettings.ts`, `useBreakdownSettings.ts`: Hooks for data fetching, polling, and persisted widget customization.
- `server.js`: Express entry point — serves the built frontend (`dist/`), `/health`, and `/api`, and runs the resident sync loop when `RESIDENT_SYNC` is not `off`.
- `schema.sql`: Idempotent PostgreSQL schema for Supabase (`users`, `oauth_states`, `teams`, `figma_files`, `file_versions`, `file_comments`, `dev_resources`, `sync_sessions`, `daily_activity`).

## Sync Logic

- **Adaptive Page Sync**: Checks one file per tick (round-robin by `updated_at`), polling every 2s when new versions are found and backing off to 10s when idle. Pages backward through recent versions and backfills older history using stored cursors (`sync_cursor`).
- **Scheduled Full Sync**: Runs daily at midnight (when resident sync is active) or via `GET /api/sync`.
- **Webhooks & Manual Sync**: Accepts Figma Webhooks v2 deliveries at `POST /api/webhook` (debounced by 30s) and manual user-triggered syncs from the UI at `POST /api/sync/manual`.
- **Resident or External Cron**: On an always-on host, the sync loop runs in-process; on free hosts set `RESIDENT_SYNC=off` and drive `GET /api/sync/incremental` (authorized with `CRON_SECRET`) from an external scheduler. Sync cursors and state live in Supabase, so either mode is safe across restarts.

## License

Released under the MIT License. See `LICENSE` for the full text.
