<template>
  <div class="workspace-list row column full-height" data-tour="workspace-list">
    <!-- Header -->
    <div class="workspace-list-header row items-center q-pl-md q-pr-xs q-py-sm">
      <span class="workspace-list-title text-caption text-uppercase text-weight-bold text-kobo-3 ellipsis">
        {{ $t('workspaceList.title') }}
      </span>
      <div class="workspace-list-actions items-center justify-end row">
        <q-badge
            v-if="wsStore.connected"
            rounded
            color="positive"
            class="q-ml-xs"
        />
        <q-badge
            v-else
            rounded
            color="negative"
            class="q-ml-xs"
        />
        <q-btn
            flat
            round
            dense
            icon="search"
            size="sm"
            color="kobo-2"
            :aria-label="$t('search.tooltip')"
            @click="goToSearch"
        >
          <q-tooltip>{{ $t('search.tooltip') }}</q-tooltip>
        </q-btn>
        <q-btn
            flat
            round
            dense
            icon="dashboard"
            size="sm"
            color="kobo-2"
            :aria-label="$t('dashboard.tooltip')"
            data-tour="dashboard"
            @click="goToDashboard"
        >
          <q-tooltip>{{ $t('dashboard.tooltip') }}</q-tooltip>
        </q-btn>
        <q-btn
            flat
            round
            dense
            icon="sticky_note_2"
            size="sm"
            color="kobo-2"
            data-tour="notes"
            :aria-label="notes.unread ? $t('notes.tooltipUnread', { count: notes.unread }, notes.unread) : $t('notes.tooltip')"
            @click="goToNotes"
        >
          <q-badge v-if="notes.unread" floating color="primary" :label="notes.unread > 99 ? '99+' : notes.unread" />
          <q-tooltip>{{ notes.unread ? $t('notes.tooltipUnread', { count: notes.unread }, notes.unread) : $t('notes.tooltip') }}</q-tooltip>
        </q-btn>
        <q-btn
            flat
            round
            dense
            icon="monitor_heart"
            size="sm"
            color="kobo-2"
            data-tour="health"
            :aria-label="$t('health.tooltip')"
            @click="goToHealth"
        >
          <q-tooltip>{{ $t('health.tooltip') }}</q-tooltip>
        </q-btn>
        <q-btn
            flat
            round
            dense
            icon="history_edu"
            size="sm"
            color="kobo-2"
            :aria-label="$t('changelog.tooltip')"
            @click="goToChangelog"
        >
          <q-tooltip>{{ $t('changelog.tooltip') }}</q-tooltip>
        </q-btn>
        <q-btn
            flat
            round
            dense
            icon="settings"
            size="sm"
            color="kobo-2"
            data-tour="settings"
            :aria-label="$t('settings.title')"
            @click="goToSettings"
        >
          <q-tooltip>{{ $t('settings.title') }}</q-tooltip>
        </q-btn>
        <HelpMenu />
        <q-btn
            flat
            round
            dense
            icon="add"
            size="sm"
            color="kobo-2"
            data-tour="create-workspace"
            :aria-label="$t('createPage.title')"
            @click="goToCreate"
        >
          <q-tooltip>{{ $t('createPage.title') }}</q-tooltip>
        </q-btn>
      </div>
    </div>

    <!-- Search -->
    <div class="q-px-md q-pb-sm row items-center no-wrap q-gutter-xs">
      <q-input
        v-model="searchQuery"
        dense
        dark
        :placeholder="$t('common.search')"
        class="wl-search rounded-borders col"
        borderless
        data-tour="search"
      >
        <template #prepend>
          <q-icon name="search" size="xs" color="kobo-3" />
        </template>
      </q-input>
      <WorkspaceSortMenu v-model="workspaceSort" />
      <WorkspaceTagFilterMenu v-model="tagFilter" :tags="availableTags" />
      <q-btn
        :icon="favoritesOnly ? 'star' : 'star_outline'"
        :color="favoritesOnly ? 'amber-7' : 'kobo-3'"
        flat
        dense
        round
        size="sm"
        :aria-label="$t('workspace.showFavoritesOnly')"
        :aria-pressed="favoritesOnly"
        @click="favoritesOnly = !favoritesOnly"
      >
        <q-tooltip>{{ $t('workspace.showFavoritesOnly') }}</q-tooltip>
      </q-btn>
      <q-btn
        icon="inventory_2"
        :color="searchArchived ? 'primary' : 'kobo-3'"
        flat
        dense
        round
        size="sm"
        :aria-label="$t('workspace.searchArchivedToggle')"
        :aria-pressed="searchArchived"
        @click="searchArchived = !searchArchived"
      >
        <q-tooltip>{{ $t('workspace.searchArchivedToggle') }}</q-tooltip>
      </q-btn>
      <q-btn flat dense round size="sm" icon="campaign" color="kobo-3"
        :aria-label="$t('groupMessage.title')" data-tour="group-message" @click="openGroupMessage">
        <q-tooltip>{{ $t('groupMessage.title') }}</q-tooltip>
      </q-btn>
    </div>

    <q-separator dark />

    <WorkspaceBulkActions :workspaces="bulkSelection" @clear="selectedIds = []" @completed="removeBulkSelection" @message="openGroupMessageFromSelection" />
    <!-- Scrollable groups -->
    <div
      class="col overflow-auto"
      :role="projectGroups.length ? 'listbox' : 'region'"
      :aria-multiselectable="projectGroups.length ? 'true' : undefined"
      :aria-label="$t('workspaceList.a11y.list')"
      @keydown.down.prevent="moveFocus($event, 1)"
      @keydown.up.prevent="moveFocus($event, -1)"
    >
      <div v-for="group in projectGroups" :key="group.path" :class="{ 'wl-project-group': !flatten }"
        :role="flatten ? undefined : 'group'" :aria-label="flatten ? undefined : group.name">
        <h3 v-if="!flatten" class="wl-project-label" :title="group.path" aria-hidden="true">
          <q-icon name="folder" size="16px" :color="group.color ?? 'kobo-3'" aria-hidden="true" />
          <span class="ellipsis">{{ group.name }}</span>
        </h3>
        <div v-for="section in group.sections" :key="section.id" :data-section="section.id" class="wl-group q-mt-xs">
          <div
            class="wl-group-header row items-center q-px-md q-py-xs cursor-pointer non-selectable"
            role="group"
            tabindex="0"
            :aria-expanded="section.open"
            :aria-labelledby="`${drawerId}-label-${section.key} ${drawerId}-count-${section.key}`"
            @click="toggleSection(section.key, section.id)"
            @keydown.enter.self.prevent="toggleSection(section.key, section.id)"
            @keydown.space.self.prevent="toggleSection(section.key, section.id)"
          >
            <q-icon :name="section.open ? 'expand_more' : 'chevron_right'" size="xs" :color="section.iconColor" />
            <q-icon v-if="section.id === 'archived'" name="inventory_2" size="xs" color="kobo-3" class="q-ml-xs" />
            <span :id="`${drawerId}-label-${section.key}`" class="text-caption text-weight-bold q-ml-xs" :class="`text-${section.textColor}`">
              {{ $t(section.label) }}
            </span>
            <q-badge
              :id="`${drawerId}-count-${section.key}`"
              aria-hidden="true"
              :label="section.count"
              :color="section.badgeColor"
              :text-color="section.badgeText"
              class="q-ml-auto"
              style="font-size: 10px;"
            />
            <q-btn
              v-if="section.id === 'archived' && section.count" flat dense round size="xs" icon="delete_sweep"
              color="kobo-3" class="q-ml-xs" :aria-label="$t('workspaceList.deleteArchivedDialog.tooltip')"
              @click.stop="openBulkDeleteArchivedDialog(section.roots)"
            >
              <q-tooltip>{{ $t('workspaceList.deleteArchivedDialog.tooltip') }}</q-tooltip>
            </q-btn>
          </div>

          <!-- Dashboard actions target mounted cards, including those inside a folded section. -->
          <div :hidden="!section.open">
            <WorkspaceTreeBranch
              v-for="root in section.roots" :key="root.workspace.id" :branch="root"
              :collapsed="collapsedBranches" @expanded="setBranchExpanded"
              :query="section.id === 'archived' && !searchArchived ? '' : searchQuery"
            >
              <template #default="{ node: { workspace: ws, variant } }">
                <WorkspaceCard
                  :workspace="ws"
                  :variant="variant"
                  :selected="ws.id === store.selectedWorkspaceId"
                  :show-project-chip="flatten || ws.projectPath !== group.path"
                  :border-color="variant === 'attention' ? attentionBorderColor(ws) : cardBorders[variant]"
                  :multi-selected="selectedIds.includes(ws.id)"
                  :selection-mode="bulkSelection.length > 0"
                  @select="selectWorkspace"
                  @toggle-selection="toggleBulkSelection"
                  @rename="renameWorkspace"
                  @edit-description="editDescription"
                  @copy-path="copyWorktreePath"
                  @copy-id="copyWorkspaceId"
                  @open-editor="openInEditor"
                  @open-file-manager="openInFileManager"
                  @run-setup="runSetupScript"
                  @toggle-favorite="onToggleFavorite"
                  @manage-tags="onManageTags"
                  @notifications="onNotifications"
                  @duplicate="onDuplicate"
                  @archive="onArchiveClick"
                  @unarchive="onUnarchiveClick"
                  @purge-worktree="onPurgeWorktreeClick"
                  @restore-worktree="(ws) => restoreWorktree(ws.id)"
                  @delete="openDeleteDialog"
                />
              </template>
            </WorkspaceTreeBranch>
          </div>
        </div>
      </div>

      <!-- Failed load — NOT the same thing as an empty account. -->
      <div v-if="store.listLoadError" class="q-pa-lg text-center">
        <q-icon name="cloud_off" size="28px" class="text-negative" />
        <div class="text-caption text-negative q-mt-sm">{{ $t('workspaceList.loadFailed') }}</div>
        <div class="text-caption text-kobo-3 q-mt-xs">{{ store.listLoadError }}</div>
        <div class="text-caption text-kobo-3 q-mt-xs">{{ $t('workspaceList.loadFailedHint') }}</div>
        <q-btn
          dense
          flat
          no-caps
          class="q-mt-sm"
          icon="refresh"
          :label="$t('common.retry')"
          @click="store.retryLoadWorkspaces()"
        />
      </div>

      <!-- Empty state -->
      <div
        v-else-if="bulkVisibleWorkspaces.length === 0"
        class="q-pa-lg text-center text-kobo-3 text-caption"
      >
        <template v-if="store.loading">{{ $t('common.loading') }}</template>
        <template v-else-if="searchQuery">{{ $t('common.noResults', { query: searchQuery }) }}</template>
        <template v-else>{{ $t('workspaceList.noWorkspaces') }}</template>
      </div>
    </div>

    <q-separator dark />

    <ActivityDigest v-if="!isWorkspacePane" />

    <div v-if="showSprints" class="wl-sprint-bar row items-center no-wrap" data-tour="sprint-tabs">
      <q-btn flat dense round icon="settings" class="q-mx-xs" color="kobo-3" :aria-label="$t('sprints.manage')">
        <q-tooltip>{{ $t('sprints.manage') }}</q-tooltip>
        <q-menu dark anchor="top left" self="bottom left" :offset="[0, 8]" class="wl-sprint-menu">
          <div class="q-px-md q-pt-md q-pb-sm text-subtitle2">{{ $t('sprints.manage') }}</div>
          <div class="q-px-sm q-pb-sm">
            <q-btn flat no-caps icon="add" color="primary" class="full-width" align="left"
              :label="$t('sprints.create')" v-close-popup @click="manageSprints" />
          </div>
          <q-separator v-if="sprints.sprints.length" dark />
          <q-list class="wl-sprint-menu-list q-pa-sm">
            <q-item v-for="(sprint, index) in sprints.sprints" :key="sprint.id"
              class="wl-sprint-menu-item q-pa-sm" :class="{ 'wl-sprint-menu-item--active': sprints.active === sprint.id }">
              <q-item-section>
                <div class="row items-start no-wrap q-gutter-sm q-px-xs q-py-xs">
                  <span class="wl-sprint-menu-name col text-weight-medium">{{ sprint.name }}</span>
                  <q-icon v-if="sprints.active === sprint.id" name="check" color="primary" size="18px" aria-hidden="true" />
                </div>
                <div class="row items-center no-wrap">
                  <q-btn flat no-caps size="sm" icon="edit" :label="$t('sprints.rename')"
                    @click="renameSprint(sprint.id, sprint.name)" />
                  <q-space />
                  <q-btn flat round dense icon="arrow_upward" class="wl-sprint-menu-action" :disable="index === 0"
                    :aria-label="$t('sprints.moveUp')" @click="moveSprint(index, -1)">
                    <q-tooltip>{{ $t('sprints.moveUp') }}</q-tooltip>
                  </q-btn>
                  <q-btn flat round dense icon="arrow_downward" class="wl-sprint-menu-action" :disable="index === sprints.sprints.length - 1"
                    :aria-label="$t('sprints.moveDown')" @click="moveSprint(index, 1)">
                    <q-tooltip>{{ $t('sprints.moveDown') }}</q-tooltip>
                  </q-btn>
                  <q-btn flat round dense icon="delete_outline" color="negative" class="wl-sprint-menu-action q-ml-xs"
                    :aria-label="$t('sprints.delete')" @click="deleteSprint(sprint.id, sprint.name)">
                    <q-tooltip>{{ $t('sprints.delete') }}</q-tooltip>
                  </q-btn>
                </div>
              </q-item-section>
            </q-item>
          </q-list>
        </q-menu>
      </q-btn>
      <q-separator dark vertical inset />
      <q-tabs :model-value="sprints.active" dense no-caps align="left" mobile-arrows outside-arrows class="wl-sprint-tabs"
        @update:model-value="selectSprint">
        <q-tab :name="ALL_SPRINTS" :label="tabLabel(ALL_SPRINTS, $t('sprints.all'))" />
        <q-tab :name="NO_SPRINT" :label="tabLabel(NO_SPRINT, $t('sprints.none'))" />
        <q-tab v-for="sprint in sprints.sprints" :key="sprint.id" :name="sprint.id" :label="tabLabel(sprint.id, sprint.name)" />
      </q-tabs>
    </div>
    <q-separator dark />

    <!-- Footer counter -->
    <div class="q-px-md q-py-xs text-caption text-kobo-3">
      {{ $t('workspaceList.footer', { count: totalCount }, totalCount) }} &middot; {{ $t('workspaceList.footerRunning', { count: runningCount }) }}
    </div>
  </div>

  <!-- Delete confirmation dialog -->
  <q-dialog v-model="deleteDialog" persistent>
    <q-card class="text-kobo-1" style="min-width: 360px; background: var(--kobo-surface);">
      <q-card-section>
        <div class="text-h6">{{ $t('workspaceList.deleteDialog.title') }}</div>
      </q-card-section>

      <q-card-section class="q-pt-none">
        <div class="text-body2 q-mb-sm text-kobo-3">
          {{ deleteTarget?.name }}
        </div>
        <div class="text-caption q-mb-md text-kobo-3" style="font-family: var(--kobo-font-mono); overflow-wrap: anywhere;">
          {{ deleteTarget?.workingBranch }}
        </div>

        <div class="column q-gutter-xs">
          <q-checkbox
            v-model="deleteLocalBranch"
            :label="$t('workspaceList.deleteDialog.deleteLocal')"
            dark
            dense
            color="red-5"
          />
          <q-checkbox
            v-model="deleteRemoteBranch"
            :disable="!deleteLocalBranch"
            :label="$t('workspaceList.deleteDialog.deleteRemote')"
            dark
            dense
            color="red-5"
          />
        </div>
        <div v-if="deleteRemoteBranch" class="text-caption q-mt-sm text-red-5">
          {{ $t('workspaceList.deleteDialog.warning') }}
        </div>

        <!-- Deleting removes the worktree and the whole history. Typing the
             working branch back is what separates it from the reversible actions next
             to it — in this dialog, not a second one stacked on top. -->
        <q-input
          v-model="deleteConfirmBranch"
          dark
          dense
          outlined
          autofocus
          class="q-mt-md"
          :label="$t('workspace.deleteTypeBranch')"
          :hint="$t('workspace.deleteConsequences')"
          :placeholder="deleteTarget?.workingBranch"
          :spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          @keyup.enter="deleteConfirmMatches && confirmDelete()"
        />
      </q-card-section>

      <q-card-actions align="right">
        <q-btn flat :label="$t('common.cancel')" color="kobo-2" @click="deleteDialog = false" :disable="deleting" />
        <q-btn
          flat
          :label="$t('common.delete')"
          color="red-5"
          :loading="deleting"
          :disable="!deleteConfirmMatches"
          @click="confirmDelete"
        />
      </q-card-actions>
    </q-card>
  </q-dialog>

  <q-dialog v-model="bulkDeleteArchivedDialog" persistent>
    <q-card class="text-kobo-1" style="min-width: 360px; background: var(--kobo-surface);">
      <q-card-section>
        <div class="text-h6">{{ $t('workspaceList.deleteArchivedDialog.title') }}</div>
      </q-card-section>

      <q-card-section class="q-pt-none">
        <div class="text-body2 q-mb-md text-kobo-3">
          {{ $t('workspaceList.deleteArchivedDialog.message', { count: bulkDeleteTargets.length }) }}
        </div>

        <ul><li v-for="workspace in bulkDeleteTargets" :key="workspace.id">{{ workspace.name }}</li></ul>
        <div class="column q-gutter-xs">
          <q-checkbox
            v-model="bulkDeleteLocalBranch"
            :label="$t('workspaceList.deleteDialog.deleteLocal')"
            dark
            dense
            color="red-5"
          />
          <q-checkbox
            v-model="bulkDeleteRemoteBranch"
            :disable="!bulkDeleteLocalBranch"
            :label="$t('workspaceList.deleteDialog.deleteRemote')"
            dark
            dense
            color="red-5"
          />
        </div>
        <div v-if="bulkDeleteRemoteBranch" class="text-caption q-mt-sm text-red-5">
          {{ $t('workspaceList.deleteDialog.warning') }}
        </div>

        <!-- N worktrees and N histories in one click is strictly more
             destructive than one: same typed guard as the single delete. -->
        <q-input
          v-model="bulkDeleteConfirmCount"
          dark
          dense
          outlined
          autofocus
          class="q-mt-md"
          :label="$t('workspaceList.deleteArchivedDialog.typeCount', { count: bulkDeleteTargets.length })"
          @keyup.enter="bulkDeleteConfirmMatches && confirmBulkDeleteArchived()"
        />
      </q-card-section>

      <q-card-actions align="right">
        <q-btn
          flat
          :label="$t('common.cancel')"
          color="kobo-2"
          :disable="bulkDeleting"
          @click="bulkDeleteArchivedDialog = false"
        />
        <q-btn
          flat
          :label="$t('common.delete')"
          color="red-5"
          :loading="bulkDeleting"
          :disable="!bulkDeleteConfirmMatches"
          @click="confirmBulkDeleteArchived"
        />
      </q-card-actions>
    </q-card>
  </q-dialog>

  <WorkspaceGroupMessageDialog v-model="groupMessageOpen" :workspaces="groupMessageTargets"
    :scope="groupMessageScope"
    :reset-key="groupMessageResetKey" :from-selection="groupMessageFromSelection" />

  <ManageTagsDialog
    v-if="tagsDialogWorkspace"
    v-model="tagsDialogOpen"
    :workspace="tagsDialogWorkspace"
  />

  <WorkspaceNotificationsDialog v-model="notificationsDialogOpen" :workspace-id="notificationsDialogWorkspaceId" />
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import ActivityDigest from 'src/components/ActivityDigest.vue'
import HelpMenu from 'src/components/HelpMenu.vue'
import ManageTagsDialog from 'src/components/ManageTagsDialog.vue'
import WorkspaceBulkActions from 'src/components/WorkspaceBulkActions.vue'
import WorkspaceCard from 'src/components/WorkspaceCard.vue'
import WorkspaceGroupMessageDialog from 'src/components/WorkspaceGroupMessageDialog.vue'
import WorkspaceNotificationsDialog from 'src/components/WorkspaceNotificationsDialog.vue'
import WorkspaceSortMenu from 'src/components/WorkspaceSortMenu.vue'
import WorkspaceTagFilterMenu from 'src/components/WorkspaceTagFilterMenu.vue'
import WorkspaceTreeBranch from 'src/components/WorkspaceTreeBranch.vue'
import { useIsMobile } from 'src/composables/use-is-mobile'
import { useWorkspaceFamilyActions } from 'src/composables/use-workspace-family-actions'
import { useWorktreeRestore } from 'src/composables/use-worktree-restore'
import { useDevServerStore } from 'src/stores/dev-server'
import { useLayoutStore } from 'src/stores/layout'
import { useSettingsStore } from 'src/stores/settings'
import { ALL_SPRINTS, NO_SPRINT, useSprintStore, watchSprintDialog } from 'src/stores/sprints'
import { useUserNotesStore } from 'src/stores/user-notes'
import { useWebSocketStore } from 'src/stores/websocket'
import type { Workspace } from 'src/stores/workspace'
import { useWorkspaceStore } from 'src/stores/workspace'
import { apiFetchOk, apiFetchResponse, apiFetchResponseForStatus, apiResponseError } from 'src/utils/api'
import { canReceiveGroupMessage } from 'src/utils/group-message-recipients'
import { DEFAULT_TOAST_TIMEOUT_MS } from 'src/utils/notification-timeout'
import { projectNameForPath } from 'src/utils/project-color'
import { isWorkspacePane } from 'src/utils/split-workspace'
import { markInternalSprintTarget } from 'src/utils/sprint-navigation'
import { getDrawerAttentionReasons } from 'src/utils/workspace-attention'
import { parseWorkspaceSort, sortWorkspaces, WORKSPACE_SORT_KEY } from 'src/utils/workspace-sort'
import { isBusyStatus } from 'src/utils/workspace-status'
import { collectTags, matchesTags, parseTagFilter } from 'src/utils/workspace-tag-filter'
import {
  buildWorkspaceTree,
  type DrawerSection,
  drawerSections,
  type WorkspaceNode,
  workspaceFamilyProjectPaths,
} from 'src/utils/workspace-tree'
import { computed, onBeforeUnmount, onMounted, reactive, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { isNavigationFailure, NavigationFailureType, useRouter } from 'vue-router'

const { t, locale } = useI18n()
const $q = useQuasar()
const store = useWorkspaceStore()
const notes = useUserNotesStore()
const sprints = useSprintStore()
const { handleFamilyAction } = useWorkspaceFamilyActions()
const { restoreWorktree } = useWorktreeRestore()
const wsStore = useWebSocketStore()
const devServerStore = useDevServerStore()
const settingsStore = useSettingsStore()
const router = useRouter()
const layout = useLayoutStore()
const { isDrawerCollapsed } = useIsMobile()
const showSprints = computed(() => settingsStore.loaded && sprints.enabled)
const activeSprint = computed(() => (showSprints.value ? sprints.active : ALL_SPRINTS))

async function selectSprint(id: string) {
  if (!showSprints.value) return
  const failure = await router.push({ name: 'workspace', query: { sprint: id } })
  if (!failure) sprints.setActive(id)
}

function manageSprints() {
  const dialog = $q.dialog({
    title: t('sprints.create'),
    dark: true,
    prompt: { model: '', type: 'text', isValid: (v: string) => !!v.trim() && v.trim().length <= 100 },
    cancel: true,
  })
  watchSprintDialog(dialog)
  dialog.onOk((name: string) => {
    void sprints.mutate('', 'POST', { name: name.trim() }).catch((err) => notifyActionError(err, 'sprints.error'))
  })
}

function renameSprint(id: string, name: string) {
  const dialog = $q.dialog({
    title: t('sprints.rename'),
    dark: true,
    prompt: { model: name, type: 'text', isValid: (v: string) => !!v.trim() && v.trim().length <= 100 },
    cancel: true,
  })
  watchSprintDialog(dialog)
  dialog.onOk((value: string) => {
    void sprints
      .mutate(`/${encodeURIComponent(id)}`, 'PATCH', { name: value.trim() })
      .catch((err) => notifyActionError(err, 'sprints.error'))
  })
}
function deleteSprint(id: string, name: string) {
  const dialog = $q.dialog({
    title: t('sprints.delete'),
    message: t('sprints.deleteConfirm', { name }),
    dark: true,
    cancel: true,
  })
  watchSprintDialog(dialog)
  dialog.onOk(() => {
    void sprints.mutate(`/${encodeURIComponent(id)}`, 'DELETE').catch((err) => notifyActionError(err, 'sprints.error'))
  })
}
function moveSprint(index: number, delta: number) {
  const ids = sprints.sprints.map((s) => s.id)
  const other = index + delta
  ;[ids[index], ids[other]] = [ids[other]!, ids[index]!]
  void sprints.mutate('/reorder', 'POST', { ids }).catch((err) => notifyActionError(err, 'sprints.error'))
}

watch(
  [() => settingsStore.loaded, () => router.currentRoute?.value.query.sprint],
  ([loaded, id]) => {
    if (loaded && typeof id === 'string') sprints.setActive(id)
  },
  { immediate: true },
)
watch(
  showSprints,
  (show) => {
    if (show) void sprints.fetchSprints().catch((err) => console.error('[sprints]', err))
  },
  { immediate: true },
)
// Follow only a reassignment of the SAME open workspace that was in the active tab. A workspace opened from a
// shortcut may legitimately be outside the tab, and a plain change of selection must not move the tab.
watch(
  () => [store.selectedWorkspaceId, store.selectedWorkspace?.sprintId] as const,
  ([id, current], [previousId, previous]) => {
    if (
      id !== previousId ||
      current === undefined ||
      previous === undefined ||
      current === previous ||
      activeSprint.value === ALL_SPRINTS ||
      (previous ?? NO_SPRINT) !== activeSprint.value ||
      router.currentRoute?.value.name !== 'workspace' ||
      router.currentRoute.value.params.id !== id
    )
      return
    const clearMarker = markInternalSprintTarget(id!, current ?? NO_SPRINT)
    void router
      .replace({
        name: 'workspace',
        state: { koboSprintContext: true },
        params: { id: id! },
        query: { ...router.currentRoute.value.query, sprint: current ?? NO_SPRINT },
      })
      .finally(clearMarker)
  },
)
const checkingMissingSprints = new Set<string>()
watch(
  () => [sprints.loaded, sprints.sprints.map((s) => s.id).join(','), activeSprint.value] as const,
  ([loaded]) => {
    if (
      loaded &&
      !checkingMissingSprints.has(sprints.active) &&
      activeSprint.value !== ALL_SPRINTS &&
      sprints.active !== NO_SPRINT &&
      !sprints.sprints.some((s) => s.id === sprints.active)
    ) {
      const missing = sprints.active
      checkingMissingSprints.add(missing)
      void sprints
        .fetchSprints()
        .then(() => {
          if (sprints.loaded && sprints.active === missing && !sprints.sprints.some((s) => s.id === missing)) {
            void selectSprint(NO_SPRINT)
          }
        })
        .catch((err) => console.error('[sprints]', err))
        .finally(() => {
          checkingMissingSprints.delete(missing)
        })
    }
  },
)

function tabLabel(id: string, name: string) {
  const count = store.workspaces.filter(
    (workspace) =>
      (id === ALL_SPRINTS || (workspace.sprintId ?? NO_SPRINT) === id) &&
      getDrawerAttentionReasons(
        workspace,
        store.prSnapshots[workspace.id],
        store.pendingQuotaBackoffs[workspace.id]?.reason === 'transient' ? 'transient' : 'quota',
      ).length > 0,
  ).length
  return count ? `${name} (${count})` : name
}

function attentionBorderColor(ws: Workspace): string {
  const reasons = getDrawerAttentionReasons(
    ws,
    store.prSnapshots[ws.id],
    store.pendingQuotaBackoffs[ws.id]?.reason === 'transient' ? 'transient' : 'quota',
  )
  if (reasons.some((r) => r.color === 'red-5')) return 'var(--kobo-danger)' // a real problem → red
  // Purely positive state (ready to merge, nothing else pending) → green, so the
  // border matches the green badge instead of falsely warning with amber.
  if (reasons.length > 0 && reasons.every((r) => r.kind === 'ready-to-merge')) return 'var(--kobo-success)'
  if (reasons.length > 0 && reasons.every((r) => r.kind === 'mergeability-pending')) return 'var(--kobo-border-strong)'
  return 'var(--kobo-warning)' // awaiting-user / other intermediate states → amber
}

let workspaceInfoInterval: ReturnType<typeof setInterval> | null = null

// Mémorisée comme les deux autres filtres de la même barre (`favoritesOnly`,
// `searchArchived`) : rien ne justifiait qu'elle seule soit perdue au
// rechargement.
const workspaceSort = ref(parseWorkspaceSort(localStorage.getItem(WORKSPACE_SORT_KEY)))
watch(workspaceSort, (value) => {
  try {
    localStorage.setItem(WORKSPACE_SORT_KEY, JSON.stringify(value))
  } catch {
    // Sorting remains available when browser storage is full or restricted.
  }
})
function sorted(workspaces: Workspace[], query = searchQuery.value, keepSelected = true): Workspace[] {
  const result = sortWorkspaces(workspaces, workspaceSort.value, {
    liveness: store.agentLiveness,
    snapshots: store.prSnapshots,
    quotaBackoffReasons: Object.fromEntries(
      Object.entries(store.pendingQuotaBackoffs).map(([id, backoff]) => [
        id,
        backoff.reason === 'transient' ? 'transient' : 'quota',
      ]),
    ),
    locale: locale.value,
    query,
  })
  const selected = keepSelected && workspaces.find((workspace) => workspace.id === store.selectedWorkspaceId)
  if (selected && !result.some((workspace) => workspace.id === selected.id)) result.push(selected)
  return result
}

const SEARCH_QUERY_KEY = 'kobo:workspace-search'
const searchQuery = ref<string>(localStorage.getItem(SEARCH_QUERY_KEY) ?? '')
watch(searchQuery, (v) => localStorage.setItem(SEARCH_QUERY_KEY, v))
const favoritesOnly = ref<boolean>(localStorage.getItem('kobo:favorites-filter') === '1')
watch(favoritesOnly, (v) => localStorage.setItem('kobo:favorites-filter', v ? '1' : '0'))

// Tag filter (OR), remembered like the favourites filter. Drop selections only
// when they are absent from both the catalogue and all workspaces.
const TAG_FILTER_KEY = 'kobo:tag-filter'
const tagFilter = ref<string[]>(parseTagFilter(localStorage.getItem(TAG_FILTER_KEY)))
watch(tagFilter, (tags) => {
  try {
    localStorage.setItem(TAG_FILTER_KEY, JSON.stringify(tags))
  } catch {
    // Filtering still works for this session when storage is unavailable.
  }
})
const availableTags = computed(() => collectTags([...store.workspaces, ...store.archived], settingsStore.global.tags))
watch(
  [availableTags, () => store.archivedLoaded, () => settingsStore.loaded],
  ([tags]) => {
    // Wait for both the workspace lists and catalogue before pruning selections.
    if (!store.archivedLoaded || !settingsStore.loaded) return
    const known = new Set(tags.map((entry) => entry.tag))
    if (tagFilter.value.some((tag) => !known.has(tag)))
      tagFilter.value = tagFilter.value.filter((tag) => known.has(tag))
  },
  { immediate: true },
)
const inSprint = (w: Workspace) =>
  activeSprint.value === ALL_SPRINTS || (w.sprintId ?? NO_SPRINT) === activeSprint.value
const passesFilters = (w: Workspace) =>
  inSprint(w) &&
  (w.id === store.selectedWorkspaceId ||
    ((!favoritesOnly.value || w.favoritedAt !== null) && matchesTags(w, tagFilter.value)))

// When ON and a search query is active, the archived section is filtered by
// the same substring match as the live groups and auto-expands to surface
// matches. When OFF (default), archived is hidden behind its collapsed
// header regardless of the query — preserves the prior behaviour.
const searchArchived = ref<boolean>(localStorage.getItem('kobo:search-archived') === '1')
watch(searchArchived, (v) => localStorage.setItem('kobo:search-archived', v ? '1' : '0'))

const groupMessageOpen = ref(false)
const groupMessageTargets = ref<Workspace[]>([])
const groupMessageSprintName = ref('')
const groupMessageResetKey = ref(0)
const groupMessageFromSelection = ref(false)
const groupMessageScope = computed(() => {
  if (groupMessageFromSelection.value || (!showSprints.value && groupMessageSprintName.value))
    return t('bulk.groupMessageScope', { count: groupMessageTargets.value.filter(canReceiveGroupMessage).length })
  return showSprints.value ? groupMessageSprintName.value || t('sprints.all') : ''
})
function openGroupMessage() {
  // Leaving a selection-based list resets the dialog; consecutive megaphone openings keep its state.
  if (groupMessageFromSelection.value) groupMessageResetKey.value++
  groupMessageFromSelection.value = false
  groupMessageSprintName.value =
    activeSprint.value === ALL_SPRINTS
      ? ''
      : activeSprint.value === NO_SPRINT
        ? t('sprints.none')
        : (sprints.sprints.find((s) => s.id === activeSprint.value)?.name ?? t('sprints.none'))
  groupMessageTargets.value = store.workspaces.filter(inSprint).map((workspace) => ({ ...workspace }))
  groupMessageOpen.value = true
}
// The selection is left untouched: it is read here and never cleared by the dialog.
function openGroupMessageFromSelection(ids: string[]) {
  const targets = bulkSelection.value.filter(
    (workspace) => ids.includes(workspace.id) && canReceiveGroupMessage(workspace),
  )
  if (!targets.length) return
  groupMessageFromSelection.value = true
  groupMessageResetKey.value++
  groupMessageTargets.value = targets.map((workspace) => ({ ...workspace }))
  groupMessageOpen.value = true
}
const tagsDialogOpen = ref(false)
const tagsDialogWorkspace = ref<Workspace | null>(null)
function onManageTags(ws: Workspace) {
  tagsDialogWorkspace.value = ws
  tagsDialogOpen.value = true
}
const notificationsDialogOpen = ref(false)
const notificationsDialogWorkspaceId = ref<string | null>(null)
function onNotifications(ws: Workspace) {
  notificationsDialogWorkspaceId.value = ws.id
  notificationsDialogOpen.value = true
}

/** Duplicate = the create form prefilled from this workspace; nothing is created here. */
function onDuplicate(ws: Workspace): void {
  void router.push({ name: 'create', query: { from: ws.id } })
}

// Keep folds by workspace id when activity moves a family into another section.
const collapsedBranches = reactive(new Set<string>())
function setBranchExpanded(id: string, expanded: boolean) {
  if (expanded) collapsedBranches.delete(id)
  else collapsedBranches.add(id)
}

const flatten = computed(() => settingsStore.global.flattenWorkspaceList ?? false)
const variants = computed(() => {
  const result = new Map<string, DrawerSection>()
  for (const ws of store.needsAttention) result.set(ws.id, 'attention')
  for (const ws of store.running) result.set(ws.id, 'running')
  for (const ws of store.idle) result.set(ws.id, 'idle')
  return result
})
const filteredArchived = computed(() =>
  sorted(store.archived.filter(passesFilters), searchArchived.value ? searchQuery.value : ''),
)
const bulkVisibleWorkspaces = computed(() => [
  ...sorted(store.workspaces.filter((ws) => variants.value.has(ws.id) && passesFilters(ws))),
  ...filteredArchived.value,
])
const cardBorders = {
  running: 'var(--kobo-success)',
  idle: 'var(--kobo-border-strong)',
  archived: 'var(--kobo-border)',
}
const sectionStyles = {
  attention: {
    label: 'workspaceList.needsAttention',
    iconColor: 'red-5',
    textColor: 'red-5',
    badgeColor: 'red-9',
    badgeText: 'white',
  },
  running: {
    label: 'workspaceList.running',
    iconColor: 'green-5',
    textColor: 'green-4',
    badgeColor: 'green-9',
    badgeText: 'white',
  },
  idle: {
    label: 'workspaceList.idle',
    iconColor: 'kobo-3',
    textColor: 'kobo-3',
    badgeColor: 'kobo-hover',
    badgeText: 'kobo-2',
  },
  archived: {
    label: 'workspaceList.archived',
    iconColor: 'kobo-3',
    textColor: 'kobo-3',
    badgeColor: 'kobo-surface-2',
    badgeText: 'kobo-2',
  },
}
const drawerId = useId()
const expandedSections = reactive(new Map<string, boolean>())
const familyProjects = computed(() =>
  flatten.value ? null : workspaceFamilyProjectPaths([...store.archived, ...store.workspaces]),
)
const tree = computed(() =>
  buildWorkspaceTree(bulkVisibleWorkspaces.value, variants.value, store.selectedWorkspaceId, familyProjects.value),
)
const projectGroups = computed(() => {
  const groups = Array.from(tree.value, ([path, sections]) => ({
    path,
    name: path ? projectNameForPath(path) : '',
    color: settingsStore.getProjectByPath(path)?.color,
    sections: drawerSections.flatMap((id) => {
      const section = sections.get(id)
      if (!section) return []
      const key = `${id}-${encodeURIComponent(path)}`
      const open =
        (expandedSections.get(key) ?? id !== 'archived') ||
        section.selected ||
        (id === 'archived' && searchArchived.value && !!searchQuery.value)
      return [{ id, key, open, ...section, ...sectionStyles[id] }]
    }),
  }))
  return groups.sort((a, b) => a.name.localeCompare(b.name, locale.value) || a.path.localeCompare(b.path))
})

const totalCount = computed(() => store.workspaces.filter(inSprint).length)
const runningCount = computed(() => store.running.filter(inSprint).length)

async function toggleSection(key: string, id: DrawerSection) {
  const open = !(expandedSections.get(key) ?? id !== 'archived')
  expandedSections.set(key, open)
  if (id === 'archived' && open && !store.archivedLoaded) await store.fetchArchivedWorkspaces()
}

// Delete dialog state
const deleteDialog = ref(false)
/** What the user typed back; the Delete button unlocks only on an exact match. */
const deleteConfirmBranch = ref('')
const deleteConfirmMatches = computed(
  () => !!deleteTarget.value && deleteConfirmBranch.value.trim() === deleteTarget.value.workingBranch,
)
const bulkDeleteConfirmCount = ref('')
const bulkDeleteConfirmMatches = computed(
  () => bulkDeleteConfirmCount.value.trim() === String(bulkDeleteTargets.value.length),
)
const deleteTarget = ref<Workspace | null>(null)
const deleteLocalBranch = ref(false)
const deleteRemoteBranch = ref(false)
const deleting = ref(false)

const bulkDeleteTargets = ref<Workspace[]>([])
const bulkDeleteArchivedDialog = ref(false)
const bulkDeleteLocalBranch = ref(false)
const bulkDeleteRemoteBranch = ref(false)
const bulkDeleting = ref(false)

async function openDeleteDialog(ws: Workspace, event: Event) {
  event.stopPropagation()
  const target = { ...ws }
  if ((await handleFamilyAction('delete', [target], { deleteLocalBranch: true })).handled) return
  deleteTarget.value = target
  deleteLocalBranch.value = true
  deleteRemoteBranch.value = false
  deleteConfirmBranch.value = ''
  deleteDialog.value = true
}

/**
 * Surface a failed action. These paths used to `console.error` and stop there,
 * so a refused delete looked exactly like a successful one: the dialog closed
 * and the workspace was still in the list.
 */
function notifyActionError(err: unknown, fallbackKey: string): void {
  const message = err instanceof Error && err.message ? err.message : t(fallbackKey)
  $q.notify({ type: 'negative', message, position: 'top', timeout: 0 })
}

async function confirmDelete() {
  if (!deleteTarget.value || !deleteConfirmMatches.value) return
  const deletedId = deleteTarget.value.id
  deleting.value = true
  try {
    const { warnings } = await store.deleteWorkspace(deletedId, {
      deleteLocalBranch: deleteLocalBranch.value,
      deleteRemoteBranch: deleteRemoteBranch.value,
      confirmationBranch: deleteTarget.value.workingBranch,
      expectedArchivedAt: deleteTarget.value.archivedAt,
      expectedSprintId: deleteTarget.value.sprintId ?? null,
    })
    wsStore.unsubscribe(deletedId)
    deleteDialog.value = false
    // If we were viewing this workspace, navigate away
    if (store.selectedWorkspaceId === null) {
      router.push({ name: 'workspace' })
    }

    // Backend succeeded on the DB side but a side-effect (worktree / branch)
    // failed — typically Docker left root-owned files the git remove couldn't
    // touch. Show a six-second notification per warning with the command to
    // copy, so the user can recover in one paste without digging in the logs.
    for (const message of warnings) {
      $q.notify({
        type: 'warning',
        message,
        position: 'top',
        timeout: DEFAULT_TOAST_TIMEOUT_MS,
        multiLine: true,
        classes: 'workspace-delete-warning',
        actions: [
          {
            icon: 'content_copy',
            color: 'white',
            round: true,
            handler: () => {
              void navigator.clipboard.writeText(message)
            },
          },
          { label: t('common.ok'), color: 'white', handler: () => undefined },
        ],
      })
    }
  } catch (err) {
    console.error('Delete failed:', err)
    notifyActionError(err, 'workspace.deleteFailed')
  } finally {
    deleting.value = false
  }
}

async function openBulkDeleteArchivedDialog(roots: WorkspaceNode[]) {
  const nodes = [...roots]
  for (const node of nodes) {
    for (const child of node.children) nodes.push(child)
  }
  const candidates = nodes
    .map((node) => node.workspace)
    .filter((w) => (!favoritesOnly.value || w.favoritedAt !== null) && matchesTags(w, tagFilter.value))
  const targets = sorted(candidates, searchArchived.value ? searchQuery.value : '', false).map((ws) => ({ ...ws }))
  if (!targets.length || (await handleFamilyAction('delete', targets, { archivedOnly: true })).handled) return
  bulkDeleteTargets.value = targets
  bulkDeleteLocalBranch.value = false
  bulkDeleteRemoteBranch.value = false
  bulkDeleteConfirmCount.value = ''
  bulkDeleteArchivedDialog.value = true
}

async function confirmBulkDeleteArchived() {
  if (!bulkDeleteConfirmMatches.value) return
  bulkDeleting.value = true
  try {
    await store.fetchArchivedWorkspaces()
    const current = new Map(store.archived.map((workspace) => [workspace.id, workspace]))
    if (
      bulkDeleteTargets.value.some((workspace) => {
        const fresh = current.get(workspace.id)
        return !fresh || fresh.archivedAt !== workspace.archivedAt || fresh.sprintId !== workspace.sprintId
      })
    ) {
      bulkDeleteTargets.value = bulkDeleteTargets.value.flatMap((workspace) => {
        const fresh = current.get(workspace.id)
        return fresh && inSprint(fresh) ? [{ ...fresh }] : []
      })
      bulkDeleteConfirmCount.value = ''
      $q.notify({ type: 'warning', message: t('sprints.stale'), position: 'top' })
      return
    }
    const { warnings, ids } = await store.deleteArchivedSnapshots({
      snapshots: bulkDeleteTargets.value.map((w) => ({
        id: w.id,
        archivedAt: w.archivedAt!,
        sprintId: w.sprintId ?? null,
      })),
      deleteLocalBranch: bulkDeleteLocalBranch.value,
      deleteRemoteBranch: bulkDeleteRemoteBranch.value,
    })
    for (const id of ids) wsStore.unsubscribe(id)
    if (warnings.length > 0) {
      const remaining = new Map(store.archived.map((workspace) => [workspace.id, workspace]))
      bulkDeleteTargets.value = bulkDeleteTargets.value.flatMap((workspace) => {
        const fresh = remaining.get(workspace.id)
        return fresh && inSprint(fresh) ? [{ ...fresh }] : []
      })
      bulkDeleteConfirmCount.value = ''
      if (bulkDeleteTargets.value.length === 0) bulkDeleteArchivedDialog.value = false
    } else {
      bulkDeleteArchivedDialog.value = false
    }
    // If we were viewing one of the deleted workspaces, navigate away.
    if (store.selectedWorkspaceId === null) {
      router.push({ name: 'workspace' })
    }

    // Same recovery-toast pattern as single delete: a side-effect (worktree /
    // branch) may have failed even though the DB rows are gone.
    for (const message of warnings) {
      $q.notify({
        type: 'warning',
        message,
        position: 'top',
        timeout: DEFAULT_TOAST_TIMEOUT_MS,
        multiLine: true,
        classes: 'workspace-delete-warning',
        actions: [
          {
            icon: 'content_copy',
            color: 'white',
            round: true,
            handler: () => {
              void navigator.clipboard.writeText(message)
            },
          },
          { label: t('common.ok'), color: 'white', handler: () => undefined },
        ],
      })
    }
  } catch (err) {
    console.error('Bulk delete archived failed:', err)
    notifyActionError(err, 'workspace.deleteFailed')
  } finally {
    bulkDeleting.value = false
  }
}

async function onArchiveClick(ws: Workspace, event: Event) {
  event.stopPropagation()
  try {
    if ((await handleFamilyAction('archive', [ws])).handled) return
    await store.archiveWorkspace(ws.id)
    // store.archiveWorkspace already cleared selectedWorkspaceId if it matched ws.id
    if (store.selectedWorkspaceId === null) {
      router.push({ name: 'workspace' })
    }
    // Note: we do NOT call wsStore.unsubscribe(ws.id). The server-side
    // subscription is kept so that if the user unarchives from another tab,
    // this tab receives the event and refetches.

    $q.notify({
      type: 'info',
      message: t('workspaceList.archivedToast', { name: ws.name }),
      position: 'top',
      timeout: DEFAULT_TOAST_TIMEOUT_MS,
      actions: [
        {
          label: t('workspaceList.archivedUndo'),
          color: 'white',
          handler: () => {
            void store
              .unarchiveWorkspace(ws.id)
              .catch(() =>
                $q.notify({ type: 'negative', message: t('workspaceList.unarchiveFailed'), position: 'top' }),
              )
          },
        },
      ],
    })
  } catch (err) {
    console.error('Archive failed:', err)
    notifyActionError(err, 'workspace.archiveFailed')
  }
}

function onPurgeWorktreeClick(ws: Workspace, event: Event) {
  event.stopPropagation()
  $q.dialog({
    title: t('contextMenu.purgeWorktreeDialogTitle'),
    message: t('contextMenu.purgeWorktreeDialogMessage', { name: ws.name }),
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { unelevated: true, label: t('contextMenu.purgeWorktreeDialogConfirm'), color: 'orange-7' },
    persistent: true,
    dark: true,
  }).onOk(async () => {
    const result = await store.purgeWorktree(ws.id)
    if (!result.ok) {
      $q.notify({ type: 'negative', message: result.error, position: 'top', timeout: 0 })
      return
    }
    if (result.warnings.length === 0) {
      $q.notify({ type: 'positive', message: t('contextMenu.purgeWorktreeSuccess'), position: 'top' })
    } else {
      for (const message of result.warnings) {
        $q.notify({
          type: 'warning',
          message,
          position: 'top',
          timeout: DEFAULT_TOAST_TIMEOUT_MS,
          multiLine: true,
          classes: 'workspace-delete-warning',
          actions: [
            {
              icon: 'content_copy',
              color: 'white',
              round: true,
              handler: () => {
                void navigator.clipboard.writeText(message)
              },
            },
            { label: t('common.ok'), color: 'white', handler: () => undefined },
          ],
        })
      }
    }
    if (store.selectedWorkspaceId === null) {
      router.push({ name: 'workspace' })
    }
  })
}

async function onUnarchiveClick(ws: Workspace, event: Event) {
  event.stopPropagation()
  try {
    await store.unarchiveWorkspace(ws.id)
    // Re-fetch dev-server status for the just-restored workspace.
    // WebSocket subscription is already in place (never removed on archive).
    const project = settingsStore.getProjectByPath(ws.projectPath)
    if (project?.devServer?.startCommand) {
      devServerStore.fetchStatus(ws.id)
    }
  } catch (err) {
    console.error('Unarchive failed:', err)
    const code = (err as { code?: string })?.code
    if (code === 'worktree-purged') {
      $q.notify({
        type: 'warning',
        message: t('workspaceList.unarchiveBlockedPurged'),
        position: 'top',
        timeout: 6000,
        multiLine: true,
      })
    }
  }
}

const selectedIds = ref<string[]>([])
const bulkSelection = computed(() =>
  selectedIds.value.flatMap((id) => {
    const ws = bulkVisibleWorkspaces.value.find((item) => item.id === id)
    return ws ? [ws] : []
  }),
)
watch(
  [activeSprint, searchQuery, favoritesOnly, tagFilter, searchArchived],
  () => {
    selectedIds.value = []
  },
  { deep: true, flush: 'sync' },
)
watch(bulkVisibleWorkspaces, (visible) => {
  const ids = new Set(visible.map((ws) => ws.id))
  selectedIds.value = selectedIds.value.filter((id) => ids.has(id))
})
function toggleBulkSelection(id: string) {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((value) => value !== id)
    : [...selectedIds.value, id]
}
function removeBulkSelection(ids: string[]) {
  selectedIds.value = selectedIds.value.filter((id) => !ids.includes(id))
}

let pendingSelection: { id: string; sprint: string | undefined } | null = null
function selectWorkspace(id: string) {
  selectedIds.value = []
  const query = sprints.query
  if (pendingSelection?.id === id && pendingSelection.sprint === query.sprint) return
  const selection = { id, sprint: query.sprint }
  pendingSelection = selection
  const alreadySelected = store.selectedWorkspaceId === id
  const clearMarker = markInternalSprintTarget(id, query.sprint)
  void router
    .push({
      name: 'workspace',
      params: { id },
      query,
      state: { koboSprintContext: true },
    })
    .then((failure) => {
      if (
        alreadySelected &&
        (!failure || isNavigationFailure(failure, NavigationFailureType.duplicated)) &&
        router.currentRoute.value.params.id === id &&
        store.selectedWorkspaceId === id
      )
        void store.markRead(id)
    })
    .catch(() => {
      $q.notify({ type: 'negative', message: t('workspace.navigationError'), position: 'top' })
    })
    .finally(() => {
      clearMarker()
      if (pendingSelection === selection) pendingSelection = null
    })
  // Sous DRAWER_BREAKPOINT (1024 px) le tiroir gauche est une SURIMPRESSION :
  // il recouvre le workspace que ce clic vient précisément d'ouvrir. Le
  // refermer est le geste attendu, pas une commodité. Au-dessus du seuil le
  // tiroir est en flux, il n'y a rien à fermer.
  if (isDrawerCollapsed.value) layout.setLeft(false)
}

function moveFocus(event: KeyboardEvent, delta: number) {
  const list = event.currentTarget as HTMLElement
  const rows = Array.from(
    list.querySelectorAll<HTMLElement>('[data-testid="workspace-card"], .wl-children-toggle'),
  ).filter((row) => !row.closest('[hidden]'))
  if (!rows.length) return
  const current = rows.indexOf(document.activeElement as HTMLElement)
  const next = current === -1 ? 0 : (current + delta + rows.length) % rows.length
  rows[next]?.focus()
}

function copyWorktreePath(ws: Workspace) {
  navigator.clipboard.writeText(ws.worktreePath).catch(() => {})
}

function copyWorkspaceId(ws: Workspace) {
  navigator.clipboard.writeText(ws.id).catch(() => {})
}

function renameWorkspace(ws: Workspace) {
  $q.dialog({
    title: t('contextMenu.rename'),
    dark: true,
    prompt: {
      model: ws.name,
      isValid: (val: string) => val.trim().length > 0,
      type: 'text',
    },
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { unelevated: true, label: t('common.save'), color: 'primary' },
  }).onOk(async (name: string) => {
    const trimmed = name.trim()
    if (!trimmed || trimmed === ws.name) return
    try {
      await store.renameWorkspace(ws.id, trimmed)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
    }
  })
}

function editDescription(ws: Workspace) {
  $q.dialog({
    title: t('contextMenu.editDescription'),
    message: t('workspace.descriptionDialogHint'),
    dark: true,
    prompt: {
      model: ws.description ?? '',
      isValid: (val: string) => val.length <= 200,
      type: 'textarea',
    },
    cancel: { flat: true, label: t('common.cancel'), color: 'kobo-2' },
    ok: { unelevated: true, label: t('common.save'), color: 'primary' },
  }).onOk(async (description: string) => {
    const trimmed = description.trim()
    const next = trimmed.length > 0 ? trimmed : null
    if (next === (ws.description ?? null)) return
    try {
      await store.updateWorkspaceDescription(ws.id, next)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
    }
  })
}

async function openInEditor(ws: Workspace) {
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${ws.id}/open-editor`, { method: 'POST' })
    if (!res.ok) {
      const data = await res.json()
      console.error('[workspace-list] open-editor failed:', data.error)
    }
  } catch (err) {
    console.error('[workspace-list] open-editor failed:', err)
  }
}

async function openInFileManager(ws: Workspace) {
  try {
    const res = await apiFetchResponseForStatus(`/api/workspaces/${ws.id}/open-file-manager`, { method: 'POST' })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      $q.notify({
        type: 'negative',
        message: data.error ?? t('tools.openFileManagerFailed'),
        position: 'top',
        timeout: 0,
      })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : t('tools.openFileManagerFailed')
    $q.notify({ type: 'negative', message: msg, position: 'top', timeout: 0 })
  }
}

function onToggleFavorite(ws: Workspace) {
  void store.toggleFavorite(ws.id).catch((err) => {
    $q.notify({ type: 'negative', message: String(err), position: 'top', timeout: 0 })
  })
}

function runSetupScript(ws: Workspace) {
  // Guard: never run while the agent is busy — would race with the agent's work.
  if (isBusyStatus(ws.status)) {
    $q.notify({
      type: 'warning',
      message: t('tools.runSetupScriptBusy'),
      position: 'top',
      timeout: 4000,
    })
    return
  }
  $q.dialog({
    title: t('tools.runSetupScript'),
    message: t('tools.runSetupScriptConfirm'),
    cancel: true,
    persistent: true,
    dark: true,
  }).onOk(async () => {
    try {
      await apiFetchOk(`/api/workspaces/${ws.id}/run-setup-script`, { method: 'POST' })
    } catch (err) {
      console.error('[workspace-list] run-setup-script failed:', err)
    }
  })
}

function goToCreate() {
  router.push({ name: 'create' })
}

function goToSettings() {
  router.push({ name: 'settings' })
}

function goToSearch() {
  router.push({ name: 'search' })
}

function goToDashboard() {
  router.push({ name: 'dashboard' })
}

function goToNotes() {
  router.push({ name: 'notes' })
}

function goToHealth() {
  router.push({ name: 'health' })
}

function goToChangelog() {
  router.push({ name: 'changelog' })
}

const WORKSPACE_INFO_POLL_MS = 15_000

function pollWorkspacesInfoIfVisible(): void {
  // A hidden tab has nobody to inform. Skipping the request also stops the
  // server-side git-stats refresh from running for every tab left open
  // overnight.
  if (document.visibilityState === 'hidden') return
  void store.fetchWorkspacesInfo()
}

function onVisibilityChange(): void {
  // Coming back to the tab: refresh straight away instead of showing stale
  // data for up to WORKSPACE_INFO_POLL_MS.
  if (document.visibilityState === 'visible') void store.fetchWorkspacesInfo()
}

let listUnmounted = false
onMounted(async () => {
  // Archives are secondary; neither they nor settings should delay live workspace data.
  void store.fetchArchivedWorkspaces()
  void notes.refresh()
  void store.fetchPrSnapshots()
  void store.fetchAutoLoopStates()
  const settingsReady = settingsStore.fetchSettings()
  await store.fetchWorkspaces()
  if (listUnmounted) return
  if (!isWorkspacePane) {
    for (const ws of store.workspaces) wsStore.subscribe(ws.id)
  }
  void store.fetchWorkspacesInfo()
  workspaceInfoInterval = setInterval(pollWorkspacesInfoIfVisible, WORKSPACE_INFO_POLL_MS)
  document.addEventListener('visibilitychange', onVisibilityChange)

  await settingsReady
  if (listUnmounted) return
  for (const ws of store.workspaces) {
    if (settingsStore.getProjectByPath(ws.projectPath)?.devServer?.startCommand) void devServerStore.fetchStatus(ws.id)
  }
})

onBeforeUnmount(() => {
  listUnmounted = true
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (workspaceInfoInterval) {
    clearInterval(workspaceInfoInterval)
    workspaceInfoInterval = null
  }
})
</script>

<style lang="scss" scoped>
.wl-sprint-bar { flex-shrink: 0; width: 100%; min-width: 0; }
.wl-sprint-tabs { flex: 1; min-width: 0; }
.wl-sprint-menu {
  width: 340px;
  max-width: calc(100vw - 16px);
  background: var(--kobo-surface);
  border: 1px solid var(--kobo-border);
  border-radius: 8px;
}
.wl-sprint-menu-list { max-height: 50vh; overflow-y: auto; }
.wl-sprint-menu-item { border-radius: 4px; }
.wl-sprint-menu-item + .wl-sprint-menu-item { margin-top: 4px; }
.wl-sprint-menu-item--active { background: var(--kobo-bg-deep); }
.wl-sprint-menu-name { overflow-wrap: anywhere; min-width: 0; }
.wl-sprint-menu-action { min-width: 40px; min-height: 40px; }

.workspace-list {
  background-color: var(--kobo-bg-deep);
  overflow-x: hidden;
}

.workspace-list-header {
  flex-shrink: 0;
  width: 100%;
  min-width: 0;
  padding-right: var(--kobo-space-xl);
}

.workspace-list-title {
  flex: 1 1 130px;
  min-width: 0;
}

.workspace-list-actions {
  max-width: 100%;
  margin-left: auto;

  > * {
    flex-shrink: 0;
  }
}

.wl-search {
  background-color: var(--kobo-surface);
  padding: 0 8px;

  :deep(.q-field__control) {
    height: 32px;
  }
  :deep(input) {
    color: var(--kobo-text-2);
    font-size: 12px;
  }
}

.wl-group-header:hover {
  background: var(--kobo-hover);
}

.wl-project-group + .wl-project-group {
  margin-top: var(--kobo-space-md);
  border-top: 1px solid var(--kobo-border);
}

.wl-project-label {
  display: flex;
  align-items: center;
  gap: var(--kobo-space-sm);
  margin: 0;
  padding: var(--kobo-space-sm) var(--kobo-space-md) 0;
  color: var(--kobo-text);
  font-size: 1rem;
  font-weight: 600;
  line-height: 1.5;
}
</style>
