export interface FigmaFile {
  file_key: string;
  name: string;
  last_modified: string | null;
  last_synced_at?: string | null;
  project_name: string;
  versionCount: number;
  archived_at?: string | null;
  /** Just added; its history is still importing. */
  pending?: boolean;
}

export interface ActivityRow {
  activity_date: string;
  version_count: number;
  figma_files: {
    file_key: string;
    name: string;
  };
}

export interface ActivityData {
  rows: ActivityRow[];
  dailyTotals: Record<string, number>;
  /** Newest day covered (YYYY-MM-DD): the last one complete at the daily sync. */
  lastDay: string;
}

/** A file's share of the activity window, as drawn by the file breakdown. */
export interface FileVolume {
  file_key: string;
  name: string;
  version_count: number;
  last_modified: string | null;
}

export interface Stats {
  filesTracked: number;
  totalVersions: number;
  lastSync: string | null;
}
