export interface SessionContextReading {
  usedTokens: number
  /** The session window may be smaller than the model capacity when Claude auto-compacts. */
  maxTokens: number
  modelContextWindow?: number
  /** The native conversation and effective model that reported this capacity. */
  engineSessionId?: string
  model?: string
}

export interface SessionContextUsage extends SessionContextReading {
  measuredAt: string
  revision: number
}

export function isSessionContextUsage(value: unknown): value is SessionContextUsage {
  if (!value || typeof value !== 'object') return false
  const sample = value as Partial<SessionContextUsage>
  return (
    Number.isSafeInteger(sample.usedTokens) &&
    sample.usedTokens! >= 0 &&
    Number.isSafeInteger(sample.maxTokens) &&
    sample.maxTokens! > 0 &&
    (sample.modelContextWindow === undefined ||
      (Number.isSafeInteger(sample.modelContextWindow) && sample.modelContextWindow >= sample.maxTokens!)) &&
    (sample.engineSessionId === undefined || typeof sample.engineSessionId === 'string') &&
    (sample.model === undefined || typeof sample.model === 'string') &&
    Number.isSafeInteger(sample.revision) &&
    sample.revision! > 0 &&
    typeof sample.measuredAt === 'string'
  )
}
