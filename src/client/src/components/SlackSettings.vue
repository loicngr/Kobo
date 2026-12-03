<template>
  <div data-test="slack-settings">
    <div class="settings-subcard q-pa-md rounded-borders q-pb-sm q-mb-md">
      <q-toggle
        :model-value="settings.global.slackEnabled"
        :label="$t('slack.enabled')"
        :disable="busy"
        dark
        dense
        color="primary"
        data-test="slack-enabled"
        @update:model-value="setToggle('slackEnabled', $event)"
      />
      <div v-if="settings.global.slackEnabled" class="q-mt-sm">
        <q-toggle
          :model-value="settings.global.slackNotifyCompaction"
          :label="$t('slack.notifyCompaction')"
          :disable="busy"
          dark dense color="primary"
          data-test="slack-notify-compaction"
          @update:model-value="setToggle('slackNotifyCompaction', $event)"
        />
      </div>
      <div v-if="settings.global.slackEnabled" class="q-mt-sm">
        <q-toggle
          :model-value="settings.global.slackNotifyErrors"
          :label="$t('slack.notifyErrors')"
          :disable="busy"
          dark dense color="primary"
          data-test="slack-notify-errors"
          @update:model-value="setToggle('slackNotifyErrors', $event)"
        />
      </div>
      <div class="row items-center no-wrap q-gutter-x-xs q-mt-sm">
        <div class="text-caption" role="status" data-test="slack-status">{{ statusLine }}</div>
        <q-btn
          flat
          dense
          round
          size="sm"
          icon="refresh"
          :aria-label="$t('slack.refreshStatus')"
          :disable="busy"
          data-test="slack-refresh-status"
          @click="refreshStatus"
        />
      </div>
      <div
        v-if="slack.status?.allowListEmpty"
        class="text-caption text-kobo-warning q-mt-xs"
        role="alert"
        data-test="slack-allow-list-empty"
      >{{ $t('slack.allowListEmpty') }}</div>
      <div v-if="slack.status?.enabled" class="text-caption text-kobo-3 q-mt-xs" data-test="slack-last-inbound">
        {{ lastInboundLine }}
      </div>
    </div>

    <form class="settings-subcard q-pa-md rounded-borders q-pb-sm q-mb-md" @submit.prevent="saveCredentials">
      <input type="text" name="username" autocomplete="username" value="Slack" hidden />
      <div v-if="slack.status?.configured" class="text-caption text-kobo-3 q-mb-sm">
        <span class="text-weight-medium text-kobo-1">{{ $t('slack.tokensConfigured') }}</span>
        {{ $t('slack.tokensReplaceHint') }}
      </div>
      <div v-else class="text-caption text-kobo-3 q-mb-sm">{{ $t('slack.tokensHint') }}</div>
      <q-input
        v-model="botToken"
        type="password"
        dense
        dark
        outlined
        autocomplete="new-password"
        :label="$t('slack.botToken')"
        placeholder="xoxb-..."
        class="q-mb-sm settings-input"
        data-test="slack-bot-token"
      />
      <q-input
        v-model="appToken"
        type="password"
        dense
        dark
        outlined
        autocomplete="new-password"
        :label="$t('slack.appToken')"
        placeholder="xapp-..."
        class="q-mb-sm settings-input"
        data-test="slack-app-token"
      />
      <div class="row q-gutter-sm q-mb-sm">
        <q-btn
          outline
          no-caps
          color="primary"
          :label="$t('slack.saveCredentials')"
          :disable="busy || !botToken.trim() || !appToken.trim()"
          data-test="slack-save-credentials"
          type="submit"
        />
        <q-btn
          v-if="slack.status?.configured"
          flat
          no-caps
          color="negative"
          :label="$t('slack.removeCredentials')"
          :disable="busy"
          data-test="slack-remove-credentials"
          type="button"
          @click="confirmRemove"
        />
      </div>
      <div v-if="credentialsError" class="text-negative text-caption q-mb-sm" role="alert">{{ credentialsError }}</div>
    </form>

    <div class="settings-subcard q-pa-md rounded-borders q-pb-sm q-mb-md">
      <q-select
        v-model="allowedUserIds"
        multiple
        use-chips
        use-input
        :options="memberOptions"
        :option-label="memberLabel"
        :loading="membersLoading"
        input-debounce="0"
        @filter="filterMembers"
        dense
        dark
        outlined
        :label="$t('slack.allowedUsers')"
        :hint="!slack.status?.connected || membersUnavailable ? $t('slack.membersUnavailable') : $t('slack.allowedUsersHint')"
        :error="!!allowedError"
        :error-message="allowedError"
        class="q-mb-sm settings-input"
        data-test="slack-allowed-users"
        @update:model-value="allowedError = ''"
      />
      <q-btn
        outline
        no-caps
        color="primary"
        class="q-mb-sm"
        :label="$t('slack.saveAllowed')"
        :disable="busy"
        data-test="slack-save-allowed"
        @click="saveAllowed('members')"
      />
    </div>

    <form class="settings-subcard q-pa-md rounded-borders q-pb-sm q-mb-md" @submit.prevent="saveAllowed('bots')">
      <q-input
        v-model="cardBots"
        dense dark outlined
        :label="$t('slack.cardBots')"
        :hint="$t('slack.cardBotsHint')"
        :error="!!botError"
        :error-message="botError"
        class="q-mb-sm settings-input"
        data-test="slack-card-bots"
        @update:model-value="botError = ''"
      />
      <q-btn outline no-caps color="primary" type="submit" :label="$t('common.save')" :disable="busy" />
    </form>

    <div class="settings-subcard q-pa-md rounded-borders q-pb-sm q-mb-md">
      <q-expansion-item
        dense
        dark
        icon="help_outline"
        :label="$t('slack.guideTitle')"
        class="rounded-borders"
        data-test="slack-guide"
      >
        <div class="q-pa-sm text-caption text-kobo-2" style="line-height: 1.55;">
          <template v-for="step in guideSteps" :key="step">
            <div class="text-weight-medium text-kobo-1 q-mb-xs">{{ $t(`slack.guideStep${step}Title`) }}</div>
            <div class="q-mb-xs">{{ $t(`slack.guideStep${step}Body`) }}</div>
            <template v-if="step === 1">
              <pre class="q-pa-sm rounded-borders bg-black text-kobo-2 overflow-auto text-caption" data-test="slack-manifest">{{ manifest }}</pre>
              <q-btn flat dense no-caps icon="content_copy" :label="$t('common.copy')" class="q-mb-sm" data-test="slack-copy-manifest" @click="copyManifest" />
              <div class="q-mb-xs" data-test="slack-guide-interactivity">{{ $t('slack.guideInteractivity') }}</div>
              <div class="q-mb-xs" data-test="slack-guide-files-write">{{ $t('slack.guideFilesWrite') }}</div>
            </template>
            <div class="q-mb-md" />
          </template>
        </div>
      </q-expansion-item>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useQuasar } from 'quasar'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { SLACK_APP_MANIFEST } from '../../../shared/slack-manifest'
import { useSettingsStore } from '../stores/settings'
import { type SlackErrorCode, useSlackStore } from '../stores/slack'
import { ApiError } from '../utils/api'
import { copyToClipboard } from '../utils/clipboard'
import { useTimeAgo } from '../utils/formatters'
import { slackOutcomeKey } from '../utils/slack-outcome'

const $q = useQuasar()
const { t } = useI18n()
const settings = useSettingsStore()
const slack = useSlackStore()
const { timeAgo } = useTimeAgo()

const manifest = SLACK_APP_MANIFEST
const guideSteps = [1, 2, 3, 4, 5, 6, 7]
const botToken = ref('')
const appToken = ref('')
const allowedUserIds = ref<string[]>([...(settings.global.slackAllowedUserIds ?? [])])
const allowedError = ref('')
const cardBots = ref('')
const botError = ref('')
watch(
  () => (settings.global.slackCardBotIds ?? []).join(', '),
  (ids) => {
    cardBots.value = ids
  },
  { immediate: true },
)
const members = ref(new Map<string, string>())
const membersLoading = ref(false)
const membersUnavailable = ref(false)
const memberQuery = ref('')

function memberLabel(id: string) {
  const name = members.value.get(id)
  return name && name !== id ? `${name} (${id})` : id
}

const memberOptions = computed(() => {
  const query = memberQuery.value.trim().toLowerCase()
  const ids = [...members.value.keys()].filter((id) => memberLabel(id).toLowerCase().includes(query))
  const manualId = memberQuery.value.trim()
  if (/^[UW][A-Z0-9]{2,}$/.test(manualId) && !members.value.has(manualId)) ids.push(manualId)
  return ids
})

function filterMembers(query: string, update: (apply: () => void) => void) {
  update(() => {
    memberQuery.value = query
  })
}

watch(
  () => slack.status,
  async (status, _, onCleanup) => {
    let current = true
    onCleanup(() => {
      current = false
    })
    members.value.clear()
    membersUnavailable.value = false
    membersLoading.value = !!status?.connected
    if (!status?.connected) return
    try {
      const directory = await slack.fetchMembers()
      if (current) members.value = new Map(directory.map(({ id, name }) => [id, name]))
    } catch {
      if (current) membersUnavailable.value = true
    } finally {
      if (current) membersLoading.value = false
    }
  },
  { immediate: true },
)

const credentialsError = ref('')
const busy = ref(false)

watch(
  () => (settings.global.slackAllowedUserIds ?? []).join(','),
  () => {
    allowedUserIds.value = [...(settings.global.slackAllowedUserIds ?? [])]
  },
)

const statusLine = computed(() => {
  const s = slack.status
  if (!s) return t('slack.status.unavailable')
  if (!s.configured) return t('slack.status.notConfigured')
  if (!s.enabled) return t('slack.status.disabled')
  if (s.connected) return t('slack.status.connected', { bot: s.botName ?? '', team: s.teamName ?? '' })
  return s.error ? t(`slack.error.${s.error satisfies SlackErrorCode}`) : t('slack.status.disconnected')
})

const lastInboundLine = computed(() => {
  const last = slack.status?.lastInbound
  if (!last) return t('slack.lastInbound.none')
  return t('slack.lastInbound.line', { time: timeAgo(last.at), outcome: t(slackOutcomeKey(last)) })
})

async function refreshStatus() {
  try {
    await slack.fetchStatus()
  } catch {
    slack.status = null
  }
}

// Fetched when the tab is shown (the component is mounted by the tab) and after each change; never polled.
onMounted(refreshStatus)

function errorMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : t('slack.saveFailed')
}

async function setToggle(key: 'slackEnabled' | 'slackNotifyCompaction' | 'slackNotifyErrors', value: boolean) {
  busy.value = true
  try {
    await settings.updateGlobal({ [key]: value })
  } catch (err) {
    $q.notify({ type: 'negative', message: errorMessage(err), position: 'top' })
  } finally {
    busy.value = false
  }
  if (key === 'slackEnabled') await refreshStatus()
}

async function saveCredentials() {
  if (busy.value || !botToken.value.trim() || !appToken.value.trim()) return
  busy.value = true
  credentialsError.value = ''
  try {
    await slack.saveCredentials({ botToken: botToken.value.trim(), appToken: appToken.value.trim() })
    botToken.value = ''
    appToken.value = ''
    $q.notify({ type: 'positive', message: t('slack.credentialsSaved'), position: 'top', timeout: 1500 })
  } catch (err) {
    credentialsError.value = errorMessage(err)
  } finally {
    busy.value = false
  }
}

function confirmRemove() {
  $q.dialog({
    title: t('slack.removeConfirmTitle'),
    message: t('slack.removeConfirm'),
    cancel: true,
    persistent: true,
    dark: true,
  }).onOk(async () => {
    busy.value = true
    credentialsError.value = ''
    try {
      await slack.saveCredentials(null)
      $q.notify({ type: 'positive', message: t('slack.credentialsRemoved'), position: 'top', timeout: 1500 })
    } catch (err) {
      credentialsError.value = errorMessage(err)
    } finally {
      busy.value = false
    }
  })
}

async function saveAllowed(kind: 'members' | 'bots') {
  if (busy.value) return
  const error = kind === 'members' ? allowedError : botError
  busy.value = true
  error.value = ''
  try {
    await settings.updateGlobal(
      kind === 'members'
        ? { slackAllowedUserIds: allowedUserIds.value }
        : {
            slackCardBotIds: cardBots.value
              .trim()
              .split(/[\s,]+/)
              .filter(Boolean),
          },
    )
    $q.notify({ type: 'positive', message: t('slack.allowedSaved'), position: 'top', timeout: 1500 })
  } catch (err) {
    // The server names the invalid entry; what the user typed stays in the field.
    error.value = errorMessage(err)
  } finally {
    busy.value = false
  }
}

function copyManifest() {
  void copyToClipboard($q, t, manifest)
}
</script>
