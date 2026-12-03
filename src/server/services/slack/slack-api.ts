import { SocketModeClient } from '@slack/socket-mode'
import { type Logger, WebClient } from '@slack/web-api'
import { SLACK_BUTTON_LABEL_LIMIT, SLACK_TEXT_LIMIT, type SlackButton } from '../../../shared/slack-tools.js'
import type { SlackCredentials } from './slack-credentials.js'
import type { InboundEvent } from './slack-inbound.js'
import type { SlackFileRef } from './slack-message-store.js'
import type { QuestionControls } from './slack-questions.js'

export type SlackErrorCode =
  | 'invalid_auth'
  | 'missing_scope'
  | 'not_in_channel'
  | 'rate_limited'
  | 'network'
  | 'unknown'

/** Carries only a stable code: raw Slack messages can embed tokens and payloads. */
export class SlackApiError extends Error {
  constructor(readonly code: SlackErrorCode) {
    super(`Slack API error: ${code}`)
    this.name = 'SlackApiError'
  }
}

export interface SlackIdentity {
  botId?: string
  appId?: string
  botUserId: string
  botName: string
  teamName: string
  teamUrl?: string
}

/** A button click (`block_actions`). `index` is the button position Kōbō posted, never its label. */
export interface SlackClick {
  channel: string
  messageTs: string
  user: string
  actionTs: string
  index: number
}

/**
 * A click on a mirrored question's controls (`kobo_question_*`). `choices` are option positions:
 * the clicked button, or the boxes checked when Submit was clicked (possibly none).
 */
export interface SlackQuestionAction {
  channel: string
  messageTs: string
  user: string
  actionTs: string
  question: number
  choices: number[]
}

export interface SlackApi {
  connect(
    onEvent: (event: InboundEvent) => void,
    onConnection: (connected: boolean) => void,
    onClick?: (click: SlackClick) => void,
    onQuestion?: (action: SlackQuestionAction) => void,
  ): Promise<SlackIdentity>
  disconnect(): Promise<void>
  postMessage(channelId: string, text: string, threadTs?: string, buttons?: SlackButton[]): Promise<string>
  /** Posts a mirrored question with its controls and hint line. */
  postQuestion(
    channelId: string,
    text: string,
    threadTs: string | undefined,
    controls: QuestionControls,
  ): Promise<string>
  /** Replaces the buttons and the reply hint of a posted message with one context line. */
  replaceButtons(channelId: string, ts: string, text: string, line: string): Promise<void>
  setThreadThinking(channelId: string, threadTs: string, thinking: boolean): Promise<void>
  addReaction(channelId: string, ts: string, name: string): Promise<void>
  removeReaction(channelId: string, ts: string, name: string): Promise<void>
  listMembers(): Promise<{ id: string; name: string }[]>
  listChannels(): Promise<{ id: string; name: string }[]>
  readMessage(channelId: string, ts: string, threadTs: string | null): Promise<InboundEvent | null>
  threadReplies(channelId: string, threadTs: string, limit: number): Promise<InboundEvent[]>
  userName(userId: string): Promise<string>
  downloadFile(file: SlackFileRef): Promise<Buffer>
  /** Uploads one file as a reply in a thread of the channel. */
  uploadFile(channelId: string, threadTs: string, filename: string, data: Buffer): Promise<void>
}

const AUTH_ERRORS = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked'])
const CHANNEL_ERRORS = new Set(['not_in_channel', 'channel_not_found'])
const MAX_REDIRECTS = 3
const START_TIMEOUT_MS = 20_000
/** One deadline for the three steps of a file upload (URL, bytes, completion). */
const UPLOAD_DEADLINE_MS = 120_000

// The Slack clients log through console by default and may echo request details.
const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  setLevel: () => undefined,
  getLevel: () => 'error' as ReturnType<Logger['getLevel']>,
  setName: () => undefined,
}

function slackCode(err: unknown): string | undefined {
  const data = (err as { data?: { error?: unknown } } | null)?.data
  return typeof data?.error === 'string' ? data.error : undefined
}

function toApiError(err: unknown): SlackApiError {
  if (err instanceof SlackApiError) return err
  const code = (err as { code?: unknown } | null)?.code
  const slack = slackCode(err)
  if (slack) {
    if (AUTH_ERRORS.has(slack)) return new SlackApiError('invalid_auth')
    if (slack === 'missing_scope') return new SlackApiError('missing_scope')
    if (CHANNEL_ERRORS.has(slack)) return new SlackApiError('not_in_channel')
    if (slack === 'ratelimited') return new SlackApiError('rate_limited')
    return new SlackApiError('unknown')
  }
  if (code === 'slack_webapi_rate_limited_error') return new SlackApiError('rate_limited')
  if (code === 'slack_webapi_request_error' || code === 'slack_webapi_http_error') return new SlackApiError('network')
  return new SlackApiError('unknown')
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw toApiError(err)
  }
}

interface RawFile {
  id?: string
  name?: string
  mimetype?: string
  size?: number
  url_private_download?: string
  url_private?: string
}

interface BlockText {
  type?: string
  text?: string
}

interface RichTextElement extends BlockText {
  elements?: RichTextElement[]
}

interface RawBlock {
  type?: string
  text?: BlockText | string
  fields?: BlockText[]
  elements?: Array<RichTextElement | RawButton>
  accessory?: RawButton
}

interface RawButton {
  type?: string
  text?: BlockText
  url?: string
}

interface RawMessage {
  type?: string
  channel?: string
  ts?: string
  thread_ts?: string
  user?: string
  bot_id?: string
  app_id?: string
  bot_profile?: { id?: string; app_id?: string }
  blocks?: RawBlock[]
  attachments?: { blocks?: RawBlock[] }[]
  subtype?: string
  text?: string
  files?: RawFile[]
}

function mapFiles(files: RawFile[] | undefined): SlackFileRef[] | undefined {
  if (!files) return undefined
  const out: SlackFileRef[] = []
  for (const f of files) {
    const url = f.url_private_download ?? f.url_private
    if (!url) continue
    out.push({ id: f.id ?? '', name: f.name ?? '', mimetype: f.mimetype ?? '', size: f.size ?? 0, url })
  }
  return out
}

// Keep only displayed card text and decision labels. Interaction values and button URLs stay with the posting app.
function readBotCard(m: RawMessage): Pick<InboundEvent, 'text' | 'cardButtonLabels'> {
  const blocks = Array.isArray(m.blocks) ? m.blocks.slice(0, 50) : []
  if (Array.isArray(m.attachments)) {
    for (const attachment of m.attachments.slice(0, 50)) {
      if (Array.isArray(attachment?.blocks)) blocks.push(...attachment.blocks.slice(0, 50 - blocks.length))
      if (blocks.length >= 50) break
    }
  }

  let body = ''
  const labels = new Set<string>()
  const append = (value: string | undefined) => {
    if (typeof value !== 'string' || body.length >= SLACK_TEXT_LIMIT) return
    const text = value.slice(0, SLACK_TEXT_LIMIT - body.length - (body ? 1 : 0)).trim()
    if (text) body += (body ? '\n' : '') + text
  }
  const readElement = (element: BlockText | RawButton | undefined) => {
    if (element?.type === 'plain_text' || element?.type === 'mrkdwn') {
      if (typeof element.text === 'string') append(element.text)
    } else if (element?.type === 'button' && !('url' in element) && typeof element.text === 'object') {
      const label = element.text?.text
      if (
        typeof label === 'string' &&
        label.length <= 2 * SLACK_BUTTON_LABEL_LIMIT &&
        [...label].length <= SLACK_BUTTON_LABEL_LIMIT &&
        labels.size < 25 &&
        label.trim()
      )
        labels.add(label.trim())
    }
  }
  const readRichText = (elements: RawBlock['elements']) => {
    let line = ''
    let visited = 0
    const visit = (items: RawBlock['elements'], depth: number) => {
      if (!Array.isArray(items) || depth > 3) return
      for (const item of items) {
        if (++visited > 256 || body.length + line.length >= SLACK_TEXT_LIMIT) break
        if (typeof item?.text === 'string' && (item.type === 'text' || item.type === 'link'))
          line += item.text.slice(0, SLACK_TEXT_LIMIT - body.length - line.length)
        else if (item && 'elements' in item && item.type?.startsWith('rich_text_')) {
          visit(item.elements, depth + 1)
          append(line)
          line = ''
        }
      }
    }
    visit(elements, 0)
    append(line)
  }
  for (const block of blocks) {
    if (block?.type === 'rich_text') readRichText(block.elements)
    else if (block?.type === 'section' || block?.type === 'header') {
      if (typeof block.text === 'object') readElement(block.text)
      if (Array.isArray(block.fields)) for (const field of block.fields.slice(0, 10)) readElement(field)
      readElement(block.accessory)
    } else if (block?.type === 'context' || block?.type === 'actions') {
      if (Array.isArray(block.elements)) for (const el of block.elements.slice(0, 25)) readElement(el)
    } else if (block?.type === 'markdown' && typeof block.text === 'string') append(block.text)
  }
  if (typeof m.text === 'string' && !body.includes(m.text.slice(0, SLACK_TEXT_LIMIT).trim())) append(m.text)
  if (!labels.size) return { text: body || undefined }
  const cardButtonLabels = [...labels]
  const choices = `\nButtons: ${cardButtonLabels.join(' · ')}`
  return { text: body.slice(0, SLACK_TEXT_LIMIT - choices.length) + choices, cardButtonLabels }
}

function toInbound(type: InboundEvent['type'], channel: string, m: RawMessage): InboundEvent {
  const botId = m.bot_id || m.bot_profile?.id
  const appId = m.app_id || m.bot_profile?.app_id
  return {
    type,
    channel,
    ts: m.ts ?? '',
    thread_ts: m.thread_ts,
    user: m.user,
    bot_id: botId,
    ...(appId ? { app_id: appId } : {}),
    subtype: m.subtype,
    ...(botId || appId ? readBotCard(m) : { text: m.text }),
    files: mapFiles(m.files),
  }
}

const SECTION_LIMIT = 3000
const REPLY_HINT = 'You can also reply in this thread.'

/** Where to cut a chunk longer than the limit: never inside a surrogate pair or a <...> entity. */
function hardCut(rest: string): number {
  let cut = SECTION_LIMIT
  const last = rest.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut--
  const open = rest.lastIndexOf('<', cut - 1)
  // An entity alone longer than the limit (open === 0) is cut as before.
  if (open > 0 && open > rest.lastIndexOf('>', cut - 1) && rest.indexOf('>', cut) !== -1) cut = open
  return cut
}

/** mrkdwn sections of at most 3000 characters, cut on a line boundary when one is available. */
function textSections(text: string) {
  const out: { type: 'section'; text: { type: 'mrkdwn'; text: string } }[] = []
  // Slack rejects a whitespace-only section (invalid_blocks), which would fail the whole post.
  const push = (chunk: string) => {
    if (chunk.trim()) out.push({ type: 'section', text: { type: 'mrkdwn', text: chunk } })
  }
  let rest = text
  while (rest.length > SECTION_LIMIT) {
    const nl = rest.lastIndexOf('\n', SECTION_LIMIT)
    const cut = nl > 0 ? nl : hardCut(rest)
    push(rest.slice(0, cut))
    rest = rest.slice(nl > 0 ? cut + 1 : cut)
  }
  push(rest)
  return out
}

const contextLine = (text: string) => ({ type: 'context', elements: [{ type: 'plain_text', text }] })

function buttonBlocks(text: string, buttons: SlackButton[]) {
  return [
    ...textSections(text),
    {
      type: 'actions',
      block_id: 'kobo_buttons',
      // The value is the position: the label is looked up in what Kōbō stored, never trusted from the payload.
      elements: buttons.map((b, i) => ({
        type: 'button',
        action_id: `kobo_button_${i}`,
        value: String(i),
        text: { type: 'plain_text', text: b.label },
        ...(b.style ? { style: b.style } : {}),
      })),
    },
    contextLine(REPLY_HINT),
  ]
}

function questionBlocks(text: string, c: QuestionControls) {
  const id = `kobo_question_${c.question}`
  const label = (text: string) => ({ type: 'plain_text', text })
  const elements =
    c.kind === 'buttons'
      ? c.labels.map((l, i) => ({ type: 'button', action_id: `${id}_${i}`, value: String(i), text: label(l) }))
      : c.kind === 'checkboxes'
        ? [
            {
              type: 'checkboxes',
              action_id: `${id}_checks`,
              options: c.labels.map((l, i) => ({ text: label(l), value: String(i) })),
            },
            { type: 'button', action_id: `${id}_submit`, value: 'submit', style: 'primary', text: label('Submit') },
          ]
        : []
  return [
    ...textSections(text),
    ...(elements.length ? [{ type: 'actions', block_id: id, elements }] : []),
    ...(c.hint ? [contextLine(c.hint)] : []),
  ]
}

interface RawInteractive {
  type?: string
  user?: { id?: string }
  channel?: { id?: string }
  message?: { ts?: string }
  actions?: { action_id?: string; value?: string; action_ts?: string }[]
  state?: { values?: Record<string, Record<string, { selected_options?: { value?: unknown }[] }>> }
}

const QUESTION_ACTION = /^kobo_question_(\d{1,2})_(\d|submit)$/

/** A checkbox toggle, a foreign or malformed action is null: acknowledged and ignored. */
function toQuestionAction(body: RawInteractive): SlackQuestionAction | null {
  const action = body.actions?.[0]
  const match = QUESTION_ACTION.exec(action?.action_id ?? '')
  const user = body.user?.id
  const channel = body.channel?.id
  const messageTs = body.message?.ts
  if (!match || !user || !channel || !messageTs || !SLACK_TS.test(action?.action_ts ?? '')) return null
  const question = Number(match[1])
  let choices: number[]
  if (match[2] === 'submit') {
    // The checked boxes are only in the message state carried by the Submit click.
    const checked = body.state?.values?.[`kobo_question_${question}`]?.[`kobo_question_${question}_checks`]
    const values = (checked?.selected_options ?? []).map((o) => o?.value)
    choices = [...new Set(values.filter((v): v is string => typeof v === 'string' && /^\d$/.test(v)).map(Number))]
    choices.sort((a, b) => a - b)
  } else {
    if (action?.value !== match[2]) return null
    choices = [Number(match[2])]
  }
  return { channel, messageTs, user, actionTs: action?.action_ts as string, question, choices }
}

const SLACK_TS = /^\d+\.\d+$/

function toClick(body: RawInteractive | undefined): SlackClick | null {
  if (body?.type !== 'block_actions') return null
  const action = body.actions?.[0]
  if (action?.action_id?.startsWith('kobo_question_')) return null
  const user = body.user?.id
  const channel = body.channel?.id
  const messageTs = body.message?.ts
  const value = action?.value ?? ''
  if (!user || !channel || !messageTs || !/^\d$/.test(value) || !SLACK_TS.test(action?.action_ts ?? '')) return null
  return { channel, messageTs, user, actionTs: action?.action_ts as string, index: Number(value) }
}

function isAllowedFileUrl(raw: string): URL | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase()
  return host === 'files.slack.com' || host.endsWith('.slack.com') ? url : null
}

export function createSlackApi(credentials: SlackCredentials): SlackApi {
  const web = new WebClient(credentials.botToken, {
    logger: silentLogger,
    // Defaults retry for ~30 min with no timeout: Slack must never block Kōbō when unreachable.
    timeout: 15_000,
    retryConfig: { retries: 2 },
    rejectRateLimitedCalls: true,
  })
  // A file of up to 20 MiB needs more than the 15 seconds given to ordinary calls. No retry: a lost
  // completeUploadExternal response would share the file twice, and a stop must not wait for retries.
  const uploads = new WebClient(credentials.botToken, {
    logger: silentLogger,
    timeout: UPLOAD_DEADLINE_MS,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
  })
  let socket: SocketModeClient | null = null
  const names = new Map<string, string>()

  return {
    async connect(onEvent, onConnection, onClick, onQuestion) {
      const auth = await call(() => web.auth.test())
      const previous = socket
      socket = null
      if (previous) await previous.disconnect().catch(() => undefined)
      const client = new SocketModeClient({
        appToken: credentials.appToken,
        logger: silentLogger,
        // The library's own reconnect rethrows from an async close listener (an unhandled rejection
        // that shuts Kōbō down once the token is revoked). A close now only emits `disconnected`,
        // and the service tick reconnects through a fresh connect().
        autoReconnectEnabled: false,
        // Its internal client otherwise retries apps.connections.open 100 times with no timeout.
        clientOptions: { timeout: 15_000, retryConfig: { retries: 2 } },
      })
      socket = client
      const listeners: [string, Parameters<SocketModeClient['on']>[1]][] = [
        ['connected', () => onConnection(true)],
        ['disconnected', () => onConnection(false)],
        ['error', () => onConnection(false)],
        // Catch-all listener: every envelope must be acked or Slack redelivers it.
        [
          'slack_event',
          async (args: {
            ack: () => Promise<void>
            type?: string
            body?: {
              event?: RawMessage & {
                message?: RawMessage & { edited?: { user?: string } }
                previous_message?: RawMessage
              }
            } & RawInteractive
          }) => {
            try {
              await args.ack()
            } catch {
              return
            }
            if (args.type === 'interactive') {
              const click = toClick(args.body)
              const question = args.body?.type === 'block_actions' ? toQuestionAction(args.body) : null
              try {
                if (click && onClick) await onClick(click)
                else if (question && onQuestion) await onQuestion(question)
              } catch {
                // handler errors are the caller's concern
              }
              return
            }
            const ev = args.body?.event
            if (args.type !== 'events_api' || !ev?.channel) return
            // A thread mention can arrive without a matching channel message event.
            if (
              ev.type !== 'message' &&
              !(ev.type === 'app_mention' && ev.thread_ts && ev.ts && ev.thread_ts !== ev.ts)
            )
              return
            try {
              // A failing handler must not become an unhandled rejection that crashes the process.
              if (ev.subtype === 'message_changed') {
                const current = ev.message
                const previous = ev.previous_message
                if (!current?.ts || !previous || previous.ts !== current.ts) return
                const updated = toInbound(ev.type, ev.channel, current)
                const original = toInbound(ev.type, ev.channel, previous)
                if (updated.bot_id || updated.app_id || original.bot_id || original.app_id) {
                  if (updated.bot_id !== original.bot_id || updated.app_id !== original.app_id) return
                } else if (
                  !current.user ||
                  current.edited?.user !== current.user ||
                  previous.user !== current.user ||
                  typeof previous.text !== 'string'
                )
                  return
                await onEvent({
                  ...updated,
                  previousMessage: { text: original.text ?? '', hasFiles: !!original.files?.length },
                })
              } else {
                await onEvent(toInbound(ev.type, ev.channel, ev))
              }
            } catch {
              // handler errors are the caller's concern
            }
          },
        ],
      ]
      for (const [event, fn] of listeners) client.on(event, fn)
      const started = client.start()
      started.catch(() => undefined) // an abandoned start may still settle after the deadline
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          started,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new SlackApiError('network')), START_TIMEOUT_MS)
          }),
        ])
      } catch (err) {
        // Only ours: disconnect() resolves through the library's own close listener.
        for (const [event, fn] of listeners) client.off(event, fn)
        if (socket === client) socket = null
        await client.disconnect().catch(() => undefined)
        throw toApiError(err)
      } finally {
        clearTimeout(deadline)
      }
      return {
        botUserId: auth.user_id ?? '',
        botId: auth.bot_id,
        appId: auth.app_id,
        botName: auth.user ?? '',
        teamName: auth.team ?? '',
        teamUrl: auth.url,
      }
    },

    async disconnect() {
      const client = socket
      socket = null
      if (client) await client.disconnect()
    },

    async setThreadThinking(channelId, threadTs, thinking) {
      await call(() =>
        web.assistant.threads.setStatus({
          channel_id: channelId,
          thread_ts: threadTs,
          status: thinking ? 'réfléchit…' : '',
        }),
      )
    },

    async postMessage(channelId, text, threadTs, buttons) {
      const res = await call(() =>
        web.chat.postMessage({
          channel: channelId,
          text, // the notification fallback when blocks are present
          thread_ts: threadTs,
          ...(buttons?.length ? { blocks: buttonBlocks(text, buttons) } : {}),
        }),
      )
      return res.ts ?? ''
    },

    async postQuestion(channelId, text, threadTs, controls) {
      const res = await call(() =>
        web.chat.postMessage({ channel: channelId, text, thread_ts: threadTs, blocks: questionBlocks(text, controls) }),
      )
      return res.ts ?? ''
    },

    async replaceButtons(channelId, ts, text, line) {
      await call(() =>
        web.chat.update({ channel: channelId, ts, text, blocks: [...textSections(text), contextLine(line)] }),
      )
    },

    async addReaction(channelId, ts, name) {
      try {
        await web.reactions.add({ channel: channelId, timestamp: ts, name })
      } catch (err) {
        if (slackCode(err) !== 'already_reacted') throw toApiError(err)
      }
    },

    async removeReaction(channelId, ts, name) {
      try {
        await web.reactions.remove({ channel: channelId, timestamp: ts, name })
      } catch (err) {
        if (slackCode(err) !== 'no_reaction') throw toApiError(err)
      }
    },

    async listMembers() {
      const members: { id: string; name: string }[] = []
      let cursor: string | undefined
      do {
        const page = await call(() => web.users.list({ limit: 200, cursor }))
        for (const user of page.members ?? []) {
          if (!user.id || user.deleted || user.is_bot || user.is_app_user || user.id === 'USLACKBOT') continue
          members.push({ id: user.id, name: user.profile?.display_name || user.real_name || user.name || user.id })
        }
        cursor = page.response_metadata?.next_cursor || undefined
      } while (cursor)
      return members.sort((a, b) => a.name.localeCompare(b.name))
    },

    async listChannels() {
      const out: { id: string; name: string }[] = []
      let cursor: string | undefined
      do {
        const res = await call(() =>
          web.users.conversations({
            types: 'public_channel,private_channel',
            exclude_archived: true,
            limit: 200,
            cursor,
          }),
        )
        for (const c of res.channels ?? []) if (c.id) out.push({ id: c.id, name: c.name ?? c.id })
        cursor = res.response_metadata?.next_cursor || undefined
      } while (cursor)
      return out
    },

    async readMessage(channelId, ts, threadTs) {
      const window = { channel: channelId, oldest: ts, latest: ts, inclusive: true, limit: 2 }
      if (!threadTs || threadTs === ts) {
        const history = await call(() => web.conversations.history(window))
        const item = history.messages?.find((m) => m.ts === ts)
        if (item) return toInbound('message', channelId, item as RawMessage)
        if (threadTs) return null
        // Slack's canonical link includes the parent timestamp for non-broadcast replies.
        const canonical = await call(async () => {
          try {
            return await web.chat.getPermalink({ channel: channelId, message_ts: ts })
          } catch (error) {
            if (slackCode(error) === 'message_not_found') return null
            throw error
          }
        })
        threadTs = canonical?.permalink ? new URL(canonical.permalink).searchParams.get('thread_ts') : null
        if (!threadTs || threadTs === ts) return null
      }
      const parent = threadTs
      const result = await call(() => web.conversations.replies({ ...window, ts: parent }))
      const item = result.messages?.find((m) => m.ts === ts && m.thread_ts === parent)
      return item ? toInbound('message', channelId, item as RawMessage) : null
    },

    async threadReplies(channelId, threadTs, limit) {
      const res = await call(() => web.conversations.replies({ channel: channelId, ts: threadTs, limit }))
      return (res.messages ?? []).slice(0, limit).map((m) => toInbound('message', channelId, m as RawMessage))
    },

    async userName(userId) {
      const cached = names.get(userId)
      if (cached) return cached
      let name = userId
      try {
        const res = await web.users.info({ user: userId })
        name = res.user?.profile?.display_name || res.user?.real_name || res.user?.name || userId
      } catch {
        // Name lookup is cosmetic: fall back to the id without caching.
        return userId
      }
      names.set(userId, name)
      return name
    },

    async uploadFile(channelId, threadTs, filename, data) {
      // A Buffer, never a string: the helper reads a string `file` as a local path.
      let deadline: ReturnType<typeof setTimeout> | undefined
      const upload = call(() =>
        uploads.filesUploadV2({ channel_id: channelId, thread_ts: threadTs, file: data, filename }),
      )
      upload.catch(() => undefined) // an abandoned upload may still settle after the deadline
      try {
        await Promise.race([
          upload,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new SlackApiError('network')), UPLOAD_DEADLINE_MS)
          }),
        ])
      } finally {
        clearTimeout(deadline)
      }
    },

    async downloadFile(file) {
      let current = isAllowedFileUrl(file.url)
      if (!current) throw new SlackApiError('network')
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        let res: Response
        try {
          res = await fetch(current, {
            headers: { Authorization: `Bearer ${credentials.botToken}` },
            redirect: 'manual',
            signal: AbortSignal.timeout(60_000),
          })
        } catch {
          throw new SlackApiError('network')
        }
        if (res.status >= 300 && res.status < 400) {
          // Re-validate every hop so the bearer token never reaches a foreign host.
          const location = res.headers.get('location')
          let next: URL | null = null
          try {
            next = location ? isAllowedFileUrl(new URL(location, current).href) : null
          } catch {
            next = null
          }
          if (!next) throw new SlackApiError('network')
          current = next
          continue
        }
        if (!res.ok) throw new SlackApiError('network')
        // An expired token often yields a 200 HTML login page instead of the file.
        if ((res.headers.get('content-type') ?? '').startsWith('text/html') && !file.mimetype.startsWith('text/html')) {
          throw new SlackApiError('invalid_auth')
        }
        try {
          return Buffer.from(await res.arrayBuffer())
        } catch {
          throw new SlackApiError('network')
        }
      }
      throw new SlackApiError('network')
    },
  }
}
