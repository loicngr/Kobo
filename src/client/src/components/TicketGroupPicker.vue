<template>
  <div class="column q-gutter-y-sm">
    <div class="row items-center q-gutter-sm no-wrap">
      <q-select
        :model-value="selectedRelations"
        :options="relationOptions"
        class="col"
        dark
        dense
        outlined
        stack-label
        multiple
        use-chips
        emit-value
        map-options
        :loading="loading"
        :disable="disabled || !group"
        :label="$t('ticketGroup.relations')"
        :hint="$t('ticketGroup.relationsHint')"
        @update:model-value="load"
      />
      <q-btn flat dense round icon="refresh" :disable="disabled || loading" :aria-label="$t('common.refresh')" @click="load(group ? selectedRelations : undefined)">
        <q-tooltip>{{ $t('common.refresh') }}</q-tooltip>
      </q-btn>
    </div>
    <div v-if="canSaveDefault" class="q-pt-sm">
      <q-btn flat dense no-caps size="sm" color="kobo-2" icon="save" :label="$t('ticketGroup.saveDefault')" :loading="saving" @click="saveDefault" />
    </div>

    <div v-if="error" role="alert" class="text-caption text-negative">{{ $t('ticketGroup.loadFailed', { error }) }}</div>
    <div v-else-if="loading" role="status" class="text-caption text-kobo-3">{{ $t('ticketGroup.loading') }}</div>
    <template v-else-if="group">
      <div v-if="group.unreadable > 0" role="status" class="text-caption text-warning">{{ $t('ticketGroup.unreadable', { count: group.unreadable }) }}</div>
      <div v-if="selectedRelations.length === 0" class="text-caption text-kobo-3">{{ $t('ticketGroup.chooseRelations') }}</div>
      <div v-else-if="group.tickets.length === 0" class="text-caption text-kobo-3">{{ $t('ticketGroup.empty') }}</div>
      <template v-else>
        <q-checkbox
          dense
          dark
          :model-value="allSelected"
          :disable="disabled"
          :label="$t('ticketGroup.selected', { count: modelValue.length, total: group.tickets.length })"
          @update:model-value="select(allSelected ? [] : group.tickets)"
        />
        <q-list dense dark bordered separator class="group-tickets rounded-borders scroll">
          <q-item v-for="ticket in group.tickets" :key="ticket.url" tag="label" :disable="disabled">
            <q-item-section side>
              <q-checkbox dense dark :model-value="selectedUrls.has(ticket.url)" :disable="disabled" :aria-label="ticket.title" @update:model-value="toggle(ticket)" />
            </q-item-section>
            <q-item-section>
              <q-item-label>{{ ticket.title }}</q-item-label>
              <q-item-label v-if="ticket.status" caption>{{ ticket.status }}</q-item-label>
            </q-item-section>
          </q-item>
        </q-list>
        <div class="text-caption text-kobo-3">{{ $t('ticketGroup.doneHint') }}</div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { useSettingsStore } from 'src/stores/settings'
import { apiFetch } from 'src/utils/api'
import { createLatestRequest } from 'src/utils/latest-request'
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { GroupTicketInput, NotionTicketGroup } from '../../../shared/ticket-group'

const props = defineProps<{ url: string; modelValue: GroupTicketInput[]; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [tickets: GroupTicketInput[]] }>()

const $q = useQuasar()
const { t } = useI18n()
const settingsStore = useSettingsStore()
const request = createLatestRequest()
const group = ref<NotionTicketGroup | null>(null)
const selectedRelations = ref<string[]>([])
const loading = ref(false)
const saving = ref(false)
const error = ref('')

const relationOptions = computed(() =>
  (group.value?.relations ?? []).map(({ name, count, more }) => ({
    value: name,
    label: `${name} (${count}${more ? '+' : ''})`,
  })),
)
const selectedUrls = computed(() => new Set(props.modelValue.map((ticket) => ticket.url)))
const allSelected = computed(() => props.modelValue.length === group.value?.tickets.length)
// Saved names this page does not have: they belong to other kinds of group.
const otherGroupNames = computed(() => {
  const names = (group.value?.relations ?? []).map((relation) => relation.name.trim())
  return settingsStore.global.notionGroupTicketProperties.filter((name) => !names.includes(name))
})
const canSaveDefault = computed(() => {
  const saved = settingsStore.global.notionGroupTicketProperties
  const known = saved.filter((name) => !otherGroupNames.value.includes(name))
  return (
    selectedRelations.value.length > 0 &&
    (known.length !== selectedRelations.value.length ||
      selectedRelations.value.some((name) => !known.includes(name.trim())))
  )
})

function select(tickets: GroupTicketInput[]) {
  emit(
    'update:modelValue',
    tickets.map(({ url, title }) => ({ url, title })),
  )
}

function toggle(ticket: GroupTicketInput) {
  select(
    (group.value?.tickets ?? []).filter(({ url }) =>
      url === ticket.url ? !selectedUrls.value.has(url) : selectedUrls.value.has(url),
    ),
  )
}

/** Without `relations`, the server applies the ones saved in Settings. */
async function load(relations?: string[]) {
  const signal = request.begin()
  if (relations) selectedRelations.value = relations
  loading.value = true
  error.value = ''
  select([])
  try {
    const result = await apiFetch<NotionTicketGroup>('/api/notion/ticket-group', {
      method: 'POST',
      body: { url: props.url, ...(relations ? { properties: relations } : {}) },
      signal,
    })
    if (!request.isCurrent(signal)) return
    group.value = result
    selectedRelations.value = result.selected
    // Launching a finished ticket would reopen it in Notion: leave that to an explicit choice.
    select(result.tickets.filter((ticket) => !ticket.done))
  } catch (err) {
    if (request.isCurrent(signal)) error.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (request.isCurrent(signal)) loading.value = false
  }
}

async function saveDefault() {
  saving.value = true
  try {
    await settingsStore.updateGlobal({
      notionGroupTicketProperties: [...otherGroupNames.value, ...selectedRelations.value],
    })
    $q.notify({ type: 'positive', message: t('ticketGroup.defaultSaved'), position: 'top' })
  } catch (err) {
    $q.notify({ type: 'negative', message: err instanceof Error ? err.message : String(err), position: 'top' })
  } finally {
    saving.value = false
  }
}

watch(
  () => props.url,
  () => {
    group.value = null
    selectedRelations.value = []
    void load()
  },
  { immediate: true },
)
onUnmounted(() => request.abort())
</script>

<style scoped>
.group-tickets {
  max-height: 320px;
}
</style>
