<template>
  <q-menu ref="menu" dark context-menu self="center middle" max-height="calc(100dvh - 16px)" max-width="calc(100vw - 16px)">
    <q-list dense role="group" :aria-label="workspace.name" style="min-width: 180px;">
      <q-item v-if="!isWorkspacePane" clickable v-close-popup
        @click="router.push({ name: 'split', query: splitWorkspaceQuery(workspaceStore.selectedWorkspaceId, workspace.id) })">
        <q-item-section>{{ $t('split.openBeside') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('rename', workspace)">
        <q-item-section side><q-icon name="edit" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.rename') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('editDescription', workspace)">
        <q-item-section side><q-icon name="description" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.editDescription') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('copyPath', workspace)">
        <q-item-section side><q-icon name="content_copy" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.copyPath') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('copyId', workspace)">
        <q-item-section side><q-icon name="content_copy" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.copyWorkspaceId') }}</q-item-section>
      </q-item>
      <q-item v-if="settingsStore.global.editorCommand" clickable v-close-popup @click="emit('openEditor', workspace)">
        <q-item-section side><q-icon name="open_in_new" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.openEditor') }}</q-item-section>
      </q-item>
      <q-item
        v-if="settingsStore.global.fileManagerCommand"
        clickable
        v-close-popup
        @click="emit('openFileManager', workspace)"
      >
        <q-item-section side><q-icon name="folder_open" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.openFileManager') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('runSetup', workspace)">
        <q-item-section side><q-icon name="replay" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.runSetup') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('toggleFavorite', workspace)">
        <q-item-section side>
          <q-icon :name="workspace.favoritedAt ? 'star' : 'star_outline'" size="xs" />
        </q-item-section>
        <q-item-section>
          {{ workspace.favoritedAt ? $t('workspace.unfavorite') : $t('workspace.favorite') }}
        </q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="togglePrWatch">
        <q-item-section side>
          <q-icon :name="workspace.prWatchDisabledAt ? 'visibility' : 'visibility_off'" size="xs" />
        </q-item-section>
        <q-item-section>
          {{ workspace.prWatchDisabledAt ? $t('contextMenu.resumePrWatch') : $t('contextMenu.ignorePrWatch') }}
        </q-item-section>
      </q-item>
      <q-item v-if="settingsStore.loaded && sprintStore.enabled" clickable v-close-popup @click="assignSprint">
        <q-item-section side><q-icon name="view_kanban" size="xs" /></q-item-section>
        <q-item-section>{{ $t('sprints.label') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('manageTags', workspace)">
        <q-item-section side><q-icon name="label" size="xs" /></q-item-section>
        <q-item-section>{{ $t('tags.manage') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('notifications', workspace)">
        <q-item-section side><q-icon name="notifications_off" size="xs" /></q-item-section>
        <q-item-section>{{ $t('workspaceNotifications.menu') }}</q-item-section>
      </q-item>
      <q-item v-if="workspace.notionUrl" clickable v-close-popup @click="openExternal(workspace.notionUrl)">
        <q-item-section side><q-icon name="open_in_new" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.openNotion') }}</q-item-section>
      </q-item>
      <q-item v-if="workspace.sentryUrl" clickable v-close-popup @click="openExternal(workspace.sentryUrl)">
        <q-item-section side><q-icon name="open_in_new" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.openSentry') }}</q-item-section>
      </q-item>
      <q-item v-if="prUrl" clickable v-close-popup @click="openExternal(prUrl!)">
        <q-item-section side><q-icon name="merge_type" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.openPr') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="exportEvents">
        <q-item-section side><q-icon name="download" size="xs" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.exportEvents') }}</q-item-section>
      </q-item>
      <q-item
        v-if="showDismissChangesRequested"
        clickable
        v-close-popup
        @click="dismissPrAttention('changes-requested')"
      >
        <q-item-section side><q-icon name="visibility_off" size="xs" color="amber-5" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.dismissChangesRequested') }}</q-item-section>
      </q-item>
      <q-item
        v-if="showDismissCiFailure"
        clickable
        v-close-popup
        @click="dismissPrAttention('ci-failed')"
      >
        <q-item-section side><q-icon name="visibility_off" size="xs" color="amber-5" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.dismissCiFailure') }}</q-item-section>
      </q-item>
      <q-item
        v-if="showRestoreChangesRequested"
        clickable
        v-close-popup
        @click="restorePrAttention('changes-requested')"
      >
        <q-item-section side><q-icon name="visibility" size="xs" color="green-5" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.restoreChangesRequested') }}</q-item-section>
      </q-item>
      <q-item
        v-if="showRestoreCiFailure"
        clickable
        v-close-popup
        @click="restorePrAttention('ci-failed')"
      >
        <q-item-section side><q-icon name="visibility" size="xs" color="green-5" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.restoreCiFailure') }}</q-item-section>
      </q-item>
      <q-item clickable v-close-popup @click="emit('duplicate', workspace)">
        <q-item-section side><q-icon name="file_copy" size="xs" /></q-item-section>
        <q-item-section>{{ $t('common.duplicate') }}</q-item-section>
      </q-item>
      <q-separator dark />
      <q-item
        v-if="archived"
        :clickable="!workspace.worktreePurgedAt"
        :disable="!!workspace.worktreePurgedAt"
        v-close-popup="!workspace.worktreePurgedAt"
        @click="(e) => !workspace.worktreePurgedAt && emit('unarchive', workspace, e)"
      >
        <q-item-section side><q-icon name="unarchive" size="xs" /></q-item-section>
        <q-item-section>{{ $t('common.unarchive') }}</q-item-section>
        <q-tooltip v-if="workspace.worktreePurgedAt" anchor="center left" self="center right" max-width="280px">
          {{ $t('contextMenu.unarchiveDisabledPurged') }}
        </q-tooltip>
      </q-item>
      <q-item v-else clickable v-close-popup @click="(e) => emit('archive', workspace, e)">
        <q-item-section side><q-icon name="archive" size="xs" /></q-item-section>
        <q-item-section>{{ $t('common.archive') }}</q-item-section>
      </q-item>
      <q-item
        v-if="workspace.worktreePurgedAt && workspace.worktreeOwned"
        clickable
        :disable="restoringWorktree"
        v-close-popup
        @click="!restoringWorktree && emit('restoreWorktree', workspace)"
      >
        <q-item-section side>
          <q-spinner v-if="restoringWorktree" size="16px" />
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </q-item-section>
        <q-item-section>{{ restoringWorktree ? $t('workspacePage.restoringWorktree') : $t('contextMenu.restoreWorktree') }}</q-item-section>
        <q-tooltip>{{ $t('workspacePage.worktreeRestoreLimitations') }}</q-tooltip>
      </q-item>
      <q-item
        v-if="!workspace.worktreePurgedAt && workspace.worktreeOwned !== false"
        clickable
        v-close-popup
        class="text-orange-5"
        @click="(e) => emit('purgeWorktree', workspace, e)"
      >
        <q-item-section side><q-icon name="cleaning_services" size="xs" color="orange-5" /></q-item-section>
        <q-item-section>{{ $t('contextMenu.purgeWorktree') }}</q-item-section>
        <q-tooltip>{{ $t('contextMenu.purgeWorktreeTooltip') }}</q-tooltip>
      </q-item>
      <q-item clickable v-close-popup class="text-red-5" @click="(e) => emit('delete', workspace, e)">
        <q-item-section side><q-icon name="delete_outline" size="xs" color="red-5" /></q-item-section>
        <q-item-section>{{ $t('common.delete') }}</q-item-section>
      </q-item>
    </q-list>
  </q-menu>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useSettingsStore } from 'src/stores/settings'
import { useSprintStore, watchSprintDialog } from 'src/stores/sprints'
import { useWorkspaceStore, type Workspace } from 'src/stores/workspace'
import { apiFetchResponse, apiResponseError } from 'src/utils/api'
import { exportWorkspaceEvents } from 'src/utils/export-workspace-events'
import { DEFAULT_TOAST_TIMEOUT_MS } from 'src/utils/notification-timeout'
import { isChangesRequestedBlocking, isCiFailed } from 'src/utils/pr-status'
import { isWorkspacePane, splitWorkspaceQuery } from 'src/utils/split-workspace'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

const router = useRouter()

// Lets the card's touch "more" button open this same menu (QMenu positions itself from the event's clientX/clientY).
const menu = ref<{ show: (evt: { clientX: number; clientY: number }) => void } | null>(null)
defineExpose({ show: (evt: { clientX: number; clientY: number }) => menu.value?.show(evt) })

const props = withDefaults(
  defineProps<{
    workspace: Workspace
    archived?: boolean
  }>(),
  { archived: false },
)

const emit = defineEmits<{
  rename: [ws: Workspace]
  editDescription: [ws: Workspace]
  copyPath: [ws: Workspace]
  copyId: [ws: Workspace]
  openEditor: [ws: Workspace]
  openFileManager: [ws: Workspace]
  runSetup: [ws: Workspace]
  toggleFavorite: [ws: Workspace]
  manageTags: [ws: Workspace]
  notifications: [ws: Workspace]
  duplicate: [ws: Workspace]
  archive: [ws: Workspace, event: Event]
  unarchive: [ws: Workspace, event: Event]
  purgeWorktree: [ws: Workspace, event: Event]
  restoreWorktree: [ws: Workspace]
  delete: [ws: Workspace, event: Event]
}>()

function openExternal(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer')
}

const $q = useQuasar()
const { t } = useI18n()

/**
 * Download every ws_event of the workspace as a CSV. Shows a six-second spinner
 * notification while the server prepares the file (the menu closes on click,
 * but the notification is global and outlives it).
 */
async function exportEvents() {
  const dismiss = $q.notify({
    spinner: true,
    message: t('contextMenu.exportingEvents'),
    timeout: DEFAULT_TOAST_TIMEOUT_MS,
    group: false,
  })
  try {
    await exportWorkspaceEvents(props.workspace)
  } catch (err) {
    console.error('[WorkspaceContextMenu] export events failed:', err)
    $q.notify({ type: 'negative', message: t('contextMenu.exportEventsError'), position: 'top' })
  } finally {
    dismiss()
  }
}

const settingsStore = useSettingsStore()
const workspaceStore = useWorkspaceStore()
const sprintStore = useSprintStore()
function assignSprint() {
  const dialog = $q.dialog({
    title: t('sprints.label'),
    dark: true,
    options: {
      type: 'radio',
      model: props.workspace.sprintId ?? '',
      items: [
        { label: t('sprints.none'), value: '' },
        ...sprintStore.sprints.map((s) => ({ label: s.name, value: s.id })),
      ],
    },
    cancel: true,
  })
  watchSprintDialog(dialog)
  dialog.onOk(async (id: string) => {
    if (!sprintStore.enabled) return
    try {
      const response = await apiFetchResponse(`/api/workspaces/${encodeURIComponent(props.workspace.id)}/sprint`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sprintId: id || null }),
      })
      if (!response.ok) throw await apiResponseError(response)
      await Promise.all([workspaceStore.fetchWorkspaces(), workspaceStore.fetchArchivedWorkspaces()])
    } catch (err) {
      $q.notify({ type: 'negative', message: err instanceof Error ? err.message : t('sprints.error') })
    }
  })
}
const restoringWorktree = computed(() => workspaceStore.restoringWorktreeIds.includes(props.workspace.id))

// PR url comes from the cached git-stats (populated when the workspace is
// selected — see workspace store `selectWorkspace`). Falls back to undefined
// when the user right-clicks before ever opening the workspace, in which
// case the menu item is hidden.
const prUrl = computed(() => workspaceStore.gitStatsCache[props.workspace.id]?.prUrl ?? null)

const prSnapshot = computed(() => workspaceStore.prSnapshots[props.workspace.id])

// Dismiss menu items only surface when the corresponding attention reason is
// currently active AND not already dismissed for the latest pr.updatedAt.
const showDismissChangesRequested = computed(() => {
  const snap = prSnapshot.value
  if (!snap || !isChangesRequestedBlocking(snap)) return false
  const dismissed = props.workspace.prChangesDismissedAt
  return !dismissed || snap.updatedAt > dismissed
})
const showDismissCiFailure = computed(() => {
  const snap = prSnapshot.value
  if (!snap || !isCiFailed(snap)) return false
  const dismissed = props.workspace.prCiFailureDismissedAt
  return !dismissed || snap.updatedAt > dismissed
})

// Restore items are the exact inverse of dismiss: the attention reason is
// still active but the badge is currently hidden by a fresh dismiss — let the
// user flip it back to "unseen".
const showRestoreChangesRequested = computed(() => {
  const snap = prSnapshot.value
  if (!snap || !isChangesRequestedBlocking(snap)) return false
  const dismissed = props.workspace.prChangesDismissedAt
  return !!dismissed && snap.updatedAt <= dismissed
})
const showRestoreCiFailure = computed(() => {
  const snap = prSnapshot.value
  if (!snap || !isCiFailed(snap)) return false
  const dismissed = props.workspace.prCiFailureDismissedAt
  return !!dismissed && snap.updatedAt <= dismissed
})

function dismissPrAttention(kind: 'changes-requested' | 'ci-failed') {
  void workspaceStore.dismissPrAttention(props.workspace.id, kind)
}

function restorePrAttention(kind: 'changes-requested' | 'ci-failed') {
  void workspaceStore.restorePrAttention(props.workspace.id, kind)
}

function togglePrWatch() {
  workspaceStore.togglePrWatch(props.workspace.id).catch((err) => {
    console.error('[WorkspaceContextMenu] togglePrWatch failed:', err)
    $q.notify({ type: 'negative', message: t('contextMenu.prWatchToggleFailed'), position: 'top' })
  })
}
</script>
