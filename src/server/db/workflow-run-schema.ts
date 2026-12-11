import type Database from 'better-sqlite3'

/** Claude dynamic workflow runs (migration v71). Scripts/transcripts stay in Claude's own files. */
export function initWorkflowRunSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      tool_call_id TEXT NOT NULL,
      task_id TEXT,
      run_id TEXT,
      resumed_from_id TEXT REFERENCES workflow_runs(id) ON DELETE SET NULL,
      name TEXT,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'stopped', 'interrupted')),
      snapshot TEXT NOT NULL DEFAULT '{"phases":[],"agents":[]}',
      total_tokens INTEGER,
      tool_calls INTEGER,
      duration_ms INTEGER,
      script_path TEXT,
      transcript_dir TEXT,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ended_at TEXT,
      UNIQUE (session_id, tool_call_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_workspace_started
      ON workflow_runs(workspace_id, started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_running ON workflow_runs(status) WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_resumed_from ON workflow_runs(resumed_from_id);
  `)
}
