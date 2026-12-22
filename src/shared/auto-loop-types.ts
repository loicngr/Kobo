export type AutoLoopPhase = 'grooming' | 'execution' | 'finalization'
export type AutoLoopState = 'active' | 'waiting' | 'blocked' | 'completed' | 'stopped'

export interface AutoLoopRuntime {
  phase: AutoLoopPhase
  state: AutoLoopState
  reason: string | null
  iteration: number
  diagnostic_attempts: number
  current_task_id: string | null
  current_session_id: string | null
}

export interface QueuedAutoLoopMessage {
  id: number
  clientMessageId: string
  content: string
  state: 'pending' | 'dispatching' | 'delivered' | 'unknown'
  sessionId: string | null
  createdAt: string
}

export const MAX_AUTO_LOOP_MESSAGE_LENGTH = 100_000

export class WakeupPromptError extends Error {}

/** A loop may be enabled between scheduling a wakeup and its delivery. */
export function assertWakeupPrompt(prompt: unknown): asserts prompt is string {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new WakeupPromptError('prompt is required')
  if (prompt.length > MAX_AUTO_LOOP_MESSAGE_LENGTH)
    throw new WakeupPromptError(`prompt must contain at most ${MAX_AUTO_LOOP_MESSAGE_LENGTH} characters`)
}
