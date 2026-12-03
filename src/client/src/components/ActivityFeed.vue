<template>
  <!-- Follow actual conversation requests; cached and empty feeds need no artificial delay. -->
  <div v-if="switching" class="activity-feed-switching">
    <q-spinner-dots size="40px" color="primary" />
  </div>
  <div v-else class="activity-feed-wrap" data-tour="ws-chat">
    <div v-if="focusingHistory" data-testid="history-focus-loading" role="status" class="row items-center justify-center q-pa-sm text-caption text-kobo-3">
      <q-spinner size="sm" class="q-mr-sm" /> {{ $t('activity.loading_older') }}
    </div>
    <div v-if="workspaceStore.sessionsErrors[props.workspaceId]" role="alert" class="q-pa-sm text-negative">
      {{ $t('activity.sessionsError', { message: workspaceStore.sessionsErrors[props.workspaceId] }) }}
      <q-btn flat dense :label="$t('common.retry')" @click="workspaceStore.fetchSessions(props.workspaceId)" />
    </div>
    <div v-if="historyError" data-testid="history-load-error" role="alert" class="q-pa-sm text-negative">
      {{ $t('activity.historyError', { message: historyError }) }}
      <q-btn flat dense :label="$t('common.retry')" @click="retryHistory" />
    </div>
    <!-- Off-screen live region. Deliberately NOT wrapped around the feed:
         announcing the container would read out every streaming fragment. -->
    <div
      data-testid="activity-live-region"
      class="sr-only"
      role="log"
      aria-live="polite"
      aria-atomic="true"
      :aria-label="$t('activity.a11y.region')"
    >
      {{ liveAnnouncement }}
    </div>
    <!-- Live, transient indicator while the engine compacts context — the feed
         looks frozen for a minute or two otherwise. Cleared automatically when
         compaction ends (boundary / session end). -->
    <transition name="fade">
      <div v-if="isCompacting" class="activity-feed-compacting">
        <q-spinner-dots size="18px" color="primary" />
        <span class="text-caption text-kobo-2">{{ $t('activity.compacting') }}</span>
      </div>
    </transition>
    <q-scroll-area
      ref="scrollRef"
      class="activity-feed-scroll"
      @scroll="onScroll"
      @wheel.passive="cancelInitialSettle"
      @touchstart.passive="cancelInitialSettle"
      @pointerdown.passive="cancelInitialSettle"
      @keydown="cancelInitialSettle"
    >
      <div v-if="loadingOlder && !focusingHistory" class="absolute-top text-center q-py-sm text-caption text-kobo-3" style="z-index: 1; pointer-events: none">
        <q-spinner size="sm" /> {{ $t('activity.loading_older') }}
      </div>
      <q-virtual-scroll
        ref="virtualScrollRef"
        class="q-pa-md"
        :items="turns"
        :scroll-target="scrollTargetEl ?? undefined"
        :virtual-scroll-item-size="160"
        :virtual-scroll-slice-size="20"
        @virtual-scroll="onVirtualScroll"
      >
        <template #default="{ item: turn, index }: { item: Turn; index: number }">
          <TurnCard
            :key="turnKey(turn)"
            :turn="turn"
            :workspace-id="props.workspaceId"
            :session-id="selectedSessionId"
            :pin-ready="turn.items.every((item) => !unpersistedItemKeys.has(itemKey(item)) && (item.type !== 'thinking' || !unpersistedItemKeys.has(`thinking:${item.messageId}`)))"
            :data-turn-index="index"
            :data-turn-key="turnKey(turn)"
            :highlighted="turn.items.some((i) => i.eventIds?.includes(highlightedEventId ?? '') ?? false)"
            @scroll-to="onTurnScrollTo"
          />
        </template>
      </q-virtual-scroll>
      <!-- Un workspace neuf n'a rien à montrer : le dire, plutôt que de
           laisser une zone vide qui ressemble à une panne. -->
      <div v-if="turns.length === 0 && rawLines.length === 0 && !loadingOlder" class="activity-feed-empty q-pa-md">
        <q-icon name="forum" size="28px" />
        <div class="activity-feed-empty__title">{{ $t('activity.empty') }}</div>
        <div class="activity-feed-empty__hint">{{ $t('activity.emptyHint') }}</div>
      </div>
      <div v-if="rawLines.length" class="q-px-md q-pb-md">
        <q-expansion-item :label="$t('activity.raw_lines', { n: rawLines.length })" dense>
          <div v-for="(line, i) in rawLines" :key="i" class="text-caption text-kobo-3 q-pa-xs">
            {{ line }}
          </div>
        </q-expansion-item>
      </div>
    </q-scroll-area>
    <button
      v-if="stickyLatestUserMessage"
      type="button"
      class="activity-feed-last-user"
      data-testid="latest-user-message"
      :title="stickyLatestUserMessage.content"
      @click="scrollToLatestUserMessage"
    >
      <q-icon name="person" size="16px" />
      <span class="ellipsis">{{ stickyLatestUserMessage.content }}</span>
    </button>
    <div class="activity-feed-nav-cluster">
      <q-btn
        v-if="!stickToBottom"
        round
        dense
        unelevated
        color="kobo-surface-2"
        text-color="kobo-1"
        icon="arrow_downward"
        size="sm"
        class="activity-feed-nav-btn"
        :title="$t('activity.scroll_to_bottom')"
        :aria-label="$t('activity.scroll_to_bottom')"
        @click="handleScrollToBottomClick"
      />
      <q-btn
        round
        dense
        unelevated
        color="kobo-surface-2"
        text-color="kobo-1"
        icon="arrow_upward"
        size="sm"
        class="activity-feed-nav-btn"
        :title="$t('activity.prev_user_message')"
        :aria-label="$t('activity.prev_user_message')"
        :loading="navigatingUp"
        :disable="navigatingUp"
        @click="goToPreviousUserMessage"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import type { QScrollArea } from 'quasar'
import {
  createFoldCache,
  foldEventsCached,
  isNormalSessionEnd,
  mergeWithUserMessages,
  type UserMessage,
} from 'src/services/agent-event-view'
import { findPreviousUserTurnIndex, groupIntoTurns, itemKey, type Turn, turnKey } from 'src/services/conversation-turns'
import { useAgentStreamStore } from 'src/stores/agent-stream'
import { useParallelReviewStore } from 'src/stores/parallel-review'
import { usePinnedMessagesStore } from 'src/stores/pinned-messages'
import { useSettingsStore } from 'src/stores/settings'
import { useWebSocketStore } from 'src/stores/websocket'
import { useWorkspaceStore } from 'src/stores/workspace'
import type { AgentEvent } from 'src/types/agent-event'
import { ApiError, apiFetchResponse, apiResponseError } from 'src/utils/api'
import { createLatestRequest, isAbortError } from 'src/utils/latest-request'
import { waitForCondition } from 'src/utils/wait-for'
import { isBusyStatus } from 'src/utils/workspace-status'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { parseMessageSource } from '../utils/message-source'
import TurnCard from './TurnCard.vue'

const { t } = useI18n()

const props = defineProps<{ workspaceId: string }>()
const stream = useAgentStreamStore()
const settings = useSettingsStore()
const workspaceStore = useWorkspaceStore()
const websocketStore = useWebSocketStore()
const pinsStore = usePinnedMessagesStore()
watch(
  () => props.workspaceId,
  (id) => {
    void pinsStore.load(id)
  },
  { immediate: true },
)

// Persisted status also restores the banner when opening a compacting workspace.
const isCompacting = computed(() =>
  websocketStore.isViewingCompaction(props.workspaceId, workspaceStore.selectedSessionId),
)

// Resolve the engine_session_id of the selected session to also accept legacy
// events tagged with the engine UUID (before the v6 backfill migration).
const selectedSessionId = computed(() => workspaceStore.selectedSessionId)
const selectedSessionLegacyTag = computed(() => {
  const s = workspaceStore.sessions.find((x) => x.id === selectedSessionId.value)
  return s?.engineSessionId ?? null
})
// Workspace-level events (setup script output, etc.) are persisted with
// session_id=NULL because they fire before any agent session exists. Only
// surface them on the very first session — sessions arrive sorted
// started_at DESC so the oldest one is the last element.
const isFirstSelectedSession = computed(() => {
  const sessions = workspaceStore.sessions
  if (sessions.length === 0) return false
  return selectedSessionId.value === sessions[sessions.length - 1].id
})

// An event (or user message) matches the currently selected session when:
// - no session is selected (fallback to showing everything — typically during
//   the brief window between workspace select and fetchSessions resolving), or
// - the item has no sessionId (workspace-level event) AND the selected session
//   is the first session of the workspace (otherwise these events would replay
//   on every new session), or
// - its sessionId matches the selected session id, or
// - its sessionId matches the engine_session_id of the selected session.
function sessionMatches(sid: string | null | undefined): boolean {
  if (!selectedSessionId.value) return true
  if (!sid) return isFirstSelectedSession.value
  return sid === selectedSessionId.value || sid === selectedSessionLegacyTag.value
}

const userMessages = computed<(UserMessage & { sessionId?: string })[]>(() => {
  const feed = workspaceStore.activityFeeds[props.workspaceId] ?? []
  return feed
    .filter((i) => i.type === 'text' && typeof i.content === 'string' && sessionMatches(i.sessionId))
    .map((i) => ({
      content: i.content,
      sender: (i.meta?.sender as string) ?? 'user',
      source: parseMessageSource(i.meta?.source),
      ts: i.timestamp,
      sessionId: i.sessionId,
      eventIds: [i.id],
    }))
})

const sessionActive = computed(() => {
  if (workspaceStore.isParallelReviewSession(props.workspaceId, selectedSessionId.value)) {
    const review = useParallelReviewStore().statuses[props.workspaceId]
    return review?.reviewSessionId === selectedSessionId.value && review?.phase === 'reviewing'
  }
  const ws = workspaceStore.workspaces.find((w) => w.id === props.workspaceId)
  return isBusyStatus(ws?.status)
})

// One resumable fold state per (workspace, session) view. Re-created whenever
// the view changes; foldEventsCached also invalidates it on its own whenever
// the stream is not a pure append.
let foldCache = createFoldCache()
let foldCacheKey = ''
let previousTurns: Turn[] = []

// Missing delta IDs must not silently produce a partial saved copy.
const unpersistedItemKeys = computed(() => {
  const keys = new Set<string>()
  const events = stream.eventsFor(props.workspaceId)
  const ids = stream.eventIdsFor(props.workspaceId)
  const sessions = stream.sessionIdsFor(props.workspaceId)
  for (let index = 0; index < events.length; index++) {
    if (ids[index] || !sessionMatches(sessions[index])) continue
    const event = events[index]!
    if (event.kind === 'message:thinking') keys.add(`thinking:${event.messageId}`)
    if (event.kind === 'message:text') keys.add(`text:${event.messageId}`)
    if (event.kind === 'tool:call' || event.kind === 'tool:result') keys.add(`tool:${event.toolCallId}`)
  }
  return keys
})

const turns = computed(() => {
  // Filter the stream's parallel arrays (events / timestamps / sessionIds) by
  // the currently selected session BEFORE folding. Without this, session #1's
  // tool calls bleed into session #2's view and vice-versa.
  const allEvents = stream.eventsFor(props.workspaceId)
  const allTs = stream.timestampsFor(props.workspaceId)
  const allSids = stream.sessionIdsFor(props.workspaceId)
  const allIds = stream.eventIdsFor(props.workspaceId)
  const filteredEvents: AgentEvent[] = []
  const filteredTs: string[] = []
  const filteredIds: Array<string | null> = []
  for (let i = 0; i < allEvents.length; i++) {
    if (sessionMatches(allSids[i])) {
      filteredEvents.push(allEvents[i])
      filteredTs.push(allTs[i])
      filteredIds.push(allIds[i] ?? null)
    }
  }
  const viewKey = `${props.workspaceId}::${selectedSessionId.value ?? '*'}`
  if (viewKey !== foldCacheKey) {
    foldCache = createFoldCache()
    previousTurns = []
    foldCacheKey = viewKey
  }
  const agentItems = foldEventsCached(foldCache, filteredEvents, filteredTs, sessionActive.value, filteredIds)
  const merged = mergeWithUserMessages(agentItems, userMessages.value)
  const filtered = merged.filter((item) => {
    if (item.type === 'thinking') return false
    if (item.type !== 'session') return true
    // `started` / `compacted` stay verbose-only. A session ending abnormally
    // (killed / error / watchdog) — or for an absent/unknown reason — is never
    // noise: hiding it behind the verbose toggle is exactly why a crash could
    // look indistinguishable from a normal turn. A *normal* completion, though,
    // happens after every turn and no longer needs to interrupt the feed: the
    // failure case now has its own dedicated `error` item, and the
    // `AgentLivenessChip` shows whether the agent is still running.
    if (item.kind !== 'ended') return settings.showVerboseSystemMessages
    return settings.showVerboseSystemMessages || !isNormalSessionEnd(item.detail)
  })
  previousTurns = groupIntoTurns(filtered, previousTurns)
  return previousTurns
})

const rawLines = computed(() => {
  if (!settings.showVerboseSystemMessages) return []
  return stream
    .eventsFor(props.workspaceId)
    .filter((e: AgentEvent): e is Extract<AgentEvent, { kind: 'message:raw' }> => e.kind === 'message:raw')
    .map((e) => e.content)
})

// ── Screen-reader announcements ────────────────────────────────────────────
// The feed itself is NOT a live region: Codex emits one message:text event per
// token delta (50-200 per message), so announcing the container would read out
// every fragment. We therefore announce only two things — a message that has
// stopped streaming, and a tool call entering or leaving its running state.
const MAX_ANNOUNCED_CHARS = 300

const lastAnnounceable = computed(() => {
  for (let i = turns.value.length - 1; i >= 0; i--) {
    const items = turns.value[i]?.items ?? []
    for (let j = items.length - 1; j >= 0; j--) {
      const item = items[j]
      if (!item) continue
      if (item.type === 'text' && !item.streaming) {
        return { key: `text:${item.messageId}`, text: item.text }
      }
      if (item.type === 'tool') {
        if (!item.result) {
          return { key: `tool:${item.toolCallId}:start`, text: t('activity.a11y.toolStarted', { name: item.name }) }
        }
        const key = `tool:${item.toolCallId}:end`
        return {
          key,
          text: item.result.isError
            ? t('activity.a11y.toolFailed', { name: item.name })
            : t('activity.a11y.toolFinished', { name: item.name }),
        }
      }
    }
  }
  return null
})

const liveAnnouncement = ref('')

watch(lastAnnounceable, (next, previous) => {
  if (!next || next.key === previous?.key) return
  const body = next.key.startsWith('text:')
    ? t('activity.a11y.agentSaid', { text: next.text.slice(0, MAX_ANNOUNCED_CHARS) })
    : next.text
  liveAnnouncement.value = body
})

// ── Auto-scroll + infinite-scroll-up ─────────────────────────────────────
const scrollRef = ref<QScrollArea | null>(null)
const STICKY_THRESHOLD_PX = 60
const FETCH_MORE_THRESHOLD_PX = 200
// Reactive so the conditional "scroll to bottom" button can watch it — the
// button is hidden as long as the user is pinned to the bottom, and pops up
// as soon as they scroll up past STICKY_THRESHOLD_PX.
const stickToBottom = ref(true)
const loadingOlder = ref(false)
const focusingHistory = ref(false)
const historyError = ref('')
const olderRequest = createLatestRequest()
const sessionRequest = createLatestRequest()
const focusRequest = createLatestRequest()
let releaseFocusedHistory: (() => void) | null = null
const highlightedEventId = ref<string | null>(null)
let initialScrollDone = false
let initialAnchorWanted = true
let lastMeasuredScrollSize: number | null = null
let scrollInteraction = 0

// Key pending requests by view so an old response cannot end the current loader.
const pendingSessionFetches = ref(new Set<string>())
const pendingSessionOwners = new Map<string, AbortSignal>()
const switching = computed(() => {
  // Background refreshes must preserve the rendered conversation and its scroll
  // state, including a conversation containing only user messages.
  if (turns.value.length > 0 || rawLines.value.length > 0) return false
  const id = props.workspaceId
  const sid = selectedSessionId.value
  return (
    !!workspaceStore.loadingSessions[id] ||
    websocketStore.isSyncPending(id) ||
    (sid !== null && pendingSessionFetches.value.has(sessionCacheKey(id, sid)))
  )
})
const sessionHasMoreOlder = ref<Map<string, boolean>>(new Map())
const sessionOldestIds = new Map<string, string>()
const hasRenderedContent = computed(() => turns.value.length > 0 || rawLines.value.length > 0)
const initialHistoryPending = computed(
  () =>
    !!workspaceStore.loadingSessions[props.workspaceId] ||
    websocketStore.isSyncPending(props.workspaceId) ||
    (selectedSessionId.value !== null &&
      pendingSessionFetches.value.has(sessionCacheKey(props.workspaceId, selectedSessionId.value))),
)

interface ScrollInfo {
  verticalPosition: number
  verticalSize: number
  verticalContainerSize: number
}

function onScroll(info: ScrollInfo) {
  queueLatestUserTurnVisibilityCheck()
  const previousSize = lastMeasuredScrollSize
  lastMeasuredScrollSize = info.verticalSize
  if (loadingOlder.value) return
  // Images and virtual cards finish measuring after the first paint. Keep
  // a previously pinned feed pinned when its content grows; a user scroll
  // with the same content size still turns follow off normally.
  if (previousSize !== null && info.verticalSize > previousSize && stickToBottom.value && !loadingOlder.value) {
    void scrollToBottom(0)
    return
  }
  const distanceFromBottom = info.verticalSize - info.verticalPosition - info.verticalContainerSize
  stickToBottom.value = distanceFromBottom <= STICKY_THRESHOLD_PX

  if (!initialScrollDone) return

  if (
    info.verticalPosition <= FETCH_MORE_THRESHOLD_PX &&
    !loadingOlder.value &&
    !historyError.value &&
    currentHasMoreOlder()
  ) {
    void loadOlderOnce()
  }
}

interface FetchedEvent {
  id: string
  workspaceId: string
  type: string
  payload: Record<string, unknown>
  sessionId: string | null
  createdAt: string
}

function sessionCacheKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}:${sessionId}`
}

function currentHasMoreOlder(): boolean {
  const sid = selectedSessionId.value
  if (!sid)
    return (
      sessionHasMoreOlder.value.get(sessionCacheKey(props.workspaceId, '')) ?? stream.hasMoreOlderFor(props.workspaceId)
    )
  return sessionHasMoreOlder.value.get(sessionCacheKey(props.workspaceId, sid)) ?? true
}

function setSessionHasMoreOlder(workspaceId: string, sessionId: string, hasMore: boolean): void {
  sessionHasMoreOlder.value.set(sessionCacheKey(workspaceId, sessionId), hasMore)
}

function oldestVisibleEventId(workspaceId: string): string | undefined {
  const historyCursor = sessionOldestIds.get(sessionCacheKey(workspaceId, selectedSessionId.value ?? ''))
  if (historyCursor) return historyCursor
  if (!selectedSessionId.value) return stream.oldestIdFor(workspaceId)
  const allIds = stream.eventIdsFor(workspaceId)
  const allSids = stream.sessionIdsFor(workspaceId)
  for (let i = 0; i < allIds.length; i++) {
    if (!sessionMatches(allSids[i])) continue
    const eventId = allIds[i]
    if (eventId) return eventId
  }
  return undefined
}

// One load at a time, and the in-flight promise is shareable: callers that
// need to wait for it can `await` instead of polling `loadingOlder` every
// fifty milliseconds.
let inFlightLoadOlder: Promise<void> | null = null

function loadOlderOnce(): Promise<void> {
  if (inFlightLoadOlder) return inFlightLoadOlder
  const request = loadOlder().finally(() => {
    if (inFlightLoadOlder === request) inFlightLoadOlder = null
  })
  inFlightLoadOlder = request
  return inFlightLoadOlder
}

function cancelHistoryReads(): void {
  olderRequest.abort()
  sessionRequest.abort()
  focusRequest.abort()
  if (releaseFocusedHistory) {
    sessionOldestIds.clear()
    sessionHasMoreOlder.value.clear()
  }
  releaseFocusedHistory?.()
  releaseFocusedHistory = null
  loadingOlder.value = false
  focusingHistory.value = false
  inFlightLoadOlder = null
  for (const key of pendingSessionFetches.value) sessionsFetched.delete(key)
  pendingSessionOwners.clear()
  pendingSessionFetches.value.clear()
  historyError.value = ''
}

function retryHistory(): void {
  historyError.value = ''
  if (eventCount.value === 0 && selectedSessionId.value) void fetchSessionIfMissing()
  else void loadOlderOnce()
}

watch(() => [props.workspaceId, selectedSessionId.value], cancelHistoryReads, { flush: 'sync' })

async function loadOlder(): Promise<void> {
  const workspaceId = props.workspaceId
  const sessionId = selectedSessionId.value
  const before = oldestVisibleEventId(workspaceId)
  if (!before) return
  const signal = olderRequest.begin()
  historyError.value = ''
  loadingOlder.value = true
  stickToBottom.value = false
  try {
    const area = scrollRef.value
    const params = new URLSearchParams({
      before,
      limit: '200',
    })
    if (sessionId) params.set('session', sessionId)
    const res = await apiFetchResponse(`/api/workspaces/${workspaceId}/events?${params.toString()}`, { signal })
    if (!res.ok) throw await apiResponseError(res)
    const body = (await res.json()) as { events: FetchedEvent[]; hasMore: boolean }
    if (!olderRequest.isCurrent(signal)) return
    // Capture at response time: the user can keep scrolling during the request.
    const position = area?.getScroll()
    const target = area?.getScrollTarget()
    const viewportTop = target?.getBoundingClientRect().top ?? 0
    const card = Array.from(target?.querySelectorAll<HTMLElement>('[data-turn-key]') ?? []).find(
      (element) => element.getBoundingClientRect().bottom > viewportTop,
    )
    const anchorKey = card?.dataset.turnKey
    const anchorItem = card ? turns.value[Number(card.dataset.turnIndex)]?.items[0] : undefined
    const anchorItemKey = anchorItem ? itemKey(anchorItem) : undefined
    const anchorBottomOffset = card ? card.getBoundingClientRect().bottom - viewportTop : 0
    const anchorOffset = card ? card.getBoundingClientRect().top - viewportTop : 0
    const interaction = scrollInteraction
    const fetched = body.events ?? []

    const agentEvents = fetched.filter((e) => e.type === 'agent:event' && e.workspaceId === workspaceId)
    const userMsgs = fetched.filter((e) => e.type === 'user:message' && e.workspaceId === workspaceId)

    const olderEvents = agentEvents.map((e) => e.payload as unknown as AgentEvent)
    const olderTs = agentEvents.map((e) => e.createdAt)
    const olderSids = agentEvents.map((e) => e.sessionId ?? null)
    const olderIds = agentEvents.map((e) => e.id)
    const newOldestId = fetched.length > 0 ? fetched[0].id : before
    sessionOldestIds.set(sessionCacheKey(workspaceId, sessionId ?? ''), newOldestId)

    setSessionHasMoreOlder(workspaceId, sessionId ?? '', body.hasMore)
    stream.prepend(workspaceId, olderEvents, olderTs, {
      oldestId: newOldestId,
      hasMoreOlder: sessionId ? stream.hasMoreOlderFor(workspaceId) : body.hasMore,
      sessionIds: olderSids,
      eventIds: olderIds,
    })

    for (const m of userMsgs) {
      const p = m.payload
      if (typeof p.content === 'string') {
        workspaceStore.addActivityItem(workspaceId, {
          id: m.id,
          type: 'text',
          content: p.content,
          timestamp: m.createdAt,
          sessionId: m.sessionId ?? undefined,
          meta: { sender: (p.sender as string) ?? 'user', source: parseMessageSource(p.source) },
        })
      }
    }

    if (fetched.length === 0) return
    await nextTick()
    if (!area || !olderRequest.isCurrent(signal) || interaction !== scrollInteraction) return
    const anchorIndex = anchorItemKey
      ? turns.value.findIndex((turn) => turn.items.some((item) => itemKey(item) === anchorItemKey))
      : -1
    if (anchorIndex >= 0) {
      const restoredKey = turnKey(turns.value[anchorIndex]!)
      // Index-based measurements no longer describe the same turns after a prepend.
      virtualScrollRef.value?.reset()
      await nextTick()
      if (!olderRequest.isCurrent(signal) || interaction !== scrollInteraction) return
      virtualScrollRef.value?.scrollTo(anchorIndex, 'start')
      for (let frame = 0; frame < SETTLE_STABLE_FRAMES; frame++) {
        await nextFrame()
        if (!olderRequest.isCurrent(signal) || interaction !== scrollInteraction) return
        const anchor = Array.from(target?.querySelectorAll<HTMLElement>('[data-turn-key]') ?? []).find(
          (element) => element.dataset.turnKey === restoredKey,
        )
        if (!anchor || !target) continue
        // A prepended fragment may extend the same turn upwards; its bottom remains the stable edge.
        const bounds = anchor.getBoundingClientRect()
        const edge = restoredKey === anchorKey ? bounds.top - anchorOffset : bounds.bottom - anchorBottomOffset
        const delta = edge - target.getBoundingClientRect().top
        if (Math.abs(delta) > 1) area.setScrollPosition('vertical', area.getScroll().verticalPosition + delta, 0)
      }
    } else if (position) {
      const delta = area.getScroll().verticalSize - position.verticalSize
      if (delta !== 0) area.setScrollPosition('vertical', Math.max(0, position.verticalPosition + delta), 0)
    }
  } catch (err) {
    if (isAbortError(err) || !olderRequest.isCurrent(signal)) return
    historyError.value = err instanceof Error ? err.message : String(err)
    console.error('[ActivityFeed] failed to load older events:', err)
    // Best-effort: stop trying if a transient network error hit — user
    // can refresh to retry. We still allow subsequent loads since we
    // don't mark hasMoreOlder=false here.
  } finally {
    if (olderRequest.isCurrent(signal)) loadingOlder.value = false
  }
}

async function scrollToBottom(duration = 0) {
  const view = feedView()
  const interaction = scrollInteraction
  await nextTick()
  if (view !== feedView() || interaction !== scrollInteraction) return
  const area = scrollRef.value
  if (!area) return
  const scroll = area.getScroll()
  area.setScrollPosition('vertical', scroll.verticalSize, duration)
}

// Coalesce live updates without an animation that would fight subsequent user scrolling.
let pendingScrollFrame: number | null = null

function requestStreamScrollToBottom() {
  if (pendingScrollFrame != null) return
  const view = feedView()
  pendingScrollFrame = requestAnimationFrame(() => {
    pendingScrollFrame = null
    if (view !== feedView() || !stickToBottom.value || loadingOlder.value) return
    void scrollToBottom(0)
  })
}

// Handler for the `scrollTo` event emitted by TurnCard's "scroll to top of
// this message" button. The payload is the absolute Y in the scroll content
// — TurnCard computes it locally via getBoundingClientRect so it doesn't
// need access to the QScrollArea instance.
function onTurnScrollTo(y: number) {
  cancelInitialSettle()
  stickToBottom.value = false
  const area = scrollRef.value
  if (!area) return
  area.setScrollPosition('vertical', Math.max(0, y), 250)
}

/** Consume a one-shot search deep link without changing the current view. */
function clearHistoryFocusUrl(): void {
  const hash = window.location.hash
  const queryIndex = hash.indexOf('?')
  if (queryIndex === -1) return
  const params = new URLSearchParams(hash.slice(queryIndex + 1))
  if (!params.has('eventId')) return
  const cleanHash = hash.slice(0, queryIndex)
  window.history.replaceState(
    window.history.state,
    '',
    `${window.location.pathname}${window.location.search}${cleanHash}`,
  )
}

interface HistoryFocusDetail {
  workspaceId?: string
  sessionId?: string | null
  eventId?: string
  onFocused?: () => void
  onUnavailable?: () => void
  onError?: (error: unknown) => void
  onCancelled?: () => void
}

/** Load continuous history from the latest page to the target, then land on its turn. */
async function focusHistoryEvent(event: Event): Promise<void> {
  const detail = (event as CustomEvent<HistoryFocusDetail>).detail
  if (detail?.workspaceId !== props.workspaceId || !detail.eventId) return
  cancelInitialSettle()
  stickToBottom.value = false
  olderRequest.abort()
  sessionRequest.abort()
  inFlightLoadOlder = null
  historyError.value = ''
  const signal = focusRequest.begin()
  const workspaceId = props.workspaceId
  const sessionId = detail.sessionId ?? selectedSessionId.value
  loadingOlder.value = true
  focusingHistory.value = true

  try {
    const pages: FetchedEvent[][] = []
    let before: string | undefined
    let hasMore = false
    let found = false
    do {
      const params = new URLSearchParams({ limit: '500' })
      if (sessionId) params.set('session', sessionId)
      if (before) params.set('before', before)
      const response = await apiFetchResponse(`/api/workspaces/${workspaceId}/events?${params}`, { signal })
      if (!response.ok) throw await apiResponseError(response)
      const body = (await response.json()) as { events: FetchedEvent[]; hasMore?: boolean }
      if (!focusRequest.isCurrent(signal)) return
      const page = body.events ?? []
      pages.push(page)
      hasMore = body.hasMore === true
      found = page.some((item) => item.id === detail.eventId)
      const nextCursor = page[0]?.id
      if (!nextCursor || nextCursor === before) break
      before = nextCursor
    } while (!found && hasMore)
    const fetched = pages.reverse().flat()
    if (!fetched.some((item) => item.id === detail.eventId)) {
      detail.onUnavailable?.()
      return
    }
    if (!releaseFocusedHistory) {
      const releaseStream = stream.retainHistory(workspaceId)
      const releaseActivity = workspaceStore.retainActivityHistory(workspaceId)
      releaseFocusedHistory = () => {
        releaseStream()
        releaseActivity()
      }
    }
    const agentEvents = fetched.filter((item) => item.type === 'agent:event' && item.workspaceId === props.workspaceId)
    const userEvents = fetched.filter((item) => item.type === 'user:message' && item.workspaceId === props.workspaceId)
    const previousCursor = oldestVisibleEventId(workspaceId)
    if (!previousCursor || fetched.some((item) => item.id === previousCursor))
      sessionOldestIds.set(sessionCacheKey(workspaceId, sessionId ?? ''), fetched[0].id)

    stream.mergeHistory(
      workspaceId,
      agentEvents.map((item) => item.payload as unknown as AgentEvent),
      agentEvents.map((item) => item.createdAt),
      {
        sessionIds: agentEvents.map((item) => item.sessionId),
        eventIds: agentEvents.map((item) => item.id),
      },
    )
    setSessionHasMoreOlder(workspaceId, sessionId ?? '', hasMore)
    for (const item of userEvents) {
      const payload = item.payload
      if (typeof payload.content !== 'string') continue
      workspaceStore.addActivityItem(props.workspaceId, {
        id: item.id,
        type: 'text',
        content: payload.content,
        timestamp: item.createdAt,
        sessionId: item.sessionId ?? undefined,
        meta: { sender: (payload.sender as string) ?? 'user', source: parseMessageSource(payload.source) },
      })
    }

    // On a route navigation the feed may still be showing its workspace
    // switch spinner. Wait until the scroll area is mounted, then let the
    // session/filter watchers render the focused window before resolving the
    // corresponding TurnCard template ref.
    // Wake on the actual state change, not fifty times a second for 5 s.
    await waitForCondition(switching, (isSwitching) => !isSwitching, 5000)
    await nextTick()
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    if (!focusRequest.isCurrent(signal)) return
    const turnIndex = turns.value.findIndex((turn) =>
      turn.items.some((item) => item.eventIds?.includes(detail.eventId!) ?? false),
    )
    if (turnIndex < 0) {
      detail.onUnavailable?.()
      return
    }
    detail.onFocused?.()
    highlightedEventId.value = detail.eventId
    // Index-based: the target card may not be in the DOM at all until the
    // virtual list scrolls to it.
    virtualScrollRef.value?.scrollTo(turnIndex, 'center')
    firstVisibleTurnIndex.value = turnIndex
    window.setTimeout(() => {
      if (highlightedEventId.value === detail.eventId) highlightedEventId.value = null
    }, 1800)
  } catch (err) {
    if (isAbortError(err) || !focusRequest.isCurrent(signal)) return
    if (err instanceof ApiError && err.status === 404 && detail.onUnavailable) {
      detail.onUnavailable()
      return
    }
    historyError.value = err instanceof Error ? err.message : String(err)
    detail.onError?.(err)
    console.error('[ActivityFeed] failed to focus history event:', err)
  } finally {
    if (focusRequest.isCurrent(signal)) {
      loadingOlder.value = false
      focusingHistory.value = false
    } else detail.onCancelled?.()
  }
}

// Handle on the virtual list, used to scroll by index instead of by pixel.
const virtualScrollRef = ref<{
  reset(): void
  scrollTo(index: number, edge?: 'start' | 'center' | 'end' | 'end-force'): void
} | null>(null)
// The QScrollArea's inner scrollable element — QVirtualScroll needs an
// explicit scroll target when it does not own its own scroller.
const scrollTargetEl = ref<Element | null>(null)
// First turn index currently in view, fed by QVirtualScroll's own event.
const firstVisibleTurnIndex = ref(0)
const latestUserTurnVisible = ref(false)

const latestUserTurnIndex = computed(() => {
  for (let index = turns.value.length - 1; index >= 0; index--) {
    if (turns.value[index]?.speaker === 'user') return index
  }
  return -1
})
const MAX_STICKY_USER_MESSAGE_LENGTH = 255

let latestUserVisibilityFrame: number | null = null

function updateLatestUserTurnVisibility(): void {
  const turnIndex = latestUserTurnIndex.value
  const target = scrollRef.value?.getScrollTarget()
  const card = target?.querySelector<HTMLElement>(`[data-turn-index="${turnIndex}"]`)
  if (!card || !target) {
    latestUserTurnVisible.value = false
    return
  }
  const viewport = target.getBoundingClientRect()
  const bounds = card.getBoundingClientRect()
  latestUserTurnVisible.value = bounds.bottom > viewport.top && bounds.top < viewport.bottom
}

function queueLatestUserTurnVisibilityCheck(): void {
  if (latestUserVisibilityFrame !== null) return
  latestUserVisibilityFrame = requestAnimationFrame(() => {
    latestUserVisibilityFrame = null
    updateLatestUserTurnVisibility()
  })
}

function truncateStickyUserMessage(content: string): string {
  return content.length <= MAX_STICKY_USER_MESSAGE_LENGTH
    ? content
    : `${content.slice(0, MAX_STICKY_USER_MESSAGE_LENGTH - 3)}...`
}

const stickyLatestUserMessage = computed(() => {
  const index = latestUserTurnIndex.value
  const turn = turns.value[index]
  if (!turn || firstVisibleTurnIndex.value <= index || latestUserTurnVisible.value) return null
  const content = turn.items
    .filter((item): item is Extract<typeof item, { type: 'user' }> => item.type === 'user')
    .map((item) => item.content)
    .join('\n')
    .trim()
  return content ? { index, content: truncateStickyUserMessage(content) } : null
})

function onVirtualScroll(details: { index: number }): void {
  firstVisibleTurnIndex.value = details.index
  queueLatestUserTurnVisibilityCheck()
}

function scrollToLatestUserMessage(): void {
  const latest = stickyLatestUserMessage.value
  if (!latest) return
  cancelInitialSettle()
  stickToBottom.value = false
  virtualScrollRef.value?.scrollTo(latest.index, 'start')
  firstVisibleTurnIndex.value = latest.index
}

// True while a "jump to previous user message" is walking back through the
// history. Drives the button's disabled + loading state, and blocks reentrant
// clicks: three impatient clicks used to start three concurrent walks fighting
// over the same `loadingOlder` flag.
const navigatingUp = ref(false)

async function goToPreviousUserMessage(): Promise<void> {
  if (navigatingUp.value) return
  cancelInitialSettle()
  stickToBottom.value = false
  navigatingUp.value = true
  // The walk spans several awaits (history fetches). `props.workspaceId` is
  // reactive: if the user switches workspace mid-walk, every step after the
  // switch would keep walking — on the NEW workspace — fetching its history
  // and yanking its scroll position. Pin the workspace the walk started on and
  // bail out as soon as it no longer matches, exactly as if the component had
  // been torn down.
  const walkWorkspaceId = props.workspaceId
  try {
    let target = findPreviousUserTurnIndex(turns.value, firstVisibleTurnIndex.value)
    // Long workspaces may open with 300 recent agent events and *zero* user
    // turns loaded. Keep fetching older batches until a user turn appears, we
    // run out of history, or we hit a safety cap (≈15 * 200 = 3000 events).
    if (target < 0) {
      const MAX_ATTEMPTS = 15
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        if (walkWorkspaceId !== props.workspaceId) return
        if (!currentHasMoreOlder()) break
        const before = turns.value.length
        const previousIndex = firstVisibleTurnIndex.value
        await loadOlderOnce()
        await nextTick()
        if (walkWorkspaceId !== props.workspaceId) return
        // Older turns are prepended, so the current position shifts down by
        // however many turns were added.
        firstVisibleTurnIndex.value = previousIndex + turns.value.length - before
        target = findPreviousUserTurnIndex(turns.value, firstVisibleTurnIndex.value)
        if (target >= 0) break
      }
    }
    if (target >= 0 && walkWorkspaceId === props.workspaceId) {
      virtualScrollRef.value?.scrollTo(target, 'start')
      firstVisibleTurnIndex.value = target
    }
  } finally {
    navigatingUp.value = false
  }
}

// QVirtualScroll estimates unrendered turns at virtual-scroll-item-size; the
// last turns measure taller once rendered, so the content keeps growing for a
// few frames after the jump. Re-anchor until the height is stable.
const SETTLE_STABLE_FRAMES = 3
const SETTLE_MAX_FRAMES = 60
let settleToken = 0

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function armInitialScroll() {
  if (!initialAnchorWanted || !hasRenderedContent.value || switching.value) return
  initialScrollDone = false
  const token = ++settleToken
  // sync:response may arrive AFTER onMounted, so we rely on the watchers
  // below to re-arm whenever turns populate; a newer arm supersedes this one.
  await nextTick()
  if (token !== settleToken || !initialAnchorWanted) return
  // Mount/configure QVirtualScroll on the actual QScrollArea target first,
  // then render the last card instead of jumping to an estimated height.
  scrollTargetEl.value = scrollRef.value?.getScrollTarget() ?? null
  await nextTick()
  if (token !== settleToken || !initialAnchorWanted) return
  if (turns.value.length > 0) virtualScrollRef.value?.scrollTo(turns.value.length - 1, 'end-force')
  await nextFrame()
  let lastSize = -1
  let stableFrames = 0
  for (let frame = 0; frame < SETTLE_MAX_FRAMES && stableFrames < SETTLE_STABLE_FRAMES; frame++) {
    if (token !== settleToken || !initialAnchorWanted) return
    await scrollToBottom(0)
    await nextFrame()
    const size = scrollRef.value?.getScroll().verticalSize ?? 0
    lastMeasuredScrollSize = size
    stableFrames = size === lastSize ? stableFrames + 1 : 0
    lastSize = size
  }
  if (token === settleToken && !initialHistoryPending.value) {
    initialScrollDone = true
    initialAnchorWanted = false
  }
}

// The user taking over (wheel, touch, keyboard) ends the settling instead of
// fighting their reading position.
function cancelInitialSettle() {
  scrollInteraction++
  stickToBottom.value = false
  if (pendingScrollFrame !== null) {
    cancelAnimationFrame(pendingScrollFrame)
    pendingScrollFrame = null
  }
  initialAnchorWanted = false
  if (initialScrollDone) return
  settleToken++
  initialScrollDone = true
}

// Count of events *in the currently selected session*. Used by the auto-scroll
// watcher so a burst of activity in a background session (e.g. auto-loop
// iteration #2 running while the user reads session #1) does NOT snap the
// visible feed to the bottom. Live typing (streaming chunks) still bumps this
// counter as long as the active session owns them.
const eventCount = computed(() => {
  const sids = stream.sessionIdsFor(props.workspaceId)
  if (!selectedSessionId.value) return sids.length
  let n = 0
  for (const sid of sids) {
    if (sessionMatches(sid)) n++
  }
  return n
})

// When the spinner disappears and the scroll-area is (re-)mounted, we need
// to anchor at the bottom. armInitialScroll waits for a nextTick so it
// works even if the scroll-area just transitioned from v-if=false.
watch(switching, async (isSwitching) => {
  if (!isSwitching && hasRenderedContent.value) {
    await armInitialScroll()
  }
  // QVirtualScroll needs the QScrollArea's inner scroller; the q-scroll-area
  // is remounted every time the spinner reappears/disappears (v-if), so its
  // scroll target must be re-resolved on the same transition.
  if (!isSwitching) {
    void nextTick().then(() => {
      scrollTargetEl.value = scrollRef.value?.getScrollTarget() ?? null
      queueLatestUserTurnVisibilityCheck()
    })
  }
})

// A cached conversation is already visible while its initial reads run, so
// switching never becomes true. Completion still needs a final measured jump.
watch(initialHistoryPending, (pending, wasPending) => {
  if (!pending && wasPending && initialAnchorWanted && hasRenderedContent.value) void armInitialScroll()
})

onMounted(() => {
  window.addEventListener('kobo:focus-history-event', focusHistoryEvent)
  // QVirtualScroll needs the QScrollArea's inner scroller; it only exists once
  // the scroll area is mounted.
  void nextTick().then(() => {
    scrollTargetEl.value = scrollRef.value?.getScrollTarget() ?? null
    queueLatestUserTurnVisibilityCheck()
  })
  if (hasRenderedContent.value) void armInitialScroll()
  // Fire the session-scoped fetch in parallel with sync:response, not after
  // the spinner ends. For refreshes on ?session=X where that session is
  // outside the sync:response window, this shaves off the RTT latency so
  // the feed paints at roughly the same speed as in-window sessions.
  if (selectedSessionId.value) void fetchSessionIfMissing()
  // Read the optional deep-link target without depending on vue-router's
  // injection: ActivityFeed is also mounted in isolated component tests.
  const eventId = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('eventId')
  if (eventId) {
    void focusHistoryEvent(
      new CustomEvent<HistoryFocusDetail>('kobo:focus-history-event', {
        detail: { workspaceId: props.workspaceId, sessionId: selectedSessionId.value, eventId },
      }),
    )
    clearHistoryFocusUrl()
  }
})

// History population anchors once; only new live events trigger follow afterwards.
watch([eventCount, () => userMessages.value.length, () => rawLines.value.length], async ([events, users, raw]) => {
  if (loadingOlder.value) return
  if (initialAnchorWanted && events + users + raw > 0) {
    await armInitialScroll()
  }
})
watch([latestUserTurnIndex, () => turns.value.length], () => {
  void nextTick().then(queueLatestUserTurnVisibilityCheck)
})
const liveAppendCount = computed(() => stream.liveAppendCountFor(props.workspaceId, sessionMatches))
// Both counters are per workspace/session: a switch changes them without any
// new message. Only follow growth within the same view (the switch anchors
// through armInitialScroll instead), or an uncancellable animation towards the
// previous feed's height leaves the new one mid-way.
const feedView = () => `${props.workspaceId}\u0000${workspaceStore.selectedSessionId ?? ''}`
watch([liveAppendCount, feedView], ([next, view], [previous, previousView]) => {
  if (view !== previousView) return
  if (next > previous && stickToBottom.value && !loadingOlder.value) requestStreamScrollToBottom()
})

onUnmounted(() => {
  settleToken++
  initialAnchorWanted = false
  cancelHistoryReads()
  window.removeEventListener('kobo:focus-history-event', focusHistoryEvent)
  if (pendingScrollFrame != null) {
    cancelAnimationFrame(pendingScrollFrame)
    pendingScrollFrame = null
  }
  if (latestUserVisibilityFrame !== null) cancelAnimationFrame(latestUserVisibilityFrame)
})

watch([() => props.workspaceId, () => workspaceStore.selectedSessionId], () => {
  settleToken++
  initialAnchorWanted = true
  lastMeasuredScrollSize = null
  stickToBottom.value = true
  initialScrollDone = false
  void fetchSessionIfMissing()
  if (hasRenderedContent.value) void armInitialScroll()
})

// sync:response only replays the 300 most recent events of the workspace
// (INITIAL_WINDOW backend-side). For workspaces with many sessions, older
// sessions can have zero events or only a few recent fragments in the stream.
// When the user switches to a session we do a targeted
// fetch filtered by session_id — cheap (one request, server-side SQL filter)
// and avoids walking unrelated events via infinite scroll.
const sessionsFetched = new Set<string>()

async function fetchSessionIfMissing(): Promise<void> {
  const workspaceId = props.workspaceId
  const sid = selectedSessionId.value
  if (!sid) return
  const cacheKey = sessionCacheKey(workspaceId, sid)
  if (sessionsFetched.has(cacheKey)) return
  sessionsFetched.add(cacheKey)
  pendingSessionFetches.value.add(cacheKey)
  const signal = sessionRequest.begin()
  pendingSessionOwners.set(cacheKey, signal)
  historyError.value = ''

  try {
    const res = await apiFetchResponse(
      `/api/workspaces/${workspaceId}/events?session=${encodeURIComponent(sid)}&limit=500`,
      { signal },
    )
    if (!res.ok) throw await apiResponseError(res)
    const body = (await res.json()) as { events: FetchedEvent[]; hasMore: boolean }
    if (!sessionRequest.isCurrent(signal)) return
    const fetched = body.events ?? []
    if (fetched.length === 0) return
    sessionOldestIds.set(cacheKey, fetched[0].id)

    const agentEvents = fetched.filter((e) => e.type === 'agent:event' && e.workspaceId === workspaceId)
    const userMsgs = fetched.filter((e) => e.type === 'user:message' && e.workspaceId === workspaceId)

    // The scoped page can overlap the workspace sync or newly received live
    // events. Merge by persisted ID rather than duplicating that overlap.
    const olderEvents = agentEvents.map((e) => e.payload as unknown as AgentEvent)
    const olderTs = agentEvents.map((e) => e.createdAt)
    const olderSids = agentEvents.map((e) => e.sessionId ?? null)
    const olderIds = agentEvents.map((e) => e.id)
    setSessionHasMoreOlder(workspaceId, sid, body.hasMore)
    if (olderEvents.length > 0) {
      stream.mergeHistory(workspaceId, olderEvents, olderTs, {
        sessionIds: olderSids,
        eventIds: olderIds,
      })
    }

    for (const m of userMsgs) {
      const p = m.payload
      if (typeof p.content === 'string') {
        workspaceStore.addActivityItem(workspaceId, {
          id: m.id,
          type: 'text',
          content: p.content,
          timestamp: m.createdAt,
          sessionId: m.sessionId ?? undefined,
          meta: { sender: (p.sender as string) ?? 'user', source: parseMessageSource(p.source) },
        })
      }
    }
  } catch (err) {
    if (isAbortError(err) || !sessionRequest.isCurrent(signal)) {
      if (!pendingSessionOwners.has(cacheKey) || pendingSessionOwners.get(cacheKey) === signal)
        sessionsFetched.delete(cacheKey)
      return
    }
    historyError.value = err instanceof Error ? err.message : String(err)
    console.error('[ActivityFeed] fetchSessionIfMissing failed:', err)
    sessionsFetched.delete(cacheKey) // allow retry
  } finally {
    if (pendingSessionOwners.get(cacheKey) === signal) {
      pendingSessionOwners.delete(cacheKey)
      pendingSessionFetches.value.delete(cacheKey)
    }
  }
}

// When the user sends a message, force the feed to the bottom even if
// they were reading earlier history. Detect by counting non-system-prompt
// user messages — increments exactly once per user send.
const userSendCount = computed(() => userMessages.value.filter((m) => m.sender === 'user').length)
const pendingUserSendCount = computed(
  () =>
    (workspaceStore.activityFeeds[props.workspaceId] ?? []).filter(
      (item) => item.meta?.sender === 'user' && item.meta.pending && sessionMatches(item.sessionId),
    ).length,
)
watch(
  [userSendCount, pendingUserSendCount, feedView],
  async ([newLen, pending, view], [oldLen, oldPending, oldView]) => {
    const localSend = pending > oldPending
    if (
      view === oldView &&
      (localSend || (newLen > oldLen && stickToBottom.value && !loadingOlder.value && !initialHistoryPending.value))
    ) {
      stickToBottom.value = true
      await scrollToBottom(localSend ? 180 : 0)
    }
  },
)

// Click handler for the scroll-to-bottom button. Uses the existing helper
// (smooth 250ms). The button is rendered only when `!stickToBottom`.
async function handleScrollToBottomClick() {
  stickToBottom.value = true
  await scrollToBottom(250)
}
</script>

<style scoped>
.activity-feed-wrap {
  display: flex;
  flex-direction: column;
  position: relative;
  height: 100%;
  width: 100%;
}
.activity-feed-scroll {
  overflow-anchor: none;
  flex: 1;
  min-height: 0;
  height: 100%;
  width: 100%;
}
.activity-feed-nav-cluster {
  position: absolute;
  right: 14px;
  bottom: 14px;
  z-index: 2;
  display: flex;
  gap: 8px;
  align-items: center;
}
.activity-feed-last-user {
  position: absolute;
  top: 14px;
  right: 104px;
  left: 14px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 7px 10px;
  border: 1px solid var(--kobo-border);
  border-radius: 6px;
  background: var(--kobo-surface-2);
  color: var(--kobo-text-2);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}
.activity-feed-last-user:hover {
  color: var(--kobo-text);
  border-color: var(--q-primary);
}
.activity-feed-last-user:focus-visible {
  outline: 2px solid var(--q-primary);
  outline-offset: 2px;
}
.activity-feed-compacting {
  position: absolute;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 14px;
  background: var(--kobo-surface);
  border: 1px solid var(--kobo-border);
  border-radius: 6px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}
.fade-enter-active,
.fade-leave-active {
  transition: opacity 160ms ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
.activity-feed-nav-btn {
  opacity: 0.8;
  transition: opacity 120ms ease;
}
.activity-feed-nav-btn:hover {
  opacity: 1;
}
/* Kill any horizontal overflow from long file paths, long words in code
   blocks, or oversized bash commands. We only want vertical scrolling. */
.activity-feed-scroll :deep(.q-scrollarea__content) {
  max-width: 100%;
  overflow-x: hidden;
}
.activity-feed-switching {
  height: 100%;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.activity-feed-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--kobo-space-sm);
  padding: var(--kobo-space-4xl) var(--kobo-space-xl);
  color: var(--kobo-text-3);
  text-align: center;
}
.activity-feed-empty__title {
  font-family: var(--kobo-font-sans);
  font-size: 14px;
  font-weight: 500;
  color: var(--kobo-text-2);
}
.activity-feed-empty__hint {
  font-family: var(--kobo-font-sans);
  font-size: 13px;
  color: var(--kobo-text-3);
  max-width: 380px;
}
</style>
