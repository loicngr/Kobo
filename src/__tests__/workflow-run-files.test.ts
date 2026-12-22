import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  readWorkflowResult,
  readWorkflowScript,
  readWorkflowTranscript,
  removeEditedWorkflowScript,
  writeEditedWorkflowScript,
} from '../server/services/workflow-run-files.js'
import type { StoredWorkflowRun } from '../server/services/workflow-run-service.js'

let root: string
let outside: string
let sessionDir: string
const previous = process.env.CLAUDE_CONFIG_DIR
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

function run(overrides: Partial<StoredWorkflowRun> = {}): StoredWorkflowRun {
  return {
    id: 'r1',
    workspaceId: 'w1',
    sessionId: 's1',
    toolCallId: 't1',
    taskId: 'k1',
    runId: 'wf_1',
    resumedFromId: null,
    name: 'spike',
    status: 'completed',
    phases: [],
    agents: [{ index: 1, agentId: 'a1' }],
    totalTokens: null,
    toolCalls: null,
    durationMs: null,
    hasScript: true,
    startedAt: 'now',
    updatedAt: 'now',
    endedAt: 'now',
    scriptPath: path.join(sessionDir, 'workflows', 'scripts', 'spike-wf_1.js'),
    transcriptDir: path.join(sessionDir, 'subagents', 'workflows', 'wf_1'),
    ...overrides,
  }
}

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kobo-workflow-'))
  root = path.join(base, 'claude')
  outside = path.join(base, 'outside')
  sessionDir = path.join(root, 'projects', '-repo', 'session-1')
  fs.mkdirSync(path.join(sessionDir, 'workflows', 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(sessionDir, 'subagents', 'workflows', 'wf_1'), { recursive: true })
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(sessionDir, 'workflows', 'scripts', 'spike-wf_1.js'), 'export const meta = {}\n')
  process.env.CLAUDE_CONFIG_DIR = root
})
afterEach(() => {
  if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previous
  fs.rmSync(path.dirname(root), { recursive: true, force: true })
})

describe('workflow script files', () => {
  it('reads the recorded script with its hash', () => {
    expect(readWorkflowScript(run())).toEqual({
      content: 'export const meta = {}\n',
      sha256: sha('export const meta = {}\n'),
    })
  })

  it('refuses a path outside the Claude configuration directory, including through a link', () => {
    fs.writeFileSync(path.join(outside, 'x.js'), 'secret')
    expect(() => readWorkflowScript(run({ scriptPath: path.join(outside, 'x.js') }))).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    fs.symlinkSync(path.join(outside, 'x.js'), path.join(sessionDir, 'workflows', 'scripts', 'link.js'))
    expect(() =>
      readWorkflowScript(run({ scriptPath: path.join(sessionDir, 'workflows', 'scripts', 'link.js') })),
    ).toThrow(expect.objectContaining({ status: 403 }))
    expect(() => readWorkflowScript(run({ scriptPath: 'relative.js' }))).toThrow(
      expect.objectContaining({ status: 403 }),
    )
  })

  it('reports a cleaned-up script as unavailable', () => {
    fs.rmSync(path.join(sessionDir, 'workflows', 'scripts', 'spike-wf_1.js'))
    expect(() => readWorkflowScript(run())).toThrow(expect.objectContaining({ status: 404, code: 'unavailable' }))
  })

  it('writes an edited script next to the original and never over it', () => {
    const original = readWorkflowScript(run())
    expect(() => writeEditedWorkflowScript(run(), 'edited', 'stale')).toThrow(
      expect.objectContaining({ status: 412, details: { currentSha256: original.sha256 } }),
    )
    const written = writeEditedWorkflowScript(run(), 'edited\n', original.sha256)
    expect(path.dirname(written)).toBe(path.join(sessionDir, 'workflows', 'scripts'))
    expect(path.basename(written)).toMatch(/^spike-wf_1\.kobo-\d+\.js$/)
    expect(fs.readFileSync(written, 'utf8')).toBe('edited\n')
    expect(readWorkflowScript(run()).content).toBe(original.content)
    expect(() => writeEditedWorkflowScript(run(), '  ', original.sha256)).toThrow(
      expect.objectContaining({ status: 400 }),
    )
    // Only an edited copy can be removed, never the original Claude script.
    removeEditedWorkflowScript(run().scriptPath as string)
    expect(fs.existsSync(run().scriptPath as string)).toBe(true)
    removeEditedWorkflowScript(written)
    expect(fs.existsSync(written)).toBe(false)
  })
})

describe('workflow agent transcripts', () => {
  const transcript = () => path.join(sessionDir, 'subagents', 'workflows', 'wf_1', 'agent-a1.jsonl')

  it('pages user and assistant lines and bounds large entries', async () => {
    const lines = [
      { type: 'user', timestamp: 't0', message: { role: 'user', content: 'hello' } },
      { type: 'attachment', attachment: {} },
      { type: 'assistant', timestamp: 't2', message: { role: 'assistant', content: 'x'.repeat(70 * 1024) } },
      { type: 'assistant', timestamp: 't3', message: { role: 'assistant', content: 'bye' } },
    ]
    fs.writeFileSync(transcript(), `${lines.map((line) => JSON.stringify(line)).join('\n')}\nnot json\n`)
    const first = await readWorkflowTranscript(run(), 'a1', 0, 2)
    expect(first.entries).toEqual([
      { line: 0, type: 'user', timestamp: 't0', message: { role: 'user', content: 'hello' } },
      { line: 2, type: 'assistant', timestamp: 't2', message: null, truncated: true },
    ])
    expect(first.nextOffset).toBe(3)
    const second = await readWorkflowTranscript(run(), 'a1', 3, 1)
    expect(second).toEqual({
      entries: [{ line: 3, type: 'assistant', timestamp: 't3', message: { role: 'assistant', content: 'bye' } }],
      nextOffset: null,
    })
  })

  it('skips null transcript lines without losing subsequent messages', async () => {
    fs.writeFileSync(transcript(), 'null\n{"type":"assistant","message":"done"}\n')
    const page = await readWorkflowTranscript(run(), 'a1', 0, 10)
    expect(page.entries).toEqual([{ line: 1, type: 'assistant', timestamp: null, message: 'done' }])
  })

  it('only accepts agent ids of the stored snapshot', async () => {
    await expect(readWorkflowTranscript(run(), 'a2', 0, 10)).rejects.toMatchObject({ status: 404 })
    await expect(
      readWorkflowTranscript(run({ agents: [{ index: 1, agentId: '../x' }] }), '../x', 0, 10),
    ).rejects.toMatchObject({ status: 400 })
  })
})

describe('workflow results', () => {
  const summary = (body: unknown) =>
    fs.writeFileSync(path.join(sessionDir, 'workflows', 'wf_1.json'), JSON.stringify(body))

  it('reads the result of the matching run', () => {
    summary({ taskId: 'k1', status: 'completed', result: 'three', durationMs: 2719 })
    expect(readWorkflowResult(run())).toEqual({
      status: 'completed',
      result: 'three',
      resultTruncated: false,
      durationMs: 2719,
    })
  })

  it('refuses a running run and a summary rewritten by a later run of the same run id', () => {
    summary({ taskId: 'k2', status: 'completed', result: 'later' })
    expect(() => readWorkflowResult(run({ status: 'running' }))).toThrow(expect.objectContaining({ status: 409 }))
    expect(() => readWorkflowResult(run())).toThrow(expect.objectContaining({ status: 404, code: 'superseded' }))
  })

  it('bounds a large result', () => {
    summary({ taskId: 'k1', status: 'completed', result: 'x'.repeat(300 * 1024) })
    expect(readWorkflowResult(run())).toMatchObject({ result: null, resultTruncated: true })
  })

  it.each([null, false, 'invalid'])('reports a non-object summary as unavailable (%j)', (body) => {
    summary(body)
    expect(() => readWorkflowResult(run())).toThrow(expect.objectContaining({ status: 404, code: 'unavailable' }))
  })
})

describe('a symlinked Claude configuration directory', () => {
  let linkedRoot: string
  const viaLink = (real: string) => path.join(linkedRoot, path.relative(root, real))

  beforeEach(() => {
    linkedRoot = path.join(path.dirname(root), 'dot-claude')
    fs.symlinkSync(root, linkedRoot)
    process.env.CLAUDE_CONFIG_DIR = linkedRoot
    fs.writeFileSync(path.join(sessionDir, 'workflows', 'wf_1.json'), JSON.stringify({ taskId: 'k1', result: 'ok' }))
    fs.writeFileSync(
      path.join(sessionDir, 'subagents', 'workflows', 'wf_1', 'agent-a1.jsonl'),
      `${JSON.stringify({ type: 'user', timestamp: 't', message: 'hi' })}\n`,
    )
  })

  it.each([
    ['the symlinked path', true],
    ['the real path', false],
  ])('reads, edits and lists files recorded with %s', async (_label, linked) => {
    const recorded = (real: string) => (linked ? viaLink(real) : real)
    const target = run({
      scriptPath: recorded(run().scriptPath as string),
      transcriptDir: recorded(run().transcriptDir as string),
    })
    const script = readWorkflowScript(target)
    expect(script.content).toBe('export const meta = {}\n')
    const written = writeEditedWorkflowScript(target, 'edited\n', script.sha256)
    // Claude gets the edited file in the same form as the path it reported.
    expect(path.dirname(written)).toBe(path.dirname(target.scriptPath as string))
    expect(fs.readFileSync(written, 'utf8')).toBe('edited\n')
    expect(readWorkflowResult(target).result).toBe('ok')
    expect((await readWorkflowTranscript(target, 'a1', 0, 10)).entries).toHaveLength(1)
  })

  it('still refuses a path outside the real configuration directory', () => {
    fs.writeFileSync(path.join(outside, 'x.js'), 'secret')
    expect(() => readWorkflowScript(run({ scriptPath: path.join(outside, 'x.js') }))).toThrow(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => readWorkflowScript(run({ scriptPath: path.join(linkedRoot, '..', 'outside', 'x.js') }))).toThrow(
      expect.objectContaining({ status: 403 }),
    )
  })
})
