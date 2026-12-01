export interface NoteV1 {
  id: string;
  /** Last server version this local edit is based on. */
  base_version?: number;
  /** Local-only ancestry for confirmed uploads; omitted from sync payloads. */
  local_revision_id?: string;
  local_revision_parents?: string[];
  title?: string;
  text: string;
  protected?: boolean;
  favorite?: boolean;
  pinned?: boolean;
  folder?: string | null;
  folder_id?: string | null;
  last_modified?: number;
  deleted_at?: number;
  auto_wipe?: boolean;
  deleted?: boolean;
}
