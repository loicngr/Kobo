import { describe, expect, it } from 'vitest'
import { buildClaudeOptions } from '../server/services/agent/engines/claude-code/options-builder.js'

describe('buildClaudeOptions', () => {
  it('returns minimal options for the bypass mode', () => {
    const { options, effectivePrompt } = buildClaudeOptions({
      prompt: 'hello',
      agentPermissionMode: 'bypass',
      workingDir: '/tmp/work',
    })
    expect(options.cwd).toBe('/tmp/work')
    expect(options.permissionMode).toBe('bypassPermissions')
    expect(options.allowDangerouslySkipPermissions).toBe(true)
    expect(options.systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' })
    // Appended guidance teaches the agent to survive long waits via schedule_wakeup.
    expect((options.systemPrompt as { append?: string }).append).toContain('schedule_wakeup')
    // `tools` is intentionally left undefined — see options-builder.ts: the
    // `claude_code` preset excludes MCP tools, breaking bypassPermissions for
    // them. Letting it default gives the agent the full toolbox.
    expect(options.tools).toBeUndefined()
    expect(options.settingSources).toEqual(['user', 'project', 'local'])
    expect(effectivePrompt).toContain('[Kōbō MCP]')
    expect(effectivePrompt.endsWith('hello')).toBe(true)
  })

  it('compacts at the chosen window, even when the user settings turned compaction off', () => {
    const build = (autoCompactWindow?: number) =>
      buildClaudeOptions({ prompt: 'p', agentPermissionMode: 'bypass', workingDir: '/x', autoCompactWindow }).options
    expect(build(200_000).settings).toEqual({ autoCompactWindow: 200_000, autoCompactEnabled: true })
    // 0 leaves the decision to Claude and to the user's own settings.
    expect(build(0).settings).toBeUndefined()
    expect(build().settings).toBeUndefined()
  })

  it('documents the MCP auto-loop control for fresh sessions', () => {
    const { effectivePrompt } = buildClaudeOptions({
      prompt: 'hello',
      agentPermissionMode: 'bypass',
      workingDir: '/tmp/work',
    })
    expect(effectivePrompt).toContain('set_auto_loop')
    expect(effectivePrompt).toContain('never disable it unless explicitly asked')
  })

  it('plan mode maps to SDK plan and never sets allowDangerouslySkipPermissions', () => {
    const { options } = buildClaudeOptions({
      prompt: 'p',
      agentPermissionMode: 'plan',
      workingDir: '/x',
    })
    expect(options.permissionMode).toBe('plan')
    expect(options.allowDangerouslySkipPermissions).toBeUndefined()
  })

  it('strict mode uses acceptEdits without bypass', () => {
    const { options } = buildClaudeOptions({
      prompt: 'p',
      agentPermissionMode: 'strict',
      workingDir: '/x',
    })
    expect(options.permissionMode).toBe('acceptEdits')
    expect(options.allowDangerouslySkipPermissions).toBeUndefined()
  })

  it('interactive mode maps to SDK default — Kōbō PreToolUse hook handles defer', () => {
    const { options } = buildClaudeOptions({
      prompt: 'p',
      agentPermissionMode: 'interactive',
      workingDir: '/x',
    })
    expect(options.permissionMode).toBe('default')
    expect(options.allowDangerouslySkipPermissions).toBeUndefined()
  })

  it('tells a fresh run that only one agent edits the worktree at a time', () => {
    // Parallel background subagents editing the same files made the agent
    // chase phantom "concurrent agent" changes and contended on test fixtures.
    const { effectivePrompt } = buildClaudeOptions({ prompt: 'p', agentPermissionMode: 'bypass', workingDir: '/x' })
    expect(effectivePrompt).toContain('Only one agent edits the worktree at a time')
  })

  it('refreshes current MCP instructions on resume', () => {
    const { effectivePrompt, options } = buildClaudeOptions({
      prompt: 'continue',
      agentPermissionMode: 'bypass',
      workingDir: '/x',
      resumeFromEngineSessionId: 'sess-123',
    })
    expect(effectivePrompt).toContain('[Kōbō MCP]')
    expect(effectivePrompt.endsWith('continue')).toBe(true)
    expect(options.resume).toBe('sess-123')
  })

  it('forwards model and effort', () => {
    const { options } = buildClaudeOptions({
      prompt: 'p',
      agentPermissionMode: 'bypass',
      workingDir: '/x',
      model: 'claude-sonnet-4-5',
      effort: 'high',
    })
    expect(options.model).toBe('claude-sonnet-4-5')
    expect(options.extraArgs).toEqual({ effort: 'high' })
  })

  it('skips model and effort when set to auto', () => {
    const { options } = buildClaudeOptions({
      prompt: 'p',
      agentPermissionMode: 'bypass',
      workingDir: '/x',
      model: 'auto',
      effort: 'auto',
    })
    expect(options.model).toBeUndefined()
    expect(options.extraArgs).toBeUndefined()
  })

  it('passes through mcpServers map', () => {
    const { options } = buildClaudeOptions({
      prompt: 'p',
      agentPermissionMode: 'bypass',
      workingDir: '/x',
      mcpServers: { kobo: { command: 'node', args: ['mcp.js'], env: {} } },
    })
    expect(options.mcpServers).toBeDefined()
    expect(Object.keys(options.mcpServers as Record<string, unknown>)).toContain('kobo')
  })
})

it('explains that scoped progress is allowed in Plan without widening other mutations', () => {
  const { effectivePrompt } = buildClaudeOptions({
    prompt: 'Review',
    agentPermissionMode: 'plan',
    workingDir: '/tmp',
    mcpServers: { 'kobo-tasks': { command: 'node', env: { KOBO_PROGRESS_SESSION_TOKEN: 'test' } } },
  })
  expect(effectivePrompt).toContain('Operational exception')
  expect(effectivePrompt).toContain('create_progress_bar')
  expect(effectivePrompt).toContain('Approving a plan does not change these permissions')
})
