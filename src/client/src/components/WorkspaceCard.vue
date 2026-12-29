<template>
  <div
    data-testid="workspace-card"
    :data-workspace-id="workspace.id"
    class="wl-item cursor-pointer q-pa-sm q-mx-xs rounded-borders"
    :class="{ 'wl-item--selected': selected, 'wl-item--archived': variant === 'archived', 'wl-item--multi-selected': multiSelected }"
    role="option"
    tabindex="0"
    :aria-selected="selectionMode ? !!multiSelected : selected"
    :aria-description="statusLabel"
    :style="[
      { borderLeft: `3px solid ${borderColor}` },
      workspace.favoritedAt ? { borderBottom: '2px solid var(--kobo-warning)' } : {},
    ]"
    @click="selectCard($event)"
    @keydown.enter.prevent="selectCard($event)"
    @keydown.space.prevent="selectCard($event)"
    @pointerdown="startHold"
    @pointermove="moveHold"
    @pointerup="cancelHold"
    @pointercancel="cancelHold"
    @pointerleave="cancelHold"
    @touchstart.capture.stop
    @contextmenu.capture="onContextMenu"
    @contextmenu.prevent
  >
    <q-icon v-if="multiSelected" name="check_circle" color="primary" class="float-right" />
    <WorkspaceContextMenu
      ref="contextMenu"
      :workspace="workspace"
      :archived="variant === 'archived'"
      @rename="emit('rename', $event)"
      @edit-description="emit('editDescription', $event)"
      @copy-path="emit('copyPath', $event)"
      @copy-id="emit('copyId', $event)"
      @open-editor="emit('openEditor', $event)"
      @open-file-manager="emit('openFileManager', $event)"
      @run-setup="emit('runSetup', $event)"
      @toggle-favorite="emit('toggleFavorite', $event)"
      @manage-tags="emit('manageTags', $event)"
      @notifications="emit('notifications', $event)"
      @duplicate="emit('duplicate', $event)"
      @archive="(ws, ev) => emit('archive', ws, ev)"
      @unarchive="(ws, ev) => emit('unarchive', ws, ev)"
      @purge-worktree="(ws, ev) => emit('purgeWorktree', ws, ev)"
      @restore-worktree="(ws) => emit('restoreWorktree', ws)"
      @delete="(ws, ev) => emit('delete', ws, ev)"
    />
    <div class="col" style="min-width: 0;">
      <div class="row items-center no-wrap q-gutter-xs">
        <WorkspaceDrawerIndicators :workspace="workspace" />
        <div
          class="wl-item-name text-body2 text-kobo-1 ellipsis"
          :style="nameStyle"
        >
          {{ workspace.name }}
          <q-tooltip>{{ workspace.name }}</q-tooltip>
        </div>
        <!-- Touch only: the long press starts the bulk selection and the touch context menu is suppressed, so this is the way in. -->
        <q-btn
          v-if="hasTouch && !selectionMode"
          data-testid="workspace-card-menu-button"
          class="q-ml-auto text-kobo-3"
          flat
          dense
          round
          size="sm"
          icon="more_vert"
          :aria-label="t('workspaceList.a11y.actions')"
          @pointerdown.stop
          @click.stop="openMenu"
          @keydown.enter.prevent.stop="openMenu"
          @keydown.space.prevent.stop="openMenu"
        />
      </div>
      <div
        v-if="workspace.agentDescription || workspace.description"
        class="text-caption text-kobo-3 ellipsis q-mt-xs"
        :title="workspace.agentDescription || workspace.description || undefined"
        style="max-width: 100%; font-size: 11px;"
      >
        {{ workspace.agentDescription || workspace.description }}
      </div>
      <AutoLoopChip :workspace="workspace" class="q-mt-xs" />
      <div v-if="waitsFor" class="text-caption text-kobo-3 q-mt-xs">
        <q-icon name="hourglass_empty" aria-hidden="true" />
        {{ $t('ticketGroup.waitsFor', { tickets: waitsFor }) }}
      </div>
      <div v-if="waitingCount" class="text-caption text-kobo-3 q-mt-xs">
        <q-icon name="mark_email_unread" aria-hidden="true" />
        {{ $t('waitingMessages.count', waitingCount) }}
      </div>
      <!-- The attention group wants every label; the other groups only want an
           in-flight CI recap. Deliberate, documented in WorkspaceAttentionLabels. -->
      <WorkspaceAttentionLabels v-if="showsSignals" :workspace="workspace" :ci-recap-only="variant !== 'attention'" />
      <div v-if="variant === 'running'" class="text-caption q-mt-xs">
        <span class="text-green-4">{{ statusLabel }}</span>
        <span class="q-ml-xs text-kobo-3">&middot; {{ timeAgo(workspace.updatedAt) }}</span>
      </div>
      <div v-else-if="variant === 'idle'" class="wl-item-meta text-caption text-kobo-3">
        <template v-if="showsStatusInIdle">{{ statusLabel }} &middot; </template>{{ timeAgo(workspace.updatedAt) }}
      </div>
      <div v-else-if="variant === 'archived'" class="wl-item-meta text-caption text-kobo-3">
        {{ t('workspaceList.archived') }} {{ timeAgo(workspace.archivedAt!) }}
      </div>
      <div v-if="showProjectChip || workspace.tags.length > 0" class="row q-gutter-xs q-mt-xs">
        <q-chip
          v-if="showProjectChip"
          dense
          size="sm"
          :color="projectColorFor(workspace) ?? 'kobo-hover'"
          :text-color="projectTextColorFor(workspace)"
          :label="projectNameFor(workspace)"
        />
        <q-chip
          v-for="tag in workspace.tags"
          :key="tag"
          dense
          size="sm"
          color="kobo-hover"
          text-color="kobo-1"
          :label="tag"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import AutoLoopChip from 'src/components/AutoLoopChip.vue'
import WorkspaceAttentionLabels from 'src/components/WorkspaceAttentionLabels.vue'
import WorkspaceContextMenu from 'src/components/WorkspaceContextMenu.vue'
import WorkspaceDrawerIndicators from 'src/components/WorkspaceDrawerIndicators.vue'
import { useWaitingMessagesStore } from 'src/stores/waiting-messages'
import type { Workspace } from 'src/stores/workspace'
import { useTimeAgo } from 'src/utils/formatters'
import { projectColorFor, projectNameFor, projectTextColorFor } from 'src/utils/project-color'
import { workspaceStatusKey } from 'src/utils/workspace-status'
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { pendingTickets } from '../../../shared/ticket-group'
import { showsDrawerSignals } from '../../../shared/workspace-notifications'

const props = defineProps<{
  workspace: Workspace
  variant: 'attention' | 'running' | 'idle' | 'archived'
  selected: boolean
  multiSelected?: boolean
  selectionMode?: boolean
  /** Show the project in flat view and for a child displayed under another project. */
  showProjectChip: boolean
  /** Only the attention variant computes its border from the PR snapshot. */
  borderColor: string
}>()

const emit = defineEmits<{
  select: [id: string]
  toggleSelection: [id: string]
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

let holdTimer: ReturnType<typeof setTimeout> | undefined
let holdOrigin: { x: number; y: number; id: number } | undefined
let suppressClick = false
let touchInteraction = false
function cancelHold() {
  clearTimeout(holdTimer)
  holdTimer = undefined
  holdOrigin = undefined
  document.removeEventListener('scroll', cancelHold, true)
  window.removeEventListener('blur', cancelHold)
}
function startHold(event: PointerEvent) {
  cancelHold()
  suppressClick = false
  touchInteraction = event.pointerType === 'touch'
  if (event.button !== 0 || !event.isPrimary) return
  holdOrigin = { x: event.clientX, y: event.clientY, id: event.pointerId }
  document.addEventListener('scroll', cancelHold, true)
  window.addEventListener('blur', cancelHold)
  holdTimer = setTimeout(() => {
    cancelHold()
    suppressClick = true
    if (!props.multiSelected) emit('toggleSelection', props.workspace.id)
  }, 1000)
}
function moveHold(event: PointerEvent) {
  if (
    holdOrigin &&
    (event.pointerId !== holdOrigin.id || Math.hypot(event.clientX - holdOrigin.x, event.clientY - holdOrigin.y) > 10)
  )
    cancelHold()
}
function onContextMenu(event: Event) {
  if (touchInteraction) {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
}
onBeforeUnmount(cancelHold)

function selectCard(event: MouseEvent | KeyboardEvent) {
  if (event.type === 'click' && suppressClick) {
    suppressClick = false
    event.preventDefault()
    return
  }
  if (props.selectionMode || event.ctrlKey || event.metaKey) {
    event.preventDefault()
    emit('toggleSelection', props.workspace.id)
  } else emit('select', props.workspace.id)
}

const { t } = useI18n()
const $q = useQuasar()
const hasTouch = computed(() => $q.platform?.has?.touch ?? false)
const contextMenu = ref<InstanceType<typeof WorkspaceContextMenu> | null>(null)

// Anchor the shared menu under the button: a keyboard-generated click carries no usable pointer position.
function openMenu(event: Event) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  contextMenu.value?.show({ clientX: rect.left + rect.width / 2, clientY: rect.bottom })
}
const { timeAgo } = useTimeAgo()

const statusLabel = computed(() => {
  const key = workspaceStatusKey(props.workspace.status)
  return key ? t(key) : props.workspace.status
})

// The archived variant deliberately drops the unread emphasis: an archived
// workspace has nothing left to read.
// A drawer-muted workspace shows no unread emphasis and no attention labels (stored state is untouched).
const waitingMessages = useWaitingMessagesStore()
const waitingCount = computed(() => waitingMessages.waiting[props.workspace.id]?.count ?? 0)
const waitsFor = computed(() => pendingTickets(props.workspace.ticketBlock))
const showsSignals = computed(() => showsDrawerSignals(props.workspace.notificationPrefs))

// Only a drawer-muted workspace can sit in the idle group with a non-idle status; its status must stay readable.
const showsStatusInIdle = computed(() => !['completed', 'idle', 'created'].includes(props.workspace.status))

const nameStyle = computed(() =>
  props.variant === 'archived'
    ? { maxWidth: '400px' }
    : {
        fontWeight: showsSignals.value && props.workspace.hasUnread ? 700 : 400,
        opacity: showsSignals.value && props.workspace.hasUnread ? 1 : 0.75,
        maxWidth: '400px',
      },
)
</script>

<style lang="scss" scoped>
.wl-item {
  background-color: var(--kobo-surface);
  position: relative;
  transition: background-color 0.15s, box-shadow 0.15s;
  margin-bottom: 4px;

  &:last-child { margin-bottom: 0; }
  &:hover { background-color: var(--kobo-hover); }
  &--selected {
    background-color: var(--kobo-hover);
    /* rgba() stays literal (not tokenizable without color-mix(), unsupported on
       the safari14 build target) — this is --kobo-accent's RGB, the AA-corrected
       value from the design-system remediation, not the pre-fix accent. Keep in
       sync with design-tokens.scss if that changes. */
    outline: 1.5px solid rgba(102, 95, 221, 0.95);
    box-shadow: 0 0 0 1px rgba(102, 95, 221, 0.3), 0 2px 8px rgba(102, 95, 221, 0.25);

    &:hover { background-color: var(--kobo-hover); }

    .wl-item-name {
      color: var(--kobo-text) !important;
      opacity: 1 !important;
    }
  }
}

.wl-item-action {
  position: absolute;
  top: 4px;
  right: 4px;
}

.wl-item--archived .wl-item-action {
  opacity: 0;
  transition: opacity 0.15s;
}

.wl-item--archived:hover .wl-item-action {
  opacity: 1;
}

.wl-item-unarchive { right: 28px; }
.wl-item-delete { right: 4px; }

.wl-item--archived {
  opacity: 0.6;
  background-color: var(--kobo-surface-2);

  &:hover { opacity: 0.85; }
  &.wl-item--selected { opacity: 1; }
}
.wl-item { user-select: none; -webkit-touch-callout: none; }
.wl-item--multi-selected { outline: 2px solid var(--q-primary); outline-offset: -2px; }
</style>
