import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import {
  WORKFLOW_ID_PATTERN,
  WORKFLOW_LIMITS,
  type WorkflowResult,
  type WorkflowScript,
  type WorkflowTranscriptEntry,
  type WorkflowTranscriptPage,
} from '../../shared/workflow-runs.js'
import { isPathInside, resolvePathInside } from '../utils/safe-path.js'
import { type StoredWorkflowRun, WorkflowRunError } from './workflow-run-service.js'

/** Claude's files only: Kōbō never copies scripts or transcripts. */
function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
}

const unavailable = () => new WorkflowRunError(404, 'unavailable', 'This workflow file is no longer available')

/** Resolve an engine-recorded path, refusing anything outside the Claude configuration directory. */
function contained(recorded: string | null): string {
  if (!recorded) throw unavailable()
  if (!path.isAbsolute(recorded))
    throw new WorkflowRunError(403, 'outside_claude_config', 'Workflow path is outside the Claude configuration')
  try {
    // Claude may report paths through a symlinked config dir (dotfiles) or through
    // its real location; resolvePathInside still checks the real path against the real root.
    const configured = path.resolve(claudeConfigDir())
    if (isPathInside(configured, recorded)) return resolvePathInside(configured, recorded)
    // Any other spelling (macOS /var, a linked home) is compared on real locations.
    const canonical = path.join(fs.realpathSync(path.dirname(recorded)), path.basename(recorded))
    return resolvePathInside(fs.realpathSync(configured), canonical)
  } catch (error) {
    if (error instanceof Error && /escapes allowed root/.test(error.message))
      throw new WorkflowRunError(403, 'outside_claude_config', 'Workflow path is outside the Claude configuration')
    throw unavailable()
  }
}

function readBounded(file: string, maxBytes: number): string {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    throw unavailable()
  }
  if (!stat.isFile()) throw unavailable()
  if (stat.size > maxBytes) throw new WorkflowRunError(413, 'too_large', 'This workflow file is too large to open')
  return fs.readFileSync(file, 'utf8')
}

const EDITED_SCRIPT = /\.kobo-\d+\.js$/

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

export function readWorkflowScript(run: StoredWorkflowRun): WorkflowScript {
  const content = readBounded(contained(run.scriptPath), WORKFLOW_LIMITS.scriptBytes)
  return { content, sha256: sha256(content) }
}

/**
 * Write the edited script to a new file next to the original, so every run
 * keeps the script it executed. Returns the absolute path to pass to Claude.
 */
export function writeEditedWorkflowScript(run: StoredWorkflowRun, content: string, baseSha256: string): string {
  if (!content.trim()) throw new WorkflowRunError(400, 'invalid_script', 'The script must not be empty')
  if (Buffer.byteLength(content) > WORKFLOW_LIMITS.scriptBytes)
    throw new WorkflowRunError(413, 'too_large', 'The script is too large')
  const current = readWorkflowScript(run)
  if (current.sha256 !== baseSha256)
    throw new WorkflowRunError(412, 'script_changed', 'The script changed since it was opened', {
      currentSha256: current.sha256,
    })
  // Keep the form Claude reported (symlinked or real) for the path handed back to it.
  const recorded = run.scriptPath as string
  const base = path.basename(recorded).replace(/(\.kobo-\d+)?\.[cm]?js$/, '')
  const edited = path.join(path.dirname(recorded), `${base}.kobo-${Date.now()}.js`)
  try {
    // `wx` never follows or replaces an existing entry.
    fs.writeFileSync(contained(edited), content, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error instanceof WorkflowRunError) throw error
    throw new WorkflowRunError(409, 'write_failed', 'The edited script could not be saved')
  }
  return edited
}

/** Remove an edited script whose run request was definitively refused. */
export function removeEditedWorkflowScript(edited: string): void {
  if (!EDITED_SCRIPT.test(path.basename(edited))) return
  try {
    fs.rmSync(contained(edited), { force: true })
  } catch (error) {
    console.warn('[workflow-runs] Could not remove a refused edited script', error)
  }
}

export async function readWorkflowTranscript(
  run: StoredWorkflowRun,
  agentId: string,
  offset: number,
  limit: number,
): Promise<WorkflowTranscriptPage> {
  if (!WORKFLOW_ID_PATTERN.test(agentId)) throw new WorkflowRunError(400, 'invalid_agent', 'Invalid agent id')
  if (!run.agents.some((agent) => agent.agentId === agentId))
    throw new WorkflowRunError(404, 'unknown_agent', `Agent '${agentId}' is not part of this run`)
  if (!run.transcriptDir) throw unavailable()
  const file = contained(path.join(run.transcriptDir, `agent-${agentId}.jsonl`))
  const pageSize = Math.max(1, Math.min(limit, WORKFLOW_LIMITS.transcriptPage))
  const start = Math.max(0, offset)
  let stream: fs.ReadStream
  try {
    stream = fs.createReadStream(file, { encoding: 'utf8' })
    await new Promise<void>((resolve, reject) => stream.once('open', () => resolve()).once('error', reject))
  } catch {
    throw unavailable()
  }
  const lines = readline.createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY })
  const entries: WorkflowTranscriptEntry[] = []
  let line = -1
  let nextOffset: number | null = null
  try {
    for await (const text of lines) {
      line += 1
      if (line < start) continue
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(text) as Record<string, unknown>
      } catch {
        continue
      }
      if (parsed?.type !== 'user' && parsed?.type !== 'assistant') continue
      if (entries.length === pageSize) {
        nextOffset = line
        break
      }
      const timestamp = typeof parsed.timestamp === 'string' ? parsed.timestamp : null
      entries.push(
        Buffer.byteLength(text) > WORKFLOW_LIMITS.transcriptEntryBytes
          ? { line, type: parsed.type, timestamp, message: null, truncated: true }
          : { line, type: parsed.type, timestamp, message: parsed.message ?? null },
      )
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  return { entries, nextOffset }
}

/** Read the run summary Claude writes at the end: `<session>/workflows/<runId>.json`. */
export function readWorkflowResult(run: StoredWorkflowRun): WorkflowResult {
  if (run.status === 'running') throw new WorkflowRunError(409, 'not_ended', 'This run has not ended yet')
  if (!run.runId || !WORKFLOW_ID_PATTERN.test(run.runId) || !run.scriptPath) throw unavailable()
  const scripts = path.dirname(run.scriptPath)
  if (path.basename(scripts) !== 'scripts') throw unavailable()
  const raw = readBounded(
    contained(path.join(path.dirname(scripts), `${run.runId}.json`)),
    WORKFLOW_LIMITS.summaryBytes,
  )
  let summary: Record<string, unknown>
  try {
    summary = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw unavailable()
  }
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) throw unavailable()
  // A resumed run reuses the run id and rewrites the same summary file.
  if (typeof summary.taskId === 'string' && run.taskId && summary.taskId !== run.taskId)
    throw new WorkflowRunError(404, 'superseded', 'A later run of this workflow replaced this result')
  const serialized = JSON.stringify(summary.result ?? null)
  const resultTruncated = Buffer.byteLength(serialized) > WORKFLOW_LIMITS.resultBytes
  return {
    status: typeof summary.status === 'string' ? summary.status : null,
    result: resultTruncated ? null : (summary.result ?? null),
    resultTruncated,
    durationMs: typeof summary.durationMs === 'number' ? summary.durationMs : null,
  }
}
