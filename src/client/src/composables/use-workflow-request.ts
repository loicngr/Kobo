import { useQuasar } from 'quasar'
import { useWorkspaceStore } from 'src/stores/workspace'
import { ApiError } from 'src/utils/api'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

/**
 * Resume and edited-script runs are chat requests to the agent: a ready
 * auto-loop pauses, so the operator confirms first.
 */
export function useWorkflowRequest() {
  const $q = useQuasar()
  const { t } = useI18n()
  const workspaces = useWorkspaceStore()

  const autoLoopReady = computed(() => {
    const id = workspaces.selectedWorkspaceId
    if (!id) return false
    const state = workspaces.autoLoopStates[id]
    if (state) return state.auto_loop && state.auto_loop_ready
    const workspace = workspaces.selectedWorkspace
    return Boolean(workspace?.autoLoop && workspace.autoLoopReady)
  })

  function confirmRequest(): Promise<boolean> {
    if (!autoLoopReady.value) return Promise.resolve(true)
    return new Promise((resolve) => {
      $q.dialog({
        title: t('workflows.autoLoopTitle'),
        message: t('workflows.autoLoopConfirm'),
        cancel: true,
        persistent: true,
        dark: true,
      })
        .onOk(() => resolve(true))
        .onCancel(() => resolve(false))
        .onDismiss(() => resolve(false))
    })
  }

  function notifyFailure(error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    $q.notify({
      type: 'negative',
      message:
        error instanceof ApiError && error.code === 'message_refused'
          ? t('workflows.refused', { reason: message })
          : error instanceof ApiError && error.code === 'run_already_active'
            ? t('workflows.runAlreadyActive')
            : error instanceof ApiError && error.code === 'delivery_unknown'
              ? t('workflows.deliveryUnknown', { reason: message })
              : t('workflows.actionFailed', { error: message }),
      position: 'top',
      timeout: 0,
    })
  }

  return { autoLoopReady, confirmRequest, notifyFailure }
}
