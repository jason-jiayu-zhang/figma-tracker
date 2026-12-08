import type { Plugin } from "vite";

// Dev-only fake backend so the UI can be viewed without Express/Figma OAuth.
// Enabled with `MOCK_API=1 npm run dev` (see vite.config.ts); never part of a build.
const FILES = [
  ["aaa111", "Marketing Site", "Web"],
  ["bbb222", "Mobile App v3", "Product"],
  ["ccc333", "Design System", "Foundations"],
  ["ddd444", "Brand Refresh", "Brand"],
  ["eee555", "Onboarding Flow", "Product"],
].map(([file_key, name, project_name], i) => ({
  file_key,
  name,
  project_name,
  last_modified: new Date(Date.now() - (i + 1) * 86400000).toISOString(),
  versionCount: 40 + i * 17,
  archived_at: null,
}));

// Days before today in the viewer's timezone, like the real API.
function dayAgo(d: number, tz: string) {
  const day = new Date(new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date()) + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() - d);
  return day.toISOString().slice(0, 10);
}

function activity(days: number, tz: string) {
  const rows: unknown[] = [];
  const dailyTotals: Record<string, number> = {};
  for (let d = 1; d <= days; d++) {
    const date = dayAgo(d, tz);
    // Deterministic pseudo-random so the preview doesn't flicker between fetches.
    const seed = Math.sin(d * 12.9898) * 43758.5453;
    const r = seed - Math.floor(seed);
    if (r < 0.3) continue;
    let total = 0;
    FILES.forEach((f, i) => {
      const c = Math.floor(((r * (i + 2) * 7) % 5) * (i < 3 ? 1.5 : 0.6));
      if (!c) return;
      total += c;
      rows.push({ activity_date: date, version_count: c, figma_files: { file_key: f.file_key, name: f.name } });
    });
    if (total) dailyTotals[date] = total;
  }
  return { rows, dailyTotals, lastDay: dayAgo(1, tz) };
}

export function mockApi(): Plugin {
  return {
    name: "mock-api",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "", "http://localhost");
        if (!url.pathname.startsWith("/api/")) return next();
        const send = (code: number, body: unknown) => {
          res.statusCode = code;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(body));
        };
        switch (url.pathname) {
          case "/api/user/me":
            return send(200, { figma_user_id: "demo-user", handle: "demo", img_url: null, profile_slug: "demo", public_enabled: true });
          case "/api/stats":
            return send(200, { filesTracked: FILES.length, totalVersions: 420, lastSync: new Date().toISOString() });
          case "/api/activity":
            return send(200, activity(Number(url.searchParams.get("days")) || 365, url.searchParams.get("tz") || "America/Los_Angeles"));
          case "/api/files":
            return send(200, FILES);
          default:
            return send(200, {});
        }
      });
    },
  };
}
