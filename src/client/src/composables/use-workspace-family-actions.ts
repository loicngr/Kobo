import { useQuasar } from 'quasar'
import WorkspaceFamilyActionDialog from 'src/components/WorkspaceFamilyActionDialog.vue'
import { useWebSocketStore } from 'src/stores/websocket'
import { useWorkspaceStore, type Workspace } from 'src/stores/workspace'
import { apiFetch } from 'src/utils/api'
import { DEFAULT_TOAST_TIMEOUT_MS, ERROR_NOTIFICATION_DEFAULTS } from 'src/utils/notification-timeout'
import { getCurrentScope, onScopeDispose } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import type { WorkspaceFamilyAction, WorkspaceFamilyMember } from '../../../shared/workspace-family'

export interface WorkspaceFamilyChoice {
  includeDescendants: boolean
  deleteLocalBranch: boolean
  deleteRemoteBranch: boolean
}

function sameMember(previous: Workspace | WorkspaceFamilyMember, current?: WorkspaceFamilyMember) {
  return (
    current &&
    previous.name === current.name &&
    previous.workingBranch === current.workingBranch &&
    previous.sourceBranch === current.sourceBranch &&
    (previous.archivedAt ?? null) === current.archivedAt &&
    (previous.sprintId ?? null) === current.sprintId &&
    (previous.parentWorkspaceId ?? null) === current.parentWorkspaceId
  )
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function useWorkspaceFamilyActions() {
  const $q = useQuasar()
  const { t } = useI18n()
  const store = useWorkspaceStore()
  const websocket = useWebSocketStore()
  const router = useRouter()
  let pending = false
  let disposed = false
  let closeDialog: (() => void) | undefined
  function reportError(message: string) {
    $q.notify({ type: 'negative', message, position: 'top', ...ERROR_NOTIFICATION_DEFAULTS })
  }
  if (getCurrentScope())
    onScopeDispose(() => {
      disposed = true
      closeDialog?.()
    })

  async function handleFamilyAction(
    action: WorkspaceFamilyAction,
    selected: readonly Workspace[],
    options: {
      deleteLocalBranch?: boolean
      archivedOnly?: boolean
      onProgress?: (index: number, total: number, name: string) => void
    } = {},
  ) {
    const completedIds: string[] = []
    if (pending || disposed) return { handled: true, completedIds }
    if (!selected.length) return { handled: false, completedIds }
    pending = true
    try {
      const selection = selected.map((ws) => ({ ...ws }))
      const selectedIds = new Set(selection.map((ws) => ws.id))
      const preview = async () =>
        (
          await apiFetch<{ members: WorkspaceFamilyMember[] }>('/api/workspaces/family-preview', {
            method: 'POST',
            body: { workspaceIds: [...selectedIds] },
          })
        ).members
      const members = await preview()
      if (disposed) return { handled: true, completedIds }
      const original = new Map(members.map((member) => [member.id, member]))
      if (selection.some((ws) => !sameMember(ws, original.get(ws.id)) || (options.archivedOnly && !ws.archivedAt)))
        throw new Error(t('bulk.changed'))
      const eligible = (ws: WorkspaceFamilyMember) => action === 'delete' || !ws.archivedAt
      if (!members.some((ws) => ws.parentWorkspaceId && original.has(ws.parentWorkspaceId)))
        return { handled: false, completedIds }
      if (!members.some(eligible)) return { handled: true, completedIds }
      const allowBranchDeletion = options.deleteLocalBranch !== undefined || options.archivedOnly === true
      const choice = await new Promise<WorkspaceFamilyChoice | null>((resolve) => {
        const dialog = $q.dialog({
          component: WorkspaceFamilyActionDialog,
          componentProps: {
            action,
            members,
            selectedIds,
            allowBranchDeletion,
            deleteLocalBranch: options.deleteLocalBranch,
            archivedOnly: options.archivedOnly,
          },
        })
        closeDialog = () => {
          resolve(null)
          dialog.hide()
        }
        dialog.onOk(resolve).onDismiss(() => resolve(null))
      })
      closeDialog = undefined
      if (!choice) return { handled: true, completedIds }
      const confirmed = members.filter((ws) => choice.includeDescendants || selectedIds.has(ws.id))
      const fresh = new Map((await preview()).map((ws) => [ws.id, ws]))
      if (
        confirmed.some((ws) => !sameMember(ws, fresh.get(ws.id))) ||
        (choice.includeDescendants && fresh.size !== original.size)
      )
        throw new Error(t('bulk.changed'))

      const issues: string[] = []
      const blocked = new Set<string>()
      const targets = new Set(confirmed.filter(eligible).map((ws) => ws.id))
      const children = new Map<string, Set<string>>()
      for (const member of members) {
        if (!member.parentWorkspaceId) continue
        if (!children.has(member.parentWorkspaceId)) children.set(member.parentWorkspaceId, new Set())
        children.get(member.parentWorkspaceId)!.add(member.id)
      }
      let index = 0
      for (const ws of members) {
        if (targets.has(ws.id)) options.onProgress?.(++index, targets.size, ws.name)
        if (blocked.has(ws.id)) {
          if (targets.has(ws.id)) issues.push(`${ws.name} — ${t('workspaceFamily.childFailed')}`)
          if (ws.parentWorkspaceId) blocked.add(ws.parentWorkspaceId)
          continue
        }
        if (!targets.has(ws.id)) continue
        try {
          const ancestors: string[] = []
          let parent = ws.parentWorkspaceId
          while (parent && original.has(parent)) {
            ancestors.push(parent)
            parent = original.get(parent)!.parentWorkspaceId
          }
          const family = { ancestors, children: [...(children.get(ws.id) ?? [])] }
          if (action === 'archive') await store.archiveWorkspace(ws.id, family)
          else {
            const { warnings } = await store.deleteWorkspace(ws.id, {
              family,
              confirmationBranch: ws.workingBranch,
              expectedArchivedAt: ws.archivedAt,
              expectedSprintId: ws.sprintId,
              deleteLocalBranch: allowBranchDeletion && choice.deleteLocalBranch,
              deleteRemoteBranch: allowBranchDeletion && choice.deleteLocalBranch && choice.deleteRemoteBranch,
            })
            issues.push(...warnings.map((message) => `${ws.name} — ${message}`))
            if (ws.parentWorkspaceId) children.get(ws.parentWorkspaceId)?.delete(ws.id)
            websocket.unsubscribe(ws.id)
          }
          completedIds.push(ws.id)
        } catch (error) {
          issues.push(`${ws.name} — ${errorText(error)}`)
          if (ws.parentWorkspaceId) blocked.add(ws.parentWorkspaceId)
        }
      }
      async function undoArchives() {
        for (const id of [...completedIds].reverse()) {
          try {
            await store.unarchiveWorkspace(id)
          } catch (error) {
            reportError(`${original.get(id)!.name} — ${errorText(error)}`)
          }
        }
      }
      const title = t('bulk.result', { done: completedIds.length, total: targets.size })
      $q.notify({
        type: issues.length ? 'warning' : 'positive',
        message: title,
        position: 'top',
        timeout: DEFAULT_TOAST_TIMEOUT_MS,
        actions:
          action === 'archive' && completedIds.length
            ? [{ label: t('workspaceList.archivedUndo'), color: 'white', handler: undoArchives }]
            : [],
      })
      if (issues.length) $q.dialog({ title, message: issues.join('\n'), style: { whiteSpace: 'pre-line' }, dark: true })
      const route = router.currentRoute.value
      if (!store.selectedWorkspaceId && route.name === 'workspace' && completedIds.includes(String(route.params.id))) {
        await router.push({ name: 'workspace', query: route.query })
      }
    } catch (error) {
      reportError(errorText(error))
    } finally {
      pending = false
      closeDialog = undefined
    }
    return { handled: true, completedIds }
  }
  return { handleFamilyAction }
}
