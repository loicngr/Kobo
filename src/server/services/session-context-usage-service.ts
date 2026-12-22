import type { SessionContextReading, SessionContextUsage } from '../../shared/session-context-usage.js'
import { getDb } from '../db/index.js'

export function updateSessionContextUsage(
  workspaceId: string,
  sessionId: string,
  { usedTokens, maxTokens, modelContextWindow, engineSessionId, model }: SessionContextReading,
): SessionContextUsage | undefined {
  if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) return
  const db = getDb()
  // Claude's first summary on resume can precede the hook or result that reports the model window.
  if (modelContextWindow === undefined && engineSessionId && model) {
    modelContextWindow = db
      .prepare(`SELECT json_extract(context_usage, '$.modelContextWindow') FROM agent_sessions
        WHERE workspace_id = ? AND id = ? AND json_extract(context_usage, '$.engineSessionId') = ?
          AND json_extract(context_usage, '$.model') = ?`)
      .pluck()
      .get(workspaceId, sessionId, engineSessionId, model) as number | undefined
  }
  const reading = {
    usedTokens,
    maxTokens,
    measuredAt: new Date().toISOString(),
    ...(modelContextWindow && Number.isSafeInteger(modelContextWindow) && modelContextWindow > maxTokens
      ? { modelContextWindow, engineSessionId, model }
      : {}),
  }
  const snapshot = db
    .prepare(`UPDATE agent_sessions SET context_usage = json_set(
      ?, '$.revision', COALESCE(json_extract(context_usage, '$.revision'), 0) + 1
    ) WHERE workspace_id = ? AND id = ? RETURNING context_usage`)
    .pluck()
    .get(JSON.stringify(reading), workspaceId, sessionId) as string | undefined
  return snapshot === undefined ? undefined : (JSON.parse(snapshot) as SessionContextUsage)
}
