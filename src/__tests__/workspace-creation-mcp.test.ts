import { preflightMistralConfiguration } from '../server/services/mistral-options-service.js'

vi.mock('../server/services/mistral-options-service.js', () => ({
  preflightMistralConfiguration: vi.fn(async (engine, _context, selection) => {
    if (
      engine === 'mistral-vibe' &&
      ((selection.model && selection.model !== 'auto') ||
        (selection.reasoningEffort && selection.reasoningEffort !== 'auto'))
    )
      throw new Error('Native selection unavailable in this test context')
  }),
}))
const nativeDefaults = vi.hoisted(() => ({ permissionMode: 'interactive' }))
vi.mock('../server/services/settings-service.js', () => ({
  getGlobalSettings: () => ({ defaultPermissionModeByEngine: { 'mistral-vibe': nativeDefaults.permissionMode } }),
}))

import { afterEach, describe, expect, it, vi } from 'vitest'
import { acquireUpdateMaintenance, releaseUpdateMaintenance } from '../server/services/update-maintenance-service.js'
import { executeWorkspaceCreationTool } from '../server/services/workspace-creation-mcp-service.js'
import { validateWorkspaceCreationArguments } from '../shared/workspace-creation-tools.js'

const base = { name: 'Mission', project_path: '/repo', source_branch: 'develop', working_branch: 'feature/task' }
const prInput = { name: 'PR', project_path: '/repo', pr_url: 'https://github.com/team/repo/pull/12' }
function diagnosis(overrides = {}) {
  return {
    fingerprint: 'fresh',
    pr: { number: 12, url: prInput.pr_url, headBranch: 'feature/pr', baseBranch: 'main' },
    report: {
      projectPath: '/repo',
      headBranch: 'feature/pr',
      targetWorktreePath: '/trees/pr',
      blockers: [],
      workspace: { state: 'none' },
      worktree: { state: 'none' },
      localChanges: { present: false, modified: 0, staged: 0, untracked: 0 },
      ongoingOperation: null,
      branch: { state: 'absent' },
      ...overrides,
    },
  }
}
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
describe('MCP workspace creation', () => {
  afterEach(() => releaseUpdateMaintenance('mcp-create-test'))

  it.each(['sprint-one', null])('forwards sprint assignment %s when creating a workspace', async (sprintId) => {
    const dispatch = vi.fn(async (_path: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      expect(body.sprintId).toBe(sprintId)
      return response({ id: 'new', sprintId: body.sprintId })
    })
    expect(
      await executeWorkspaceCreationTool('create_workspace', { ...base, sprint_id: sprintId }, dispatch),
    ).toMatchObject({ id: 'new', sprintId })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('rejects creation before PR diagnosis and checkout during update maintenance', async () => {
    const dispatch = vi.fn()
    expect(acquireUpdateMaintenance('mcp-create-test', () => true)).toBe('acquired')
    await expect(executeWorkspaceCreationTool('create_workspace', prInput, dispatch)).rejects.toMatchObject({
      status: 503,
      stage: 'maintenance',
    })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('keeps one admission across the separate checkout and creation requests', async () => {
    const dispatch = vi.fn(async (url: string) => {
      expect(acquireUpdateMaintenance('mcp-create-test', () => true)).toBe('busy')
      if (url.endsWith('/diagnose')) return response(diagnosis())
      if (url.endsWith('/resolve')) return response({ worktreePath: '/trees/pr' })
      return response({ id: 'new' })
    })
    await expect(executeWorkspaceCreationTool('create_workspace', prInput, dispatch)).resolves.toEqual({ id: 'new' })
    expect(dispatch).toHaveBeenCalledTimes(3)
    expect(acquireUpdateMaintenance('mcp-create-test', () => true)).toBe('acquired')
  })

  it('validates a large canonical upload without overflowing the regexp stack', () => {
    expect(() =>
      validateWorkspaceCreationArguments('create_workspace', {
        ...base,
        attachments: [
          { name: 'large.md', mime_type: 'text/plain', data_base64: Buffer.alloc(1024 * 1024, 'a').toString('base64') },
        ],
      }),
    ).not.toThrow()
  })
  it('supports auto effort and an explicitly disabled final reviewer', async () => {
    const dispatch = vi.fn().mockResolvedValue(response({ id: 'new' }))
    await executeWorkspaceCreationTool(
      'create_workspace',
      { ...base, reasoning_effort: 'auto', auto_loop_final_review: null },
      dispatch,
    )
    expect(JSON.parse(dispatch.mock.calls[0]![1].body)).toMatchObject({
      reasoningEffort: 'auto',
      autoLoopFinalReview: null,
    })
  })
  it('accepts persistent effort for Codex only', async () => {
    const dispatch = vi.fn().mockResolvedValue(response({ id: 'new' }))
    await executeWorkspaceCreationTool(
      'create_workspace',
      { ...base, engine: 'codex', model: 'gpt-6.3-astra', reasoning_effort: 'persistent' },
      dispatch,
    )
    expect(JSON.parse(dispatch.mock.calls[0]![1].body)).toMatchObject({ reasoningEffort: 'persistent' })
    dispatch.mockClear()
    await expect(
      executeWorkspaceCreationTool(
        'create_workspace',
        { ...base, engine: 'claude-code', reasoning_effort: 'persistent' },
        dispatch,
      ),
    ).rejects.toThrow('Codex reasoning efforts')
    expect(dispatch).not.toHaveBeenCalled()
  })
  it('rejects unsupported reviewer effort before checkout', async () => {
    const dispatch = vi.fn()
    await expect(
      executeWorkspaceCreationTool(
        'create_workspace',
        { ...prInput, auto_loop_final_review: { engine: 'claude-code', model: 'opus', reasoning_effort: 'none' } },
        dispatch,
      ),
    ).rejects.toMatchObject({ status: 400, stage: 'validate' })
    expect(dispatch).not.toHaveBeenCalled()
  })
  it('rejects metadata too large for the downstream multipart request before checkout', async () => {
    const dispatch = vi.fn()
    await expect(
      executeWorkspaceCreationTool(
        'create_workspace',
        { ...prInput, tasks: Array.from({ length: 100 }, () => 'a'.repeat(20_000)) },
        dispatch,
      ),
    ).rejects.toThrow('metadata exceeds')
    expect(dispatch).not.toHaveBeenCalled()
  })
  it('diagnoses without performing checkout', async () => {
    const dispatch = vi.fn().mockResolvedValue(response(diagnosis()))
    expect(
      await executeWorkspaceCreationTool(
        'diagnose_workspace_pr',
        { project_path: '/repo', pr_url: prInput.pr_url },
        dispatch,
      ),
    ).toEqual(diagnosis())
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('rejects a different repository URL with the same PR number before checkout', async () => {
    const dispatch = vi.fn().mockResolvedValue(response(diagnosis()))
    await expect(
      executeWorkspaceCreationTool(
        'create_workspace',
        { ...prInput, pr_url: 'https://github.com/other/repo/pull/12' },
        dispatch,
      ),
    ).rejects.toMatchObject({ status: 400, stage: 'diagnose' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('unarchives only with an explicit fresh choice, without creating or checking out', async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce(
        response(diagnosis({ workspace: { state: 'archived', id: 'existing', name: 'Existing' } })),
      )
      .mockResolvedValueOnce(response({ id: 'existing' }))
    expect(
      await executeWorkspaceCreationTool(
        'create_workspace',
        { ...prInput, pr_checkout: { fingerprint: 'fresh', decisions: { archivedWorkspace: 'unarchive' } } },
        dispatch,
      ),
    ).toMatchObject({ created: false, workspaceId: 'existing' })
    expect(dispatch.mock.calls.map(([path]) => path)).toEqual([
      '/api/pull-requests/diagnose',
      '/api/workspaces/existing/unarchive',
    ])
  })
  it.each(['ahead', 'diverged'])('refuses a fast-forward that would lose local commits (%s)', async (state) => {
    const dispatch = vi.fn().mockResolvedValue(response(diagnosis({ branch: { state, ahead: 1, behind: 1 } })))
    await expect(
      executeWorkspaceCreationTool(
        'create_workspace',
        {
          ...prInput,
          pr_checkout: { fingerprint: 'fresh', decisions: { divergence: 'fast-forward' } },
        },
        dispatch,
      ),
    ).rejects.toMatchObject({ status: 400, stage: 'validate-checkout' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('refuses a hard reset that conflicts with preserving local edits', async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValue(
        response(diagnosis({ localChanges: { present: true }, branch: { state: 'diverged', ahead: 1, behind: 1 } })),
      )
    await expect(
      executeWorkspaceCreationTool(
        'create_workspace',
        {
          ...prInput,
          pr_checkout: { fingerprint: 'fresh', decisions: { localChanges: 'keep', divergence: 'reset-hard' } },
        },
        dispatch,
      ),
    ).rejects.toMatchObject({ status: 400, stage: 'validate-checkout' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('preserves explicit setup execution for PR checkout', async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce(response(diagnosis()))
      .mockResolvedValueOnce(response({ worktreePath: '/trees/pr' }))
      .mockResolvedValueOnce(response({ id: 'new' }))
    await executeWorkspaceCreationTool('create_workspace', { ...prInput, skip_setup_script: false }, dispatch)
    expect(JSON.parse(dispatch.mock.calls[2]![1].body).skipSetupScript).toBe(false)
  })
  it('maps creation settings including final reviewer and workflow policy', async () => {
    const dispatch = vi.fn().mockResolvedValue(response({ id: 'new' }))
    await executeWorkspaceCreationTool(
      'create_workspace',
      {
        ...base,
        brainstorm_model: 'opus',
        brainstorm_reasoning_effort: 'high',
        auto_loop: true,
        auto_loop_final_review: {
          engine: 'codex',
          model: 'custom',
          reasoning_effort: 'high',
          additional_instructions: 'Inspect',
        },
        workflow_policy: { commit: 'automatic', push: 'manual', publish: 'manual' },
        creation_id: 'request',
        notion_page_id: 'page',
      },
      dispatch,
    )
    expect(JSON.parse(dispatch.mock.calls[0]![1].body)).toMatchObject({
      brainstormModel: 'opus',
      brainstormReasoningEffort: 'high',
      autoLoop: true,
      autoLoopFinalReview: {
        engine: 'codex',
        model: 'custom',
        reasoningEffort: 'high',
        additionalInstructions: 'Inspect',
      },
      workflowPolicy: { commit: 'automatic', push: 'manual', publish: 'manual' },
      creationId: 'request',
      notionPageId: 'page',
    })
  })
  it.each([
    { unexpected: true },
    { auto_loop: 'yes' },
    { workflow_policy: { commit: 'yes' } },
    { attachments: [{ name: 'a.md', mime_type: 'text/plain', data_base64: '%%%=' }] },
    { attachments: [{ name: 'a.exe', mime_type: 'application/octet-stream', data_base64: 'YQ==' }] },
    { attachments: [{ name: 'a.md', mime_type: 'text/plain', data_base64: 'YR==' }] },
  ])('rejects invalid arguments before any PR side effects: %j', async (invalid) => {
    const dispatch = vi.fn()
    await expect(
      executeWorkspaceCreationTool('create_workspace', { ...prInput, ...invalid }, dispatch),
    ).rejects.toThrow()
    expect(dispatch).not.toHaveBeenCalled()
  })
  it('encodes attachments as the existing multipart API, never paths', async () => {
    const dispatch = vi.fn().mockResolvedValue(response({ id: 'new' }))
    await executeWorkspaceCreationTool(
      'create_workspace',
      { ...base, attachments: [{ name: 'notes.md', mime_type: 'text/markdown', data_base64: 'aGVsbG8=' }] },
      dispatch,
    )
    const body = dispatch.mock.calls[0]![1].body as FormData
    expect(JSON.parse(body.get('workspace') as string)).toMatchObject({ projectPath: '/repo' })
    expect(await (body.get('attachments') as File).text()).toBe('hello')
  })
  it('diagnoses then resolves a clean PR and creates with canonical branches and skip setup', async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce(response(diagnosis()))
      .mockResolvedValueOnce(response({ worktreePath: '/trees/pr', sourceBranch: 'main', workingBranch: 'feature/pr' }))
      .mockResolvedValueOnce(response({ id: 'new' }))
    await executeWorkspaceCreationTool('create_workspace', prInput, dispatch)
    expect(dispatch.mock.calls.map(([path]) => path)).toEqual([
      '/api/pull-requests/diagnose',
      '/api/pull-requests/resolve',
      '/api/workspaces',
    ])
    expect(JSON.parse(dispatch.mock.calls[2]![1].body)).toMatchObject({
      sourceBranch: 'main',
      workingBranch: 'feature/pr',
      worktreePath: '/trees/pr',
      prUrl: prInput.pr_url,
      skipSetupScript: true,
    })
  })
  it('requires explicit fresh decisions for local changes instead of discarding', async () => {
    const dispatch = vi.fn().mockResolvedValue(response(diagnosis({ localChanges: { present: true } })))
    expect(await executeWorkspaceCreationTool('create_workspace', prInput, dispatch)).toMatchObject({
      created: false,
      requiresAction: true,
      fingerprint: 'fresh',
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('rejects stale decisions without resolving or creating', async () => {
    const dispatch = vi.fn().mockResolvedValue(response(diagnosis()))
    await expect(
      executeWorkspaceCreationTool(
        'create_workspace',
        { ...prInput, pr_checkout: { fingerprint: 'old', decisions: { divergence: 'reset-hard' } } },
        dispatch,
      ),
    ).rejects.toMatchObject({ status: 409, stage: 'diagnose' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it.each(['active', 'archived', 'purged'])('never duplicates an existing %s workspace by default', async (state) => {
    const dispatch = vi
      .fn()
      .mockResolvedValue(response(diagnosis({ workspace: { state, id: 'existing', name: 'Existing' } })))
    expect(await executeWorkspaceCreationTool('create_workspace', prInput, dispatch)).toMatchObject({
      created: false,
      requiresAction: true,
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('opens the existing workspace without starting a second agent', async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValue(response(diagnosis({ workspace: { state: 'active', id: 'existing', name: 'Existing' } })))
    expect(
      await executeWorkspaceCreationTool(
        'create_workspace',
        { ...prInput, pr_checkout: { fingerprint: 'fresh', decisions: { existingWorkspace: 'open' } } },
        dispatch,
      ),
    ).toMatchObject({ created: false, workspaceId: 'existing' })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })
  it('preserves stage and structured backend errors', async () => {
    const dispatch = vi.fn().mockResolvedValue(response({ error: 'Denied', report: { reason: 'busy' } }, 409))
    await expect(executeWorkspaceCreationTool('create_workspace', base, dispatch)).rejects.toMatchObject({
      status: 409,
      stage: 'create',
      details: { error: 'Denied', report: { reason: 'busy' } },
    })
  })
  it('requires branches for plain creation but derives them for PRs', () => {
    expect(() => validateWorkspaceCreationArguments('create_workspace', { name: 'a', project_path: '/repo' })).toThrow()
    expect(() => validateWorkspaceCreationArguments('create_workspace', prInput)).not.toThrow()
  })
})

it.each([
  { agent_permission_mode: 'plan' },
  { model: 'custom' },
  { brainstorm_model: 'custom' },
  { reasoning_effort: 'high' },
  { brainstorm_reasoning_effort: 'high' },
])('rejects unsupported Mistral configuration before any checkout %j', async (selection) => {
  const dispatch = vi.fn()
  await expect(
    executeWorkspaceCreationTool('create_workspace', { ...prInput, engine: 'mistral-vibe', ...selection }, dispatch),
  ).rejects.toMatchObject({ status: 400, stage: 'validate' })
  expect(dispatch).not.toHaveBeenCalled()
})
it('accepts native Mistral defaults through MCP creation', async () => {
  const dispatch = vi.fn().mockResolvedValue(response({ id: 'mistral' }))
  await expect(
    executeWorkspaceCreationTool('create_workspace', { ...base, engine: 'mistral-vibe' }, dispatch),
  ).resolves.toEqual({ id: 'mistral' })
  expect(JSON.parse(dispatch.mock.calls[0]![1].body)).toMatchObject({ engine: 'mistral-vibe' })
})

it('rejects inherited Plan before PR checkout without promoting permissions', async () => {
  nativeDefaults.permissionMode = 'plan'
  const dispatch = vi.fn()
  try {
    await expect(
      executeWorkspaceCreationTool('create_workspace', { ...prInput, engine: 'mistral-vibe' }, dispatch),
    ).rejects.toThrow('agentPermissionMode')
    expect(dispatch).not.toHaveBeenCalled()
  } finally {
    nativeDefaults.permissionMode = 'interactive'
  }
})

it('ignores an invalid saved mode consistently with HTTP creation', async () => {
  nativeDefaults.permissionMode = 'invalid-legacy-mode'
  const dispatch = vi.fn().mockResolvedValue(response({ id: 'native' }))
  try {
    await expect(
      executeWorkspaceCreationTool('create_workspace', { ...base, engine: 'mistral-vibe' }, dispatch),
    ).resolves.toEqual({ id: 'native' })
  } finally {
    nativeDefaults.permissionMode = 'interactive'
  }
})

it.each(['plan', 'bypass'])(
  'forwards the validated Mistral mode when the default changes to %s during PR diagnosis',
  async (nextMode) => {
    nativeDefaults.permissionMode = 'interactive'
    let finishDiagnosis!: (value: Response) => void
    const dispatch = vi.fn(async (path: string, _init: RequestInit) => {
      if (path.endsWith('/diagnose'))
        return new Promise<Response>((resolve) => {
          finishDiagnosis = resolve
        })
      if (path.endsWith('/resolve'))
        return response({ worktreePath: '/trees/pr', sourceBranch: 'main', workingBranch: 'feature/pr' })
      return response({ id: 'native' })
    })
    try {
      const pending = executeWorkspaceCreationTool('create_workspace', { ...prInput, engine: 'mistral-vibe' }, dispatch)
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
      nativeDefaults.permissionMode = nextMode
      finishDiagnosis(response(diagnosis()))
      await expect(pending).resolves.toEqual({ id: 'native' })
      expect(JSON.parse(dispatch.mock.calls[2]![1].body as string)).toMatchObject({
        engine: 'mistral-vibe',
        agentPermissionMode: 'interactive',
      })
    } finally {
      nativeDefaults.permissionMode = 'interactive'
    }
  },
)

it('accepts discovered native aliases and off before MCP creation dispatch', async () => {
  vi.mocked(preflightMistralConfiguration).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
  const dispatch = vi.fn().mockResolvedValue(response({ id: 'native' }))
  await expect(
    executeWorkspaceCreationTool(
      'create_workspace',
      {
        ...base,
        engine: 'mistral-vibe',
        model: 'native-alias',
        reasoning_effort: 'off',
        brainstorm_model: 'other-alias',
        brainstorm_reasoning_effort: 'max',
      },
      dispatch,
    ),
  ).resolves.toEqual({ id: 'native' })
  expect(JSON.parse(dispatch.mock.calls[0]![1].body)).toMatchObject({
    model: 'native-alias',
    reasoningEffort: 'off',
    brainstormModel: 'other-alias',
    brainstormReasoningEffort: 'max',
  })
  expect(preflightMistralConfiguration).toHaveBeenCalledWith(
    'mistral-vibe',
    { projectPath: base.project_path },
    expect.objectContaining({ model: 'other-alias', reasoningEffort: 'max' }),
  )
})

it.each(['claude-code', 'codex'])('keeps native off invalid for %s MCP callers', (engine) => {
  expect(() =>
    validateWorkspaceCreationArguments('create_workspace', { ...base, engine, reasoning_effort: 'off' }),
  ).toThrow()
  expect(() =>
    validateWorkspaceCreationArguments('create_workspace', { ...base, engine, brainstorm_reasoning_effort: 'off' }),
  ).toThrow()
})

it('preflights a native final reviewer before creating its workspace', async () => {
  vi.mocked(preflightMistralConfiguration)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
  const dispatch = vi.fn().mockResolvedValue(response({ id: 'native-review' }))
  await executeWorkspaceCreationTool(
    'create_workspace',
    {
      ...base,
      auto_loop_final_review: {
        engine: 'mistral-vibe',
        model: 'native-alias',
        reasoning_effort: 'off',
        additional_instructions: 'Report only',
      },
    },
    dispatch,
  )
  expect(preflightMistralConfiguration).toHaveBeenCalledWith(
    'mistral-vibe',
    { projectPath: '/repo' },
    {
      engine: 'mistral-vibe',
      model: 'native-alias',
      reasoningEffort: 'off',
      additionalInstructions: 'Report only',
      agentPermissionMode: 'interactive',
    },
  )
  expect(JSON.parse(dispatch.mock.calls[0]![1].body)).toMatchObject({
    autoLoopFinalReview: {
      engine: 'mistral-vibe',
      model: 'native-alias',
      reasoningEffort: 'off',
    },
  })
})
it('rejects a removed native final reviewer before PR checkout', async () => {
  const dispatch = vi.fn()
  await expect(
    executeWorkspaceCreationTool(
      'create_workspace',
      {
        ...prInput,
        auto_loop_final_review: {
          engine: 'mistral-vibe',
          model: 'removed',
          reasoning_effort: 'off',
        },
      },
      dispatch,
    ),
  ).rejects.toMatchObject({ status: 400, stage: 'validate' })
  expect(dispatch).not.toHaveBeenCalled()
})
