<template>
  <q-separator v-if="settings.global.slackEnabled" class="q-my-sm" />
  <q-item v-if="settings.global.slackEnabled" data-test="workspace-slack-channel">
    <q-item-section @click.stop>
      <q-select
        :model-value="current"
        :options="options"
        :label="$t('slack.channel.label')"
        :hint="error || $t('slack.channel.hint')"
        :error="!!error"
        :loading="loading || saving"
        :disable="saving || savingTrigger"
        option-value="id"
        option-label="name"
        emit-value
        map-options
        clearable
        dense
        dark
        borderless
        options-dense
        class="full-width text-caption"
        @update:model-value="link"
      >
        <template #option="{ itemProps, opt }">
          <q-item v-bind="itemProps">
            <q-item-section>
              <q-item-label>#{{ opt.name }}</q-item-label>
              <q-item-label v-if="opt.shared" caption>{{ $t('slack.channel.shared') }}</q-item-label>
            </q-item-section>
          </q-item>
        </template>
      </q-select>
    </q-item-section>
  </q-item>
  <form v-if="settings.global.slackEnabled && slackChannelId" class="q-px-md q-py-sm" data-test="workspace-slack-trigger" @click.stop @submit.prevent="saveTrigger">
    <q-input
      v-model="triggerDraft"
      :label="$t('slack.trigger.label')"
      :hint="$t('slack.trigger.hint')"
      :error="!!triggerError"
      :error-message="triggerError"
      :disable="saving || savingTrigger"
      maxlength="250"
      dense outlined
    />
    <q-btn type="submit" flat dense :label="$t('common.save')" :loading="savingTrigger" :disable="saving || !triggerChanged" />
  </form>
  <q-item v-if="settings.global.slackEnabled && slackChannelId" data-test="workspace-slack-question-mirror">
    <q-item-section @click.stop>
      <q-select
        :model-value="slackQuestionMirror"
        :options="mirrorOptions"
        :label="$t('slack.questionMirror.label')"
        :hint="mirrorError || $t('slack.questionMirror.hint')"
        :error="!!mirrorError"
        :loading="savingMirror"
        :disable="savingMirror"
        emit-value
        map-options
        dense
        dark
        borderless
        options-dense
        class="full-width text-caption"
        @update:model-value="setMirror"
      />
    </q-item-section>
  </q-item>
  <div v-if="settings.global.slackEnabled && slackChannelId" class="q-px-md q-pb-sm" @click.stop>
    <details>
      <summary class="cursor-pointer">{{ t('slack.recover.title') }}</summary>
      <form class="q-py-sm" @submit.prevent="recover">
        <q-input v-model="recoveryLink" type="url" required dense :label="t('slack.recover.link')" :disable="recovering" />
        <q-btn type="submit" flat dense :label="t('slack.recover.submit')" :loading="recovering" :disable="!recoveryLink.trim()" />
        <div role="status">{{ recoveryResult }}</div>
      </form>
    </details>
    <details @toggle="historyOpen = ($event.target as HTMLDetailsElement).open">
      <summary class="cursor-pointer">{{ t('slack.history.title') }}</summary>
      <template v-if="historyOpen">
        <q-btn flat dense size="sm" icon="refresh" :label="t('common.refresh')" :disable="historyLoading" @click="refreshHistory++" />
        <div v-if="historyLoading">{{ t('common.loading') }}</div>
        <div v-else-if="historyError" role="alert">{{ t('slack.history.error') }}</div>
        <div v-else-if="!history.length">{{ t('slack.history.empty') }}</div>
        <ul v-else class="q-pl-md text-caption" style="max-height: 16rem; overflow-y: auto">
          <li v-for="row in history" :key="row.channelId + ':' + row.ts">
            <a v-if="teamUrl" :href="messageLink(row)" target="_blank" rel="noopener noreferrer" class="text-primary">{{ formatTime(row.at) }}</a>
            <time v-else :datetime="row.at">{{ formatTime(row.at) }}</time>
            — {{ t(slackOutcomeKey(row)) }}
          </li>
        </ul>
      </template>
    </details>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SlackReceipt } from '../../../shared/slack-inbound-outcome'
import type { SlackQuestionMirror } from '../../../shared/slack-question-mirror'
import { useSettingsStore } from '../stores/settings'
import { type SlackChannel, useSlackStore } from '../stores/slack'
import { useWorkspaceStore } from '../stores/workspace'
import { ApiError, ApiTimeoutError } from '../utils/api'
import { slackOutcomeKey } from '../utils/slack-outcome'

const props = defineProps<{
  workspaceId: string
  slackChannelId: string | null
  slackTriggerText?: string | null
  slackQuestionMirror: SlackQuestionMirror
  open: boolean
}>()
const { t, locale } = useI18n()
const settings = useSettingsStore()
const slack = useSlackStore()
const workspaceStore = useWorkspaceStore()

const historyOpen = ref(false)
const historyLoading = ref(false)
const historyError = ref(false)
const refreshHistory = ref(0)
const recoveryLink = ref('')
const recoveryResult = ref('')
const recovering = ref(false)
let recoveryVersion = 0
watch(
  () => [props.workspaceId, props.slackChannelId],
  () => {
    recoveryVersion++
    recoveryLink.value = ''
    recoveryResult.value = ''
    recovering.value = false
  },
)
async function recover() {
  if (recovering.value || !recoveryLink.value.trim()) return
  const version = recoveryVersion
  recovering.value = true
  recoveryResult.value = ''
  try {
    const result = await slack.recoverMention(props.workspaceId, recoveryLink.value.trim())
    if (version === recoveryVersion) {
      recoveryResult.value = t(`slack.recover.${result}`)
      refreshHistory.value++
    }
  } catch (error) {
    if (version === recoveryVersion)
      recoveryResult.value = error instanceof ApiTimeoutError ? error.message : t('slack.recover.unavailable')
  } finally {
    if (version === recoveryVersion) recovering.value = false
  }
}
const history = ref<SlackReceipt[]>([])
const teamUrl = ref<string | null>(null)
const formatTime = (at: string) => new Date(at).toLocaleString(locale.value)
function messageLink(row: SlackReceipt) {
  if (!teamUrl.value) return undefined
  const path = `/archives/${encodeURIComponent(row.channelId)}/p${encodeURIComponent(row.ts.replace('.', ''))}`
  const url = new URL(path, teamUrl.value)
  if (row.ts !== row.threadTs) url.searchParams.set('thread_ts', row.threadTs)
  return url.href
}
watch(
  () => [
    props.open,
    historyOpen.value,
    settings.global.slackEnabled,
    props.workspaceId,
    props.slackChannelId,
    refreshHistory.value,
  ],
  async (_, __, onCleanup) => {
    let active = true
    onCleanup(() => {
      active = false
    })
    history.value = []
    teamUrl.value = null
    if (!props.open || !historyOpen.value || !settings.global.slackEnabled || !props.slackChannelId) return
    historyLoading.value = true
    historyError.value = false
    try {
      const result = await slack.fetchReceipts(props.workspaceId)
      if (active) {
        history.value = result.receipts
        teamUrl.value = result.teamUrl
      }
    } catch {
      if (active) historyError.value = true
    } finally {
      if (active) historyLoading.value = false
    }
  },
)

const channels = ref<SlackChannel[]>([])
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const savingMirror = ref(false)
const mirrorError = ref('')
const triggerDraft = ref('')
const triggerError = ref('')
const savingTrigger = ref(false)
const triggerChanged = computed(() => triggerDraft.value.trim() !== (props.slackTriggerText ?? ''))
let triggerRevision = 0
let channelRevision = 0
watch(
  () => props.slackChannelId,
  () => {
    channelRevision++
  },
)
watch(
  () => [props.workspaceId, props.slackChannelId, props.slackTriggerText],
  () => {
    triggerRevision++
    triggerDraft.value = props.slackTriggerText ?? ''
    triggerError.value = ''
  },
  { immediate: true },
)

async function saveTrigger() {
  const { workspaceId, slackChannelId } = props
  if (!slackChannelId || saving.value || savingTrigger.value || !triggerChanged.value) return
  const revision = triggerRevision
  savingTrigger.value = true
  triggerError.value = ''
  try {
    const slackTriggerText = await slack.setTriggerText(workspaceId, triggerDraft.value.trim() || null, slackChannelId)
    if (revision === triggerRevision && props.workspaceId === workspaceId && props.slackChannelId === slackChannelId) {
      workspaceStore.updateWorkspaceFromEvent(workspaceId, { slackTriggerText })
      triggerDraft.value = slackTriggerText ?? ''
    }
  } catch {
    if (revision === triggerRevision && props.workspaceId === workspaceId && props.slackChannelId === slackChannelId)
      triggerError.value = t('slack.trigger.failed')
  } finally {
    savingTrigger.value = false
  }
}

const mirrorOptions = computed(() => [
  { value: 'never', label: t('slack.questionMirror.never') },
  { value: 'slack-conversation', label: t('slack.questionMirror.slackConversation') },
  { value: 'always', label: t('slack.questionMirror.always') },
])

const current = computed(() => props.slackChannelId)
const options = computed(() => {
  const list = channels.value.map((c) => ({
    id: c.id,
    name: c.name,
    shared: (c.workspaceIds ?? (c.workspaceId ? [c.workspaceId] : [])).some((id) => id !== props.workspaceId),
  }))
  // Keep the linked channel visible even before the list loads or when Slack is unreachable.
  if (current.value && !list.some((c) => c.id === current.value))
    list.unshift({ id: current.value, name: current.value, shared: false })
  return list
})

function messageFor(err: unknown): string {
  if (err instanceof ApiError && err.status === 409) return t('slack.channel.busy')
  if (err instanceof ApiError && err.status === 503) return t('slack.channel.notConnected')
  return t('slack.channel.failed')
}

// Channels are listed from Slack on demand: when the configuration menu opens, never at page mount.
watch(
  () => props.open,
  async (open) => {
    if (!open || !settings.global.slackEnabled) return
    loading.value = true
    error.value = ''
    try {
      channels.value = await slack.fetchChannels()
    } catch (err) {
      error.value = messageFor(err)
    } finally {
      loading.value = false
    }
  },
  { immediate: true },
)

async function link(channelId: string | null) {
  saving.value = true
  error.value = ''
  try {
    const { workspaceId, slackChannelId: previous } = props
    const revision = channelRevision
    const slackChannelId = await slack.linkChannel(workspaceId, channelId)
    if (revision !== channelRevision || workspaceId !== props.workspaceId) return
    workspaceStore.updateWorkspaceFromEvent(workspaceId, {
      slackChannelId,
      ...(previous !== slackChannelId && props.slackChannelId === previous ? { slackTriggerText: null } : {}),
    })
  } catch (err) {
    // The previous value stays: the selector is bound to the workspace, which is not changed on failure.
    error.value = messageFor(err)
  } finally {
    saving.value = false
  }
}

async function setMirror(mode: SlackQuestionMirror) {
  savingMirror.value = true
  mirrorError.value = ''
  try {
    const slackQuestionMirror = await slack.setQuestionMirror(props.workspaceId, mode)
    workspaceStore.updateWorkspaceFromEvent(props.workspaceId, { slackQuestionMirror })
  } catch {
    // The previous value stays: the select is bound to the workspace, which is not changed on failure.
    mirrorError.value = t('slack.questionMirror.failed')
  } finally {
    savingMirror.value = false
  }
}
</script>
