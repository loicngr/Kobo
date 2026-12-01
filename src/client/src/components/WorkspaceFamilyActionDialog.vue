<template>
  <q-dialog ref="dialogRef" :aria-labelledby="titleId" :aria-describedby="descriptionId" @hide="onDialogHide">
    <q-card class="family-dialog">
      <header class="family-header">
        <q-icon class="family-icon" :name="deleting ? 'delete_outline' : 'inventory_2'" size="22px" aria-hidden="true" />
        <div>
          <h2 :id="titleId">{{ t(deleting ? 'workspaceFamily.deleteTitle' : 'workspaceFamily.archiveTitle') }}</h2>
          <p :id="descriptionId">{{ t(deleting ? 'workspaceFamily.deleteWarning' : 'workspaceFamily.archiveHint') }}</p>
        </div>
      </header>

      <div class="family-body">
        <label v-if="additionalCount" class="family-choice">
          <input v-model="includeDescendants" type="checkbox" :aria-controls="previewId" />
          <span>{{ t('workspaceFamily.includeChildren', additionalCount) }}</span>
        </label>
        <ul :id="previewId" class="family-preview" :aria-label="t('workspaceList.title')" tabindex="0">
          <li v-for="row in rows" :key="row.member.id"
            :class="{ 'is-root': !row.depth, 'is-kept': !row.affected }"
            :style="{ '--depth': row.depth }">
            <q-icon :name="row.depth ? 'subdirectory_arrow_right' : 'folder_open'" size="18px" aria-hidden="true" />
            <div class="member-copy">
              <strong>{{ row.member.name }}</strong>
              <span v-if="row.parent" class="sr-only">{{ t('workspaceFamily.childOf', { name: row.parent.name }) }}</span>
              <code v-if="!deleting || row.affected">{{ row.member.workingBranch }}</code>
            </div>
            <span v-if="row.status" class="member-state">{{ t(row.status) }}</span>
          </li>
        </ul>
        <p v-if="archivedOnly && targets.some(ws => !ws.archivedAt)" class="family-warning">
          {{ t('workspaceFamily.activeCleanup') }}
        </p>

        <template v-if="deleting">
          <div class="branch-confirmation">
            <label :for="confirmationId">{{ t('bulk.branches') }}</label>
            <q-input v-model="confirmation" :for="confirmationId" outlined dense dark type="textarea"
              :rows="Math.min(4, targets.length) || 1" :spellcheck="false" autocapitalize="off" autocomplete="off" />
          </div>
          <div v-if="allowBranchDeletion" class="branch-options">
            <q-checkbox v-model="localBranch" dense :label="t('workspaceList.deleteDialog.deleteLocal')" />
            <q-checkbox v-model="remoteBranch" dense :disable="!localBranch" :label="t('workspaceList.deleteDialog.deleteRemote')" />
          </div>
          <p v-if="allowBranchDeletion && remoteBranch" class="family-warning">{{ t('workspaceList.deleteDialog.warning') }}</p>
        </template>
      </div>

      <q-card-actions align="right" class="family-footer">
        <q-btn flat no-caps :label="t('common.cancel')" @click="onDialogCancel" />
        <q-btn unelevated no-caps :color="deleting ? 'negative' : 'primary'" :label="confirmLabel" :disable="!ready" @click="confirm" />
      </q-card-actions>
      <span class="sr-only" role="status">{{ confirmLabel }}</span>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { useDialogPluginComponent } from 'quasar'
import type { WorkspaceFamilyChoice } from 'src/composables/use-workspace-family-actions'
import { computed, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkspaceFamilyAction, WorkspaceFamilyMember } from '../../../shared/workspace-family'

const props = defineProps<{
  action: WorkspaceFamilyAction
  members: WorkspaceFamilyMember[]
  selectedIds: ReadonlySet<string>
  allowBranchDeletion: boolean
  deleteLocalBranch?: boolean
  archivedOnly?: boolean
}>()
defineEmits(useDialogPluginComponent.emits)
const { dialogRef, onDialogHide, onDialogOK, onDialogCancel } = useDialogPluginComponent<WorkspaceFamilyChoice>()
const { t } = useI18n()
const titleId = useId()
const descriptionId = useId()
const previewId = useId()
const confirmationId = useId()
const deleting = computed(() => props.action === 'delete')
const includeDescendants = ref(false)
const confirmation = ref('')
const localBranch = ref(props.deleteLocalBranch ?? false)
const remoteBranch = ref(false)
const additionalCount = computed(
  () =>
    props.members.filter((member) => !props.selectedIds.has(member.id) && (deleting.value || !member.archivedAt))
      .length,
)

// The backend sends children first for execution. Show the family from the parent down.
const hierarchy = computed(() => {
  const memberIds = new Set(props.members.map((member) => member.id))
  const children = new Map<string | null, WorkspaceFamilyMember[]>()
  for (const member of props.members) {
    const parentId =
      member.parentWorkspaceId && memberIds.has(member.parentWorkspaceId) ? member.parentWorkspaceId : null
    if (!children.has(parentId)) children.set(parentId, [])
    children.get(parentId)!.push(member)
  }
  const ordered: { member: WorkspaceFamilyMember; parent?: WorkspaceFamilyMember; depth: number }[] = []
  function visit(parent: WorkspaceFamilyMember | undefined, depth: number) {
    for (const member of children.get(parent?.id ?? null) ?? []) {
      ordered.push({ member, parent, depth })
      visit(member, depth + 1)
    }
  }
  visit(undefined, 0)
  return ordered
})
const rows = computed(() =>
  hierarchy.value.map((row) => {
    const { member, parent } = row
    const included = includeDescendants.value || props.selectedIds.has(member.id)
    const affected = included && (deleting.value || !member.archivedAt)
    let status: string | undefined
    if (!deleting.value && member.archivedAt) status = 'workspaceFamily.alreadyArchived'
    else if (!included)
      status =
        deleting.value && parent && props.selectedIds.has(parent.id)
          ? 'workspaceFamily.detached'
          : 'workspaceFamily.kept'
    else if (member.archivedAt) status = 'pins.archived'
    else if (props.archivedOnly) status = 'workspaceFamily.active'
    return { ...row, affected, status }
  }),
)
const targets = computed(() => rows.value.filter((row) => row.affected).map((row) => row.member))
const confirmLabel = computed(() =>
  t(deleting.value ? 'workspaceFamily.deleteCount' : 'workspaceFamily.archiveCount', targets.value.length),
)
const ready = computed(
  () =>
    targets.value.length > 0 &&
    (!deleting.value || confirmation.value.trim() === targets.value.map((ws) => ws.workingBranch).join('\n')),
)
watch(includeDescendants, () => {
  confirmation.value = ''
  localBranch.value = !includeDescendants.value && !!props.deleteLocalBranch
  remoteBranch.value = false
})
watch(localBranch, (value) => {
  if (!value) remoteBranch.value = false
})
function confirm() {
  if (ready.value)
    onDialogOK({
      includeDescendants: includeDescendants.value,
      deleteLocalBranch: deleting.value && props.allowBranchDeletion && localBranch.value,
      deleteRemoteBranch: deleting.value && props.allowBranchDeletion && localBranch.value && remoteBranch.value,
    })
}
</script>

<style scoped>
.family-dialog {
  width: 35rem;
  max-width: 100%;
  max-height: 85dvh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  color: var(--kobo-text);
  background: var(--kobo-surface);
  border: 1px solid var(--kobo-border);
  border-radius: var(--kobo-radius-lg);
}
.family-header, .family-footer {
  flex: none;
  padding: var(--kobo-space-lg) var(--kobo-space-xl);
}
.family-header {
  display: flex;
  align-items: flex-start;
  gap: var(--kobo-space-md);
}
.family-icon {
  padding: var(--kobo-space-sm);
  box-sizing: content-box;
  color: var(--kobo-text-2);
  background: var(--kobo-surface-2);
  border: 1px solid var(--kobo-border);
  border-radius: var(--kobo-radius-md);
}
.family-header h2 {
  margin: 0;
  font-size: 1.5rem;
  line-height: 1.4;
  font-weight: 600;
  letter-spacing: normal;
}
.family-header p, .family-warning {
  margin: var(--kobo-space-xs) 0 0;
  font-size: .8125rem;
  line-height: 1.5;
}
.family-header p { color: var(--kobo-text-2); }
.family-body {
  display: flex;
  flex-direction: column;
  gap: var(--kobo-space-md);
  overflow: auto;
  padding: 0 var(--kobo-space-xl) var(--kobo-space-xl);
}
.family-body > * { flex: none; }
.family-choice {
  display: flex;
  align-items: center;
  gap: var(--kobo-space-md);
  min-height: 44px;
  padding: var(--kobo-space-sm) var(--kobo-space-md);
  font-weight: 500;
  cursor: pointer;
  background: var(--kobo-surface-2);
  border: 1px solid var(--kobo-border);
  border-radius: var(--kobo-radius-md);
}
.family-choice:hover { background: var(--kobo-hover); }
.family-choice:has(:checked) { border-color: var(--kobo-accent); }
.family-choice input {
  width: 1rem;
  height: 1rem;
  margin: 0;
  flex: none;
  accent-color: var(--kobo-accent);
  color-scheme: dark;
}
.family-choice input:focus-visible { outline: none; }
.family-choice:has(:focus-visible), .family-preview:focus-visible {
  outline: 2px solid var(--kobo-accent);
  outline-offset: -2px;
}
.family-preview {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 32vh;
  overflow: auto;
}
.family-preview li {
  display: flex;
  align-items: flex-start;
  gap: var(--kobo-space-sm);
  padding: var(--kobo-space-sm) var(--kobo-space-xs);
  padding-inline-start: calc(var(--kobo-space-xs) + min(var(--depth), 4) * var(--kobo-space-lg));
}
.family-preview .is-root:not(:first-child) { border-top: 1px solid var(--kobo-border); }
.family-preview .q-icon { color: var(--kobo-text-3); margin-top: var(--kobo-space-2xs); }
.member-copy { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.member-copy strong { display: block; font-weight: 500; }
.is-root strong { font-weight: 600; }
.member-copy code, .member-state { color: var(--kobo-text-3); font-size: .75rem; }
.member-copy code { display: block; font-family: var(--kobo-font-mono); }
.member-state { flex: none; }
.is-kept strong { color: var(--kobo-text-3); }
.family-warning { margin: 0; color: var(--kobo-warning); }
.branch-confirmation label { display: block; margin-bottom: var(--kobo-space-xs); color: var(--kobo-text-2); }
.branch-confirmation :deep(textarea) { font-family: var(--kobo-font-mono); }
.branch-options { display: flex; flex-wrap: wrap; gap: var(--kobo-space-md); }
.family-footer {
  border-top: 1px solid var(--kobo-border);
  background: var(--kobo-surface-2);
  gap: var(--kobo-space-sm);
}
.family-footer .q-btn { min-height: 40px; margin: 0; }
@media (max-width: 480px) {
  .family-header, .family-footer { padding: var(--kobo-space-md) var(--kobo-space-lg); }
  .family-body { padding-inline: var(--kobo-space-lg); }
}
</style>
