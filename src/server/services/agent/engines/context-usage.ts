import type { AgentEvent } from './types.js'

export function contextUsageEvent(
  usedTokens: number,
  maxTokens?: number | null,
): Extract<AgentEvent, { kind: 'session:context-usage' }> | undefined {
  if (
    !Number.isSafeInteger(usedTokens) ||
    usedTokens < 0 ||
    !maxTokens ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 0
  )
    return
  return { kind: 'session:context-usage', usedTokens, maxTokens }
}
