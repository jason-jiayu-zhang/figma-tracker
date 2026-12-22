---
name: verify
description: Check a change by really running this app, the way someone would use it. Use after changing UI or server code, before saying it is done or committing.
---

# Verify a change

Run `bash scripts/check.sh` first (install, tests, type check, build, server boot).
Then exercise the part you changed. Use fake data only; no real Supabase or Figma
credentials are needed.

## UI changes

Start the app with the mock API in the background (the port must be 5173):

```bash
MOCK_API=1 npx vite > /tmp/vite.log 2>&1 &
```

Screenshot each page you changed, then look at the image:

```bash
node .claude/skills/verify/screenshot.js /studio /tmp/studio.png
```

- Pages: `/studio`, `/files`, `/settings`, `/profile`, `/onboard`, `/docs`.
- Pass a width as the third argument (for example `390`) to check a phone layout.
- For a change to a control, write a short Playwright script that clicks it and
  screenshot the result.
- Mock data lives in `vite.mock.ts`. An endpoint it does not list returns `{}`,
  so add realistic data there if your page needs it.
- Blocked PostHog requests in a cloud session are expected.

Stop the dev server you started when you are done.

## Server changes

Start `server.js` with the fake settings used by `smoke()` in `scripts/check.sh`
and call the route you changed with `curl`. Try one request that should be
refused (no session, bad input) as well as one that should work.

Routes that read or write the database cannot succeed without a real Supabase
project. Cover their logic with a test in `backend/lib/`, and say in your report
that the route was not run end to end.

## Report

Show the command output or screenshot, and list anything you could not check.
