const supabase = require("./supabaseClient");
const { createTtlCache } = require("./lib/ttlCache");
const { periodStart } = require("./lib/syncWindow");

// Activity only changes when a sync runs, so each owner's history is read from
// Supabase once per sync day and every route (stats, files, activity, streak,
// embeds) is computed from that copy.
const PAGE_SIZE = 1000;
const snapshots = createTtlCache({ ttlMs: 24 * 3600 * 1000, maxEntries: 200 });

async function loadSnapshot(user) {
  const { data: files, error } = await supabase
    .from("figma_files")
    .select("id, file_key, name, last_modified, last_sync_check, last_synced_at, project_name, archived_at, created_at")
    .eq("owner_user_id", user.id);
  if (error) throw error;

  const synced = files.map((f) => Date.parse(f.last_sync_check)).filter(Boolean);
  const lastSync = synced.length ? Math.max(...synced) : null;
  const cutoff = periodStart(lastSync ?? Date.now());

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
    lastSync: lastSync ? new Date(lastSync).toISOString() : null,
    files: files.map((f) => ({ ...f, versions: versionsByFile.get(f.id) })),
  };
}

/** The owner's synced history up to the start of the last sync day. */
function getSnapshot(user) {
  const period = periodStart();
  const hit = snapshots.get(user.id);
  if (hit && hit.period === period) return hit.promise;

  const entry = { period, promise: loadSnapshot(user) };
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
