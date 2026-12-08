const supabase = require("./supabaseClient");
const { createTtlCache } = require("./lib/ttlCache");
const { ownerCutoff } = require("./lib/syncWindow");

// Activity only changes when a sync runs, so each owner's history is kept in memory
// and every route (stats, files, activity, streak, embeds) is computed from it. Full
// history is re-read only when the owner's file rows show that something changed.
const PAGE_SIZE = 1000;
const snapshots = createTtlCache({ ttlMs: 24 * 3600 * 1000, maxEntries: 200 });

// Changes made by this process call invalidateOwner. Another process (a second
// instance, a local server on the same database) can't, so recheck the file rows.
const RECHECK_MS = 10 * 60 * 1000;

const fingerprint = (files) =>
  JSON.stringify([
    ownerCutoff(files),
    files.map((f) => [f.id, f.last_sync_check, f.archived_at]).sort(),
  ]);

async function loadSnapshot(user) {
  const { data: files, error } = await supabase
    .from("figma_files")
    .select("id, file_key, name, last_modified, last_sync_check, last_synced_at, updated_at, project_name, archived_at, created_at")
    .eq("owner_user_id", user.id);
  if (error) throw error;

  const synced = files.map((f) => Date.parse(f.last_sync_check)).filter(Boolean);
  const cutoff = ownerCutoff(files);

  const versionsByFile = new Map(files.map((f) => [f.id, []]));
  if (files.length > 0) {
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error: vErr } = await supabase
        .from("file_versions")
        .select("file_id, created_at, created_by_figma_user_id")
        .in("file_id", files.map((f) => f.id))
        .lt("created_at", new Date(cutoff).toISOString())
        .order("id")
        .range(from, from + PAGE_SIZE - 1);
      if (vErr) throw vErr;
      for (const v of data) {
        versionsByFile.get(v.file_id).push({
          at: Date.parse(v.created_at),
          mine: v.created_by_figma_user_id === user.figma_user_id,
        });
      }
      if (data.length < PAGE_SIZE) break;
    }
  }

  return {
    cutoff,
    fingerprint: fingerprint(files),
    lastSync: synced.length ? new Date(Math.max(...synced)).toISOString() : null,
    files: files.map((f) => ({ ...f, versions: versionsByFile.get(f.id) })),
  };
}

async function reloadIfChanged(user, snapshot) {
  const { data, error } = await supabase
    .from("figma_files")
    .select("id, last_sync_check, updated_at, archived_at")
    .eq("owner_user_id", user.id);
  if (error) throw error;
  return fingerprint(data) === snapshot.fingerprint ? snapshot : loadSnapshot(user);
}

/** The owner's history up to the instant it is complete (see ownerCutoff). */
function getSnapshot(user) {
  const hit = snapshots.get(user.id);
  if (hit && Date.now() - hit.checkedAt < RECHECK_MS) return hit.promise;

  const entry = {
    checkedAt: Date.now(),
    promise: hit ? hit.promise.then((s) => reloadIfChanged(user, s)) : loadSnapshot(user),
  };
  snapshots.set(user.id, entry);
  entry.promise.catch(() => {
    if (snapshots.get(user.id) === entry) snapshots.delete(user.id);
  });
  return entry.promise;
}

function invalidateOwner(ownerId) {
  snapshots.delete(ownerId);
}

module.exports = { getSnapshot, invalidateOwner };
