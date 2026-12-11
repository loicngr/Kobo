import type { WorkflowRun, WorkflowTranscriptEntry } from '../../../shared/workflow-runs'

/** A resumed run reuses its run id: while one runs in the session, none of them can be relaunched. */
export function isRunIdActive(runs: WorkflowRun[], run: WorkflowRun): boolean {
  return (
    !!run.runId &&
    runs.some((other) => other.status === 'running' && other.sessionId === run.sessionId && other.runId === run.runId)
  )
}

const META_NAME = /export\s+const\s+meta\s*=\s*\{[\s\S]*?\bname\s*:\s*(['"`])([^'"`\n]{1,200})\1/

/** Name declared by a `Workflow` tool script (`export const meta = { name }`); never the script itself. */
export function workflowMetaName(input: unknown): string | null {
  const script = input && typeof input === 'object' ? (input as Record<string, unknown>).script : undefined
  return typeof script === 'string' ? (META_NAME.exec(script.slice(0, 20_000))?.[2]?.trim() ?? null) : null
}

export type TranscriptPart =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; text: string }
  | { kind: 'result'; isError: boolean; text: string }
  | { kind: 'truncated' }

const MAX_PART_CHARS = 4000
const bound = (text: string) => (text.length > MAX_PART_CHARS ? `${text.slice(0, MAX_PART_CHARS)}…` : text)

function plain(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content))
    return content
      .map((block) => (block && typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
  return content === undefined || content === null ? '' : JSON.stringify(content)
}

/** Readable parts of one agent transcript line: text, tool calls and tool results (thinking is skipped). */
export function transcriptParts(entry: WorkflowTranscriptEntry): TranscriptPart[] {
  if (entry.truncated) return [{ kind: 'truncated' }]
  const content = (entry.message as { content?: unknown } | null)?.content
  if (typeof content === 'string') return content ? [{ kind: 'text', text: bound(content) }] : []
  if (!Array.isArray(content)) return []
  const parts: TranscriptPart[] = []
  for (const block of content as Record<string, unknown>[]) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text)
      parts.push({ kind: 'text', text: bound(block.text) })
    else if (block.type === 'tool_use')
      parts.push({ kind: 'tool', name: String(block.name ?? ''), text: bound(JSON.stringify(block.input ?? {})) })
    else if (block.type === 'tool_result')
      parts.push({ kind: 'result', isError: block.is_error === true, text: bound(plain(block.content)) })
  }
  return parts
}

const KNOWN_FILE_ERRORS: Record<string, string> = {
  unavailable: 'workflows.unavailable',
  superseded: 'workflows.superseded',
  not_ended: 'workflows.notEnded',
}

/** Message for a failed file read: a known state (files cleaned up, superseded) or the raw error. */
export function workflowLoadError(error: unknown, t: (key: string, named?: Record<string, unknown>) => string): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  const known = typeof code === 'string' ? KNOWN_FILE_ERRORS[code] : undefined
  return known ? t(known) : t('workflows.loadFailed', { error: error instanceof Error ? error.message : String(error) })
}

export function formatWorkflowDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`
}

export function formatWorkflowTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`
  return String(count)
}
