import { describe, expect, it } from 'vitest'
import {
  classifyInbound,
  type InboundContext,
  type InboundEvent,
  isExternalSlackBot,
  selectSlackBotWorkspace,
} from '../server/services/slack/slack-inbound.js'

const BOT = 'UBOT'
const mention = `<@${BOT}>`
const UNSUPPORTED = { action: 'ignore', reason: 'unsupported-message' }
const SILENT = { action: 'ignore' }

function ctx(over: Partial<InboundContext> = {}): InboundContext {
  return { botUserId: BOT, allowedUserIds: ['U1'], workspaceId: 'ws1', isTrackedThread: () => false, ...over }
}
function ev(over: Partial<InboundEvent> = {}): InboundEvent {
  return { type: 'message', channel: 'C1', ts: '10.1', user: 'U1', text: `${mention} hello`, ...over }
}

describe('isExternalSlackBot', () => {
  const identity = { botUserId: BOT, botId: 'BKOBO', appId: 'AKOBO', botName: 'Kōbō', teamName: 'Team' }
  it.each([
    [{ bot_id: 'BOTHER', user: undefined }, true],
    [{ app_id: 'AOTHER', user: undefined }, true],
    [{ bot_id: 'BOTHER', app_id: 'AKOBO' }, false],
    [{ app_id: 'AOTHER', bot_id: 'BKOBO' }, false],
    [{ bot_id: 'BOTHER', user: BOT }, false],
    [{ user: 'U1' }, false],
  ] as const)('compares every bot identity', (event, external) => {
    expect(isExternalSlackBot(ev(event), identity)).toBe(external)
  })
  it('requires an identity that auth.test and the message both report', () => {
    expect(isExternalSlackBot(ev({ bot_id: 'BOTHER', user: undefined }), { ...identity, botId: undefined })).toBe(false)
  })
})

describe('selectSlackBotWorkspace', () => {
  const alpha = { id: 'wsA', slackTriggerText: 'Projet: Alpha' }
  const beta = { id: 'wsB', slackTriggerText: 'prOjeT: BETA' }
  const fallback = { id: 'wsC', slackTriggerText: null }
  it('routes plain messages and cards by a single case-insensitive literal match', () => {
    expect(selectSlackBotWorkspace([beta, fallback, alpha], 'Ticket\nPROJET: ALPHA', false)).toBe('wsA')
    expect(selectSlackBotWorkspace([alpha, fallback, beta], 'Projet: beta', true)).toBe('wsB')
    expect(selectSlackBotWorkspace([alpha, beta, fallback], 'Projet: alpha et projet: beta', true)).toBeUndefined()
    expect(selectSlackBotWorkspace([alpha], 'Projet: beta', true)).toBeUndefined()
  })
  it('leaves legacy button cards to a single unfiltered workspace and plain messages alone', () => {
    expect(selectSlackBotWorkspace([alpha, fallback], 'Hello', true)).toBe('wsC')
    expect(selectSlackBotWorkspace([fallback], 'Hello', false)).toBeUndefined()
    expect(selectSlackBotWorkspace([fallback, { id: 'wsD', slackTriggerText: null }], 'Hello', true)).toBeUndefined()
  })
})

describe('classifyInbound', () => {
  it('accepts only newly addressed edits from an allowed author', () => {
    expect(classifyInbound(ev({ previousMessage: { text: 'hello', hasFiles: false } }), ctx()).action).toBe('deliver')
    expect(classifyInbound(ev({ previousMessage: { text: '<@UBOT|kobo> hello', hasFiles: false } }), ctx())).toEqual(
      SILENT,
    )
    expect(
      classifyInbound(ev({ previousMessage: { text: 'hello', hasFiles: false } }), ctx({ isTrackedThread: () => true }))
        .action,
    ).toBe('deliver')
    expect(classifyInbound(ev({ previousMessage: { text: '<@UBOT>', hasFiles: true } }), ctx())).toEqual(SILENT)
    expect(classifyInbound(ev({ previousMessage: { text: 'hello', hasFiles: false }, user: 'U9' }), ctx())).toEqual({
      action: 'ignore',
      reason: 'not-allowed',
    })
  })

  it('ignores own, bot and filtered subtypes', () => {
    expect(classifyInbound(ev({ user: BOT }), ctx())).toEqual(SILENT)
    expect(classifyInbound(ev({ bot_id: 'B1' }), ctx())).toEqual(SILENT)
    expect(classifyInbound(ev({ user: undefined }), ctx())).toEqual(SILENT)
    for (const subtype of ['message_changed', 'message_deleted', 'channel_join']) {
      expect(classifyInbound(ev({ subtype }), ctx())).toEqual(SILENT)
    }
  })

  it('ignores any subtype outside the allow-list', () => {
    for (const subtype of ['me_message', 'channel_topic', 'pinned_item']) {
      expect(classifyInbound(ev({ subtype }), ctx())).toEqual(SILENT)
    }
  })

  it('detects and strips the labelled mention form', () => {
    expect(classifyInbound(ev({ text: `<@${BOT}|kobo> hello` }), ctx())).toEqual({
      action: 'deliver',
      threadTs: '10.1',
      text: 'hello',
      fetchContext: false,
    })
  })

  it('processes file_share and thread_broadcast', () => {
    for (const subtype of ['file_share', 'thread_broadcast']) {
      expect(classifyInbound(ev({ subtype }), ctx()).action).toBe('deliver')
    }
  })

  it('ignores authors outside the allow-list, even with a mention', () => {
    expect(classifyInbound(ev({ user: 'U9' }), ctx())).toEqual({ action: 'ignore', reason: 'not-allowed' })
    expect(classifyInbound(ev(), ctx({ allowedUserIds: [] }))).toEqual({ action: 'ignore', reason: 'not-allowed' })
  })

  it('ignores no mention in an untracked thread', () => {
    expect(classifyInbound(ev({ text: 'hello' }), ctx())).toEqual(SILENT)
    // Unaddressed chatter from outside the allow-list carries no reason either.
    expect(classifyInbound(ev({ user: 'U9', text: 'hello' }), ctx())).toEqual(SILENT)
    expect(
      classifyInbound(ev({ user: 'U9', text: 'hi', thread_ts: '5.0' }), ctx({ isTrackedThread: () => true })),
    ).toEqual({ action: 'ignore', reason: 'not-allowed' })
  })

  it('notifies when mentioned and unlinked', () => {
    expect(classifyInbound(ev(), ctx({ workspaceId: undefined }))).toEqual({
      action: 'notify-unlinked',
      threadTs: '10.1',
    })
  })

  it('ignores tracked thread without mention when unlinked', () => {
    const d = classifyInbound(
      ev({ text: 'hi', thread_ts: '5.0' }),
      ctx({ workspaceId: undefined, isTrackedThread: () => true }),
    )
    expect(d).toEqual({ action: 'ignore', reason: 'channel-not-linked' })
  })

  it('delivers a channel-level mention with the mention stripped', () => {
    expect(classifyInbound(ev(), ctx())).toEqual({
      action: 'deliver',
      threadTs: '10.1',
      text: 'hello',
      fetchContext: false,
    })
  })

  it('fetches context for a mention inside an untracked thread', () => {
    expect(classifyInbound(ev({ thread_ts: '5.0' }), ctx())).toEqual({
      action: 'deliver',
      threadTs: '5.0',
      text: 'hello',
      fetchContext: true,
    })
  })

  it('delivers an unmentioned message in a tracked thread', () => {
    expect(classifyInbound(ev({ text: 'more', thread_ts: '5.0' }), ctx({ isTrackedThread: () => true }))).toEqual({
      action: 'deliver',
      threadTs: '5.0',
      text: 'more',
      fetchContext: false,
    })
  })

  it('ignores a bare mention, delivers it with a file', () => {
    expect(classifyInbound(ev({ text: mention }), ctx())).toEqual(UNSUPPORTED)
    const file = { id: 'F1', name: 'a.txt', mimetype: 'text/plain', size: 1, url: 'u' }
    expect(classifyInbound(ev({ text: mention, files: [file] }), ctx())).toEqual({
      action: 'deliver',
      threadTs: '10.1',
      text: '',
      fetchContext: false,
    })
  })
})

describe('classifyInbound leading separators', () => {
  const text = (t: string, over: Partial<InboundContext> = {}, e: Partial<InboundEvent> = {}) =>
    (classifyInbound(ev({ text: t, ...e }), ctx(over)) as { text: string }).text

  it('P4: strips separators left behind by a leading mention', () => {
    expect(text(`${mention} : hello`)).toBe('hello')
    expect(text(`${mention}, hello`)).toBe('hello')
    expect(text(`${mention} ;: hello`)).toBe('hello')
  })

  it('P4: leaves interior and unmentioned text untouched', () => {
    expect(text(`hello ${mention} : there`)).toBe('hello  : there')
    expect(text(': hello', { isTrackedThread: () => true }, { thread_ts: '5.0' })).toBe(': hello')
  })
})
