const supabase = require("./supabaseClient");
const figma = require("./figmaService");
const { encrypt, decrypt } = require("./tokenCrypto");
const { createCoalescer } = require("./lib/coalesce");
const { createThrottle } = require("./lib/throttle");
const { MAX_SEEDED_FILE_KEYS } = require("./lib/fileKeys");
const { periodStart, isDue, isLost, isUntouched } = require("./lib/syncWindow");
const { invalidateOwner } = require("./activityStore");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================
// Per-file token resolution (multi-account)
// ============================================================

/**
 * Return a valid access token for a user row, refreshing + persisting if the
 * stored token is near or past expiry. Falls back to the existing token on
 * refresh failure.
 * @param {{ id, access_token, refresh_token, token_expires_at }|null} user
 */
async function ensureFreshToken(user) {
  if (!user) return null;
  let token = user.access_token || null;

  const exp = user.token_expires_at
    ? new Date(user.token_expires_at).getTime()
    : null;
  const bufferMs = 5 * 60 * 1000; // refresh if within 5 minutes of expiry
  const needsRefresh = exp !== null && exp - Date.now() < bufferMs;

  if (needsRefresh && user.refresh_token) {
    try {
      const refreshed = await figma.refreshAccessToken(user.refresh_token);
      token = refreshed.access_token;
      const newExpiry = new Date(
        Date.now() + (refreshed.expires_in || 0) * 1000,
      ).toISOString();
      const update = { access_token: encrypt(token), token_expires_at: newExpiry };
      if (refreshed.refresh_token) update.refresh_token = encrypt(refreshed.refresh_token);
      await supabase.from("users").update(update).eq("id", user.id);
      console.log(`[sync] Refreshed access token for user ${user.id}`);
    } catch (e) {
      console.error(
        `[sync] Token refresh failed for user ${user.id}:`,
        e.response?.data || e.message,
      );
      // keep the (possibly stale) existing token as a last resort
    }
  }

  return token;
}

/**
 * Resolve a (fresh) token for a given owner_user_id, using an in-run cache.
 */
async function getOwnerToken(ownerId, cache) {
  if (!ownerId) return null;
  if (cache.has(ownerId)) return cache.get(ownerId);
  const { data: user } = await supabase
    .from("users")
    .select("id, access_token, refresh_token, token_expires_at")
    .eq("id", ownerId)
    .maybeSingle();
  if (user) {
    user.access_token = decrypt(user.access_token);
    user.refresh_token = decrypt(user.refresh_token);
  }
  const token = (await ensureFreshToken(user)) || null;
  cache.set(ownerId, token);
  return token;
}

// ============================================================
// Per-file sync
// ============================================================

const FILE_COLS =
  "id, file_key, owner_user_id, sync_cursor, sync_completed, last_sync_check, updated_at";

/** Await a Supabase query and throw its error instead of silently dropping it. */
async function run(query) {
  const res = await query;
  if (res.error) throw new Error(res.error.message);
  return res;
}

// There is only one sync a day, so a rate-limited call waits its turn rather
// than giving the file up until the next retry.
async function withRetry(call) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const waitS = Number(err.response?.headers?.["retry-after"]) || 30;
      if (err.response?.status !== 429 || attempt === 3 || waitS > 120) throw err;
      await sleep(waitS * 1000);
    }
  }
}

/** Insert versions, ignoring ones already stored. Returns how many were new. */
async function insertVersions(fileId, versions) {
  if (versions.length === 0) return 0;
  const rows = versions.map((v) => ({
    file_id: fileId,
    version_id: v.id,
    label: v.label || null,
    description: v.description || null,
    created_at: v.created_at,
    created_by_figma_user_id: v.user ? v.user.id : null,
    created_by_handle: v.user ? v.user.handle : null,
  }));
  const { count } = await run(
    supabase.from("file_versions").upsert(rows, {
      onConflict: "file_id,version_id",
      ignoreDuplicates: true,
      count: "exact",
    }),
  );
  return count || 0;
}

/**
 * Page backward from the newest version until one is already stored. Nothing is
 * written until the walk finishes: a partial write would look like "already
 * known" to the next sync and leave a permanent gap.
 */
async function pullNewVersions(file, token) {
  const fresh = [];
  let cursor = null;
  do {
    const page = await withRetry(() => figma.getFileVersionsPage(file.file_key, cursor, token));
    if (page.versions.length === 0) break;
    const { data } = await run(
      supabase
        .from("file_versions")
        .select("version_id")
        .eq("file_id", file.id)
        .in("version_id", page.versions.map((v) => v.id)),
    );
    const known = new Set(data.map((r) => r.version_id));
    fresh.push(...page.versions.filter((v) => !known.has(v.id)));
    if (known.size > 0) break;
    cursor = page.nextCursor;
    await sleep(300);
  } while (cursor);
  return insertVersions(file.id, fresh);
}

/** Fetch the rest of a file's history, saving the cursor per page so an
 *  interrupted backfill resumes where it stopped. */
async function backfillVersions(file, token) {
  let cursor = file.sync_cursor;
  if (cursor && cursor.startsWith("{")) cursor = JSON.parse(cursor);

  let inserted = 0;
  do {
    const page = await withRetry(() => figma.getFileVersionsPage(file.file_key, cursor, token));
    inserted += await insertVersions(file.id, page.versions);
    cursor = page.versions.length > 0 ? page.nextCursor : null;
    await run(
      supabase
        .from("figma_files")
        .update({
          sync_cursor: cursor && typeof cursor === "object" ? JSON.stringify(cursor) : cursor,
          sync_completed: !cursor,
        })
        .eq("id", file.id),
    );
    await sleep(300);
  } while (cursor);
  return inserted;
}

async function syncFileOnce(file, tokenCache) {
  const startedAt = new Date().toISOString();
  const setFile = (fields) =>
    run(supabase.from("figma_files").update(fields).eq("id", file.id).select("id"));

  const token = await getOwnerToken(file.owner_user_id, tokenCache);
  if (!token) throw new Error("no owner token available");

  const meta = await withRetry(() => figma.getFileMeta(file.file_key, token));

  // Update the snapshotted row by id. Never insert here: if the owner untracked
  // the file since the snapshot, the row is gone and must stay gone.
  const { data: rows } = await setFile({
    name: meta.name,
    thumbnail_url: meta.thumbnailUrl,
    last_modified: meta.lastModified,
    last_synced_at: startedAt,
  });
  if (rows.length === 0) return 0;

  let inserted = 0;
  if (!file.sync_completed || !isUntouched(file, meta.lastModified)) {
    await sleep(300);
    if (file.sync_completed || file.sync_cursor) inserted += await pullNewVersions(file, token);
    if (!file.sync_completed) inserted += await backfillVersions(file, token);
  }

  await sleep(300);
  await syncCommentsAndResources(file.id, file.file_key, token);

  await setFile({ last_sync_check: startedAt, updated_at: startedAt });
  return inserted;
}

/** Sync one file. Returns the number of new versions, or throws. A failure is
 *  stamped after the fact, so a crash mid-file leaves it due right away. */
async function syncFile(file, tokenCache) {
  try {
    return await syncFileOnce(file, tokenCache);
  } catch (err) {
    console.error(`[sync] ${file.file_key}: failed:`, err.message);
    const { error } = await supabase
      .from("figma_files")
      .update({ updated_at: new Date().toISOString() })
      .eq("id", file.id);
    if (error) console.error(`[sync] ${file.file_key}: could not record failure:`, error.message);
    throw err;
  }
}

// ============================================================
// Daily sync + first sync of newly added files
// ============================================================

// Files sync one at a time, so the daily run and newly added files never hit Figma
// (or refresh the same owner's token) concurrently. Queued per file, so neither has
// to wait for all of the other.
let queue = Promise.resolve();
function enqueue(job) {
  const result = queue.then(job);
  queue = result.catch(() => {});
  return result;
}

/**
 * Fetch every file that hasn't been synced this sync day. Safe to call as often
 * as a scheduler likes: once everything is synced it is a single small query.
 */
async function syncDueFiles() {
  const period = new Date(periodStart()).toISOString();
  const { data } = await run(
    supabase
      .from("figma_files")
      .select(FILE_COLS)
      .or(`last_sync_check.is.null,last_sync_check.lt.${period}`)
      .order("last_sync_check", { ascending: true, nullsFirst: true }),
  );
  const due = data.filter((f) => isDue(f));
  const session = { files_synced: 0, new_versions_found: 0 };
  if (due.length === 0) return { ...session, files_failed: 0 };

  console.log(`[sync] Daily sync: ${due.length} file(s) due`);
  const tokenCache = new Map();
  const failed = [];
  // Files that were still syncing recently. Long-lost ones fail every day, so they
  // are logged but don't count as a failed run.
  let files_failed = 0;

  for (const file of due) {
    try {
      session.new_versions_found += await enqueue(() => syncFile(file, tokenCache));
      session.files_synced++;
    } catch {
      failed.push(file.file_key);
      if (!isLost({ ...file, updated_at: new Date().toISOString() })) files_failed++;
    }
  }
  for (const file of due) invalidateOwner(file.owner_user_id);

  const { error } = await supabase.from("sync_sessions").insert({
    ...session,
    status: failed.length === 0 ? "success" : session.files_synced > 0 ? "partial" : "error",
    error_message: failed.length ? `Failed: ${failed.join(", ")}` : null,
  });
  if (error) console.error("[sync] Could not record session:", error.message);
  console.log(
    `[sync] Done. Files: ${session.files_synced}, new versions: ${session.new_versions_found}, failed: ${failed.length}`,
  );
  return { ...session, files_failed };
}

/**
 * Fetch and persist comments + dev resources for one file.
 * Tier-2 data depends on the file_comments:read / file_dev_resources:read scopes.
 * Owners authorized before those scopes existed get a 403 — we swallow it so the
 * core version sync is never blocked by a missing scope.
 */
async function syncCommentsAndResources(fileId, fileKey, token) {
  // --- Comments (upsert-only: keep history even if a thread is later deleted) ---
  try {
    const comments = await figma.getFileComments(fileKey, token);
    if (comments.length > 0) {
      const rows = comments.map((c) => ({
        file_id: fileId,
        comment_id: c.id,
        parent_comment_id: c.parent_id || null,
        message: c.message || null,
        created_at: c.created_at,
        resolved_at: c.resolved_at || null,
        author_figma_user_id: c.user ? c.user.id : null,
        author_handle: c.user ? c.user.handle : null,
      }));
      await supabase
        .from("file_comments")
        .upsert(rows, { onConflict: "file_id,comment_id" });
    }
  } catch (err) {
    const status = err.response?.status;
    if (status === 403) {
      console.warn(`[sync] ${fileKey}: comments scope missing (403), skipping comments`);
    } else {
      console.error(`[sync] ${fileKey}: comment sync failed:`, err.response?.data || err.message);
    }
  }
  await sleep(300);

  // --- Dev resources (full refresh: it's a current-state count, deletions matter) ---
  try {
    const resources = await figma.getDevResources(fileKey, token);
    await supabase.from("dev_resources").delete().eq("file_id", fileId);
    if (resources.length > 0) {
      const rows = resources.map((r) => ({
        file_id: fileId,
        dev_resource_id: r.id,
        name: r.name || null,
        url: r.url || null,
        node_id: r.node_id || null,
      }));
      await supabase.from("dev_resources").insert(rows);
    }
  } catch (err) {
    const status = err.response?.status;
    if (status === 403) {
      console.warn(`[sync] ${fileKey}: dev_resources scope missing (403), skipping`);
    } else {
      console.error(`[sync] ${fileKey}: dev resource sync failed:`, err.response?.data || err.message);
    }
  }
}

// Every scheduler trigger goes through this: concurrent callers share one run,
// and a call within the cooldown after a run finishes is skipped.
const SYNC_COOLDOWN_MS = 60 * 1000;
let unreportedFailure = null;
const runDailySync = createCoalescer(
  async () => {
    try {
      const result = await syncDueFiles();
      if (result.files_failed > 0) unreportedFailure = `${result.files_failed} file(s) failed`;
      return result;
    } catch (err) {
      unreportedFailure = "sync crashed";
      throw err;
    }
  },
  { cooldownMs: SYNC_COOLDOWN_MS },
);

/** The last run's failure, once. Lets a scheduler learn about a run that outlasted
 *  its request on its next call. */
function takeSyncFailure() {
  const failure = unreportedFailure;
  unreportedFailure = null;
  return failure;
}

/** Import the history of an owner's never-synced files, including any added while
 *  this runs. Capped, and once per key, so delete/re-add can't keep it going. */
async function importNewFiles(ownerId) {
  const seen = new Set();
  const tokenCache = new Map();
  while (seen.size < MAX_SEEDED_FILE_KEYS) {
    const { data } = await run(
      supabase
        .from("figma_files")
        .select(FILE_COLS)
        .eq("owner_user_id", ownerId)
        .is("last_sync_check", null)
        .order("created_at", { ascending: true }),
    );
    const file = data.find((f) => !seen.has(f.file_key));
    if (!file) break;
    seen.add(file.file_key);
    await enqueue(() => syncFile(file, tokenCache)).catch(() => {});
    invalidateOwner(ownerId);
  }
}

// User-triggered, so limited per account: one import at a time, then a cooldown.
const requestImport = createThrottle(importNewFiles, {
  delayMs: 1000,
  cooldownMs: SYNC_COOLDOWN_MS,
});

module.exports = {
  runDailySync,
  takeSyncFailure,
  requestImport,
  ensureFreshToken,
  getOwnerToken,
};
