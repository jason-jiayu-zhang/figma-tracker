const express = require("express");
const { serverError } = require("../lib/http");
const crypto = require("crypto");
const router = express.Router();
const supabase = require("../supabaseClient");
const { getSessionUser } = supabase;
const { runDailySync, takeSyncFailure } = require("../syncService");
const { getSnapshot } = require("../activityStore");
const { createTtlCache } = require("../lib/ttlCache");
const { computeStreaks, shiftDay } = require("../lib/streaks");
const { lastCompleteDay } = require("../lib/syncWindow");
const { URBANIST_700_WOFF2_B64, URBANIST_500_WOFF2_B64 } = require("../badgeFont");

const DEFAULT_TZ = "America/Los_Angeles";

/** Constant-time string comparison (avoids leaking the secret via timing). */
function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// Protect the cron-triggered sync endpoints. Requires CRON_SECRET via
// `Authorization: Bearer <secret>`, which is what the external scheduler sends.
// Not accepted as a query param: URLs end up in access logs. With no secret configured there is nothing to check, and
// /api/sync burns the app's Figma quota, so an unset secret rejects rather
// than opening the endpoint.
function protectCron(req, res, next) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.warn("[auth] Cron endpoint rejected — CRON_SECRET is not set");
    return res.status(401).json({ error: "Unauthorized" });
  }
  const auth = req.headers["authorization"] || "";
  const provided = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (provided && safeEqual(provided, secret)) return next();
  console.warn("[auth] Unauthorized cron attempt (bad/missing secret)");
  return res.status(401).json({ error: "Unauthorized" });
}

// ============================================================
// Helpers
// ============================================================

function makeDateFormatter(tz) {
  try {
    const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    // sanity-format to trigger a throw on invalid tz
    f.format(new Date());
    return f;
  } catch (e) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: DEFAULT_TZ });
  }
}

/** A snapshot's non-archived files, optionally narrowed by file key. Routing every
   aggregation through this keeps "active only" the default and prevents a new
   query from silently counting archived files. */
function activeFiles(snapshot, fileKeys = []) {
  return snapshot.files.filter(
    (f) => !f.archived_at && (fileKeys.length === 0 || fileKeys.includes(f.file_key)),
  );
}

/** A file's edits, restricted to the user's own in "individual" mode. */
const editsFor = (file, mode) =>
  mode === "individual" ? file.versions.filter((v) => v.mine) : file.versions;

/** last_modified, or the newest counted edit when it falls after the synced days
 *  (a file added today carries today's date from its first metadata fetch). */
function lastEdit(file, cutoff) {
  if (!file.last_modified || Date.parse(file.last_modified) < cutoff) return file.last_modified;
  const newest = file.versions.reduce((max, v) => Math.max(max, v.at), 0);
  return newest ? new Date(newest).toISOString() : null;
}

/**
 * Stats for a user's owned files.
 * @param user { id, figma_user_id }
 * @param mode "all" | "individual"
 */
async function computeStats(user, mode) {
  const snapshot = await getSnapshot(user);
  const files = activeFiles(snapshot);
  return {
    filesTracked: files.length,
    totalVersions: files.reduce((n, f) => n + editsFor(f, mode).length, 0),
    lastSync: snapshot.lastSync,
    mode,
  };
}

// A new file counts as "still importing" this long before we stop waiting on it.
const PENDING_MS = 3600 * 1000;

/**
 * Files list for a user's owned files with version counts.
 * Archived files are excluded unless `includeArchived` (the Files page needs
 * them to render its "Archived" section with an un-archive action).
 */
async function computeFiles(user, mode, includeArchived = false) {
  const snapshot = await getSnapshot(user);
  const files = includeArchived ? snapshot.files : activeFiles(snapshot);
  return files
    .map((f) => ({
      file_key: f.file_key,
      name: f.name,
      last_modified: lastEdit(f, snapshot.cutoff),
      last_synced_at: f.last_synced_at,
      project_name: f.project_name,
      archived_at: f.archived_at,
      versionCount: editsFor(f, mode).length,
      pending: !f.last_sync_check && Date.now() - Date.parse(f.created_at) < PENDING_MS,
    }))
    .sort((a, b) => (b.last_modified || "").localeCompare(a.last_modified || ""));
}

/**
 * Activity (daily edit counts) for a user's owned files, bucketed in `tz`. Covers
 * the `days` days ending at the last complete one, so today never appears.
 */
async function computeActivity(user, { days, mode, tz, fileKeys }) {
  const snapshot = await getSnapshot(user);
  const fmt = makeDateFormatter(tz);
  const lastDay = lastCompleteDay(fmt, snapshot.cutoff);
  const firstDay = shiftDay(lastDay, 1 - days);

  const rows = [];
  const files = [];
  const dailyTotals = {};
  let totalEdits = 0;

  for (const f of activeFiles(snapshot, fileKeys)) {
    const byDay = {};
    for (const v of editsFor(f, mode)) {
      const date = fmt.format(new Date(v.at)); // YYYY-MM-DD in tz
      if (date >= firstDay && date <= lastDay) byDay[date] = (byDay[date] || 0) + 1;
    }
    const counts = Object.entries(byDay);
    if (counts.length === 0) continue;

    files.push({
      file_key: f.file_key,
      name: f.name,
      last_modified: lastEdit(f, snapshot.cutoff),
      version_count: counts.reduce((n, [, c]) => n + c, 0),
    });
    for (const [date, count] of counts) {
      rows.push({
        activity_date: date,
        version_count: count,
        figma_files: { file_key: f.file_key, name: f.name },
      });
      dailyTotals[date] = (dailyTotals[date] || 0) + count;
      totalEdits += count;
    }
  }
  rows.sort((a, b) => b.activity_date.localeCompare(a.activity_date));

  return { rows, files, dailyTotals, totalEdits, days, mode, tz, lastDay };
}

/** Day streak and all-time edit count through the last complete day in `tz`. */
async function computeStreak(user, { mode, tz }) {
  const snapshot = await getSnapshot(user);
  const fmt = makeDateFormatter(tz);
  const lastDay = lastCompleteDay(fmt, snapshot.cutoff);

  const activeDates = new Set();
  let edits = 0;
  for (const f of activeFiles(snapshot)) {
    for (const v of editsFor(f, mode)) {
      const date = fmt.format(new Date(v.at));
      if (date > lastDay) continue;
      activeDates.add(date);
      edits++;
    }
  }
  // The day after the last complete one is "today": always empty, so it takes
  // computeStreaks' grace day and the streak is judged from the last complete day.
  const { current } = computeStreaks(activeDates, shiftDay(lastDay, 1));
  return { streak: current, edits };
}

/** Resolve a public profile slug → user, gated on public_enabled. */
async function resolvePublicUser(slug) {
  const { data, error } = await supabase
    .from("users")
    .select("id, figma_user_id, public_enabled, handle, display_name, img_url")
    .eq("profile_slug", slug)
    .maybeSingle();
  if (error) throw error;
  if (!data || !data.public_enabled) return null;
  return {
    id: data.id,
    figma_user_id: data.figma_user_id,
    handle: data.handle || data.display_name || null,
    img_url: data.img_url || null,
  };
}

function parseMode(req) {
  return req.query.mode === "individual" ? "individual" : "all";
}

/** Valid canonical IANA zone from ?tz=, falling back to DEFAULT_TZ. */
function parseTz(req) {
  return makeDateFormatter(String(req.query.tz || DEFAULT_TZ)).resolvedOptions().timeZone;
}

/** ?days= clamped to the range the UI offers (1..3650), default 365. */
function parseDays(req) {
  const n = parseInt(req.query.days, 10);
  return Number.isNaN(n) ? 365 : Math.max(1, Math.min(3650, n));
}

function parseFileKeys(req) {
  let fileKeys = req.query.fileKeys || req.query.fileKey;
  if (fileKeys && !Array.isArray(fileKeys)) fileKeys = fileKeys.split(",");
  return (fileKeys || []).filter(Boolean);
}

// ============================================================
// Sync trigger routes
// ============================================================

// GET or POST /api/sync — scheduler entry point. Each file is fetched at most once
// per sync day however often this is called, so a frequent schedule only adds
// retries. Waits up to SYNC_WAIT_MS (schedulers time out around 30s): 200 when done,
// 202 when still running, 500 when a run failed, including an earlier one whose
// caller had already been answered.
// /sync/incremental is the URL existing cron jobs were set up with.
const SYNC_WAIT_MS = 20 * 1000;
router.all(["/sync", "/sync/incremental"], protectCron, async (req, res) => {
  let timer;
  const result = await Promise.race([
    runDailySync().catch((err) => {
      console.error("[sync] Daily sync failed:", err.message);
      return {};
    }),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ running: true }), SYNC_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  const failure = takeSyncFailure();
  if (failure) return res.status(500).json({ ok: false, error: failure, ...result });
  res.status(result.running ? 202 : 200).json({ ok: true, ...result });
});

// ============================================================
// Session-scoped data routes
// ============================================================

// GET /api/stats?scope=mine&mode=all|individual
router.get("/stats", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });
    const stats = await computeStats(session, parseMode(req));
    res.json(stats);
  } catch (err) {
    serverError(res, err);
  }
});

// GET /api/files?mode=all|individual&includeArchived=1
router.get("/files", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });
    const includeArchived =
      req.query.includeArchived === "1" || req.query.includeArchived === "true";
    const files = await computeFiles(session, parseMode(req), includeArchived);
    res.json(files);
  } catch (err) {
    serverError(res, err);
  }
});

// GET /api/activity?days=&mode=all|individual&tz=<IANA>&fileKeys=
router.get("/activity", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });
    const days = parseDays(req);
    const tz = parseTz(req);
    const result = await computeActivity(session, {
      days,
      mode: parseMode(req),
      tz,
      fileKeys: parseFileKeys(req),
    });
    res.json(result);
  } catch (err) {
    serverError(res, err);
  }
});

// GET /api/versions/:fileKey — version timeline for a session-owned file
router.get("/versions/:fileKey", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });

    const { fileKey } = req.params;
    const limit = parseInt(req.query.limit) || 100;
    const mode = parseMode(req);

    const snapshot = await getSnapshot(session);
    const fileRow = snapshot.files.find((f) => f.file_key === fileKey);
    if (!fileRow) return res.status(404).json({ error: "File not found." });

    let query = supabase
      .from("file_versions")
      .select(
        "version_id, label, description, created_at, created_by_handle, created_by_figma_user_id",
      )
      .eq("file_id", fileRow.id)
      .lt("created_at", new Date(snapshot.cutoff).toISOString())
      .order("created_at", { ascending: false })
      .limit(limit);
    if (mode === "individual")
      query = query.eq("created_by_figma_user_id", session.figma_user_id);

    const { data: versions, error: vErr } = await query;
    if (vErr) return serverError(res, vErr);

    res.json({ fileName: fileRow.name, fileKey, mode, versions: versions || [] });
  } catch (err) {
    serverError(res, err);
  }
});

// ============================================================
// PUBLIC profile routes (no cookie; gated on public_enabled)
// ============================================================

// Public aggregations walk the profile's full history, so identical anonymous
// requests share one computation for a short TTL. The public_enabled gate still
// runs on every request, so unpublishing takes effect immediately. In-flight
// promises are cached too, so a burst of identical requests computes once.
const PUBLIC_TTL_MS = 60 * 1000;
const publicCache = createTtlCache({ ttlMs: PUBLIC_TTL_MS, maxEntries: 500 });

function cachedPublic(kind, user, req, compute) {
  const key = [
    kind, user.id, parseMode(req), parseTz(req), parseDays(req),
    [...new Set(parseFileKeys(req))].sort().join(","),
  ].join("|");
  let p = publicCache.get(key);
  if (!p) {
    p = compute();
    publicCache.set(key, p);
    p.catch(() => publicCache.delete(key));
  }
  return p;
}

router.get("/public/:slug/stats", async (req, res) => {
  try {
    const user = await resolvePublicUser(req.params.slug);
    if (!user) return res.status(404).json({ error: "Profile not found" });
    const stats = await cachedPublic("stats", user, req, () => computeStats(user, parseMode(req)));
    res.json({ ...stats, handle: user.handle, img_url: user.img_url });
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/public/:slug/files", async (req, res) => {
  try {
    const user = await resolvePublicUser(req.params.slug);
    if (!user) return res.status(404).json({ error: "Profile not found" });
    const files = await cachedPublic("files", user, req, () => computeFiles(user, parseMode(req)));
    // Public allowlist: the owner's private Files-page projection carries
    // thumbnails, project/team names and internal ids that publishing never
    // promised to expose.
    res.json(
      files.map((f) => ({
        file_key: f.file_key,
        name: f.name,
        last_modified: f.last_modified,
        versionCount: f.versionCount,
      })),
    );
  } catch (err) {
    serverError(res, err);
  }
});

router.get("/public/:slug/activity", async (req, res) => {
  try {
    const user = await resolvePublicUser(req.params.slug);
    if (!user) return res.status(404).json({ error: "Profile not found" });
    const days = parseDays(req);
    const tz = parseTz(req);
    const result = await cachedPublic("activity", user, req, () =>
      computeActivity(user, { days, mode: parseMode(req), tz, fileKeys: parseFileKeys(req) }),
    );
    // Each widget asks for only the part it draws: the per-file-per-day rows are by
    // far the largest, and no embed needs them.
    const { dailyTotals, files, lastDay } = result;
    res.json(req.query.view === "files" ? { files, lastDay } : { dailyTotals, lastDay });
  } catch (err) {
    serverError(res, err);
  }
});

// GET /api/public/:slug/streak?mode=&tz=
router.get("/public/:slug/streak", async (req, res) => {
  try {
    const user = await resolvePublicUser(req.params.slug);
    if (!user) return res.status(404).json({ error: "Profile not found" });
    const result = await cachedPublic("streak", user, req, () =>
      computeStreak(user, { mode: parseMode(req), tz: parseTz(req) }),
    );
    res.json(result);
  } catch (err) {
    serverError(res, err);
  }
});

function escapeXml(s) {
  return String(s).replace(/[<>&'"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]),
  );
}

/** Validate a bare hex color param (no `#`, e.g. `bg=fffaf4`) and re-add `#`.
 *  Returns null for anything invalid so callers fall back to the theme preset.
 *  Regex-gated so only `#[0-9a-fA-F]{3,8}` ever reaches the SVG. */
function parseHexParam(v) {
  return typeof v === "string" && /^[0-9a-fA-F]{3,8}$/.test(v) ? "#" + v : null;
}

/** A droppable streak badge (SVG) styled to match the dashboard's light,
 *  soft-card look: cream/ink surface, hairline border, accent flame. */
// Advance widths (px at 12px) measured from the embedded Urbanist subset. The
// badge is an <img>-embedded SVG, so it can't measure text at render time; these
// stand in for it. Estimating from character counts (7.4 / 6.2 px per char) ran
// ~5px wide on the label, which showed up as extra right padding — the content
// looked off-center inside the pill.
const BADGE_DIGIT_W = [7.25, 3.96, 6.86, 6.14, 6.95, 6.89, 6.59, 6.6, 6.54, 6.58]; // bold 700, digits 0-9
const BADGE_COMMA_W = 3.04; // bold 700
const BADGE_LABEL_W = { "day streak": 56.37, edits: 25.61 }; // medium 500

function buildBadgeSvg({ metric, value, theme, emoji, colors = {}, radius }) {
  const isDark = theme === "dark";
  // Dashboard design tokens (src/index.css @theme) as the base preset;
  // explicit color params (already validated + `#`-prefixed) override per token.
  const preset = isDark
    ? { accent: "#f23b27", surface: "#1f1f1f", border: "rgba(255,255,255,0.10)", ink: "#f5f5f5", muted: "#a6a6a6" }
    : { accent: "#f23b27", surface: "#fffaf4", border: "#ebebeb", ink: "#1a1a1a", muted: "#737373" };
  const accent = colors.accent || preset.accent;
  const surface = colors.bg || preset.surface; // canvas cream / dark ink
  const border = colors.border || preset.border; // line
  const ink = colors.ink || preset.ink;
  const muted = colors.muted || preset.muted; // body

  const num =
    metric === "edits" ? Number(value).toLocaleString("en-US") : String(value);
  const label = metric === "edits" ? "edits" : "day streak";

  const fontSize = 12;
  const numW = [...num].reduce(
    (sum, ch) => sum + (ch === "," ? BADGE_COMMA_W : BADGE_DIGIT_W[Number(ch)] ?? 6.9),
    0
  );
  const labelW = BADGE_LABEL_W[label] ?? label.length * 5.6;
  const iconBox = 16;
  const padX = 11;
  const gap = 7; // icon → number, number → label
  const h = 28;
  // Content is laid out at its exact width, then the pill is rounded up to a whole
  // pixel and the sub-pixel remainder split evenly so left/right padding match.
  const contentW = padX + iconBox + gap + numW + gap + labelW + padX;
  const w = Math.ceil(contentW);
  const inset = (w - contentW) / 2;
  const r = radius != null ? radius : 8; // card-like rounding

  const iconY = (h - iconBox) / 2;
  const iconX = padX + inset;
  const flame = emoji
    ? `<text x="${iconX + iconBox / 2}" y="${h / 2}" font-size="15" text-anchor="middle" dominant-baseline="central">🔥</text>`
    : `<g transform="translate(${iconX}, ${iconY}) scale(0.667)" fill="none" stroke="${accent}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></g>`;

  const numX = iconX + iconBox + gap;
  const labelX = numX + numW + gap;
  const ariaLabel = `${num} ${label}`;
  // Match the dashboard's Urbanist. An <img>-embedded SVG can't reach the page's
  // web fonts, so the font is inlined as an @font-face (a tiny subset pinned to
  // the two weights the badge uses). `sans-serif` closes the stack so renderers
  // without embedded-font support still get sans, never serif. Never lead with
  // an unquoted hyphenated token like `-apple-system` — some renderers drop the
  // whole declaration and fall back to serif.
  const font = "'Urbanist','Segoe UI',system-ui,Helvetica,Arial,sans-serif";
  const fontFaces =
    `@font-face{font-family:'Urbanist';font-style:normal;font-weight:700;src:url(data:font/woff2;base64,${URBANIST_700_WOFF2_B64}) format('woff2');}` +
    `@font-face{font-family:'Urbanist';font-style:normal;font-weight:500;src:url(data:font/woff2;base64,${URBANIST_500_WOFF2_B64}) format('woff2');}`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeXml(ariaLabel)}">
  <title>${escapeXml(ariaLabel)}</title>
  <defs><style>${fontFaces}</style></defs>
  <rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="${r}" fill="${surface}" stroke="${border}"/>
  ${flame}
  <text x="${numX}" y="${h / 2 + 1}" fill="${ink}" font-family="${font}" font-size="${fontSize}" font-weight="700" text-anchor="start" dominant-baseline="central" style="font-variant-numeric:tabular-nums">${escapeXml(num)}</text>
  <text x="${labelX}" y="${h / 2 + 1}" fill="${muted}" font-family="${font}" font-size="${fontSize}" font-weight="500" text-anchor="start" dominant-baseline="central">${escapeXml(label)}</text>
</svg>`;
}

// Badges get embedded in public READMEs/Notion and hammered by proxies with
// cache-busting params, so memoize the rendered SVG per slug+param set for a
// short TTL to avoid recomputing the streak every hit.
// Bounded and swept, so unauthenticated requests with ever-new params can't grow
// process memory.
const BADGE_TTL_MS = 60 * 1000;
const BADGE_MAX_ENTRIES = 1000;
const badgeCache = createTtlCache({ ttlMs: BADGE_TTL_MS, maxEntries: BADGE_MAX_ENTRIES });

// GET /api/public/:slug/badge.svg?theme=light|dark&metric=streak|edits&emoji=1
//   Style overrides (bare hex, no `#`): bg, text|ink, muted, accent, border, radius
router.get("/public/:slug/badge.svg", async (req, res) => {
  try {
    const mode = parseMode(req);
    // Canonicalize so case/alias variants share one cache key; invalid zones
    // fall back to the default instead of erroring.
    const tz = parseTz(req);
    const metric = req.query.metric === "edits" ? "edits" : "streak";
    const theme = req.query.theme === "dark" ? "dark" : "light";
    const emoji = req.query.emoji === "1" || req.query.emoji === "true";

    // Optional style overrides (bare hex, no `#`); invalid values fall back to
    // the theme preset inside buildBadgeSvg.
    const colors = {
      bg: parseHexParam(req.query.bg),
      ink: parseHexParam(req.query.text || req.query.ink),
      muted: parseHexParam(req.query.muted),
      accent: parseHexParam(req.query.accent),
      border: parseHexParam(req.query.border),
    };
    let radius;
    if (req.query.radius != null) {
      const n = parseInt(req.query.radius, 10);
      if (!Number.isNaN(n)) radius = Math.max(0, Math.min(24, n));
    }

    // Every style param must vary the cache key so different looks don't collide.
    const cacheKey = [
      req.params.slug, mode, tz, metric, theme, emoji,
      colors.bg, colors.ink, colors.muted, colors.accent, colors.border, radius,
    ].join("|");

    const sendSvg = (svg) => {
      res.set("Content-Type", "image/svg+xml");
      // Opened directly, an SVG is a document; allow only its inline styles and font.
      res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; font-src data:");
      // Short, so intermediaries stop serving the badge soon after unpublishing.
      res.set("Cache-Control", "public, max-age=60");
      res.send(svg);
    };

    const cached = badgeCache.get(cacheKey);
    if (cached) return sendSvg(cached);

    const user = await resolvePublicUser(req.params.slug);
    // Don't cache a not-found so a transient miss can't poison later hits.
    if (!user) return res.status(404).json({ error: "Profile not found" });

    const result = await computeStreak(user, { mode, tz });
    const value = metric === "edits" ? result.edits : result.streak;
    const svg = buildBadgeSvg({ metric, value, theme, emoji, colors, radius });

    badgeCache.set(cacheKey, svg);
    sendSvg(svg);
  } catch (err) {
    serverError(res, err);
  }
});

// ============================================================
// Misc
// ============================================================

// GET /api/sync-history — last 20 sync sessions
router.get("/sync-history", async (req, res) => {
  try {
    const session = getSessionUser(req);
    if (!session) return res.status(401).json({ error: "Not authenticated" });
    // sync_sessions is global (no owner column), so any logged-in user sees
    // every row — keep `error_message` out of it, it can carry internal detail.
    const { data, error } = await supabase
      .from("sync_sessions")
      .select("id, synced_at, files_synced, new_versions_found, status")
      .order("synced_at", { ascending: false })
      .limit(20);
    if (error) return serverError(res, error);
    res.json(data || []);
  } catch (err) {
    serverError(res, err);
  }
});

module.exports = router;
