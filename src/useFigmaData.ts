import { useState, useEffect, useCallback, useRef } from "react";
import posthog from "posthog-js";
import axios from "axios";
import { Stats, ActivityData, FigmaFile } from "./types";
import { getTimezone } from "./timezone";

// Data only changes with the daily sync, so there is no auto-refresh. The exception
// is a file added moments ago: its history imports in the background, so check
// back until it lands.
const PENDING_POLL_MS = 15000;
const PENDING_MAX_POLLS = 20;

/** Track a file. Standalone so callers that only add files don't load any data. */
export async function addTrackedFile(fileKey: string): Promise<{ success: boolean; error?: string }> {
  try {
    await axios.post("/api/user/files", { fileKey });
    posthog.capture('dashboard_add_file', { fileKey });
    return { success: true };
  } catch (err) {
    console.error("Failed to add file:", err);
    const message =
      (axios.isAxiosError(err) && err.response?.data?.error) ||
      "Failed to track file. Make sure the URL or key is valid.";
    return { success: false, error: message };
  }
}

/** The user's files, plus whichever of `activity` / `stats` the page draws.
 *  mine=true => "My changes" (mode=individual), false => "All changes" (mode=all). */
export function useFigmaData({
  activity: wantActivity = false,
  stats: wantStats = false,
  mine = true,
}: { activity?: boolean; stats?: boolean; mine?: boolean } = {}) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [activity, setActivity] = useState<ActivityData | null>(null);
  // `files` = active (non-archived) files, used by the dashboard/embed.
  // `allFiles` also carries archived rows for the Files page's archived section.
  const [files, setFiles] = useState<FigmaFile[]>([]);
  const [allFiles, setAllFiles] = useState<FigmaFile[]>([]);
  const [loading, setLoading] = useState(true);
  const fetchIdRef = useRef(0);

  const mode = mine ? "individual" : "all";

  const fetchData = useCallback(async () => {
    const currentFetchId = ++fetchIdRef.current;
    const tz = getTimezone();

    try {
      const [filesRes, activityRes, statsRes] = await Promise.all([
        axios.get(`/api/files?mode=${mode}&includeArchived=1`),
        wantActivity ? axios.get(`/api/activity?days=365&mode=${mode}&tz=${encodeURIComponent(tz)}`) : null,
        wantStats ? axios.get(`/api/stats?mode=${mode}`) : null,
      ]);

      // Ignore results from a superseded fetch (stale-guard).
      if (fetchIdRef.current !== currentFetchId) return;

      const all: FigmaFile[] = filesRes.data;
      setAllFiles(all);
      setFiles(all.filter((f) => !f.archived_at));
      if (activityRes) setActivity(activityRes.data);
      if (statsRes) setStats(statsRes.data);
    } catch (err) {
      if (fetchIdRef.current !== currentFetchId) return;
      console.error("Failed to fetch Figma data:", err);
    } finally {
      if (fetchIdRef.current === currentFetchId) setLoading(false);
    }
  }, [mode, wantActivity, wantStats]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const hasPending = allFiles.some((f) => f.pending);
  useEffect(() => {
    if (!hasPending) return;
    let polls = 0;
    const id = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (++polls > PENDING_MAX_POLLS) return clearInterval(id);
      fetchData();
    }, PENDING_POLL_MS);
    return () => clearInterval(id);
  }, [hasPending, fetchData]);

  const removeFile = async (fileKey: string) => {
    try {
      await axios.delete(`/api/user/files/${fileKey}`);
      await fetchData();
      posthog.capture('dashboard_remove_file', { fileKey });
      return { success: true };
    } catch (err) {
      console.error("Failed to remove file:", err);
      return { success: false, error: err };
    }
  };

  const archiveFile = async (fileKey: string, archived: boolean) => {
    try {
      await axios.patch(`/api/user/files/${fileKey}`, { archived });
      await fetchData();
      posthog.capture('dashboard_archive_file', { fileKey, archived });
      return { success: true };
    } catch (err) {
      console.error("Failed to archive file:", err);
      return { success: false, error: err };
    }
  };

  return {
    stats,
    activity,
    files,
    allFiles,
    loading,
    removeFile,
    archiveFile,
    refresh: fetchData,
  };
}
