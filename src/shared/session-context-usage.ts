export interface SessionContextUsage {
  usedTokens: number
  maxTokens: number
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
    Number.isSafeInteger(sample.revision) &&
    sample.revision! > 0 &&
    typeof sample.measuredAt === 'string'
  )
}
