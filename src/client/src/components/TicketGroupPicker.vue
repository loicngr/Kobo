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
        @update:model-value="(names: string[]) => load(names)"
      />
      <q-btn flat dense round icon="refresh" :disable="disabled || loading" :aria-label="$t('common.refresh')" @click="load(group ? selectedRelations : undefined)">
        <q-tooltip>{{ $t('common.refresh') }}</q-tooltip>
      </q-btn>
    </div>
    <q-select
      v-if="group && group.ticketRelations.length > 0"
      :model-value="selectedBlockers"
      :options="group.ticketRelations"
      dark
      dense
      outlined
      stack-label
      multiple
      use-chips
      :disable="disabled || loading"
      :label="$t('ticketGroup.blockedBy')"
      :hint="$t('ticketGroup.blockedByHint')"
      @update:model-value="(names: string[]) => load(selectedRelations, names)"
    />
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
              <q-item-label v-if="ticket.blockedBy.length > 0" caption>
                <q-icon name="hourglass_empty" aria-hidden="true" />
                {{ $t('ticketGroup.waitsFor', { tickets: labels(ticket.blockedBy) }) }}
              </q-item-label>
            </q-item-section>
          </q-item>
        </q-list>
        <div class="text-caption text-kobo-3">{{ $t('ticketGroup.doneHint') }}</div>
        <div v-if="loop" role="alert" class="text-caption text-negative">{{ $t('ticketGroup.loop', { tickets: loop }) }}</div>
        <div v-if="outsideBlockers" role="status" class="text-caption text-warning">{{ $t('ticketGroup.outsideBlockers', { tickets: outsideBlockers }) }}</div>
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
import {
  findTicketLoop,
  type GroupTicketInput,
  type NotionTicketGroup,
  type TicketRef,
  ticketLabel,
} from '../../../shared/ticket-group'

const props = defineProps<{ url: string; modelValue: GroupTicketInput[]; disabled?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [tickets: GroupTicketInput[]] }>()

const $q = useQuasar()
const { t } = useI18n()
const settingsStore = useSettingsStore()
const request = createLatestRequest()
const group = ref<NotionTicketGroup | null>(null)
const selectedRelations = ref<string[]>([])
const selectedBlockers = ref<string[]>([])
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
const labels = (tickets: TicketRef[]) => tickets.map((ticket) => ticketLabel(ticket.title)).join(', ')
const loop = computed(() =>
  findTicketLoop(props.modelValue)
    ?.map((ticket) => ticketLabel(ticket.title))
    .join(' → '),
)
const outsideBlockers = computed(() => {
  const blockers = props.modelValue.flatMap((ticket) => ticket.blockedBy ?? [])
  const outside = blockers.filter((blocker) => !selectedUrls.value.has(blocker.url))
  return labels([...new Map(outside.map((blocker) => [blocker.url, blocker])).values()])
})

/** What saving `selected` as default gives. Saved names this page does not have belong to other kinds of group. */
function newDefault(saved: string[], names: string[], selected: string[]) {
  const others = saved.filter((name) => !names.some((known) => known.trim() === name))
  const known = saved.length - others.length
  return {
    value: [...others, ...selected],
    changed: known !== selected.length || selected.some((name) => !saved.includes(name.trim())),
  }
}
const ticketDefault = computed(() =>
  newDefault(
    settingsStore.global.notionGroupTicketProperties,
    (group.value?.relations ?? []).map((relation) => relation.name),
    selectedRelations.value,
  ),
)
const blockerDefault = computed(() =>
  newDefault(
    settingsStore.global.notionBlockedByProperties ?? [],
    group.value?.ticketRelations ?? [],
    selectedBlockers.value,
  ),
)
const canSaveDefault = computed(
  () => selectedRelations.value.length > 0 && (ticketDefault.value.changed || blockerDefault.value.changed),
)

function select(tickets: GroupTicketInput[]) {
  emit(
    'update:modelValue',
    tickets.map(({ url, title, blockedBy }) => ({ url, title, ...(blockedBy?.length ? { blockedBy } : {}) })),
  )
}

function toggle(ticket: GroupTicketInput) {
  select(
    (group.value?.tickets ?? []).filter(({ url }) =>
      url === ticket.url ? !selectedUrls.value.has(url) : selectedUrls.value.has(url),
    ),
  )
}

/** Without `relations` or `blockers`, the server applies the ones saved in Settings. */
async function load(relations?: string[], blockers?: string[]) {
  const signal = request.begin()
  // Another "blocked by" property lists the same tickets: keep what the user ticked.
  const ticked = blockers ? selectedUrls.value : null
  if (relations) selectedRelations.value = relations
  if (blockers) selectedBlockers.value = blockers
  loading.value = true
  error.value = ''
  select([])
  try {
    const result = await apiFetch<NotionTicketGroup>('/api/notion/ticket-group', {
      method: 'POST',
      body: {
        url: props.url,
        ...(relations ? { properties: relations } : {}),
        ...(blockers ? { blockedBy: blockers } : {}),
      },
      signal,
    })
    if (!request.isCurrent(signal)) return
    group.value = result
    selectedRelations.value = result.selected
    selectedBlockers.value = result.blockedBySelected
    // Launching a finished ticket would reopen it in Notion: leave that to an explicit choice.
    select(result.tickets.filter((ticket) => (ticked ? ticked.has(ticket.url) : !ticket.done)))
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
      notionGroupTicketProperties: ticketDefault.value.value,
      notionBlockedByProperties: blockerDefault.value.value,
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
    selectedBlockers.value = []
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
