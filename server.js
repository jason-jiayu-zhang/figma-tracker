require("dotenv").config();
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const cron = require("node-cron");
const path = require("path");
const apiRouter = require("./backend/routes/api");
const oauthRouter = require("./backend/routes/oauth");
const userRouter = require("./backend/routes/user");
const { runDailySync } = require("./backend/syncService");
const { sessionGuard } = require("./backend/supabaseClient");

const app = express();
const PORT = process.env.PORT || 3001;

// Credentialed CORS — a wildcard origin cannot be used with cookies.
// Allowed origins come from APP_URL (plus local dev).
const allowedOrigins = [
  process.env.APP_URL,
  "http://localhost:5173",
  "http://localhost:3001",
].filter(Boolean);

app.use(
  cors({
    origin: function (origin, cb) {
      // Allow same-origin / server-to-server requests (no Origin header).
      if (!origin) return cb(null, true);
      if (allowedOrigins.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
    credentials: true,
  }),
);
app.use(cookieParser());
app.use(express.json({ limit: "20kb" }));

// Security headers. Only the embed widget (/embed-widget, or any page opened
// with ?standalone=1) may be framed by other sites; everything else refuses
// framing, so clickjacking defense doesn't rest on SameSite cookies alone.
const HTTPS_ORIGIN = (process.env.APP_URL || "").startsWith("https://");
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (HTTPS_ORIGIN) res.set("Strict-Transport-Security", "max-age=15552000");
  const embeddable = req.path === "/embed-widget" || req.query.standalone === "1";
  if (!embeddable) {
    res.set("X-Frame-Options", "DENY");
    res.set("Content-Security-Policy", "frame-ancestors 'none'");
  }
  next();
});

// API responses change about once a day: let browsers keep them but revalidate
// every time, so an unchanged response costs a bodyless 304 and unpublishing or
// logging out still takes effect immediately.
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "private, no-cache");
  next();
});

// Reject sessions that were logged out or whose account was disconnected.
// Public routes never read the session, so skip the lookup there.
app.use("/api", (req, res, next) =>
  req.path.startsWith("/public/") ? next() : sessionGuard(req, res, next),
);

// Liveness probe for the external keep-warm ping (no DB / Figma calls).
app.get("/health", (req, res) => {
  res.status(200).type("text/plain").send("ok");
});

// Serve static frontend from Vite build directory. Files in /assets have a content
// hash in their name, so they never need to be downloaded (or revalidated) twice.
// No SPA fallback there: a stale chunk URL must 404, not get index.html as JS.
app.use(
  "/assets",
  express.static(path.join(__dirname, "dist", "assets"), { immutable: true, maxAge: "1y" }),
  (req, res) => res.sendStatus(404),
);
app.use(express.static(path.join(__dirname, "dist")));

// API routes
app.use("/api", apiRouter);
app.use("/api/oauth", oauthRouter);
app.use("/api/user", userRouter);

// Fallback to index.html for any non-API route (Client-side routing support)
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "dist", "index.html"));
});

// Export the app (also usable by the legacy api/index.js wrapper).
module.exports = app;

/**
 * Start the server when run directly (`node server.js` / `npm start`) — this is
 * how Render runs it. Guarded so importing `app` (e.g. tests) doesn't listen.
 */
if (require.main === module) {
  // Resident background sync. On by default only in a deployment (https APP_URL): a
  // local server usually shares the production database, and its syncs would be real.
  // RESIDENT_SYNC=on|off overrides; use off when an EXTERNAL cron drives GET /api/sync.
  const RESIDENT_SYNC =
    process.env.RESIDENT_SYNC === "on" || (process.env.RESIDENT_SYNC !== "off" && HTTPS_ORIGIN);

  if (RESIDENT_SYNC) {
    // Files are fetched once per sync day (08:00 UTC rollover); the hourly tick and
    // the run at boot only pick up what a restart, sleep or failure missed.
    const sync = () =>
      runDailySync().catch((err) => console.error("[cron] Sync failed:", err.message));
    cron.schedule("5 * * * *", sync, { timezone: "UTC" });
    sync();
  } else {
    console.log("[service-v3] Resident sync off — GET /api/sync drives it.");
  }

  app.listen(PORT, () => {
    console.log(`\n🚀 FIGMA TRACKER V3 STARTED`);
    console.log(`   Running at http://localhost:${PORT}`);
    console.log(
      RESIDENT_SYNC
        ? `   Sync: once a day (08:00 UTC rollover)\n`
        : `   Sync: only via GET /api/sync (set RESIDENT_SYNC=on to run it here)\n`,
    );
  });
}
