<template>
  <q-dialog
    :model-value="modelValue"
    :persistent="busy"
    :aria-label="$t(`checkout.${mode}.title`)"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <q-card dark class="full-width">
      <q-form @submit.prevent="submit">
        <q-card-section>
          <div class="text-subtitle1">{{ $t(`checkout.${mode}.title`) }}</div>
          <div class="text-caption text-kobo-3 q-mt-xs">{{ $t(`checkout.${mode}.intro`) }}</div>
        </q-card-section>

        <q-card-section class="q-pt-none column q-gutter-y-sm">
          <template v-if="mode === 'switch'">
            <q-checkbox v-model="create" dense dark :disable="busy" :label="$t('checkout.create')" />
            <q-input
              v-if="create"
              v-model="newBranch"
              dark
              outlined
              dense
              autofocus
              :disable="busy"
              :label="$t('checkout.newBranch')"
            />
            <q-select
              v-else
              v-model="branch"
              dark
              outlined
              dense
              use-input
              input-debounce="0"
              :disable="busy"
              :loading="loading"
              :options="options"
              :label="$t('checkout.branch')"
              @filter="filter"
            />
            <q-select
              v-model="sourceBranch"
              dark
              outlined
              dense
              use-input
              input-debounce="0"
              :disable="busy"
              :loading="loading"
              :options="options"
              :label="$t('createPage.sourceBranch')"
              :hint="$t(create ? 'checkout.sourceHintCreate' : 'checkout.sourceHint')"
              @filter="filter"
            />
          </template>

          <template v-else-if="mode === 'rename'">
            <q-input
              v-model="newBranch"
              dark
              outlined
              dense
              autofocus
              :disable="busy"
              :label="$t('checkout.newBranch')"
            />
            <q-checkbox v-model="renameRemote" dense dark :disable="busy" :label="$t('checkout.renameRemote')" />
          </template>

          <q-input
            v-else
            v-model="path"
            dark
            outlined
            dense
            autofocus
            :disable="busy"
            :label="$t('checkout.path')"
            :hint="$t('checkout.pathHint')"
          />

          <div v-if="error" role="alert" class="text-caption text-negative">{{ error }}</div>
        </q-card-section>

        <q-card-actions align="right">
          <q-btn
            flat
            no-caps
            color="kobo-2"
            :disable="busy"
            :label="$t('common.cancel')"
            @click="emit('update:modelValue', false)"
          />
          <q-btn
            type="submit"
            color="primary"
            no-caps
            :loading="busy"
            :disable="!ready"
            :label="$t(`checkout.${mode}.submit`)"
          />
        </q-card-actions>
      </q-form>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useWorkspaceStore, type Workspace } from 'src/stores/workspace'
import { apiFetchResponse, apiResponseError } from 'src/utils/api'
import { checkoutErrorMessage } from 'src/utils/checkout-error'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{ modelValue: boolean; mode: 'switch' | 'rename' | 'move'; workspace: Workspace }>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; done: [] }>()

const store = useWorkspaceStore()
const $q = useQuasar()
const { t } = useI18n()

const create = ref(false)
const branch = ref<string | null>(null)
const newBranch = ref('')
const sourceBranch = ref('')
const renameRemote = ref(false)
const path = ref('')
const error = ref('')
const busy = ref(false)
const loading = ref(false)
const branches = ref<string[]>([])
const options = ref<string[]>([])

const ready = computed(() => {
  if (props.mode === 'move') return !!path.value.trim() && path.value.trim() !== props.workspace.worktreePath
  if (props.mode === 'rename' || create.value)
    return !!newBranch.value.trim() && newBranch.value.trim() !== props.workspace.workingBranch
  return !!branch.value && branch.value !== props.workspace.workingBranch
})

function filter(value: string, update: (apply: () => void) => void) {
  update(() => {
    options.value = branches.value.filter((name) => name.toLowerCase().includes(value.toLowerCase()))
  })
}

async function loadBranches() {
  const { id, projectPath } = props.workspace
  loading.value = true
  try {
    const res = await apiFetchResponse(`/api/git/branches?path=${encodeURIComponent(projectPath)}`)
    if (!res.ok) throw await apiResponseError(res)
    const data = (await res.json()) as { local?: string[]; remote?: string[] }
    if (props.workspace.id !== id) return
    const remote = (data.remote ?? []).filter((name) => name.startsWith('origin/')).map((name) => name.slice(7))
    branches.value = [...new Set([...(data.local ?? []), ...remote])]
      .filter((name) => name !== 'HEAD' && !name.startsWith('kobo-backup/') && !name.startsWith('('))
      .sort()
  } catch {
    error.value = t('checkout.branchesFailed')
  } finally {
    loading.value = false
  }
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    create.value = false
    branch.value = null
    newBranch.value = props.mode === 'rename' ? props.workspace.workingBranch : ''
    sourceBranch.value = props.workspace.sourceBranch
    renameRemote.value = false
    path.value = props.workspace.worktreePath
    error.value = ''
    if (props.mode === 'switch') void loadBranches()
  },
  { immediate: true },
)

async function submit() {
  if (!ready.value || busy.value) return
  const { id, sourceBranch: currentSource } = props.workspace
  busy.value = true
  error.value = ''
  try {
    let message: string
    if (props.mode === 'move') {
      const moved = await store.moveWorkspaceWorktree(id, path.value.trim())
      message = t('checkout.move.done', { path: moved.worktreePath })
    } else if (props.mode === 'rename') {
      const renamed = await store.renameWorkspaceBranch(id, newBranch.value.trim(), renameRemote.value)
      message = t('git.renameBranchSuccess', { branch: renamed.workingBranch })
    } else {
      const { workspace, pullRequest } = await store.switchWorkspaceBranch(id, {
        branch: create.value ? newBranch.value.trim() : branch.value!,
        create: create.value,
        ...(sourceBranch.value && sourceBranch.value !== currentSource ? { sourceBranch: sourceBranch.value } : {}),
      })
      message = pullRequest
        ? t('checkout.switch.donePr', { branch: workspace.workingBranch, n: pullRequest.number })
        : t('checkout.switch.done', { branch: workspace.workingBranch })
    }
    $q.notify({ type: 'positive', message, position: 'top' })
    emit('update:modelValue', false)
    emit('done')
  } catch (e) {
    error.value = checkoutErrorMessage(e, t)
  } finally {
    busy.value = false
  }
}
</script>
