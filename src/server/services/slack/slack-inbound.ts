import type { SlackIgnoreReason } from '../../../shared/slack-inbound-outcome.js'
import type { SlackIdentity } from './slack-api.js'
import type { SlackFileRef } from './slack-message-store.js'

export interface InboundEvent {
  type: 'message' | 'app_mention'
  channel: string
  ts: string
  thread_ts?: string
  user?: string
  bot_id?: string
  app_id?: string
  cardButtonLabels?: string[]
  subtype?: string
  previousMessage?: { text: string; hasFiles: boolean }
  text?: string
  files?: SlackFileRef[]
}

/** Slack can omit a bot's user id. Compare every identity the message and auth.test have in common. */
export function isExternalSlackBot(event: InboundEvent, identity: SlackIdentity): boolean {
  if (!event.bot_id && !event.app_id) return false
  const ids = [
    [event.bot_id, identity.botId],
    [event.app_id, identity.appId],
    [event.user, identity.botUserId],
  ]
  const comparable = ids.filter(([author, self]) => author && self)
  return comparable.length > 0 && comparable.every(([author, self]) => author !== self)
}

export function selectSlackBotWorkspace(
  workspaces: ReadonlyArray<{ id: string; slackTriggerText: string | null }>,
  text: string,
  hasDecisionButtons: boolean,
): string | undefined {
  const message = text.toLowerCase()
  const matching = workspaces.filter((ws) => ws.slackTriggerText && message.includes(ws.slackTriggerText.toLowerCase()))
  if (matching.length) return matching.length === 1 ? matching[0]?.id : undefined
  const defaults = workspaces.filter((ws) => !ws.slackTriggerText)
  return hasDecisionButtons && defaults.length === 1 ? defaults[0]?.id : undefined
}

export interface InboundContext {
  requireMention?: boolean
  botUserId: string
  cardBots?: { identity: SlackIdentity; allowedIds: readonly string[]; textTrigger?: boolean }
  allowedUserIds: readonly string[]
  workspaceId: string | undefined
  isTrackedThread(channelId: string, threadTs: string): boolean
}

export type InboundDecision =
  // `reason` only for a message addressed to Kōbō (bot mention or tracked thread): shown in Settings.
  | { action: 'ignore'; reason?: SlackIgnoreReason }
  | { action: 'notify-unlinked'; threadTs: string }
  | { action: 'deliver'; threadTs: string; text: string; fetchContext: boolean; cardBotId?: string }

const IGNORE: InboundDecision = { action: 'ignore' }
const ignore = (reason: SlackIgnoreReason): InboundDecision => ({ action: 'ignore', reason })

export function classifyInbound(event: InboundEvent, ctx: InboundContext): InboundDecision {
  if (event.bot_id || event.app_id) {
    if (
      !ctx.requireMention &&
      ctx.workspaceId &&
      ctx.cardBots &&
      event.bot_id &&
      ctx.cardBots.allowedIds.includes(event.bot_id) &&
      isExternalSlackBot(event, ctx.cardBots.identity) &&
      event.type === 'message' &&
      (!event.subtype || event.subtype === 'bot_message') &&
      !event.previousMessage &&
      (!event.thread_ts || event.thread_ts === event.ts) &&
      (ctx.cardBots.textTrigger || event.cardButtonLabels?.length) &&
      event.text?.trim()
    )
      return { action: 'deliver', threadTs: event.ts, text: event.text, fetchContext: false, cardBotId: event.bot_id }
    return IGNORE
  }
  if (!event.user || event.user === ctx.botUserId) return IGNORE
  if (event.subtype && event.subtype !== 'file_share' && event.subtype !== 'thread_broadcast') return IGNORE

  const threadTs = event.thread_ts ?? event.ts
  const tag = new RegExp(`<@${ctx.botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\|[^>]*)?>`, 'g')
  const raw = event.text ?? ''
  const mentioned = new RegExp(tag.source).test(raw)
  const tracked = ctx.isTrackedThread(event.channel, threadTs)
  // A tracked thread can contain older messages that were only fetched as context.
  const stripMentions = (text: string) =>
    text
      .replace(new RegExp(`^\\s*${tag.source}[ :,;]*`), '')
      .replace(tag, '')
      .trim()
  const previous = event.previousMessage
  if (
    previous &&
    (!mentioned || (new RegExp(tag.source).test(previous.text) && (previous.hasFiles || stripMentions(previous.text))))
  )
    return IGNORE
  if (!mentioned && (ctx.requireMention || !tracked)) return IGNORE
  // Addressed to Kōbō from here on. Deciding it costs one local read and no Slack call.
  if (!ctx.allowedUserIds.includes(event.user)) return ignore('not-allowed')
  if (ctx.workspaceId === undefined)
    return mentioned ? { action: 'notify-unlinked', threadTs } : ignore('channel-not-linked')

  // Separators left right after a leading mention ('@Kobo : hi') are not part of the message.
  const text = stripMentions(raw)
  if (!text && !event.files?.length) return ignore('unsupported-message')
  const fetchContext = mentioned && event.thread_ts !== undefined && event.thread_ts !== event.ts && !tracked
  return { action: 'deliver', threadTs, text, fetchContext }
}
