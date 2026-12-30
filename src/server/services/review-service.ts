import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { type ReviewConfiguration, reviewConfigurationChanged, type StartReviewRequest } from '../../shared/review.js'
import { getDb } from '../db/index.js'
import { assertAgentStopped } from '../utils/agent-stop-result.js'
import * as gitOps from '../utils/git-ops.js'
import { assertWorkspaceLifecycleAvailable } from '../utils/workspace-lifecycle-guard.js'
import { listEngines } from './agent/engines/registry.js'
import * as agentManager from './agent/orchestrator.js'
import { bindReviewSession, getFinalReviewSourceSession } from './auto-loop-final-review-service.js'
import { canStartAutomatically } from './auto-loop-service.js'
import { preflightMistralConfiguration } from './mistral-options-service.js'
import {
  getParallelReview,
  getParallelReviewSourceConfiguration,
  registerParallelReview,
  setParallelReviewPhase,
} from './parallel-review-service.js'
import { beginReviewLaunch, finishReviewLaunch } from './review-launch-runtime.js'
import { getReviewReturn, registerReviewReturn, restoreReviewConfiguration } from './review-return-service.js'
import { getActiveReviewTemplate, renderReviewTemplate } from './review-template-service.js'
import * as wsService from './websocket-service.js'
import * as workspaceService from './workspace-service.js'

const execFileAsync = promisify(execFile)

export class ReviewRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message)
  }
}

export class ReviewAdmissionDeferred extends Error {
  constructor() {
    super('Automatic review is waiting for agent capacity')
  }
}

export function parseReviewRequest(input: unknown): StartReviewRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new ReviewRequestError('Request body must be a JSON object', 400)
  const body = input as Record<string, unknown>
  for (const key of ['engine', 'model', 'reasoningEffort', 'agentPermissionMode', 'additionalInstructions']) {
    if (
      body[key] !== undefined &&
      (typeof body[key] !== 'string' || (key !== 'additionalInstructions' && !(body[key] as string).trim()))
    )
      throw new ReviewRequestError(
        `${key} must be a string${key === 'additionalInstructions' ? '' : ' and cannot be empty'}`,
        400,
      )
  }
  for (const key of ['newSession', 'returnToSession']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean')
      throw new ReviewRequestError(`${key} must be a boolean`, 400)
  }
  return body as StartReviewRequest
}

function resolveConfiguration(
  workspace: ReviewConfiguration,
  body: StartReviewRequest,
  allowCustomModel = false,
): ReviewConfiguration {
  const engineId = body.engine ?? workspace.engine
  const engine = listEngines().find((e) => e.id === engineId)
  if (!engine) throw new ReviewRequestError(`Unknown engine '${engineId}'`, 400)
  if (!engine.capabilities.supportsReadOnly && engineId !== 'mistral-vibe')
    throw new ReviewRequestError(`Engine '${engineId}' does not support read-only reviews`, 400)
  const changedEngine = engineId !== workspace.engine
  const config: ReviewConfiguration = {
    engine: engineId,
    model: body.model ?? (changedEngine ? 'auto' : workspace.model),
    reasoningEffort: body.reasoningEffort ?? (changedEngine ? 'auto' : workspace.reasoningEffort),
    // Native reviews have independent permissions; other returning reviewers use Plan.
    agentPermissionMode:
      engineId === 'mistral-vibe'
        ? (body.agentPermissionMode ?? 'interactive')
        : body.returnToSession
          ? 'plan'
          : (body.agentPermissionMode ?? workspace.agentPermissionMode),
  }
  // Preserve an existing custom model when unchanged; reject incompatible selections.
  if (
    engineId !== 'mistral-vibe' &&
    !allowCustomModel &&
    (changedEngine || config.model !== workspace.model) &&
    !engine.capabilities.models.some((m) => m.id === config.model)
  )
    throw new ReviewRequestError(`Model '${config.model}' is not supported by '${engineId}'`, 400)
  if (
    engineId !== 'mistral-vibe' &&
    (changedEngine || config.reasoningEffort !== workspace.reasoningEffort) &&
    !engine.capabilities.effortLevels?.some((e) => e.id === config.reasoningEffort)
  )
    throw new ReviewRequestError(`Reasoning effort '${config.reasoningEffort}' is not supported by '${engineId}'`, 400)
  if (!engine.capabilities.permissionModes.includes(config.agentPermissionMode))
    throw new ReviewRequestError(
      `Permission mode '${config.agentPermissionMode}' is not supported by '${engineId}'`,
      400,
    )
  return config
}

function configure(id: string, config: ReviewConfiguration): void {
  workspaceService.updateWorkspaceEngineConfiguration(
    id,
    config.engine,
    config.model,
    config.reasoningEffort,
    config.agentPermissionMode,
  )
  wsService.emitEphemeral(id, 'workspace:configuration', config)
}

export async function startWorkspaceReview(
  id: string,
  input: unknown,
  internal?: { autoLoopFinalReview: true; shouldLaunch?: () => boolean },
) {
  const launch = beginReviewLaunch(id)
  if (!launch) throw new ReviewRequestError('A review is already being started for this workspace', 409)
  try {
    const workspace = workspaceService.getWorkspace(id)
    if (!workspace) throw new ReviewRequestError(`Workspace '${id}' not found`, 404)
    const body = parseReviewRequest(input)
    const configuration = resolveConfiguration(workspace, body, internal?.autoLoopFinalReview)
    const nativeReview = configuration.engine === 'mistral-vibe'
    if (nativeReview && internal?.autoLoopFinalReview) configuration.agentPermissionMode = 'interactive'
    // Native model discovery can outlive the session that requested the review.
    const sourceSessionId = internal?.autoLoopFinalReview ? getFinalReviewSourceSession(id) : null
    let originalSession = internal?.autoLoopFinalReview
      ? workspaceService.listSessions(id).find((session) => session.id === sourceSessionId)
      : workspaceService.getActiveSession(id)
    const initialSessionId = originalSession?.id
    try {
      await preflightMistralConfiguration(configuration.engine, { workspaceId: id }, configuration)
    } catch (error) {
      throw new ReviewRequestError(error instanceof Error ? error.message : 'Invalid native review configuration', 400)
    }
    assertWorkspaceLifecycleAvailable(id)
    if (workspace.archivedAt || workspace.worktreePurgedAt)
      throw new ReviewRequestError('Restore the workspace before starting a review', 409)
    if (getReviewReturn(id))
      throw new ReviewRequestError('A review with an automatic return is already in progress', 409)
    const changed = reviewConfigurationChanged(workspace, configuration)
    const differsFromSession =
      !!originalSession &&
      ((!!originalSession.engine && originalSession.engine !== configuration.engine) ||
        (configuration.model !== 'auto' && !!originalSession.model && originalSession.model !== configuration.model))
    let newSession =
      nativeReview ||
      (!internal?.autoLoopFinalReview && agentManager.getAgentStatus(id) === 'running') ||
      body.newSession === true ||
      changed ||
      differsFromSession ||
      body.returnToSession === true
    if (
      body.returnToSession &&
      (!originalSession || (!originalSession.engineSessionId && !agentManager.getAgentStatus(id)))
    )
      throw new ReviewRequestError(
        'The current session cannot be resumed; start it before requesting an automatic return',
        400,
      )

    const worktreePath = workspace.worktreePath
    try {
      await gitOps.fetchSourceBranchOrThrowAsync(worktreePath, workspace.sourceBranch)
    } catch (err) {
      console.warn(`[start-review] git fetch failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    let baseCommit: string
    try {
      const revParse = (ref: string) =>
        execFileAsync('git', ['rev-parse', ref], {
          cwd: worktreePath,
          timeout: 15_000,
          env: gitOps.buildNonInteractiveGitEnv(),
        })
      // Like the other Git reads: the local branch when origin does not have it.
      const { stdout } = await revParse(`origin/${workspace.sourceBranch}`).catch(() =>
        revParse(`refs/heads/${workspace.sourceBranch}`),
      )
      baseCommit = stdout.trim()
    } catch (err) {
      throw new Error(
        `Cannot resolve base commit for branch ${workspace.sourceBranch}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const [commits, committedStats, workingTreeStats] = await Promise.all([
      // Strict: a failed read must not hand the reviewer an empty change summary.
      gitOps.getCommitsBetweenStrictAsync(worktreePath, workspace.sourceBranch, workspace.workingBranch),
      gitOps.getDiffStatsBetweenStrictAsync(worktreePath, workspace.sourceBranch, workspace.workingBranch),
      gitOps.getWorkingTreeDiffStatsAsync(worktreePath),
    ])
    const diffStats = workingTreeStats.trim()
      ? `${committedStats}\n\n— Working tree (uncommitted) —\n${workingTreeStats}`
      : committedStats
    let rendered = renderReviewTemplate(getActiveReviewTemplate(), {
      workspace,
      commits,
      diffStats,
      baseCommit,
      additionalInstructions: (body.additionalInstructions ?? '').trim(),
    })
    assertWorkspaceLifecycleAvailable(id)
    if (launch.cancelled) throw new ReviewRequestError('Review launch was cancelled', 409)
    const current = workspaceService.getWorkspace(id)
    if (!current || current.archivedAt || current.worktreePurgedAt)
      throw new ReviewRequestError('The workspace is no longer available for a review', 409)
    if (reviewConfigurationChanged(current, workspace))
      throw new ReviewRequestError('The workspace configuration changed; reopen the review dialog', 409)
    const primaryStatus = agentManager.getAgentStatus(id)
    if (primaryStatus === 'stopping') throw new ReviewRequestError('The primary agent is still stopping', 409)
    const parallel = !internal?.autoLoopFinalReview && primaryStatus === 'running'
    if (!internal?.autoLoopFinalReview && (parallel || body.returnToSession))
      originalSession = workspaceService.getActiveSession(id)
    if (
      (body.returnToSession ?? parallel) &&
      (internal?.autoLoopFinalReview ? getFinalReviewSourceSession(id) : originalSession?.id) !== initialSessionId
    )
      throw new ReviewRequestError('The current session changed; reopen the review dialog', 409)
    // A resumed primary can still be using the original engine of an earlier parallel review.
    const differentEngine = !!originalSession?.engine && originalSession.engine !== workspace.engine
    const capturedSource =
      parallel && differentEngine
        ? getParallelReviewSourceConfiguration(id, originalSession?.id, workspace.engine)
        : null
    const compatible = !differentEngine || capturedSource?.engine === originalSession?.engine
    if (body.returnToSession && !compatible)
      throw new ReviewRequestError('The current session cannot be resumed with the workspace engine', 400)
    const returnToSession = body.returnToSession ?? (parallel && compatible)
    if (internal?.autoLoopFinalReview && (!current.autoLoop || internal.shouldLaunch?.() === false))
      throw new ReviewRequestError('Final review was cancelled before launch', 409)
    if (!parallel && current.status === 'compacting') throw new ReviewRequestError('The workspace is compacting', 409)
    const pendingParallel = getParallelReview(id)
    if (pendingParallel && !['completed', 'interrupted'].includes(pendingParallel.phase)) {
      if (internal?.autoLoopFinalReview) throw new ReviewAdmissionDeferred()
      throw new ReviewRequestError('A parallel review or its return is already in progress', 409)
    }
    // The return fires only when the review session ends by itself: a reviewer
    // that starts fixing, or waits on a question, never hands back.
    if (nativeReview)
      rendered +=
        '\n\nThis is a report-only review under native Vibe permissions, without guaranteed filesystem read-only enforcement. These rules override any template or skill suggesting fixes: do not modify, create or delete files, commit, push, or mutate tasks, workspace state or memory. Report findings and recommended fixes only. Respect native approval requests; never bypass or auto-approve them. If approval is required, wait for the user. Finish with a standalone report including severity, file/line references and remaining uncertainty.'
    else if (returnToSession)
      rendered +=
        '\n\nThis is a read-only review session; these rules override any template instruction or skill that suggests fixing issues. Do not modify, create or delete files, and do not commit or push: the original agent session applies the fixes. Running read-only checks such as tests or linters is fine. Do not ask the user questions or wait for input: note any decision that needs the user in your summary instead.' +
        '\n\nFinish with a standalone summary of your review findings, including severity, file/line references, recommended fixes and any remaining uncertainty. This final message will be handed back to the original agent session. Do not rely on earlier messages to explain your findings.'

    let emitSessionId: string
    if (parallel) {
      if (!nativeReview) configuration.agentPermissionMode = 'plan'
      newSession = true
      if (!originalSession) throw new ReviewRequestError('The primary session is unavailable', 409)
      rendered +=
        '\n\nThis report-only review reads the live worktree concurrently with the primary agent. Files may change while you review them; explicitly mention this uncertainty in your final report. Do not modify, create or delete files, commit, push, or mutate tasks, workspace state or memory. Finish with a standalone findings report.'
      const reviewer = workspaceService.createIdleSession(id)
      registerParallelReview(id, {
        reviewSessionId: reviewer.id,
        originalSessionId: originalSession.id,
        returnToSession,
        original:
          compatible && capturedSource
            ? capturedSource
            : {
                engine: originalSession.engine ?? workspace.engine,
                model:
                  workspace.engine === 'mistral-vibe' && workspace.model === 'auto'
                    ? 'auto'
                    : (originalSession.model ?? workspace.model),
                reasoningEffort: workspace.reasoningEffort,
                agentPermissionMode: workspace.agentPermissionMode,
              },
      })
      try {
        emitSessionId = agentManager.startAgent(
          id,
          worktreePath,
          rendered,
          configuration.model,
          false,
          configuration.agentPermissionMode,
          reviewer.id,
          configuration.reasoningEffort,
          undefined,
          { parallelReview: { engine: configuration.engine }, mcpEnv: { KOBO_REVIEW_ONLY: '1' } },
        ).agentSessionId
      } catch (error) {
        setParallelReviewPhase(id, 'interrupted', error instanceof Error ? error.message : String(error))
        throw error
      }
    } else if (newSession) {
      assertAgentStopped(await agentManager.stopAgentAndWait(id, undefined, 'replacement'))
      assertWorkspaceLifecycleAvailable(id)
      if (launch.cancelled) throw new ReviewRequestError('Review launch was cancelled', 409)
      if (
        internal?.autoLoopFinalReview &&
        (!workspaceService.getWorkspace(id)?.autoLoop || internal.shouldLaunch?.() === false)
      )
        throw new ReviewRequestError('Final review was cancelled before launch', 409)
      if (agentManager.getAgentStatus(id))
        throw new ReviewRequestError('Another agent has started in this workspace', 409)
      if (internal?.autoLoopFinalReview && !canStartAutomatically(id)) throw new ReviewAdmissionDeferred()
      let pendingSessionId: string | undefined
      let reviewLaunch: { mcpEnv: Record<string, string>; promptSuffix: string } | null = null
      try {
        if (returnToSession && originalSession) {
          pendingSessionId = workspaceService.createIdleSession(id).id
          registerReviewReturn({
            workspaceId: id,
            reviewSessionId: pendingSessionId,
            originalSessionId: originalSession.id,
            original: {
              engine: workspace.engine,
              model: workspace.model,
              ...((workspace.engine !== 'mistral-vibe' || workspace.model !== 'auto') && originalSession.model
                ? { sessionModel: originalSession.model }
                : {}),
              // Restore iteration intent separately; native review returns retain saved session thinking.
              reasoningEffort: workspace.reasoningEffort,
              agentPermissionMode: workspace.agentPermissionMode,
            },
            review: configuration,
            reviewPrompt: rendered,
          })
        }
        if (internal?.autoLoopFinalReview && pendingSessionId && originalSession) {
          reviewLaunch = bindReviewSession(id, pendingSessionId, originalSession.id)
          rendered += reviewLaunch.promptSuffix
          getDb()
            .prepare('UPDATE pending_review_returns SET review_prompt = ? WHERE workspace_id = ?')
            .run(rendered, id)
        }
        if (changed) configure(id, configuration)
        const startArgs: Parameters<typeof agentManager.startAgent> = [
          id,
          worktreePath,
          rendered,
          configuration.model,
          false,
          configuration.agentPermissionMode,
          pendingSessionId,
          configuration.reasoningEffort,
        ]
        if (nativeReview || reviewLaunch) {
          startArgs[8] = undefined
          startArgs[9] = { mcpEnv: { ...reviewLaunch?.mcpEnv, ...(nativeReview ? { KOBO_REVIEW_ONLY: '1' } : {}) } }
        }
        const agent = agentManager.startAgent(...startArgs)
        workspaceService.updateWorkspaceStatus(id, 'executing')
        emitSessionId = agent.agentSessionId
      } catch (err) {
        const restored = pendingSessionId ? restoreReviewConfiguration(id, pendingSessionId) : null
        if (changed && !restored) configure(id, workspace)
        throw new Error(`Failed to start review session: ${err instanceof Error ? err.message : String(err)}`)
      }
    } else {
      try {
        const delivery = await agentManager.sendMessageForFallback(id, rendered)
        if (delivery.status === 'sent') emitSessionId = delivery.sessionId
        else {
          const agent = agentManager.startAgent(
            id,
            worktreePath,
            rendered,
            workspace.model,
            true,
            workspace.agentPermissionMode,
            undefined,
            workspace.reasoningEffort,
          )
          workspaceService.updateWorkspaceStatus(id, 'executing')
          emitSessionId = agent.agentSessionId
        }
      } catch (err) {
        throw new Error(`Failed to dispatch review prompt: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    wsService.emit(id, 'user:message', { content: rendered, sender: 'user' }, emitSessionId)
    return { ok: true, messageSent: true, newSession, parallel, sessionId: emitSessionId }
  } finally {
    finishReviewLaunch(id)
  }
}
