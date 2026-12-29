import type Database from 'better-sqlite3'

/** Messages waiting for a workspace whose user has a question to answer. Shared by initSchema and migration v75. */
export function initMessageQueueSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_message_queue (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      message_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'held', 'dispatching')),
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_message_queue_workspace ON workspace_message_queue(workspace_id);
  `)
}
