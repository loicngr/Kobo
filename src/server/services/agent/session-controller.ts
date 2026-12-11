import type { AgentEngine, AgentEvent, EngineProcess, StartOptions } from './engines/types.js'

/** Why a controller was asked to stop; read by the session-ended hook. */
export type StopCause =
  | 'user'
  | 'delete'
  | 'purge'
  | 'replacement'
  | 'setup'
  | 'archive'
  | 'shutdown'
  | 'handoff'
  | 'review-recovery'

export class SessionController {
  /**
   * Set by the orchestrator when it stops this controller on purpose. A
   * delete or purge is about to remove the worktree, and a hook spawned in it
   * would run in a directory being deleted — the hook path checks this.
   */
  stopCause?: StopCause
  private _engineProcess?: EngineProcess
  private _startPromise?: Promise<void>
  private _stopPromise?: Promise<void>
  private _status: 'running' | 'stopping' = 'running'
  /**
   * Set by `stop()`. Distinct from `_status` so the check in `startEngine` is
   * not narrowed away by the compiler: `stop()` can flip it while that method
   * is awaiting the engine.
   */
  private _stopRequested = false
  private launchLlm?: { model: string; reasoningEffort: string }
  get runningLlm() {
    if (this._status !== 'running' || this._sessionEnded || this._isClosed || !this.launchLlm) return null
    return { sessionId: this.agentSessionId, engine: this.engineId, ...this.launchLlm }
  }

  private _sessionEnded = false
  private _isClosed = false
  private resolveClosed!: () => void
  readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve
  })

  get isClosed(): boolean {
    return this._isClosed
  }

  private confirmClosed(): void {
    this._isClosed = true
    this.resolveClosed()
  }

  /**
   * Wall-clock creation time. The watchdog needs it: `engineProcess` stays
   * undefined until `engine.start` resolves, and without a grace window any
   * engine whose start becomes blocking would see every fresh session
   * declared dead on the first sweep.
   */
  readonly startedAt: number = Date.now()

  /**
   * Wall-clock time of the last event this controller relayed. Serialized to
   * the client so a stalled agent is visible as "last event 22 min ago"
   * instead of an indefinite "the agent is busy".
   */
  private _lastEventAt: number = Date.now()

  get lastEventAt(): number {
    return this._lastEventAt
  }

  get engineId(): string {
    return this.engine.id
  }

  get engineProcess(): EngineProcess | undefined {
    return this._engineProcess
  }

  constructor(
    public readonly workspaceId: string,
    public readonly agentSessionId: string,
    private readonly engine: AgentEngine,
    private readonly onEvent: (ev: AgentEvent) => void,
  ) {}

  /**
   * A launch abandoned before `start()` has no runtime whose closure could be
   * awaited. Confirm it so terminal handling waiting on `closed` can finish.
   */
  abandonUnstarted(): void {
    if (this._startPromise || this._isClosed) return
    this._stopRequested = true
    this.confirmClosed()
  }

  async start(options: StartOptions): Promise<void> {
    if (this._startPromise) throw new Error('SessionController already started')
    this.launchLlm = { model: options.model ?? 'auto', reasoningEffort: options.effort ?? 'auto' }
    this._startPromise = this.startEngine(options)
    await this._startPromise
  }

  private async startEngine(options: StartOptions): Promise<void> {
    // Already stopped before we got here. The orchestrator chains `start`
    // behind a zombie eviction that can take up to STOP_AGENT_TIMEOUT_MS, and a
    // stop landing in that window resolves immediately and reports "stopped" —
    // so the caller (delete, purge-worktree) is already removing the worktree.
    // Spawning into it and stopping afterwards, as the check below does, is too
    // late; the process must never exist.
    //
    // Still report an end: the orchestrator already created the session row,
    // and only session:ended closes it. Without this the row stayed `running`
    // until the next boot — blocking deleteSession and tagging the next
    // messages onto a ghost session.
    if (this._stopRequested) {
      this.confirmClosed()
      this.handle({ kind: 'session:ended', reason: 'killed', exitCode: null })
      return
    }

    let process: EngineProcess
    try {
      process = await this.engine.start(options, (ev) => this.handle(ev))
    } catch (error) {
      this.confirmClosed()
      throw error
    }
    this._engineProcess = process
    if (process.closed) {
      // A failed closure is never evidence that the runtime is gone.
      void process.closed.then(() => this.confirmClosed()).catch(() => {})
    } else if (this._sessionEnded) {
      this.confirmClosed()
    }
    if (this._status === 'stopping') {
      await process.stop()
      if (process.closed) await process.closed
      this.confirmClosed()
      this._engineProcess = undefined
      return
    }
    this._status = 'running'
  }

  async sendMessage(content: string, beforeDispatch?: () => void): Promise<void> {
    if (!this._startPromise) throw new Error('SessionController not started')
    await this._startPromise
    if (this._status === 'stopping') throw new Error('SessionController is stopping')
    if (!this._engineProcess) throw new Error('SessionController not started')
    this.assertImmediateMessageSupported()
    // Startup may have yielded while the workspace's delivery mode changed.
    // Validate immediately before handing the message to the engine.
    beforeDispatch?.()
    await this._engineProcess.sendMessage(content)
  }

  assertImmediateMessageSupported(): void {
    if (!this.engine.capabilities.supportsLiveSteering && !this.isClosed)
      throw new Error(
        `${this.engine.displayName} live message delivery is unsupported; wait for native closure and resume the conversation`,
      )
  }

  interrupt(): void {
    if (!this._engineProcess) throw new Error('SessionController not started')
    this._engineProcess.interrupt()
  }

  /**
   * Stop running sub-agents without interrupting the main turn. Returns the
   * number of sub-agents a stop was requested for, or `undefined` when the
   * engine cannot stop a single sub-agent.
   */
  stopSubagents(ids?: string[]): number | undefined {
    if (!this._engineProcess) throw new Error('SessionController not started')
    if (typeof this._engineProcess.stopSubagents !== 'function') return undefined
    return this._engineProcess.stopSubagents(ids)
  }

  /** Stop one SDK background task; false when the engine cannot. */
  async stopTask(taskId: string): Promise<boolean> {
    if (!this._engineProcess?.stopTask) return false
    await this._engineProcess.stopTask(taskId)
    return true
  }

  stop(): Promise<void> {
    if (!this._stopPromise) {
      this._stopPromise = this.stopEngine().catch((err) => {
        this._stopPromise = undefined
        throw err
      })
    }
    return this._stopPromise
  }

  private async stopEngine(): Promise<void> {
    this._stopRequested = true
    this._status = 'stopping'
    // `startEngine` may still be in flight: `_engineProcess` stays undefined
    // until `engine.start` resolves, so without this wait `stop()` would
    // resolve instantly while the engine keeps spinning up in the
    // background — the caller (e.g. worktree removal) would then race ahead
    // of a process that hasn't even started yet. `startEngine` itself
    // already stops the process it just got if it sees `_status ===
    // 'stopping'`, so waiting here is enough; a failed start must not fail
    // the stop, hence the swallowed rejection.
    if (this._startPromise) await this._startPromise.catch(() => {})
    if (this._engineProcess) {
      await this._engineProcess.stop()
      if (this._engineProcess.closed) await this._engineProcess.closed
    }
    this.confirmClosed()
  }

  get status(): 'running' | 'stopping' {
    return this._status
  }

  get pid(): number | undefined {
    return this._engineProcess?.pid
  }

  get engineSessionId(): string | undefined {
    return this._engineProcess?.engineSessionId
  }

  private handle(ev: AgentEvent): void {
    this._lastEventAt = Date.now()
    if (ev.kind === 'session:started' && ev.model && this.launchLlm) this.launchLlm.model = ev.model
    if (ev.kind === 'session:ended') {
      this._sessionEnded = true
      if (this._engineProcess && !this._engineProcess.closed) this.confirmClosed()
    }
    this.onEvent(ev)
  }
}
