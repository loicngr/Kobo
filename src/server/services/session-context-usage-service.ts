import type { SessionContextUsage } from '../../shared/session-context-usage.js'
import { getDb } from '../db/index.js'

export function updateSessionContextUsage(
  workspaceId: string,
  sessionId: string,
  usedTokens: number,
  maxTokens: number,
): SessionContextUsage | undefined {
  if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) return
  const snapshot = getDb()
    .prepare(`UPDATE agent_sessions SET context_usage = json_object(
      'usedTokens', ?, 'maxTokens', ?, 'measuredAt', ?,
      'revision', COALESCE(json_extract(context_usage, '$.revision'), 0) + 1
    ) WHERE workspace_id = ? AND id = ? RETURNING context_usage`)
    .pluck()
    .get(usedTokens, maxTokens, new Date().toISOString(), workspaceId, sessionId) as string | undefined
  return snapshot === undefined ? undefined : (JSON.parse(snapshot) as SessionContextUsage)
}
