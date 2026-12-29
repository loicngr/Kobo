import { MAX_AUTO_LOOP_MESSAGE_LENGTH } from '../../shared/auto-loop-types.js'
import { getDb } from '../db/index.js'
import { assertWorkspaceLifecycleAvailable } from '../utils/workspace-lifecycle-guard.js'
import {
  assertImmediateMessageSupported,
  canReceiveQueuedMessage,
  isParallelReviewSession,
  isShuttingDown,
  onPendingInputsChanged,
} from './agent/orchestrator.js'
import * as autoLoop from './auto-loop-service.js'
import {
  finishMessageRequest,
  isMessageRequestPending,
  type MessageRequestResult,
  markMessageDispatching,
} from './mcp-message-request-service.js'
import * as quotaBackoffService from './quota-backoff-service.js'
import { getReviewReturn } from './review-return-service.js'
import { isUpdateMaintenanceActive } from './update-maintenance-service.js'
import { broadcastAll, broadcastPersistedEvent, persistWorkspaceEvent } from './websocket-service.js'
import { updateRecipient } from './workspace-group-message-receipts.js'
import {
  claimQueuedMessage,
  countQueuedAttempt,
  countQueuedMessages,
  deleteQueuedMessage,
  insertQueuedMessage,
  nextQueuedMessage,
  type QueuedMessage,
  settleQueuedMessage,
  setWaitingMessagesListener,
  UNCERTAIN_DELIVERY,
  workspacesWithQueuedMessages,
} from './workspace-message-queue-store.js'
import { deliverWorkspaceMessage, type WorkspaceMessage } from './workspace-message-service.js'
import { getWorkspace } from './workspace-service.js'

const TICK_MS = 15_000
const QUEUE_LIMIT = 50
/** Refusals before dispatch are often temporary, but a message must not block those behind it forever. */
const MAX_ATTEMPTS = 5

export const QUEUED_NOTICE =
  'This workspace cannot receive the message yet, usually because it waits for its user to answer. The message is saved and will be delivered as soon as possible: do not send it again.'

/** The agent resumes by itself, or after a human decision: a message must not start it before. */
const WAITING_STATUSES = ['awaiting-user', 'compacting', 'quota']

const draining = new Map<string, Promise<void>>()
let timer: NodeJS.Timeout | undefined
let unsubscribe: (() => void) | undefined
let stopping = false
let ticking = false
const isClosing = () => stopping || isShuttingDown()

/**
 * Saves a message its workspace cannot receive because a question or permission request is pending.
 * False means the caller delivers it normally, which also reports every other refusal.
 */
export function queueWhileAwaitingUser(
  workspaceId: string,
  message: WorkspaceMessage & { clientMessageId: string },
  group?: QueuedMessage['group'],
): boolean {
  const workspace = getWorkspace(workspaceId)
  if (!workspace || workspace.archivedAt || workspace.worktreePurgedAt) return false
  const waiting = workspace.status === 'awaiting-user'
  if (workspace.status === 'compacting') return false
  // Later messages stay behind those already waiting.
  if (!waiting && !countQueuedMessages(workspaceId, true)) return false
  if (isShuttingDown()) return false
  if (message.sessionId && isParallelReviewSession(workspaceId, message.sessionId)) return false
  if (
    message.sessionId &&
    !getDb().prepare('SELECT 1 FROM agent_sessions WHERE id=? AND workspace_id=?').get(message.sessionId, workspaceId)
  )
    throw new Error(`Session '${message.sessionId}' not found in this workspace`)
  if (message.attachments?.length) {
    if (!waiting) return false
    throw new Error(
      'This workspace waits for its user, and a message with attachments cannot wait with it. Send the text alone, or try again once the user has answered',
    )
  }
  if (!message.content.trim()) return false
  if (countQueuedMessages(workspaceId) >= QUEUE_LIMIT)
    throw new Error(`${QUEUE_LIMIT} messages already wait for this workspace; send it again once its user has answered`)
  insertQueuedMessage({
    id: message.clientMessageId,
    workspaceId,
    content: message.content,
    ...(message.sessionId ? { sessionId: message.sessionId } : {}),
    ...(message.source ? { source: message.source } : {}),
    ...(group ? { group } : {}),
  })
  if (!waiting) queueMicrotask(() => void drainMessageQueue(workspaceId))
  return true
}

/** Delivers the oldest message. False when nothing can be delivered for now. */
async function deliverNext(workspaceId: string): Promise<boolean> {
  const workspace = getWorkspace(workspaceId)
  if (!workspace || workspace.archivedAt || isClosing() || isUpdateMaintenanceActive()) return false
  const message = nextQueuedMessage(workspaceId)
  if (!message) return false
  if (WAITING_STATUSES.includes(workspace.status) || !canReceiveQueuedMessage(workspaceId)) return false
  if (workspace.ticketBlock || autoLoop.isInitialLaunchQueued(workspaceId)) return false
  if (quotaBackoffService.getPending(workspaceId) || getReviewReturn(workspaceId)) return false
  // A group message keeps the mode fixed when it was submitted.
  const modeChanged = () =>
    !!message.group && (message.group.delivery === 'next_iteration') !== !!getWorkspace(workspaceId)?.autoLoop
  if (modeChanged()) {
    settleQueuedMessage(message.id, 'rejected', 'Auto-loop mode changed since submission; review the workspace first')
    return true
  }
  // An instruction for the next iteration cannot select a conversation.
  const nextIteration = workspace.autoLoop && !message.sessionId
  try {
    assertWorkspaceLifecycleAvailable(workspaceId)
    if (!nextIteration) assertImmediateMessageSupported(workspaceId)
  } catch {
    return false
  }
  const dated = `[Kōbō: sent at ${message.createdAt}, kept until this workspace could receive it]\n\n${message.content}`

  const db = getDb()
  let postponed = false
  let dispatched = false
  let delivered = false
  try {
    await deliverWorkspaceMessage(
      workspaceId,
      {
        // The date gives way when it would make the text too long.
        content: dated.length <= MAX_AUTO_LOOP_MESSAGE_LENGTH ? dated : message.content,
        sessionId: message.sessionId,
        source: message.source,
        delivery: nextIteration ? 'next_iteration' : 'immediate',
        clientMessageId: message.id,
      },
      {
        beforeDispatch() {
          // Resuming a closed engine may cross this boundary again for the same message.
          if (dispatched) return
          // Things may have changed while the delivery was prepared.
          postponed = isClosing() || !canReceiveQueuedMessage(workspaceId) || modeChanged()
          if (postponed) throw new Error('The workspace cannot receive the message for now')
          db.transaction(() => {
            postponed = !claimQueuedMessage(message.id)
            if (postponed) throw new Error('The message is no longer queued')
            if (isMessageRequestPending(db, message.id)) markMessageDispatching(db, message.id)
          })()
          dispatched = true
        },
        persist(payload, sessionId) {
          const event = db.transaction(() => {
            const persisted = persistWorkspaceEvent(workspaceId, 'user:message', payload, sessionId)
            deleteQueuedMessage(message.id)
            if (message.group) updateRecipient(message.group.id, workspaceId, nextIteration ? 'queued' : 'sent')
            if (isMessageRequestPending(db, message.id))
              finishMessageRequest(db, message.id, 'accepted', {
                accepted: true,
                requestId: message.id,
                eventId: persisted.id,
                sessionId,
              } satisfies MessageRequestResult)
            return persisted
          })()
          delivered = true
          broadcastPersistedEvent(event)
        },
      },
    )
    // Accepted without a receipt: never leave it to be sent again.
    if (!delivered) settleQueuedMessage(message.id, 'unknown', UNCERTAIN_DELIVERY)
  } catch (error) {
    // A failed notification cannot undo a committed delivery.
    if (delivered) return true
    if (dispatched) {
      settleQueuedMessage(message.id, 'unknown', UNCERTAIN_DELIVERY)
      return true
    }
    if (postponed || countQueuedAttempt(message.id) < MAX_ATTEMPTS) return false
    settleQueuedMessage(message.id, 'rejected', error instanceof Error ? error.message : String(error))
  }
  return true
}

/** One delivery at a time per workspace, oldest first. */
export function drainMessageQueue(workspaceId: string): Promise<void> {
  const running = draining.get(workspaceId)
  if (running) return running
  const task = (async () => {
    while (await deliverNext(workspaceId));
  })()
    .catch((error) => console.error('[message-queue] Delivery failed:', error))
    .finally(() => draining.delete(workspaceId))
  draining.set(workspaceId, task)
  return task
}

/** Three workspaces at a time, like group messages. */
async function tick(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    const waiting = workspacesWithQueuedMessages()
    const lane = async () => {
      for (let id = waiting.shift(); id && !isClosing(); id = waiting.shift()) await drainMessageQueue(id)
    }
    await Promise.all([lane(), lane(), lane()])
  } catch (error) {
    console.error('[message-queue] Tick failed:', error)
  } finally {
    ticking = false
  }
}

export function startMessageQueue(): void {
  stopping = false
  setWaitingMessagesListener((workspaceId, summary) =>
    broadcastAll('workspace:waiting-messages', { workspaceId, ...summary }),
  )
  // The status changes right after the answer: let it settle first.
  unsubscribe ??= onPendingInputsChanged((workspaceId) => setImmediate(() => void drainMessageQueue(workspaceId)))
  timer ??= setInterval(() => void tick(), TICK_MS)
  timer.unref()
  void tick()
}

export async function stopMessageQueue(): Promise<void> {
  stopping = true
  unsubscribe?.()
  unsubscribe = undefined
  clearInterval(timer)
  timer = undefined
  await Promise.all(draining.values())
  setWaitingMessagesListener(undefined)
}
