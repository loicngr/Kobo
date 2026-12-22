<template>
  <q-banner v-if="banner" class="bg-kobo-surface text-white q-ma-sm" rounded>
    <template #avatar>
      <q-icon :name="banner.icon" />
    </template>
    <div class="text-subtitle2">
      {{ $t(banner.title) }}
    </div>
    <div class="text-caption">
      {{ $t(banner.message) }}
    </div>
    <template #action>
      <q-btn flat dense no-caps :label="$t('staleSessionBanner.switchToCurrent')" @click="jumpToLatest" />
    </template>
  </q-banner>
</template>

<script setup lang="ts">
import { useWorkspaceStore } from 'src/stores/workspace'
import { getCurrentSession } from 'src/utils/current-session'
import { isBusyStatus } from 'src/utils/workspace-status'
import { computed } from 'vue'

const props = defineProps<{ workspaceId: string }>()
const store = useWorkspaceStore()

const banner = computed(() => {
  const { workspaceId } = props
  const selected = store.selectedSessionId
  if (!selected || workspaceId !== store.selectedWorkspaceId || store.isParallelReviewSession(workspaceId, selected))
    return
  const running = store.otherRunningPrimaryId
  const sessions = store.sessions.filter((session) => session.workspaceId === workspaceId)
  // An empty session is a valid new conversation unless another primary is still working.
  if (!running && sessions.some((session) => session.id === selected && session.status === 'idle')) return
  const id = running ?? getCurrentSession(sessions)?.id
  if (!id || id === selected) return
  const autoLoop = isBusyStatus(store.selectedWorkspace?.status) && store.autoLoopStates[workspaceId]?.auto_loop
  if (autoLoop)
    return {
      id,
      icon: 'loop',
      title: 'staleSessionBanner.title',
      message: running ? 'staleSessionBanner.otherRunning' : 'staleSessionBanner.message',
    }
  if (running) return { id, icon: 'history', title: 'agentBusy.banner', message: 'staleSessionBanner.otherRunning' }
  return { id, icon: 'history', title: 'staleSessionBanner.staleTitle', message: 'staleSessionBanner.staleMessage' }
})

function jumpToLatest(): void {
  const id = banner.value?.id
  if (!id) return
  if (store.sessions.some((session) => session.id === id)) store.selectSession(id)
  else void store.fetchSessions(props.workspaceId, id)
}
</script>
