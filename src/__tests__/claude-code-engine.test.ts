import { describe, expect, it, vi } from 'vitest'

vi.mock('@anthropic-ai/claude-agent-sdk', () => {
  return {
    query: vi.fn(() => {
      const messages = [
        {
          type: 'system',
          subtype: 'init',
          session_id: 'sess-1',
          model: 'm',
          slash_commands: [],
        },
        {
          type: 'assistant',
          message: {
            id: 'msg-1',
            content: [{ type: 'text', text: 'hi' }],
            stop_reason: 'end_turn',
          },
        },
        {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      ]
      const iter = {
        async *[Symbol.asyncIterator]() {
          for (const m of messages) yield m
        },
        interrupt: vi.fn(),
      }
      return iter
    }),
  }
})

import { createClaudeCodeEngine } from '../server/services/agent/engines/claude-code/engine.js'
import type { AgentEvent } from '../server/services/agent/engines/types.js'

describe('claude-code engine (SDK)', () => {
  it('emits session:started, message:text and session:ended for a happy run', async () => {
    const engine = createClaudeCodeEngine()
    const events: AgentEvent[] = []
    const proc = await engine.start(
      {
        workspaceId: 'w1',
        workingDir: '/tmp',
        prompt: 'do something',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
      },
      (ev) => events.push(ev),
    )
    // Allow the async iteration to drain.
    await new Promise((r) => setTimeout(r, 20))
    expect(events.find((e) => e.kind === 'session:started')).toBeDefined()
    expect(events.find((e) => e.kind === 'message:text')).toBeDefined()
    const ended = events.find((e) => e.kind === 'session:ended')
    expect(ended).toBeDefined()
    if (ended && ended.kind === 'session:ended') expect(ended.reason).toBe('completed')
    expect(proc.engineSessionId).toBe('sess-1')
  })

  it.each([
    { compactOnly: true, confirmed: true },
    { compactOnly: false, confirmed: true },
    { compactOnly: false, confirmed: false },
    { compactOnly: true, confirmed: false, insufficient: true },
    { compactOnly: false, confirmed: false, insufficient: true },
  ])('requires a native /compact boundary: %j', async ({ compactOnly, confirmed, insufficient }) => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const inputs: unknown[] = []
    const events: AgentEvent[] = []
    vi.mocked(query).mockImplementationOnce(({ prompt, options }) => {
      expect(options?.resume).toBe('target')
      const input = (prompt as AsyncIterable<any>)[Symbol.asyncIterator]()
      return {
        getContextUsage: async () => ({ model: 'm', totalTokens: 9, maxTokens: 100 }),
        async *[Symbol.asyncIterator]() {
          let current = (await input.next()).value
          inputs.push(current.message.content)
          yield { type: 'system', subtype: 'init', session_id: 'target', model: 'm' }
          if (!compactOnly) {
            yield { type: 'result', subtype: 'success', user_message_uuid: current.uuid }
            current = (await input.next()).value
            inputs.push(current.message.content)
          }
          if (confirmed) yield { type: 'system', subtype: 'compact_boundary', compact_metadata: {} }
          yield {
            type: 'result',
            subtype: 'success',
            user_message_uuid: current.uuid,
            result: insufficient ? 'Not enough messages to compact.' : '',
            modelUsage: { m: { contextWindow: 200 } },
          }
        },
      } as unknown as ReturnType<typeof query>
    })
    const proc = await createClaudeCodeEngine().start(
      {
        workspaceId: 'ws',
        workingDir: '/tmp',
        prompt: 'initial request',
        compactOnly,
        resumeFromEngineSessionId: 'target',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: {} as any,
      },
      (event) => events.push(event),
    )
    if (!compactOnly) {
      const completed = proc.compactContext!()
      await expect(proc.compactContext!()).rejects.toThrow('already in progress')
      if (confirmed) await completed
      else await expect(completed).rejects.toThrow(insufficient ? 'Not enough messages to compact.' : 'did not confirm')
    }
    await proc.closed
    expect(inputs.at(-1)).toBe('/compact')
    expect(inputs).toHaveLength(compactOnly ? 1 : 2)
    if (compactOnly && insufficient) {
      expect(events).toContainEqual(
        expect.objectContaining({ kind: 'error', message: 'Not enough messages to compact.' }),
      )
      expect(events.some((ev) => ev.kind === 'session:context-usage')).toBe(false)
    } else {
      expect(events.filter((ev) => ev.kind === 'session:context-usage').at(-1)).toMatchObject({
        usedTokens: 9,
        maxTokens: 100,
        modelContextWindow: 200,
      })
    }
    expect(events.some((event) => event.kind === 'session:compacted')).toBe(confirmed)
  })

  it.each([true, false])(
    'reports the active Claude model window even if the final SDK read fails (available: %s)',
    async (available) => {
      const { query } = await import('@anthropic-ai/claude-agent-sdk')
      const model = 'claude-opus-5-6'
      const events: AgentEvent[] = []
      let first = true
      vi.mocked(query).mockImplementationOnce(
        () =>
          ({
            getContextUsage: async () => {
              if (!first && !available) throw new Error('SDK closed')
              first = false
              return { model, totalTokens: 374704, maxTokens: 441840, rawMaxTokens: 441840 }
            },
            async *[Symbol.asyncIterator]() {
              yield { type: 'system', subtype: 'init', session_id: 'context', model }
              yield {
                type: 'result',
                subtype: 'success',
                usage: { input_tokens: 1, output_tokens: 1 },
                modelUsage: { other: { contextWindow: 2000000 }, [model]: { contextWindow: 1000000 } },
              }
            },
          }) as unknown as ReturnType<typeof query>,
      )
      const proc = await createClaudeCodeEngine().start(
        {
          workspaceId: 'ws-context',
          workingDir: '/tmp',
          prompt: 'hello',
          backendUrl: 'http://localhost:3000',
          koboHome: '/tmp/kobo',
          settings: {} as never,
        },
        (ev) => events.push(ev),
      )
      await proc.closed
      expect(events.filter((ev) => ev.kind === 'session:context-usage').at(-1)).toEqual({
        kind: 'session:context-usage',
        engineSessionId: 'context',
        model,
        usedTokens: 374704,
        maxTokens: 441840,
        modelContextWindow: 1000000,
      })
    },
  )

  it('discards the previous native conversation window when Claude reinitializes the stream', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    vi.mocked(query).mockImplementationOnce(
      () =>
        ({
          getContextUsage: async () => ({ model: 'm', totalTokens: 10, maxTokens: 100 }),
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'first', model: 'm' }
            yield { type: 'result', session_id: 'first', subtype: 'success', modelUsage: { m: { contextWindow: 200 } } }
            yield { type: 'system', subtype: 'init', session_id: 'second', model: 'm' }
          },
        }) as unknown as ReturnType<typeof query>,
    )
    const events: AgentEvent[] = []
    const proc = await createClaudeCodeEngine().start(
      {
        workspaceId: 'ws-context',
        workingDir: '/tmp',
        prompt: 'hello',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: {} as never,
      },
      (ev) => events.push(ev),
    )
    await proc.closed
    const readings = events.filter((ev) => ev.kind === 'session:context-usage')
    expect(readings.some((reading) => reading.modelContextWindow === 200)).toBe(true)
    expect(readings.at(-1)).not.toHaveProperty('modelContextWindow')
    expect(readings.at(-1)).toMatchObject({ model: 'm', engineSessionId: 'second' })
  })

  it('refreshes foreground context on init, assistant output, compaction and result', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const getContextUsage = vi.fn(async () => ({ totalTokens: 10, maxTokens: 100 }))
    let resume!: () => void
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    const close = new Promise<void>((resolve) => {
      finish = resolve
    })
    vi.mocked(query).mockImplementationOnce(
      () =>
        ({
          getContextUsage,
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'context', model: 'm' }
            await gate
            yield { type: 'assistant', parent_tool_use_id: 'child', message: { id: 'm1', content: [] } }
            yield { type: 'assistant', message: { id: 'm2', content: [] } }
            yield { type: 'system', subtype: 'compact_boundary', compact_metadata: {} }
            yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } }
            await close
          },
        }) as unknown as ReturnType<typeof query>,
    )
    const events: AgentEvent[] = []
    const proc = await createClaudeCodeEngine().start(
      {
        workspaceId: 'ws-context',
        workingDir: '/tmp',
        prompt: 'hello',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
      },
      (ev) => events.push(ev),
    )
    try {
      await vi.waitFor(() =>
        expect(events).toContainEqual({ kind: 'session:context-usage', usedTokens: 10, maxTokens: 100 }),
      )
      let releaseSnapshot!: (summary: { totalTokens: number; maxTokens: number }) => void
      const delayed = new Promise<{ totalTokens: number; maxTokens: number }>((resolve) => {
        releaseSnapshot = resolve
      })
      getContextUsage
        .mockRejectedValueOnce(new Error('unsupported'))
        .mockReturnValueOnce(delayed)
        .mockResolvedValueOnce({ totalTokens: 3, maxTokens: 100 })
      resume()
      // The result was processed even while the preceding SDK read was pending.
      await vi.waitFor(() => expect(events.some((ev) => ev.kind === 'usage')).toBe(true))
      expect(getContextUsage).toHaveBeenCalledTimes(3)
      releaseSnapshot({ totalTokens: 99, maxTokens: 100 })
      await vi.waitFor(() => expect(getContextUsage).toHaveBeenCalledTimes(4))
      expect(events).not.toContainEqual({ kind: 'session:context-usage', usedTokens: 99, maxTokens: 100 })
      expect(getContextUsage.mock.calls).toEqual(Array(4).fill([{ detail: 'summary' }]))
      expect(events).toContainEqual({ kind: 'session:context-usage', usedTokens: 3, maxTokens: 100 })
      expect(events.some((ev) => ev.kind === 'error')).toBe(false)
    } finally {
      resume()
      finish()
      await proc.closed
    }
  })

  it('REGRESSION — bypass + MCP servers: query() receives the right options for MCP to be auto-allowed', async () => {
    // This test pins the contract that, when the user enables
    // `dangerouslySkipPermissions` AND there are MCP servers configured, the
    // engine MUST hand the SDK a config that will not gate MCP tool calls
    // with "permissions ... not granted yet". The exact payload was wrong
    // multiple times during the SDK migration; this test catches it.
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const engine = createClaudeCodeEngine()
    await engine.start(
      {
        workspaceId: 'w-bypass-mcp',
        workingDir: '/tmp',
        prompt: 'list tasks',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
        agentPermissionMode: 'bypass',
        mcpServers: [
          {
            name: 'kobo-tasks',
            command: 'node',
            args: ['/path/to/kobo-tasks-server.js'],
            env: { KOBO_WORKSPACE_ID: 'w-bypass-mcp' },
          },
          { name: 'kobo-notion-launch', command: 'node', args: ['notion.js'], env: { NOTION_TOKEN: 'synthetic' } },
        ],
      },
      () => {},
    )
    const args = vi.mocked(query).mock.calls.at(-1)?.[0] as
      | {
          options?: {
            permissionMode?: string
            allowDangerouslySkipPermissions?: boolean
            mcpServers?: Record<string, { type?: string; alwaysLoad?: boolean }>
            tools?: unknown
            allowedTools?: string[]
          }
        }
      | undefined
    expect(args, 'query() must have been called').toBeDefined()
    const opts = args?.options
    // 1. Permission mode must literally be `bypassPermissions` — not 'default',
    //    not 'acceptEdits' — so that built-ins like Bash/Read auto-allow.
    expect(opts?.permissionMode).toBe('bypassPermissions')
    expect(opts?.allowDangerouslySkipPermissions).toBe(true)
    // 2. `tools` must be undefined. The `claude_code` preset excludes MCP
    //    tools, breaking bypass for them. Letting `tools` default gives the
    //    SDK its full toolbox (built-ins + MCP).
    expect(opts?.tools).toBeUndefined()
    // 3. mcpServers entry must carry `alwaysLoad: true`. Without it, the SDK
    //    keeps MCP tools "behind tool search" and re-prompts permissions
    //    even under bypass.
    expect(opts?.mcpServers).toBeDefined()
    expect(opts?.mcpServers?.['kobo-tasks']).toBeDefined()
    expect(opts?.mcpServers?.['kobo-tasks']?.alwaysLoad).toBe(true)
    expect(opts?.mcpServers?.['kobo-tasks']?.type).toBe('stdio')
    expect(opts?.mcpServers?.['kobo-notion-launch']).toMatchObject({
      type: 'stdio',
      command: 'node',
      args: ['notion.js'],
      env: { NOTION_TOKEN: 'synthetic' },
      alwaysLoad: true,
    })
  })

  it('disables the native ScheduleWakeup tool in favor of Kōbō wakeups', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk')
    const engine = createClaudeCodeEngine()
    await engine.start(
      {
        workspaceId: 'w-kobo-wakeup',
        workingDir: '/tmp',
        prompt: 'wait for CI',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
      },
      () => {},
    )

    const args = vi.mocked(query).mock.calls.at(-1)?.[0] as { options?: { disallowedTools?: string[] } } | undefined
    expect(args?.options?.disallowedTools).toContain('ScheduleWakeup')
  })

  it('isAlive() flips false after the iterator completes (watchdog signal)', async () => {
    const engine = createClaudeCodeEngine()
    const events: AgentEvent[] = []
    const proc = await engine.start(
      {
        workspaceId: 'w-alive',
        workingDir: '/tmp',
        prompt: 'go',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
      },
      (ev) => events.push(ev),
    )
    // The async iterator pumps via microtask scheduling; isAlive() is true
    // synchronously after start() resolves and stays true until the for-await
    // loop drains. We can't observe the "true" window deterministically (the
    // iterator may already have finished by the time the test thread runs)
    // but isAlive must be a function and must report false once session:ended
    // has been emitted.
    expect(typeof proc.isAlive).toBe('function')
    await new Promise((r) => setTimeout(r, 30))
    expect(events.find((e) => e.kind === 'session:ended')).toBeDefined()
    expect(proc.isAlive!()).toBe(false)
  })

  it('emits session:ended/killed when stop() is called', async () => {
    const engine = createClaudeCodeEngine()
    const events: AgentEvent[] = []
    const proc = await engine.start(
      {
        workspaceId: 'w2',
        workingDir: '/tmp',
        prompt: 'go',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
      },
      (ev) => events.push(ev),
    )
    await proc.stop()
    // The mock yields 3 messages then terminates cleanly, so reason is 'completed' here too.
    // Just verify session:ended was eventually emitted.
    expect(events.find((e) => e.kind === 'session:ended')).toBeDefined()
  })
})

describe('claude-code engine — canUseTool abort tagging', () => {
  it('aborting a pending canUseTool yields session:ended/killed (not spawn_failed/error)', async () => {
    // Re-mock the SDK locally for this test: the query iterator emits a
    // tool_use that drives canUseTool, then awaits the abort to propagate up.
    vi.resetModules()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => {
      let abortSignal: AbortSignal | null = null
      return {
        query: vi.fn(
          (args: {
            options?: {
              abortController?: AbortController
              canUseTool?: (
                name: string,
                input: unknown,
                ctx: { signal: AbortSignal; toolUseID: string },
              ) => Promise<unknown>
            }
          }) => {
            abortSignal = args.options?.abortController?.signal ?? null
            const canUseTool = args.options?.canUseTool
            const iter = {
              async *[Symbol.asyncIterator]() {
                yield { type: 'system', subtype: 'init', session_id: 's', model: 'm', slash_commands: [] }
                // Trigger interactive permission via canUseTool — the engine's
                // hook will register a pending resolver and await it.
                if (canUseTool) {
                  // Engine catches the AbortError that resolves this promise
                  // when stop() fires → session:ended/killed.
                  await canUseTool(
                    'Bash',
                    { command: 'ls' },
                    { signal: abortSignal ?? new AbortController().signal, toolUseID: 'tu-1' },
                  )
                }
              },
              interrupt: vi.fn(),
            }
            return iter
          },
        ),
      }
    })

    const engineMod = await import('../server/services/agent/engines/claude-code/engine.js')
    const engine = engineMod.createClaudeCodeEngine()
    const events: AgentEvent[] = []
    const proc = await engine.start(
      {
        workspaceId: 'w-abort',
        workingDir: '/tmp',
        prompt: 'go',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
        agentPermissionMode: 'interactive',
      },
      (ev) => events.push(ev),
    )

    // Wait for the canUseTool registration to land.
    await new Promise((r) => setTimeout(r, 10))
    expect(events.find((e) => e.kind === 'session:user-input-requested')).toBeDefined()

    // Stop → aborts the controller → onAbort rejects with name=AbortError.
    await proc.stop()

    const ended = events.find((e) => e.kind === 'session:ended')
    expect(ended).toBeDefined()
    if (ended && ended.kind === 'session:ended') {
      expect(ended.reason).toBe('killed')
    }
    // Must NOT have produced a spawn_failed error from the rejected promise.
    expect(events.find((e) => e.kind === 'error' && e.category === 'spawn_failed')).toBeUndefined()

    vi.doUnmock('@anthropic-ai/claude-agent-sdk')
    vi.resetModules()
  })
})

describe('claude-code engine — hung SDK generator after result', () => {
  it('forces session:ended/watchdog when the generator never closes after a result message', async () => {
    // Repro of the stuck-auto-loop bug: the SDK emits its terminal `result`
    // message (turn done, `usage` event observed) but the async generator
    // never reaches `done` — a hung subagent task / stuck teardown keeps it
    // parked. Without a guard the engine's `for await` loop waits forever and
    // `session:ended` is never emitted, freezing the orchestrator + auto-loop.
    vi.resetModules()
    vi.useFakeTimers()
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => {
      return {
        query: vi.fn(() => {
          const iter = {
            async *[Symbol.asyncIterator]() {
              yield { type: 'system', subtype: 'init', session_id: 's', model: 'm', slash_commands: [] }
              yield {
                type: 'result',
                subtype: 'success',
                usage: { input_tokens: 1, output_tokens: 1 },
              }
              // Generator parks forever — never returns `done`.
              await new Promise<void>(() => {})
            },
            interrupt: vi.fn(),
          }
          return iter
        }),
      }
    })

    try {
      const engineMod = await import('../server/services/agent/engines/claude-code/engine.js')
      const engine = engineMod.createClaudeCodeEngine()
      const events: AgentEvent[] = []
      await engine.start(
        {
          workspaceId: 'w-hung',
          watchdogEnabled: true,
          workingDir: '/tmp',
          prompt: 'go',
          backendUrl: 'http://localhost:3000',
          koboHome: '/tmp/kobo',
          settings: { dangerouslySkipPermissions: true } as any,
        },
        (ev) => events.push(ev),
      )

      // Drain the init + result messages through the parked generator.
      await vi.advanceTimersByTimeAsync(5)
      expect(events.find((e) => e.kind === 'usage')).toBeDefined()
      // Generator is parked — session:ended must NOT have fired yet.
      expect(events.find((e) => e.kind === 'session:ended')).toBeUndefined()

      // Advance past the post-result grace window — the guard must fire.
      await vi.advanceTimersByTimeAsync(30_000)

      const ended = events.find((e) => e.kind === 'session:ended')
      expect(ended, 'session:ended must be forced after a hung post-result generator').toBeDefined()
      if (ended && ended.kind === 'session:ended') {
        expect(ended.reason).toBe('watchdog')
      }
      // The drain watchdog force-ending the session must surface a visible
      // error event (a `reason: 'watchdog'` end is a forced kill, not a
      // silent success) — see Task 4 of the remediation plan.
      const errorEvent = events.find((e) => e.kind === 'error')
      expect(errorEvent).toBeDefined()
      if (errorEvent && errorEvent.kind === 'error') {
        expect(errorEvent.category).toBe('other')
        expect(errorEvent.message).toMatch(/watchdog/i)
      }
    } finally {
      vi.useRealTimers()
      vi.doUnmock('@anthropic-ai/claude-agent-sdk')
      vi.resetModules()
    }
  })
})

describe('claude-code engine — user interrupt', () => {
  it('interrupt yields session:ended/killed and no error event when the SDK ends with error_during_execution', async () => {
    // A user interrupt makes the SDK end the run by emitting a `result`
    // with subtype `error_during_execution` through the *normal* iterator
    // (no throw). That must be treated as a clean stop, not an agent error.
    vi.resetModules()
    let releaseResult: () => void = () => {}
    const resultGate = new Promise<void>((resolve) => {
      releaseResult = resolve
    })
    vi.doMock('@anthropic-ai/claude-agent-sdk', () => {
      return {
        query: vi.fn(() => {
          const iter = {
            async *[Symbol.asyncIterator]() {
              yield { type: 'system', subtype: 'init', session_id: 's', model: 'm', slash_commands: [] }
              // Wait for the user interrupt before emitting the terminal result.
              await resultGate
              yield {
                type: 'result',
                subtype: 'error_during_execution',
                usage: { input_tokens: 1, output_tokens: 1 },
              }
            },
            interrupt: vi.fn(() => {
              releaseResult()
            }),
          }
          return iter
        }),
      }
    })

    const engineMod = await import('../server/services/agent/engines/claude-code/engine.js')
    const engine = engineMod.createClaudeCodeEngine()
    const events: AgentEvent[] = []
    const proc = await engine.start(
      {
        workspaceId: 'w-interrupt',
        workingDir: '/tmp',
        prompt: 'go',
        backendUrl: 'http://localhost:3000',
        koboHome: '/tmp/kobo',
        settings: { dangerouslySkipPermissions: true } as any,
      },
      (ev) => events.push(ev),
    )

    // Let the iterator emit session:started, then interrupt.
    await new Promise((r) => setTimeout(r, 10))
    proc.interrupt()
    // Let the terminal result drain through the mapper.
    await new Promise((r) => setTimeout(r, 20))

    expect(events.find((e) => e.kind === 'error')).toBeUndefined()
    const ended = events.find((e) => e.kind === 'session:ended')
    expect(ended).toBeDefined()
    if (ended && ended.kind === 'session:ended') {
      expect(ended.reason).toBe('killed')
    }

    vi.doUnmock('@anthropic-ai/claude-agent-sdk')
    vi.resetModules()
  })
})

describe('claude-code engine — forced chat input', () => {
  it("injects a forced chat message into Claude's active streaming input", async () => {
    vi.resetModules()
    let resolveInjected: ((message: unknown) => void) | undefined
    const injected = new Promise<unknown>((resolve) => {
      resolveInjected = resolve
    })

    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: vi.fn((args: { prompt: AsyncIterable<unknown> }) => ({
        async *[Symbol.asyncIterator]() {
          const input = args.prompt[Symbol.asyncIterator]()
          await input.next() // Initial Kōbō prompt.
          yield { type: 'system', subtype: 'init', session_id: 'streaming-session', model: 'm', slash_commands: [] }
          resolveInjected?.((await input.next()).value)
          yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } }
        },
        interrupt: vi.fn(),
      })),
    }))

    try {
      const { createClaudeCodeEngine } = await import('../server/services/agent/engines/claude-code/engine.js')
      const proc = await createClaudeCodeEngine().start(
        {
          workspaceId: 'w-streaming-input',
          workingDir: '/tmp',
          prompt: 'initial prompt',
          backendUrl: 'http://localhost:3000',
          koboHome: '/tmp/kobo',
          settings: { dangerouslySkipPermissions: true } as any,
        },
        () => {},
      )

      proc.sendMessage('arrête la vérification PTI')

      await expect(injected).resolves.toMatchObject({
        type: 'user',
        message: { role: 'user', content: 'arrête la vérification PTI' },
        parent_tool_use_id: null,
      })
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk')
      vi.resetModules()
    }
  })
})

describe('claude-code engine — free-form question response', () => {
  it('forwards a free-form response alongside structured answers to the SDK', async () => {
    vi.resetModules()
    let resolveToolResult: ((result: unknown) => void) | undefined
    const toolResult = new Promise<unknown>((resolve) => {
      resolveToolResult = resolve
    })

    vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({
      query: vi.fn(
        (args: {
          options?: {
            canUseTool?: (
              name: string,
              input: unknown,
              ctx: { toolUseID: string; signal: AbortSignal },
            ) => Promise<unknown>
          }
        }) => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'free-form-session', model: 'm', slash_commands: [] }
            const result = await args.options?.canUseTool?.(
              'AskUserQuestion',
              { questions: [{ question: 'Quel détail faut-il ajouter ?', header: 'Détail', options: [] }] },
              { toolUseID: 'question-1', signal: new AbortController().signal },
            )
            resolveToolResult?.(result)
            yield { type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } }
          },
          interrupt: vi.fn(),
        }),
      ),
    }))

    try {
      const { createClaudeCodeEngine } = await import('../server/services/agent/engines/claude-code/engine.js')
      const proc = await createClaudeCodeEngine().start(
        {
          workspaceId: 'w-free-form',
          workingDir: '/tmp',
          prompt: 'initial prompt',
          backendUrl: 'http://localhost:3000',
          koboHome: '/tmp/kobo',
          settings: { dangerouslySkipPermissions: true } as any,
          agentPermissionMode: 'interactive',
        },
        () => {},
      )

      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(
        proc.resolvePendingUserInput('question-1', {
          kind: 'question',
          answers: { 'Quel détail faut-il ajouter ?': 'Autre' },
          response: 'Reproduire le problème sur un iPhone réel.',
        }),
      ).toBe(true)

      await expect(toolResult).resolves.toMatchObject({
        behavior: 'allow',
        updatedInput: {
          answers: { 'Quel détail faut-il ajouter ?': 'Autre' },
          response: 'Reproduire le problème sur un iPhone réel.',
        },
      })
    } finally {
      vi.doUnmock('@anthropic-ai/claude-agent-sdk')
      vi.resetModules()
    }
  })
})
