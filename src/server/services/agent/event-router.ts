import { updateSessionContextUsage } from '../session-context-usage-service.js'
import { emit, emitEphemeral } from '../websocket-service.js'
import { recordWorkflowUpdate } from '../workflow-run-service.js'
import type { AgentEvent } from './engines/types.js'

export function routeEvent(workspaceId: string, agentSessionId: string, event: AgentEvent): void {
  if (event.kind === 'session:context-usage') {
    try {
      const snapshot = updateSessionContextUsage(workspaceId, agentSessionId, event.usedTokens, event.maxTokens)
      if (snapshot) emitEphemeral(workspaceId, 'session:context-usage', snapshot, agentSessionId)
    } catch (error) {
      console.error('[event-router] Failed to publish session context usage', error)
    }
    return
  }
  // The compaction "in progress" signal is a transient live indicator — deliver
  // it once and never persist/replay it. The persistent trace is `session:compacted`.
  if (event.kind === 'session:compacting') {
    emitEphemeral(workspaceId, 'agent:event', event, agentSessionId)
    return
  }
  // Workflow progress is a replaced snapshot, broadcast ephemerally by its service.
  if (event.kind === 'workflow:update') {
    try {
      const { kind: _kind, sessionRole: _role, ...update } = event
      recordWorkflowUpdate(workspaceId, agentSessionId, update)
    } catch (error) {
      console.error('[event-router] Failed to record workflow run', error)
    }
    return
  }
  if (event.kind === 'mcp:status' && event.status !== 'error') {
    emitEphemeral(workspaceId, 'agent:event', event, agentSessionId)
    return
  }
  emit(workspaceId, 'agent:event', event, agentSessionId)
}
