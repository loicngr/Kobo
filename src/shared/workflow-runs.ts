/**
 * Claude Code dynamic workflow runs (`Workflow` tool, task type `local_workflow`).
 * Shared by the backend (capture, storage, routes) and the client (Workflows panel).
 */

export type WorkflowRunStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted'

export interface WorkflowPhase {
  index: number
  title: string
}

/** One `workflow_agent` entry. The SDK omits fields depending on the state. */
export interface WorkflowAgent {
  index: number
  label?: string
  phaseIndex?: number
  phaseTitle?: string
  agentId?: string
  model?: string
  /** Observed: `start`, `done`, `error`. Any other value is kept verbatim. */
  state?: string
  attempt?: number
  tokens?: number
  toolCalls?: number
  lastToolName?: string
  promptPreview?: string
  resultPreview?: string
  /** Replayed from the cache of the run it resumes. */
  cached?: boolean
  queuedAt?: number
  startedAt?: number
  lastProgressAt?: number
  durationMs?: number
}

export interface WorkflowSnapshot {
  phases: WorkflowPhase[]
  agents: WorkflowAgent[]
}

export interface WorkflowRun {
  /** Kōbō id of the run row. */
  id: string
  workspaceId: string
  /** Kōbō agent session that launched the run; resume goes back to it. */
  sessionId: string
  /** Id of the `Workflow` tool call in that session's chat. */
  toolCallId: string
  /** Claude task id (used by stop). */
  taskId: string | null
  /** Claude run id. A resumed run reuses the run id of the run it resumes. */
  runId: string | null
  /** Kōbō id of the run this one resumes, when known. */
  resumedFromId: string | null
  name: string | null
  status: WorkflowRunStatus
  phases: WorkflowPhase[]
  agents: WorkflowAgent[]
  totalTokens: number | null
  toolCalls: number | null
  durationMs: number | null
  /** The engine reported the script file (script view, resume, edit). */
  hasScript: boolean
  startedAt: string
  updatedAt: string
  endedAt: string | null
}

/** One transcript line of a workflow agent (`user` / `assistant` rows only). */
export interface WorkflowTranscriptEntry {
  /** 0-based line number in the transcript file. */
  line: number
  type: 'user' | 'assistant'
  timestamp: string | null
  /** The SDK message, or null when the line was larger than the per-entry bound. */
  message: unknown
  truncated?: true
}

export interface WorkflowTranscriptPage {
  entries: WorkflowTranscriptEntry[]
  /** Line offset for the next page, null at the end of the file. */
  nextOffset: number | null
}

export interface WorkflowScript {
  content: string
  sha256: string
}

export interface WorkflowResult {
  status: string | null
  /** The script's return value, or null when truncated. */
  result: unknown
  resultTruncated: boolean
  durationMs: number | null
}

/** Ephemeral WebSocket event carrying a full `WorkflowRun` after every change. */
export const WORKFLOW_RUN_EVENT = 'workflow:run'

export const WORKFLOW_LIMITS = {
  phases: 100,
  agents: 500,
  previewChars: 1000,
  labelChars: 300,
  scriptBytes: 1024 * 1024,
  transcriptPage: 200,
  transcriptEntryBytes: 64 * 1024,
  resultBytes: 256 * 1024,
  summaryBytes: 8 * 1024 * 1024,
  listLimit: 200,
} as const

/** Claude ids used in file names: never a path. */
export const WORKFLOW_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const str = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' ? value.slice(0, max) : undefined

/**
 * Tolerant parse of the untyped `workflow_progress` field. Unknown entries are
 * skipped; a missing or malformed field gives `undefined` (no snapshot change).
 */
export function parseWorkflowProgress(raw: unknown): WorkflowSnapshot | undefined {
  if (!Array.isArray(raw)) return undefined
  const phases: WorkflowPhase[] = []
  const agents: WorkflowAgent[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const index = num(entry.index)
    if (index === undefined) continue
    if (entry.type === 'workflow_phase' && phases.length < WORKFLOW_LIMITS.phases) {
      phases.push({ index, title: str(entry.title, WORKFLOW_LIMITS.labelChars) ?? '' })
    } else if (entry.type === 'workflow_agent' && agents.length < WORKFLOW_LIMITS.agents) {
      const agent: WorkflowAgent = { index }
      const strings = { label: 300, phaseTitle: 300, agentId: 128, model: 128, state: 64, lastToolName: 300 } as const
      for (const [key, max] of Object.entries(strings)) {
        const value = str(entry[key], max)
        if (value !== undefined) (agent as unknown as Record<string, unknown>)[key] = value
      }
      // Live messages also report an agent in flight as "progress".
      if (agent.state === 'progress') agent.state = 'start'
      for (const key of ['promptPreview', 'resultPreview'] as const) {
        const value = str(entry[key], WORKFLOW_LIMITS.previewChars)
        if (value !== undefined) agent[key] = value
      }
      for (const key of [
        'phaseIndex',
        'attempt',
        'tokens',
        'toolCalls',
        'queuedAt',
        'startedAt',
        'lastProgressAt',
        'durationMs',
      ] as const) {
        const value = num(entry[key])
        if (value !== undefined) agent[key] = value
      }
      if (entry.cached === true) agent.cached = true
      agents.push(agent)
    }
  }
  return { phases, agents }
}

/**
 * The SDK sends the complete list each time, but can omit entries
 * (`workflow_progress_omitted`): entries are merged by index so an omitted
 * one keeps its last known state.
 */
export function mergeWorkflowSnapshot(previous: WorkflowSnapshot, next: WorkflowSnapshot): WorkflowSnapshot {
  const merge = <T extends { index: number }>(before: T[], after: T[], max: number): T[] => {
    const byIndex = new Map(before.map((item) => [item.index, item]))
    for (const item of after) byIndex.set(item.index, item)
    return [...byIndex.values()].sort((a, b) => a.index - b.index).slice(0, max)
  }
  return {
    phases: merge(previous.phases, next.phases, WORKFLOW_LIMITS.phases),
    agents: merge(previous.agents, next.agents, WORKFLOW_LIMITS.agents),
  }
}
