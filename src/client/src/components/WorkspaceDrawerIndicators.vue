<template>
  <q-badge
    v-if="unreadNotes"
    color="primary"
    :label="unreadNotes > 99 ? '99+' : unreadNotes"
    data-testid="unread-notes-indicator"
    class="cursor-pointer"
    role="button"
    tabindex="0"
    :aria-label="t('notes.workspaceUnread', unreadNotes)"
    @click.stop="openNotes"
    @keydown.enter.prevent.stop="openNotes"
    @keydown.space.prevent.stop="openNotes"
  >
    <q-tooltip>{{ t('notes.workspaceUnread', unreadNotes) }}</q-tooltip>
  </q-badge>
  <div
    v-if="devServerStore.getStatus(workspace.id)?.status === 'running'"
    class="dd-dot dd-dot--running"
  />
  <q-icon
    v-if="workspaceStore.pendingWakeups[workspace.id]"
    name="schedule"
    size="14px"
    color="amber-4"
  >
    <q-tooltip>{{ t('wakeup.pendingIndicator') }}</q-tooltip>
  </q-icon>
  <q-icon
    v-if="cronCount > 0"
    name="event_repeat"
    size="14px"
    color="cyan-4"
  >
    <q-tooltip>{{ t('cron.pendingIndicator', { n: cronCount }) }}</q-tooltip>
  </q-icon>
  <q-icon
    v-if="prSnapshot?.state === 'OPEN'"
    name="merge_type"
    size="14px"
    color="green-5"
    class="cursor-pointer"
    @click.stop="openPr"
  >
    <q-tooltip>{{ prTooltip }}</q-tooltip>
  </q-icon>
  <q-icon
    v-if="workspace.prWatchDisabledAt"
    name="visibility_off"
    size="14px"
    color="kobo-3"
    data-testid="pr-watch-disabled-indicator"
    role="img"
    aria-hidden="false"
    :aria-label="t('workspaceList.prWatchDisabledIndicator')"
  >
    <q-tooltip>{{ t('workspaceList.prWatchDisabledIndicator') }}</q-tooltip>
  </q-icon>
  <q-icon
    v-if="mutedChannels.length > 0"
    name="notifications_off"
    size="14px"
    color="kobo-3"
    data-testid="notification-muted-indicator"
    role="img"
    aria-hidden="false"
    :aria-label="`${t('workspaceNotifications.indicator.label')}: ${mutedChannels.join(', ')}`"
  >
    <q-tooltip>
      <div>{{ t('workspaceNotifications.indicator.label') }}</div>
      <div v-for="channel in mutedChannels" :key="channel">{{ channel }}</div>
    </q-tooltip>
  </q-icon>
  <q-icon
    v-if="workspaceStore.autoLoopStates[workspace.id]?.auto_loop"
    name="autorenew"
    size="14px"
    :color="workspaceStore.autoLoopStates[workspace.id]?.auto_loop_ready ? 'amber-4' : 'primary'"
    class="auto-loop-spin"
  >
    <q-tooltip>
      {{ workspaceStore.autoLoopStates[workspace.id]?.auto_loop_ready ? t('autoLoop.running') : t('autoLoop.preparing') }}
    </q-tooltip>
  </q-icon>
</template>

<script setup lang="ts">
import { useDevServerStore } from 'src/stores/dev-server'
import { useUserNotesStore } from 'src/stores/user-notes'
import type { Workspace } from 'src/stores/workspace'
import { useWorkspaceStore } from 'src/stores/workspace'
import { isChangesRequestedBlocking, isCiFailed } from 'src/utils/pr-status'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { hasAnyMute, showsDrawerSignals } from '../../../shared/workspace-notifications'

const props = defineProps<{ workspace: Workspace }>()

const devServerStore = useDevServerStore()
const workspaceStore = useWorkspaceStore()
const { t } = useI18n()
const router = useRouter()

const notes = useUserNotesStore()
const unreadNotes = computed(() =>
  showsDrawerSignals(props.workspace.notificationPrefs) ? (notes.unreadByWorkspace[props.workspace.id] ?? 0) : 0,
)
function openNotes(): void {
  void router.push({ name: 'notes' })
}

const cronCount = computed(() => workspaceStore.autoLoopStates[props.workspace.id]?.crons_count ?? 0)

const MUTE_CHANNELS = [
  ['muteBrowser', 'browser'],
  ['muteSound', 'sound'],
  ['muteToast', 'toast'],
  ['muteDrawer', 'drawer'],
] as const

// Empty for undefined prefs and for keepQuestions alone (hasAnyMute ignores it).
const mutedChannels = computed(() => {
  const prefs = props.workspace.notificationPrefs
  if (!prefs || !hasAnyMute(prefs)) return []
  return MUTE_CHANNELS.filter(([key]) => prefs[key]).map(([, name]) => t(`workspaceNotifications.indicator.${name}`))
})

const prSnapshot = computed(() => workspaceStore.prSnapshots[props.workspace.id])
// The PR icon stays green at all times — it only signals "this workspace has
// an open PR". Attention states (CI failed / changes requested) surface via
// the card's attention lines and border, not this icon.
const prTooltip = computed(() => {
  const s = prSnapshot.value
  if (!s) return ''
  if (isCiFailed(s)) return t('workspaceList.attentionCiFailed')
  if (isChangesRequestedBlocking(s)) {
    return t('workspaceList.prChangesRequested', { n: s.number })
  }
  return t('workspaceList.prOpen', { n: s.number })
})

function openPr(): void {
  const url = prSnapshot.value?.url
  if (url) window.open(url, '_blank', 'noopener,noreferrer')
}
</script>

<style scoped lang="scss">
/* Custom CSS is allowed here because Quasar has no built-in "spin icon"
   helper and the rotation is what signals "live work in progress" at a
   glance. Scoped so no leakage. */
.auto-loop-spin {
  animation: auto-loop-spin 2s linear infinite;
}
@keyframes auto-loop-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

/* Dev-server "running" indicator — 6px green dot with a soft glow.
   Defined here (not in WorkspaceList.vue) so the scoped CSS reaches
   the actual DOM node rendered by THIS component. */
.dd-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
}
.dd-dot--running {
  background-color: var(--kobo-success);
  box-shadow: 0 0 4px rgba(34, 197, 94, 0.5);
}
</style>
