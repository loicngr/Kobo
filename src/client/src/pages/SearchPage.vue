<template>
  <q-page class="q-pa-md search-page">
    <div class="search-header">
      <div class="row items-center q-mb-md">
        <DrawerToggleButton class="q-mr-sm" />
        <h2 class="text-h5">{{ $t('search.title') }}</h2>
        <q-space />
        <TourReplayButton tour-id="search" />
      </div>

      <!-- QInput forwards attrs to the native input, so the anchor lives on this wrapper. -->
      <div data-tour="search-input">
        <q-input
          ref="inputEl"
          v-model="store.query"
          dense
          dark
          outlined
          clearable
          autofocus
          :placeholder="$t('search.placeholder')"
          @update:model-value="scheduleSearch"
          @clear="store.clear()"
        >
          <template #prepend>
            <q-icon name="search" />
          </template>
        </q-input>
      </div>

      <div class="row items-center q-mt-sm q-gutter-sm">
        <q-toggle
          v-model="store.includeArchived"
          data-tour="search-archived"
          :label="$t('search.includeArchived')"
          dense
          dark
          color="primary"
          size="sm"
        />
        <q-space />
        <span v-if="store.results.length > 0" class="text-caption text-kobo-3">
          {{ $t('search.resultCount', { n: store.results.length }) }}
        </span>
      </div>
    </div>

    <div v-if="store.indexStatus.state === 'building'" class="text-caption text-kobo-3 q-mt-sm" role="status">
      {{ $t('search.indexing', { processed: store.indexStatus.processed, total: store.indexStatus.total }) }}
    </div>
    <div v-else-if="store.indexStatus.state === 'error'" class="text-caption text-negative q-mt-sm" role="status">{{ $t('search.indexUnavailable') }}</div>
    <q-separator dark class="q-my-md" />

    <div v-if="store.loading" class="text-kobo-3 text-caption">{{ $t('search.loading') }}</div>

    <div v-else-if="store.error" class="text-negative text-caption">
      {{ $t('search.error', { message: store.error }) }}
    </div>

    <div
      v-else-if="store.query.trim().length > 0 && store.results.length === 0"
      class="text-kobo-3 text-caption"
    >
      {{ $t('search.noResults') }}
    </div>

    <div v-else-if="store.results.length > 0" class="search-results">
      <button
        v-for="(r, idx) in store.results"
        :key="`${r.workspaceId}-${r.timestamp}-${idx}`"
        type="button"
        class="search-result full-width text-left q-pa-sm q-mb-sm cursor-pointer"
        @click="openResult(r)"
      >
        <span class="row items-center q-mb-xs text-caption">
          <span class="text-kobo-2 text-weight-medium">{{ r.workspaceName }}</span>
          <q-badge v-if="r.archived" color="kobo-3" text-color="kobo-ink" class="q-ml-xs" :label="$t('common.archive')" />
          <q-space />
          <q-badge
            :color="r.type === 'user:message' ? 'blue-grey-7' : 'kobo-accent-hover'"
            class="q-mr-sm"
            :label="typeLabel(r.type)"
          />
          <span class="text-kobo-3">{{ timeAgo(r.timestamp) }}</span>
        </span>
        <span class="search-snippet text-body2 text-kobo-2">{{ r.snippet }}</span>
      </button>
    </div>
  </q-page>
</template>

<script setup lang="ts">
import DrawerToggleButton from 'src/components/DrawerToggleButton.vue'
import TourReplayButton from 'src/components/TourReplayButton.vue'
import { useSearchIndexStatus } from 'src/composables/use-search-index-status'
import { useTours } from 'src/composables/use-tours'
import { type SearchResult, useSearchStore } from 'src/stores/search'
import { useTimeAgo } from 'src/utils/formatters'
import { navigateToWorkspaceTarget } from 'src/utils/sprint-navigation'
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

const store = useSearchStore()
useSearchIndexStatus(() => store.search(true))
const router = useRouter()
const { t } = useI18n()
const { timeAgo } = useTimeAgo()
const { scheduleAutoRun } = useTours()

onMounted(() => {
  scheduleAutoRun('search')
})

const inputEl = ref<HTMLInputElement | null>(null)
let debounceTimer: ReturnType<typeof setTimeout> | null = null
onUnmounted(() => {
  if (debounceTimer) clearTimeout(debounceTimer)
  store.cancel()
})

function scheduleSearch(): void {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    void store.search()
  }, 250)
}

// Re-run the search whenever the toggle flips, without waiting for debounce.
watch(
  () => store.includeArchived,
  () => {
    if (store.query.trim().length > 0) {
      void store.search()
    }
  },
)

function openResult(result: SearchResult): void {
  void navigateToWorkspaceTarget(
    router,
    { workspaceId: result.workspaceId, ...(result.sessionId ? { sessionId: result.sessionId } : {}) },
    { eventId: result.eventId },
  )
}

function typeLabel(type: string): string {
  if (type === 'user:message') return t('search.eventType.userMessage')
  if (type === 'agent:output' || type === 'agent:event') return t('search.eventType.agentOutput')
  return type
}
</script>

<style lang="scss" scoped>
.search-page {
  max-width: 900px;
  margin: 0 auto;
}
.search-result {
  background-color: var(--kobo-surface-2);
  border: 1px solid var(--kobo-border-subtle);
  border-radius: 6px;
  transition: border-color 120ms;

  &:hover, &:focus-visible {
    border-color: var(--kobo-accent);
  }
}
.search-snippet {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.4;
}
</style>
