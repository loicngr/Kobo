<template>
  <q-page class="column no-wrap" :style-fn="workspacePageStyle">
    <!-- Header bar -->
    <div class="wp-header row items-center q-px-md q-py-sm no-wrap">
      <q-btn
        v-if="!isWorkspacePane"
        flat
        dense
        round
        size="sm"
        :icon="layout.leftDrawerOpen ? 'menu_open' : 'menu'"
        :aria-label="$t('layout.toggleWorkspaces')"
        :aria-expanded="layout.leftDrawerOpen"
        class="q-mr-sm"
        @click="layout.toggleLeft()"
      >
        <q-tooltip>{{ $t('layout.toggleWorkspaces') }}</q-tooltip>
      </q-btn>
      <template v-if="selectedWs">
        <q-btn flat dense no-caps class="wp-title" data-tour="ws-sessions" :aria-label="`${selectedWs.name} — ${$t('reliability.sessions')}`">
          <span class="ellipsis">{{ selectedWs.name }}</span>
          <q-icon name="expand_more" size="16px" class="q-ml-xs" />
          <q-tooltip>{{ selectedWs.name }}</q-tooltip>
          <q-menu><q-list class="wp-toolbar-menu">
            <WorkspaceToolbarSelectors section="session" :sessions="sessions" :session-options="sessionOptions"
              :permission-mode-options="permissionModeOptions" :model-options="modelOptions"
              :reasoning-options="reasoningOptions" :pending-spawn-changes="pendingSpawnChanges"
              :creating-session="creatingSession" :can-delete-session="sessionCanBeDeleted"
              :workflow-policy="currentWorkflowPolicy" :workflow-locked="workflowPolicyLocked"
              v-model:selected-session-id="selectedSessionId" v-model:permission-mode="currentPermissionMode"
              v-model:model="currentModel" v-model:reasoning-effort="currentReasoningEffort"
              @rename="openRenameDialog" @copy-session-id="copyEngineSessionId" @delete-session="confirmDeleteSession"
              @update-workflow="setWorkflowMode" />
          </q-list></q-menu>
        </q-btn>
        <q-badge :label="workspaceStatusLabel(selectedWs.id, selectedWs.status)"
          :color="statusColor"
          :text-color="statusColor === 'kobo-3' || statusColor === 'amber-9' ? 'kobo-ink' : 'white'"
          data-tour="ws-status" class="wp-status q-ml-sm" />
        <q-badge v-if="toolbarActiveSessionModelLabel !== null && !isMobile"
          color="kobo-accent-hover" text-color="white" class="wp-active-model q-ml-sm">
          <span class="ellipsis">{{ $t('workspacePage.activeSessionModel', { model: toolbarActiveSessionModelLabel }) }}</span>
          <q-tooltip>{{ $t('workspacePage.activeSessionModelTooltip') }}</q-tooltip>
        </q-badge>
        <q-btn flat dense no-caps class="wp-configure q-ml-sm" data-tour="ws-selectors"
          :aria-label="$t('workspacePage.configure')">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-5m0-4V3M1 14h6m2-6h6m2 8h6" />
          </svg>
          <span v-if="!isMobile" class="q-ml-xs">{{ $t('workspacePage.configure') }}</span>
          <q-icon v-if="pendingSpawnChanges.size" name="schedule" size="12px" color="orange-6" class="q-ml-xs" />
          <q-tooltip>{{ $t('workspacePage.configure') }}</q-tooltip>
          <q-menu v-model="nativeConfigurationOpen"><q-list class="wp-toolbar-menu wp-configuration-menu">
            <q-item><q-item-section>
              <q-item-label caption>{{ $t('engine.select') }}</q-item-label>
              <q-item-label>{{ currentEngineId === 'codex' ? $t('workspacePage.engineCodex') : currentEngineId === 'claude-code' ? $t('workspacePage.engineClaude') : currentEngineId === 'mistral-vibe' ? $t('workspacePage.engineMistral') : currentEngineId }}</q-item-label>
            </q-item-section></q-item>
            <q-item>
              <q-item-section>
                <q-input
                  v-model="descriptionDraft"
                  dense
                  dark
                  :label="t('workspace.descriptionPlaceholder')"
                  :maxlength="200"
                  input-class="text-caption"
                  class="workspace-description-input"
                  @blur="saveDescription"
                  @keydown.enter.prevent="saveDescription"
                />
              </q-item-section>
            </q-item>
            <q-item v-if="currentEngineId === 'mistral-vibe'"><q-item-section class="text-caption">{{ $t('engine.mistralNativeHint') }}<div role="status">{{ nativeOptions.message }} <q-btn v-if="nativeOptions.message && !nativeOptions.loading" flat dense size="sm" :label="$t('common.retry')" @click="nativeOptions.refresh" /></div></q-item-section></q-item>
            <WorkspaceToolbarSelectors :options-loading="nativeOptions.loading" section="configuration" :sessions="sessions" :session-options="sessionOptions"
              :permission-mode-options="permissionModeOptions" :model-options="modelOptions"
              :reasoning-options="reasoningOptions" :pending-spawn-changes="pendingSpawnChanges"
              :creating-session="creatingSession" :can-delete-session="sessionCanBeDeleted"
              :workflow-policy="currentWorkflowPolicy" :workflow-locked="workflowPolicyLocked"
              v-model:selected-session-id="selectedSessionId" v-model:permission-mode="currentPermissionMode"
              v-model:model="currentModel" v-model:reasoning-effort="currentReasoningEffort"
              @rename="openRenameDialog" @copy-session-id="copyEngineSessionId" @delete-session="confirmDeleteSession"
              @update-workflow="setWorkflowMode" />
            <WorkspaceSlackChannel :key="selectedWs.id" :workspace-id="selectedWs.id" :slack-trigger-text="selectedWs.slackTriggerText ?? null" :slack-channel-id="selectedWs.slackChannelId ?? null"
              :slack-question-mirror="selectedWs.slackQuestionMirror ?? 'never'" :open="nativeConfigurationOpen" />
          </q-list></q-menu>
        </q-btn>
        <q-btn v-if="(devServerStore.getStatus(selectedWs.id)?.status ?? selectedWs.devServerStatus) === 'running'"
          flat dense round icon="view_quilt" :aria-label="$t('preview.layout')"
          :color="previewRef?.mode !== 'chat' ? 'primary' : undefined">
          <q-tooltip>{{ $t('preview.layout') }}</q-tooltip>
          <q-menu><q-list style="min-width: 180px">
            <q-item v-for="option in previewRef?.options" :key="option.value" clickable v-close-popup
              :active="previewRef?.mode === option.value" active-class="text-primary"
              @click="previewRef?.setMode(option.value)">
              <q-item-section avatar><q-icon :name="option.icon" size="20px" /></q-item-section>
              <q-item-section>{{ option.label }}</q-item-section>
              <q-item-section side v-if="previewRef?.mode === option.value"><q-icon name="check" size="18px" color="primary" /></q-item-section>
            </q-item>
          </q-list></q-menu>
        </q-btn>
        <q-btn flat dense round :aria-label="$t('pins.title')" @click="pinnedMessagesOpen = true">
          <q-icon name="push_pin" size="18px" />
          <q-tooltip>{{ $t('pins.title') }}</q-tooltip>
        </q-btn>
        <WorkspaceWhipControl v-if="!selectedWs.archivedAt" :workspace-id="selectedWs.id"
          :session-id="whipRunningSessionId" :running="whipRunningSessionId !== null" />
        <q-btn v-if="isBusyStatus(selectedWs.status) && !selectedWs.archivedAt"
          dense no-caps size="sm" color="negative" icon="stop"
          :label="isMobile ? undefined : $t('common.stop')" :aria-label="$t('common.stop')"
          class="q-ml-xs" :loading="stopping" :disable="stopping" @click="handleStop" />
        <q-btn flat dense round icon="more_vert" data-tour="ws-actions" :aria-label="$t('workspacePage.moreActions')">
          <q-tooltip>{{ $t('workspacePage.moreActions') }}</q-tooltip>
          <q-menu><q-list class="wp-toolbar-menu">
            <q-item v-if="!isWorkspacePane" v-close-popup clickable @click="router.push({ name: 'split', query: { left: selectedWs.id } })">
              <q-item-section>{{ $t('split.open') }}</q-item-section>
            </q-item>
            <q-item v-close-popup clickable @click="commandPaletteQuery = ''; commandPaletteOpen = true">
              <q-item-section>{{ $t('workspacePage.commandPaletteHint') }}</q-item-section>
            </q-item>
            <q-item v-close-popup clickable @click="replayWorkspaceTour">
              <q-item-section>{{ $t('help.replayThis') }}</q-item-section>
            </q-item>
          </q-list></q-menu>
        </q-btn>
        <q-btn
          flat
          dense
          round
          size="sm"
          :aria-label="$t('layout.togglePanel')"
          :aria-expanded="layout.rightDrawerOpen"
          @click="layout.toggleRight()"
        >
          <q-icon :name="layout.rightDrawerOpen ? 'menu_open' : 'menu'" class="flip-horizontal" />
          <q-tooltip>{{ $t('layout.togglePanel') }}</q-tooltip>
        </q-btn>
      </template>
      <template v-else>
        <span class="text-body2 text-kobo-3">
          {{ $t('workspacePage.selectWorkspace') }}
        </span>
        <q-space />
      </template>

    </div>

    <div
      v-if="selectedWs?.worktreePurgedAt"
      class="wp-purged-banner q-px-md q-py-sm"
    >
      <div class="row items-center">
        <q-icon name="cleaning_services" size="16px" color="orange-5" class="q-mr-sm" />
        <span class="text-caption text-kobo-1">
          {{ $t('workspacePage.worktreePurgedBanner') }}
        </span>
        <q-space />
        <q-btn
          v-if="selectedWs.worktreeOwned"
          flat dense size="sm" no-caps color="kobo-2"
          :loading="store.restoringWorktreeIds.includes(selectedWs.id)"
          :label="$t('contextMenu.restoreWorktree')"
          @click="restoreWorktree(selectedWs.id)"
        >
          <template #loading>{{ $t('workspacePage.restoringWorktree') }} <q-spinner class="q-ml-xs" size="14px" /></template>
        </q-btn>
        <q-btn flat dense size="sm" no-caps color="kobo-2" icon="info_outline" :label="$t('common.details')">
          <q-tooltip max-width="320px" anchor="bottom right" self="top right">
            {{ $t('workspacePage.worktreePurgedTooltip') }}
            {{ $t('workspacePage.worktreeRestoreLimitations') }}
          </q-tooltip>
        </q-btn>
      </div>
      <WorktreeKeptAiNotice :workspace-id="selectedWs.id" :restore-data="selectedWs.worktreePurgeRestoreData" />
    </div>

    <div
      v-else-if="selectedWs?.archivedAt"
      class="wp-archived-banner row items-center q-px-md q-py-sm"
    >
      <q-icon name="inventory_2" size="16px" color="kobo-2" class="q-mr-sm" />
      <span class="text-caption text-kobo-2">
        {{ $t('workspacePage.archivedBanner') }}
      </span>
      <q-space />
      <q-btn
        flat
        dense
        size="sm"
        no-caps
        color="primary"
        icon="unarchive"
        :label="$t('common.unarchive')"
        :loading="unarchiving"
        :disable="unarchiving"
        @click="handleUnarchive"
      />
    </div>

    <div v-if="ticketBlock" class="wp-pending-prompt-banner row items-center q-px-md q-py-sm">
      <q-icon name="hourglass_empty" size="16px" color="amber-5" class="q-mr-sm" aria-hidden="true" />
      <span class="text-caption text-kobo-1">
        {{ waitsFor ? $t('ticketGroup.blockedBanner', { tickets: waitsFor }) : $t('ticketGroup.releasingBanner') }}
      </span>
      <q-space />
      <q-btn
        unelevated
        dense
        size="sm"
        no-caps
        color="primary"
        icon="play_arrow"
        :label="$t('ticketGroup.startAnyway')"
        :loading="starting"
        :disable="starting"
        @click="handleStart"
      />
    </div>
    <div
      v-else-if="hasPendingInitialPrompt"
      class="wp-pending-prompt-banner row items-center q-px-md q-py-sm"
    >
      <q-icon name="warning" size="16px" color="amber-5" class="q-mr-sm" />
      <span class="text-caption text-kobo-1">
        {{ $t('workspacePage.pendingInitialPromptBanner') }}
      </span>
      <q-space />
      <q-btn
        unelevated
        dense
        size="sm"
        no-caps
        color="primary"
        icon="play_arrow"
        :label="$t('common.start')"
        :loading="starting"
        :disable="starting"
        @click="handleStart"
      />
    </div>

    <section v-if="!selectedId" class="wp-empty col" aria-labelledby="workspace-empty-title">
      <div class="wp-empty__content">
        <q-icon name="workspaces" size="32px" class="text-kobo-3" aria-hidden="true" />
        <h1 id="workspace-empty-title">{{ $t('workspacePage.emptyTitle') }}</h1>
        <p>{{ $t('workspacePage.emptyHint') }}</p>
        <div class="wp-empty__actions">
          <q-btn unelevated no-caps color="primary" icon="add" :label="$t('createPage.title')" :to="{ name: 'create' }" />
          <q-btn outline no-caps color="kobo-2" icon="view_sidebar" :label="$t('workspacePage.browseWorkspaces')" @click="layout.setLeft(true)" />
        </div>
      </div>
    </section>

    <WorkspacePreview ref="previewRef" v-if="selectedId" :key="selectedId" :workspace-id="selectedId">
    <AgentErrorBanner v-if="selectedId" :workspace-id="selectedId" />
    <StaleSessionBanner v-if="selectedId" :workspace-id="selectedId" />
    <QuotaBackoffBanner v-if="selectedId" :workspace-id="selectedId" />
    <PinnedMessagesDialog v-if="selectedId && pinnedMessagesOpen" v-model="pinnedMessagesOpen" :workspace-id="selectedId" />
    <WorkspaceHistorySearch
      v-if="selectedId && historySearchOpen"
      :key="selectedId"
      :workspace-id="selectedId"
      @close="historySearchOpen = false"
    />

    <!-- Activity Feed with Suspense -->
    <Suspense v-if="selectedId">
      <ActivityFeed class="col" style="min-height: 0;" :workspace-id="selectedId"
        :focus-event-id="focusEventId" @focus-consumed="clearHistoryFocus" />
      <template #fallback>
        <div class="col column items-center justify-center">
          <q-spinner-dots size="40px" color="primary" />
          <div class="text-kobo-3 text-caption q-mt-sm">{{ $t('common.loading') }}</div>
        </div>
      </template>
    </Suspense>

    <AgentBusyBanner />
    <WakeupBanner />
    <WaitingMessagesPanel v-if="selectedId" :workspace-id="selectedId" />
    <AskUserQuestionPanel v-if="selectedId" :workspace-id="selectedId" />
    <PermissionRequestPanel v-if="selectedId" :workspace-id="selectedId" />
    <LatestThinkingPanel v-if="selectedId" :workspace-id="selectedId" />

    <SessionProgressPanel
      v-if="selectedId"
      :workspace-id="selectedId"
      :session-id="selectedSessionId"
      @focus-composer="chatInputRef?.focus()"
    />

    <!-- Chat Input — pinned at bottom -->
    <ChatInput
      v-if="selectedId"
      ref="chatInputRef"
      :workspace-id="selectedId"
    />
    </WorkspacePreview>
    <q-dialog v-model="commandPaletteOpen">
      <q-card dark class="command-palette-card">
        <q-card-section class="q-pb-sm">
          <q-input
            ref="commandPaletteInput"
            v-model="commandPaletteQuery"
            autofocus
            dark
            dense
            borderless
            :placeholder="t('workspacePage.commandPalettePlaceholder')"
            @keydown.esc="commandPaletteOpen = false"
          >
            <template #prepend><q-icon name="search" /></template>
          </q-input>
        </q-card-section>
        <q-separator dark />
        <q-list dense class="q-py-sm">
          <q-item
            v-for="command in filteredCommands"
            :key="command.id"
            clickable
            v-ripple
            @click="runCommand(command)"
          >
            <q-item-section avatar><q-icon :name="command.icon" color="primary" /></q-item-section>
            <q-item-section>
              <q-item-label>{{ command.label }}</q-item-label>
              <q-item-label v-if="command.hint" caption class="palette-hint">{{ command.hint }}</q-item-label>
            </q-item-section>
          </q-item>
          <q-item v-if="filteredCommands.length === 0" dense>
            <q-item-section class="text-kobo-3">{{ t('workspacePage.commandPaletteEmpty') }}</q-item-section>
          </q-item>
        </q-list>
      </q-card>
    </q-dialog>
    <q-dialog v-model="renameDialogOpen" persistent>
      <q-card dark style="min-width: 320px;">
        <q-card-section>
          <div class="text-subtitle1">{{ t('workspacePage.renameSessionTitle') }}</div>
        </q-card-section>
        <q-card-section>
          <q-input
            v-model="renameValue"
            :label="t('workspacePage.sessionNameLabel')"
            dark
            dense
            autofocus
            @keyup.enter="handleRename"
          />
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat :label="t('common.cancel')" v-close-popup />
          <q-btn
            flat
            color="primary"
            :label="t('workspacePage.renameSession')"
            :disable="!renameValue.trim()"
            @click="handleRename"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </q-page>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useIsMobile } from 'src/composables/use-is-mobile'
import { useMistralOptions } from 'src/composables/use-mistral-options'
import { useSessionHandoff } from 'src/composables/use-session-handoff'
import { useTours } from 'src/composables/use-tours'
import { useWorktreeRestore } from 'src/composables/use-worktree-restore'
import { effortOptionsForModel } from 'src/constants/efforts'
import { MODEL_OPTION_DEFS, MODEL_OPTION_DEFS_BY_ENGINE } from 'src/constants/models'
import { PERMISSION_MODES_BY_ENGINE } from 'src/constants/permissionModes'
import { useDevServerStore } from 'src/stores/dev-server'
import { useLayoutStore } from 'src/stores/layout'
import { useParallelReviewStore } from 'src/stores/parallel-review'
import { useSprintStore } from 'src/stores/sprints'
import type { AgentSession } from 'src/stores/workspace'
import { useWorkspaceStore, WorkspaceActionError } from 'src/stores/workspace'
import { copyToClipboard } from 'src/utils/clipboard'
import { isTypingTarget, type PaletteEntry, rankCommands } from 'src/utils/command-palette'
import { useTimeAgo } from 'src/utils/formatters'
import { isWorkspacePane } from 'src/utils/split-workspace'
import { markInternalSprintTarget, workspaceNavigationPending } from 'src/utils/sprint-navigation'
import { getWhipRunningSessionId } from 'src/utils/whip-session'
import { workspacePageStyle } from 'src/utils/workspace-page-layout'
import { isBusyStatus, workspaceStatusKey } from 'src/utils/workspace-status'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import {
  resolveWorkflowPolicy,
  type WorkflowAction,
  type WorkflowMode,
  type WorkflowPolicy,
} from '../../../shared/workflow-policy'

// Load immediately; ActivityFeed tracks its own outstanding history requests.
const ActivityFeed = defineAsyncComponent(() => import('src/components/ActivityFeed.vue'))

import AgentBusyBanner from 'src/components/AgentBusyBanner.vue'
import AgentErrorBanner from 'src/components/AgentErrorBanner.vue'
import AskUserQuestionPanel from 'src/components/AskUserQuestionPanel.vue'
import ChatInput from 'src/components/ChatInput.vue'
import LatestThinkingPanel from 'src/components/LatestThinkingPanel.vue'
import PermissionRequestPanel from 'src/components/PermissionRequestPanel.vue'
import PinnedMessagesDialog from 'src/components/PinnedMessagesDialog.vue'
import QuotaBackoffBanner from 'src/components/QuotaBackoffBanner.vue'
import SessionProgressPanel from 'src/components/SessionProgressPanel.vue'
import StaleSessionBanner from 'src/components/StaleSessionBanner.vue'
import WaitingMessagesPanel from 'src/components/WaitingMessagesPanel.vue'
import WakeupBanner from 'src/components/WakeupBanner.vue'
import WorkspaceHistorySearch from 'src/components/WorkspaceHistorySearch.vue'
import WorkspacePreview from 'src/components/WorkspacePreview.vue'
import WorkspaceSlackChannel from 'src/components/WorkspaceSlackChannel.vue'
import WorkspaceToolbarSelectors from 'src/components/WorkspaceToolbarSelectors.vue'
import WorkspaceWhipControl from 'src/components/WorkspaceWhipControl.vue'
import WorktreeKeptAiNotice from 'src/components/WorktreeKeptAiNotice.vue'
import { pendingTickets } from '../../../shared/ticket-group'

const $q = useQuasar()
const { isMobile } = useIsMobile()
const store = useWorkspaceStore()
const sprints = useSprintStore()
useSessionHandoff(computed(() => store.selectedWorkspaceId))
const { restoreWorktree } = useWorktreeRestore()
const layout = useLayoutStore()
const devServerStore = useDevServerStore()
const { t } = useI18n()
const { timeAgo } = useTimeAgo()
const { runTour, scheduleAutoRun } = useTours()

// Re-armed on every selection: the auto-run only shows unseen steps, so a
// second workspace costs nothing and picks up steps the first one lacked.
// The delay lets the chat and panels render their anchors.
watch(
  () => store.selectedWorkspaceId,
  (id) => {
    if (id) scheduleAutoRun('workspace', 600)
  },
  { immediate: true },
)

function replayWorkspaceTour(): void {
  void runTour('workspace')
}

function statusLabel(status: string): string {
  const key = workspaceStatusKey(status)
  // Statut inconnu de ce build : on rend la valeur brute plutôt que rien —
  // un serveur plus récent reste lisible.
  return key ? t(key) : status
}

function workspaceStatusLabel(workspaceId: string, status: string): string {
  if (status === 'quota' && store.pendingQuotaBackoffs[workspaceId]?.reason === 'transient') {
    return t('workspaceStatus.retrying')
  }
  return statusLabel(status)
}

const statusColor = computed(() => {
  const ws = store.selectedWorkspace
  if (!ws) return 'kobo-3'
  const { id, status } = ws
  if (status === 'quota' && store.pendingQuotaBackoffs[id]?.reason === 'transient') return 'amber-9'
  if (['error', 'quota'].includes(status)) return 'red-9'
  if (status === 'awaiting-user') return 'amber-9'
  return isBusyStatus(status) ? 'green-9' : 'kobo-3'
})

const starting = ref(false)
const stopping = ref(false)
const historySearchOpen = ref(false)
const pinnedMessagesOpen = ref(false)
const commandPaletteOpen = ref(false)
const commandPaletteQuery = ref('')
const commandPaletteInput = ref<{ focus: () => void } | null>(null)
const previewRef = ref<InstanceType<typeof WorkspacePreview> | null>(null)
const chatInputRef = ref<{ focus: () => void } | null>(null)
const pendingWorkspaceUpdates = new Set<Promise<unknown>>()

function onWorkspaceShortcut(event: KeyboardEvent) {
  if (!(event.ctrlKey || event.metaKey)) return
  const key = event.key.toLowerCase()
  if (key === 'k') {
    // ⌘K reste global : c'est la convention, et l'ouvrir depuis un champ est
    // exactement ce qu'on attend d'une palette.
    event.preventDefault()
    commandPaletteQuery.value = ''
    commandPaletteOpen.value = true
    void nextTick().then(() => commandPaletteInput.value?.focus())
  } else if (key === 'f') {
    // ⌘F était intercepté MÊME pendant la rédaction d'un message : la
    // recherche du navigateur disparaissait sans explication.
    if (isTypingTarget(event.target)) return
    event.preventDefault()
    historySearchOpen.value = true
  }
}

const workspaceCommands = computed<PaletteEntry[]>(() => {
  const commands: PaletteEntry[] = [
    {
      id: 'focus-chat',
      label: t('workspacePage.commandFocusChat'),
      icon: 'chat',
      run: () => void nextTick().then(() => chatInputRef.value?.focus()),
    },
    {
      id: 'search-history',
      label: t('workspacePage.commandSearchHistory'),
      icon: 'search',
      run: () => {
        historySearchOpen.value = true
      },
    },
    {
      id: 'toggle-panel',
      label: t('workspacePage.commandTogglePanel'),
      icon: 'view_sidebar',
      run: () => layout.toggleRight(),
    },
  ]
  if (selectedWs.value && !selectedWs.value.archivedAt) {
    if (isBusyStatus(selectedWs.value.status)) {
      commands.push(
        {
          id: 'interrupt-agent',
          label: t('workspacePage.interrupt'),
          icon: 'pause',
          hint: t('workspacePage.interruptHint'),
          run: () => void handleInterrupt(),
        },
        { id: 'stop-agent', label: t('workspacePage.commandStopAgent'), icon: 'stop', run: () => void handleStop() },
      )
    } else {
      commands.push({
        id: 'start-agent',
        label: t('workspacePage.commandStartAgent'),
        icon: 'play_arrow',
        run: () => void handleStart(),
      })
    }
  }

  // Navigation. La palette ne sortait pas du workspace courant : ni réglages,
  // ni création, ni recherche globale n'y étaient atteignables.
  commands.push(
    {
      id: 'open-create',
      label: t('workspacePage.commandOpenCreate'),
      icon: 'add',
      run: () => void router.push({ name: 'create' }),
    },
    {
      id: 'open-settings',
      label: t('workspacePage.commandOpenSettings'),
      icon: 'settings',
      run: () => void router.push({ name: 'settings' }),
    },
    {
      id: 'open-search',
      label: t('workspacePage.commandOpenSearch'),
      icon: 'manage_search',
      run: () => void router.push({ name: 'search' }),
    },
    {
      id: 'open-notes',
      label: t('notes.title'),
      icon: 'sticky_note_2',
      run: () => void router.push({ name: 'notes' }),
    },
    {
      id: 'open-scratchpad',
      label: t('scratchpad.title'),
      icon: 'inventory_2',
      run: () => void router.push({ name: 'scratchpad' }),
    },
    {
      id: 'open-health',
      label: t('workspacePage.commandOpenHealth'),
      icon: 'monitor_heart',
      run: () => void router.push({ name: 'health' }),
    },
    {
      id: 'open-changelog',
      label: t('workspacePage.commandOpenChangelog'),
      icon: 'history',
      run: () => void router.push({ name: 'changelog' }),
    },
  )

  // Saut direct vers n'importe quel workspace non archivé — l'usage premier
  // d'une palette, et le seul qui manquait vraiment.
  for (const ws of store.workspaces) {
    if (ws.archivedAt) continue
    if (ws.id === store.selectedWorkspaceId) continue
    commands.push({
      id: `goto-${ws.id}`,
      label: ws.name,
      icon: 'folder_open',
      hint: `${t('workspacePage.commandGroupWorkspaces')} · ${ws.workingBranch}`,
      run: () => {
        void router.push({ name: 'workspace', params: { id: ws.id } })
      },
    })
  }

  return commands
})

// Classement approximatif partagé, testé dans `command-palette.test.ts`.
const filteredCommands = computed(() => rankCommands(commandPaletteQuery.value, workspaceCommands.value))

function runCommand(command: PaletteEntry): void {
  commandPaletteOpen.value = false
  command.run()
}

// Set while the workspace waits for the pull requests of other tickets.
const ticketBlock = computed(() =>
  store.selectedWorkspace?.archivedAt ? null : (store.selectedWorkspace?.ticketBlock ?? null),
)
const waitsFor = computed(() => pendingTickets(ticketBlock.value))

// True when the workspace has a brainstorm prompt waiting to be replayed —
// happens when the setup script crashed at creation time and the agent
// never received the original instructions. Surfacing the banner gives the
// user a one-click path to retry with the saved prompt.
const hasPendingInitialPrompt = computed(
  () =>
    !!store.selectedWorkspace?.initialPrompt &&
    store.selectedWorkspace.initialPrompt.length > 0 &&
    !isAgentRunning.value &&
    !store.selectedWorkspace?.archivedAt,
)

const descriptionDraft = ref<string>('')

watch(
  () => store.selectedWorkspace?.description ?? '',
  (val) => {
    descriptionDraft.value = val
  },
  { immediate: true },
)

async function saveDescription(): Promise<void> {
  if (!store.selectedWorkspace) return
  const next = descriptionDraft.value.trim()
  const current = store.selectedWorkspace.description ?? ''
  if (next === current) return // no-op
  if (next.length > 200) {
    $q.notify({ type: 'negative', message: t('workspace.descriptionTooLong'), position: 'top' })
    return
  }
  try {
    await store.updateWorkspaceDescription(store.selectedWorkspace.id, next.length > 0 ? next : null)
  } catch (err) {
    const message = err instanceof Error ? err.message : t('workspace.descriptionSaveFailed')
    $q.notify({ type: 'negative', message, position: 'top' })
  }
}

// Fields that deal with agent-spawn-time flags (--model, --effort, plan mode).
// When the user changes them while an agent is already running, the change
// doesn't affect the current turn — it's only picked up on the next spawn.
// We surface a small "pending" indicator until the workspace leaves its running
// state, at which point any new start will naturally consume the fresh values.
type SpawnField = 'model' | 'reasoningEffort' | 'agentPermissionMode'
const pendingSpawnChanges = ref<Set<SpawnField>>(new Set())

const isAgentRunning = computed(() => isBusyStatus(store.selectedWorkspace?.status))

watch(isAgentRunning, (running) => {
  if (!running) pendingSpawnChanges.value = new Set()
})

watch(
  () => store.selectedWorkspaceId,
  (newId) => {
    pendingSpawnChanges.value = new Set()
    if (newId) void store.fetchPendingWakeup(newId)
  },
  { immediate: true },
)

function markSpawnFieldPending(field: SpawnField): void {
  if (!isAgentRunning.value) return
  const next = new Set(pendingSpawnChanges.value)
  next.add(field)
  pendingSpawnChanges.value = next
}

function trackWorkspaceUpdate(promise: Promise<unknown>) {
  pendingWorkspaceUpdates.add(promise)
  promise.finally(() => {
    pendingWorkspaceUpdates.delete(promise)
  })
}

async function waitForPendingWorkspaceUpdates() {
  if (pendingWorkspaceUpdates.size === 0) return
  await Promise.allSettled([...pendingWorkspaceUpdates])
}

async function handleStart() {
  if (!store.selectedWorkspaceId) return
  starting.value = true
  try {
    await waitForPendingWorkspaceUpdates()
    if (ticketBlock.value) await store.startBlockedWorkspace(store.selectedWorkspaceId)
    else await store.startWorkspace(store.selectedWorkspaceId)
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('workspacePage.startFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    starting.value = false
  }
}

const interrupting = ref(false)
const unarchiving = ref(false)

async function handleUnarchive() {
  if (!store.selectedWorkspaceId || unarchiving.value) return
  const id = store.selectedWorkspaceId
  unarchiving.value = true
  try {
    await store.unarchiveWorkspace(id)
    $q.notify({ type: 'positive', message: t('workspacePage.unarchived'), position: 'top', timeout: 3000 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('workspacePage.unarchiveFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    unarchiving.value = false
  }
}

async function handleInterrupt() {
  if (!store.selectedWorkspaceId) return
  interrupting.value = true
  try {
    await store.interruptAgent(store.selectedWorkspaceId)
    $q.notify({ type: 'info', message: t('workspacePage.interrupted'), position: 'top', timeout: 3000 })
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('workspacePage.interruptFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    interrupting.value = false
  }
}

async function handleStop() {
  if (!store.selectedWorkspaceId) return
  stopping.value = true
  try {
    await store.stopWorkspace(store.selectedWorkspaceId)
  } catch (e) {
    const msg = e instanceof Error ? e.message : t('workspacePage.stopFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  } finally {
    stopping.value = false
  }
}

// All selectors below are driven by the active workspace's engine id (a
// fixed value, set at creation). Falling back to Claude's full lists when the
// engine id is unknown keeps existing workspaces working through any future
// schema change.
const currentEngineId = computed<string>(() => store.selectedWorkspace?.engine ?? 'claude-code')

const nativeConfigurationOpen = ref(false)
const nativeOptions = useMistralOptions(() => ({
  engine: currentEngineId.value,
  workspaceId: store.selectedWorkspaceId ?? undefined,
  model: store.selectedWorkspace?.model ?? 'auto',
  reasoningEffort: store.selectedWorkspace?.reasoningEffort,
  agentPermissionMode: store.selectedWorkspace?.agentPermissionMode ?? 'interactive',
  enabled: nativeConfigurationOpen.value,
}))

const modelOptions = computed(() => {
  if (currentEngineId.value === 'mistral-vibe') return nativeOptions.models
  const defs = MODEL_OPTION_DEFS_BY_ENGINE[currentEngineId.value] ?? MODEL_OPTION_DEFS
  return defs.map((option) => ({ label: t(option.i18nLabelKey), value: option.value }))
})

const reasoningOptions = computed(() => {
  if (currentEngineId.value === 'mistral-vibe') return nativeOptions.efforts
  const defs = effortOptionsForModel(currentEngineId.value, store.selectedWorkspace?.model ?? 'auto')
  return defs.map((d) => ({
    label: formatReasoningLabel(t(d.i18nLabelKey)),
    value: d.value,
  }))
})

const permissionModeOptions = computed(() => {
  const supported = PERMISSION_MODES_BY_ENGINE[currentEngineId.value] ?? PERMISSION_MODES_BY_ENGINE['claude-code']
  return supported.map((mode) => ({
    label: t(`agentPermissionMode.${mode}`),
    value: mode,
    // Returning to Plan is allowed; the loop will pause before execution.
    disable: false,
  }))
})

const currentModel = computed({
  get: () => store.selectedWorkspace?.model ?? 'auto',
  set: (val: string) => {
    if (store.selectedWorkspaceId) {
      markSpawnFieldPending('model')
      trackWorkspaceUpdate(store.updateModel(store.selectedWorkspaceId, val))
    }
  },
})

const currentReasoningEffort = computed({
  get: () => {
    const effort = store.selectedWorkspace?.reasoningEffort ?? 'auto'
    if (currentEngineId.value === 'codex' && !reasoningOptions.value.some((option) => option.value === effort))
      return 'auto'
    return effort
  },
  set: (val: string) => {
    if (store.selectedWorkspaceId) {
      markSpawnFieldPending('reasoningEffort')
      trackWorkspaceUpdate(store.updateReasoningEffort(store.selectedWorkspaceId, val))
    }
  },
})

function formatReasoningLabel(label: string): string {
  const separatorIndex = label.indexOf(':')
  if (separatorIndex >= 0) return label.slice(separatorIndex + 1).trim()
  return label
}

type AgentPermissionModeValue = 'plan' | 'bypass' | 'strict' | 'interactive'

const currentWorkflowPolicy = computed<WorkflowPolicy>(() =>
  resolveWorkflowPolicy(store.selectedWorkspace?.workflowPolicy),
)

/**
 * The backend refuses a change while a controller is alive: the running session
 * already carries these preferences in a prompt that cannot be revoked. Showing
 * the selectors disabled explains that up front instead of failing after a click.
 */
const workflowPolicyLocked = computed(() => isAgentRunning.value)

async function setWorkflowMode(action: WorkflowAction, mode: WorkflowMode): Promise<void> {
  const id = store.selectedWorkspaceId
  if (!id || currentWorkflowPolicy.value[action] === mode) return
  try {
    await store.updateWorkflowPolicy(id, { [action]: mode })
  } catch (err) {
    // A session may have started between the render and the click.
    const busy = err instanceof WorkspaceActionError && err.code === 'workspace-busy'
    $q.notify({ type: 'negative', message: busy ? t('workflow.locked') : t('workflow.updateFailed') })
  }
}

const currentPermissionMode = computed<AgentPermissionModeValue>({
  get: () => store.selectedWorkspace?.agentPermissionMode ?? 'bypass',
  set: (val: AgentPermissionModeValue) => {
    if (store.selectedWorkspaceId) {
      markSpawnFieldPending('agentPermissionMode')
      trackWorkspaceUpdate(store.updateAgentPermissionMode(store.selectedWorkspaceId, val))
    }
  },
})

const route = useRoute()
const router = useRouter()

const selectedId = computed(() => store.selectedWorkspaceId)
const selectedWs = computed(() => store.selectedWorkspace)

const sessions = computed(() => store.sessions)
const whipRunningSessionId = computed(() => {
  const workspace = selectedWs.value
  if (
    !workspace ||
    store.isParallelReviewSession(workspace.id, store.selectedSessionId) ||
    !isBusyStatus(workspace.status)
  )
    return null
  return getWhipRunningSessionId(workspace.id, store.sessions)
})
const selectedSession = computed(() => store.sessions.find((session) => session.id === store.selectedSessionId) ?? null)
const selectedSessionModel = computed(() => selectedSession.value?.model ?? null)
const activeSessionModelLabel = computed(
  () =>
    modelOptions.value.find((option) => option.value === selectedSessionModel.value)?.label ??
    selectedSessionModel.value,
)
const toolbarActiveSessionModelLabel = computed(() =>
  selectedSession.value?.status === 'running' && selectedSessionModel.value !== null
    ? activeSessionModelLabel.value
    : null,
)
const focusEventId = computed(() => {
  // Consuming a history target replaces the URL, which would cancel a pending shortcut.
  if (workspaceNavigationPending.value) return
  const { eventId, session } = route.query
  const id = selectedId.value
  if (!id || id !== route.params.id || typeof eventId !== 'string' || store.loadingSessions[id]) return
  if (!session || session === store.selectedSessionId) return eventId
})

function replaceSessionQuery(session = route.query.session) {
  const query = { ...route.query, session, eventId: undefined, sprint: sprints.query.sprint }
  const clearMarker = store.selectedWorkspaceId
    ? markInternalSprintTarget(store.selectedWorkspaceId, query.sprint)
    : () => {}
  void router.replace({ query, hash: route.hash, state: { koboSprintContext: true } }).finally(clearMarker)
}

function clearHistoryFocus(eventId: string) {
  if (route.query.eventId === eventId) replaceSessionQuery()
}

const selectedSessionId = computed({
  get: () => store.selectedSessionId,
  set: (val: string | null) => {
    if (val === '__new__') {
      handleCreateSession()
      return
    }
    if (!val) return
    replaceSessionQuery(val)
  },
})

const sessionOptions = computed(() => {
  const opts = store.sessions.map((s: AgentSession, idx: number) => ({
    label: `${s.name ?? t('workspacePage.session', { n: store.sessions.length - idx })}${s.role === 'parallel-review' ? ` · ${t('parallelReview.title')}` : ''}`,
    value: s.id,
    caption: s.engine
      ? `${s.engine === 'codex' ? t('workspacePage.engineCodex') : s.engine === 'mistral-vibe' ? t('workspacePage.engineMistral') : t('workspacePage.engineClaude')} · ${timeAgo(s.startedAt)}`
      : timeAgo(s.startedAt),
    isSession: true,
  }))
  return [...opts, { label: t('workspacePage.newSession'), value: '__new__', caption: '', isSession: false }]
})

const renameDialogOpen = ref(false)
const renameTarget = ref<{ id: string } | null>(null)
const renameValue = ref('')
const creatingSession = ref(false)

function copyEngineSessionId(sessionId: string) {
  const session = store.sessions.find((s) => s.id === sessionId)
  if (!session?.engineSessionId) {
    $q.notify({ type: 'warning', message: t('workspacePage.noEngineSessionId'), position: 'top' })
    return
  }
  void copyToClipboard($q, t, session.engineSessionId)
}

function openRenameDialog(sessionId: string, currentLabel: string) {
  const session = store.sessions.find((s) => s.id === sessionId)
  if (!session) return
  renameTarget.value = { id: sessionId }
  renameValue.value = session.name ?? currentLabel
  renameDialogOpen.value = true
}

function sessionCanBeDeleted(sessionId: string): boolean {
  const review = useParallelReviewStore().statuses[store.selectedWorkspaceId ?? '']
  if (
    review?.reviewSessionId === sessionId &&
    ['reviewing', 'closing', 'ready', 'dispatching', 'unknown', 'blocked'].includes(review.phase)
  )
    return false
  return store.sessions.find((session) => session.id === sessionId)?.status !== 'running'
}

function confirmDeleteSession(sessionId: string) {
  const session = store.sessions.find((item) => item.id === sessionId)
  if (!session || !store.selectedWorkspaceId) return
  $q.dialog({
    title: t('workspacePage.deleteSessionTitle'),
    message: t('workspacePage.deleteSessionConfirm'),
    cancel: true,
    persistent: true,
    color: 'negative',
  }).onOk(() => {
    void store.deleteSession(store.selectedWorkspaceId!, sessionId).catch((err) => {
      $q.notify({
        type: 'negative',
        message: err instanceof Error ? err.message : t('workspacePage.deleteSessionFailed'),
        position: 'top',
      })
    })
  })
}

async function handleRename() {
  if (!renameTarget.value || !store.selectedWorkspaceId) return
  try {
    await store.renameSession(store.selectedWorkspaceId, renameTarget.value.id, renameValue.value.trim())
  } catch (err) {
    console.error('[WorkspacePage] renameSession failed:', err)
    $q.notify({ type: 'negative', message: t('workspacePage.renameFailed'), position: 'top' })
  } finally {
    renameDialogOpen.value = false
  }
}

async function handleCreateSession() {
  if (!store.selectedWorkspaceId) return
  creatingSession.value = true
  try {
    await store.createSession(store.selectedWorkspaceId)
  } catch (e) {
    console.error('[WorkspacePage] createSession failed:', e)
    // Prefer the server's actionable error message (e.g. "agent already running",
    // "workspace archived") falling back to a localized generic label.
    const serverMsg = e instanceof Error ? e.message : null
    $q.notify({
      type: 'negative',
      message: serverMsg ?? t('workspacePage.createSessionFailed'),
      position: 'top',
      timeout: 0,
    })
  } finally {
    creatingSession.value = false
  }
}

onMounted(() => {
  window.addEventListener('keydown', onWorkspaceShortcut)
})

let unmounted = false
onUnmounted(() => {
  unmounted = true
  store.cancelSessionReads()
  window.removeEventListener('keydown', onWorkspaceShortcut)
})

watch(
  [() => route.params.id, () => route.query.session],
  async ([id, session], [, previousSession], onCleanup) => {
    // Cancel only this navigation's read, even when returning to the displayed session.
    const read = new AbortController()
    onCleanup(() => read.abort())
    const target = typeof session === 'string' ? session : undefined
    if (typeof id !== 'string') {
      store.cancelSessionReads()
      store.selectedWorkspaceId = null
      store.selectedSessionId = null
      store.sessions = []
      store.tasks = []
    } else if (id !== store.selectedWorkspaceId) {
      const details = await store.selectWorkspace(id, target, read)
      // Changing only the session does not invalidate the workspace's existence check.
      if (details === false && !unmounted && route.params.id === id && store.selectedWorkspaceId === id) {
        $q.notify({ type: 'warning', message: t('sprints.workspaceMissing') })
        await router.replace({ name: 'workspace', query: sprints.query })
        return
      }
    } else if (target ? target !== store.selectedSessionId : previousSession && !store.selectedSessionId) {
      // A drawer click can clear the target before the first list populated the workspace.
      await store.fetchSessions(id, target, read)
    }
    if (read.signal.aborted) return
    if (
      typeof id === 'string' &&
      typeof session === 'string' &&
      route.params.id === id &&
      route.query.session === session &&
      !store.sessionsErrors[id] &&
      !store.sessions.some((item) => item.id === session)
    ) {
      $q.notify({ type: 'warning', message: t('sprints.sessionMissing'), position: 'top' })
    }
  },
  { immediate: true },
)

// Defer automatic URL updates while an explicit navigation can still win or fail.
const settledSelection = computed<string | null | undefined>((previous) =>
  workspaceNavigationPending.value ? previous : store.selectedSessionId,
)
watch(settledSelection, (id, previous) => {
  if (id && previous && route.query.session === previous && route.params.id === store.selectedWorkspaceId)
    selectedSessionId.value = id
})

// Redirect to the home (workspace list) when the workspace we're viewing
// disappears — happens on archive (manual click, PR-merge auto-archive,
// archive from another tab) or delete. Both flows null `selectedWorkspaceId`
// in the store; we watch that here so every archive source ends up on home.
watch(
  () => store.selectedWorkspaceId,
  (id) => {
    if (id === null && route.params.id) {
      router.push({ name: 'workspace' })
    }
  },
)
</script>

<style lang="scss" scoped>
.wp-empty {
  display: grid;
  place-items: center;
  padding: var(--kobo-space-3xl) var(--kobo-space-lg);
  overflow: auto;
}
.wp-empty__content {
  width: 100%;
  max-width: 560px;
  padding: var(--kobo-space-2xl);
  background: var(--kobo-surface);
  border: 1px solid var(--kobo-border);
  border-radius: var(--kobo-radius-sm);
}
.wp-empty h1 { margin: var(--kobo-space-lg) 0 var(--kobo-space-sm); font-size: 24px; font-weight: 600; line-height: 1.3; }
.wp-empty p { margin: 0 0 var(--kobo-space-2xl); color: var(--kobo-text-3); font-size: 14px; line-height: 1.6; }
.wp-empty__actions { display: flex; flex-wrap: wrap; gap: var(--kobo-space-sm); }
.wp-empty__actions :deep(.q-btn) { min-height: 40px; flex: 1 1 210px; }
@media (max-width: 599px) {
  .wp-empty__content { padding: var(--kobo-space-lg); }
  .wp-empty__actions :deep(.q-btn) { flex-basis: 100%; }
}
.wp-title {
  flex: 1 1 0;
  min-width: 0;
  justify-content: flex-start;
  :deep(.q-btn__content) { flex-wrap: nowrap; min-width: 0; justify-content: flex-start; }
}
.wp-status, .wp-configure { flex-shrink: 0; white-space: nowrap; }
.wp-status, .wp-active-model { font-size: 10px; }
.wp-active-model { max-width: 180px; min-width: 0; }
.wp-toolbar-menu { width: 320px; max-width: calc(100vw - 24px); }
.wp-configuration-menu { padding: var(--kobo-space-sm) 0; }
.wp-configuration-menu :deep(.q-item) { padding: var(--kobo-space-xs) var(--kobo-space-lg); }
.wp-configuration-menu :deep(.q-field) { font-size: 13px; }
.wp-configuration-menu :deep(.q-field__label) { color: var(--kobo-text-3); }
.wp-header > .q-btn { flex-shrink: 0; }
.wp-header > .wp-title { flex-shrink: 1; }

.wp-header {
  min-height: 48px;
  background-color: var(--kobo-bg-deep);
  border-bottom: 1px solid var(--kobo-border-subtle);
}

.command-palette-card {
  width: min(520px, calc(100vw - 32px));
}

.palette-hint {
  font-family: var(--kobo-font-mono);
  font-size: 11px;
  color: var(--kobo-text-3);
}

.palette-shortcut-hint {
  font-family: var(--kobo-font-mono);
  font-size: 11px;
  color: var(--kobo-text-3);
  background-color: var(--kobo-surface-2);
  border: 1px solid var(--kobo-border-subtle);
  border-radius: var(--kobo-radius-sm);
}

.wp-archived-banner {
  background-color: rgba(255, 255, 255, 0.03);
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}

.wp-purged-banner {
  background-color: rgba(245, 158, 11, 0.08);
  border-bottom: 1px solid rgba(245, 158, 11, 0.18);
}

.wp-pending-prompt-banner {
  background-color: rgba(245, 158, 11, 0.08);
  border-bottom: 1px solid rgba(245, 158, 11, 0.15);
}
</style>
