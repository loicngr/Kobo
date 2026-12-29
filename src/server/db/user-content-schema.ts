import type Database from 'better-sqlite3'

/** Notes left for the user, scratchpad files, and who pinned a message. Shared by initSchema and migration v74. */
export function initUserContentSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_notes (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      workspace_name TEXT,
      session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
      author TEXT NOT NULL CHECK (author IN ('user', 'agent')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      importance TEXT NOT NULL CHECK (importance IN ('normal', 'important')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      read_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_user_notes_updated ON user_notes(updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_user_notes_workspace ON user_notes(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_user_notes_session ON user_notes(session_id);
    CREATE TABLE IF NOT EXISTS scratchpad_files (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      workspace_name TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('markdown', 'text', 'image', 'binary')),
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      share_token_hash TEXT UNIQUE,
      share_created_at TEXT,
      share_expires_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_scratchpad_files_updated ON scratchpad_files(updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_scratchpad_files_workspace ON scratchpad_files(workspace_id);
  `)
  const columns = db.pragma('table_info(pinned_messages)') as { name: string }[]
  if (columns.length && !columns.some((column) => column.name === 'pinned_by'))
    db.exec("ALTER TABLE pinned_messages ADD COLUMN pinned_by TEXT NOT NULL DEFAULT 'user'")
}
