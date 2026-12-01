import type { SlackIgnoreReason, SlackInboundOutcome } from '../../../shared/slack-inbound-outcome'

// `satisfies`: a new server value fails the type check instead of rendering a raw key.
const IGNORED_KEYS = {
  'not-allowed': 'ignoredNotAllowed',
  'channel-not-linked': 'ignoredChannelNotLinked',
  'unsupported-message': 'ignoredUnsupported',
} satisfies Record<SlackIgnoreReason, string>
const OUTCOME_KEYS = {
  delivered: 'delivered',
  queued: 'queued',
  rejected: 'rejected',
  uncertain: 'uncertain',
} satisfies Record<Exclude<SlackInboundOutcome['outcome'], 'ignored'>, string>

export function slackOutcomeKey(last: SlackInboundOutcome) {
  const key =
    last.outcome === 'ignored' ? IGNORED_KEYS[last.reason ?? 'unsupported-message'] : OUTCOME_KEYS[last.outcome]
  return `slack.lastInbound.${key}`
}
