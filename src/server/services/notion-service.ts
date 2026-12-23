import type { ChildProcess } from 'node:child_process'
import {
  MAX_LINKED_TICKETS,
  type NotionGroupTicket,
  type NotionTicketGroup,
  type TicketRef,
} from '../../shared/ticket-group.js'
import {
  callMcpTool,
  initializeMcp,
  readClaudeMcpEntry,
  spawnMcpProcess,
  unwrapMcpResult,
} from '../utils/mcp-client.js'
import { stopMcpProcess } from '../utils/mcp-process.js'
import { getIntegrationConfig } from './integration-config-service.js'
import { getGlobalSettings } from './settings-service.js'

/** A to-do item extracted from a Notion page. */
export interface NotionTodo {
  title: string
  checked: boolean
}

/** Structured content extracted from a Notion page (title, goal, todos, Gherkin features). */
export interface NotionPageContent {
  title: string
  ticketId: string
  status: string
  goal: string
  todos: NotionTodo[]
  gherkinFeatures: string[]
  /** Plain text of the top-level blocks. */
  content?: string
}

// Gherkin keywords (French and English)
const GHERKIN_PATTERN =
  /^(Scénario|Étant donné|Quand|Alors|Scenario|Given|When|Then|Feature|Fonctionnalité|And|Et|But|Mais)/i

// Keywords that start a NEW scenario and must flush the current block.
// NOTE: `Feature`/`Fonctionnalité` are top-level containers, not a new scenario,
// so they stay attached to the first scenario rather than triggering a split.
const SCENARIO_START_PATTERN = /^(Scénario|Scenario)/i

function formatAsUuid(raw32Hex: string): string {
  return `${raw32Hex.slice(0, 8)}-${raw32Hex.slice(8, 12)}-${raw32Hex.slice(12, 16)}-${raw32Hex.slice(16, 20)}-${raw32Hex.slice(20)}`
}

/**
 * Parse a Notion URL and extract the page_id in UUID format (with dashes).
 * Handles:
 *   https://www.notion.so/workspace/Title-<32hexChars>
 *   https://www.notion.so/workspace/<32hexChars>
 *   https://www.notion.so/<32hexChars>
 *   https://www.notion.so/workspace/<parentId>?p=<32hexChars>&pm=s   (side-peek)
 *   https://www.notion.so/workspace/<dbId>?v=<viewId>&p=<32hexChars>  (database peek)
 *
 * When the URL embeds `?p=<32hex>` the path component is the parent / database
 * ID and the actual page being viewed is in the query parameter — that takes
 * precedence over the path.
 */
export function parseNotionUrl(url: string): string {
  // Side-peek / database pages embed the real page ID in `?p=<32hex>`.
  const pParamMatch = url.match(/[?&]p=([0-9a-f]{32})(?:[&#]|$)/i)
  if (pParamMatch) {
    return formatAsUuid(pParamMatch[1])
  }

  // Strip query string and fragment
  const cleanUrl = url.split('?')[0].split('#')[0]

  // The page ID is always the last 32 hex characters (no dashes) at the end of the path
  const match = cleanUrl.match(/([0-9a-f]{32})$/i)
  if (!match) {
    // Try to find a UUID with dashes
    const uuidMatch = cleanUrl.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
    if (uuidMatch) {
      return uuidMatch[1]
    }
    throw new Error(`Could not extract page ID from Notion URL: ${url}`)
  }

  return formatAsUuid(match[1])
}

/**
 * Read the Notion token from the user's Claude Code config as a fallback.
 * Picks the first enabled `mcpServers` entry named `notion` (disabled entries
 * are skipped). Returns an empty string when none is found.
 */
function readNotionMcpEntryFromClaudeConfig(preferredKey?: string) {
  const normalizedPreferred = preferredKey?.trim()
  const match = normalizedPreferred
    ? readClaudeMcpEntry((k) => k === normalizedPreferred)
    : readClaudeMcpEntry((k) => k === 'notion')
  if (!match) {
    if (normalizedPreferred) {
      throw new Error(
        `Notion MCP key '${normalizedPreferred}' not found or disabled in ~/.claude.json (mcpServers section)`,
      )
    }
    return null
  }
  return match
}

export function buildNotionMcpConfig(
  preferredKey?: string,
  inheritProcessEnv = true,
): {
  command: string
  args: string[]
  env: Record<string, string>
} {
  const direct = getIntegrationConfig('notion')
  const configEntry = direct ? { entry: direct } : readNotionMcpEntryFromClaudeConfig(preferredKey)
  const configEnv = configEntry?.entry.env ?? {}
  const notionToken =
    process.env.NOTION_API_TOKEN ??
    process.env.NOTION_TOKEN ??
    configEnv.NOTION_TOKEN ??
    configEnv.NOTION_API_TOKEN ??
    ''

  const command = process.env.NOTION_MCP_COMMAND ?? configEntry?.entry.command ?? 'npx'
  const args = process.env.NOTION_MCP_ARGS
    ? process.env.NOTION_MCP_ARGS.split(' ')
    : (configEntry?.entry.args ?? ['-y', '@notionhq/notion-mcp-server'])

  const env: Record<string, string> = {
    ...(inheritProcessEnv ? (process.env as Record<string, string>) : {}),
    ...(process.env.OPENAPI_MCP_HEADERS ? { OPENAPI_MCP_HEADERS: process.env.OPENAPI_MCP_HEADERS } : {}),
    ...configEnv,
  }
  if (notionToken) {
    env.NOTION_TOKEN = notionToken
    env.NOTION_API_TOKEN = notionToken
  }
  // Explicit headers remain authoritative for compatibility with custom MCPs.
  if (!env.OPENAPI_MCP_HEADERS && notionToken) {
    env.OPENAPI_MCP_HEADERS = JSON.stringify({
      Authorization: `Bearer ${notionToken}`,
      'Notion-Version': '2022-06-28',
    })
  }

  return { command, args, env }
}

function spawnNotionMcp(preferredKey?: string): ChildProcess {
  const { command, args, env } = buildNotionMcpConfig(preferredKey)
  return spawnMcpProcess(command, args, env)
}

function extractTextFromRichText(richText: unknown[]): string {
  if (!Array.isArray(richText)) return ''
  return richText
    .map((rt: unknown) => {
      if (rt && typeof rt === 'object' && 'plain_text' in rt) {
        return (rt as { plain_text: string }).plain_text
      }
      return ''
    })
    .join('')
}

interface NotionBlock {
  type: string
  id?: string
  [key: string]: unknown
}

/** Parse Notion block children into structured goal, todos, and Gherkin features. */
export function parseBlocks(blocks: NotionBlock[]): {
  goal: string
  todos: NotionTodo[]
  gherkinFeatures: string[]
} {
  const todos: NotionTodo[] = []
  const gherkinFeatures: string[] = []
  let goal = ''
  let insideObjectif = false
  let currentGherkinBlock: string[] = []

  for (const block of blocks) {
    const blockType = block.type

    if (blockType === 'heading_1' || blockType === 'heading_2' || blockType === 'heading_3') {
      // Flush current gherkin block
      if (currentGherkinBlock.length > 0) {
        gherkinFeatures.push(currentGherkinBlock.join('\n'))
        currentGherkinBlock = []
      }

      const headingData = block[blockType] as { rich_text?: unknown[] } | undefined
      const headingText = extractTextFromRichText(headingData?.rich_text ?? [])
        .toLowerCase()
        .trim()
      insideObjectif = headingText === 'objectif' || headingText === 'goal'
      continue
    }

    if (blockType === 'to_do') {
      insideObjectif = false
      const todoData = block.to_do as { rich_text?: unknown[]; checked?: boolean } | undefined
      const title = extractTextFromRichText(todoData?.rich_text ?? [])
      const checked = todoData?.checked ?? false
      todos.push({ title, checked })
      continue
    }

    if (blockType === 'paragraph' || blockType === 'bulleted_list_item' || blockType === 'numbered_list_item') {
      const data = block[blockType] as { rich_text?: unknown[] } | undefined
      const text = extractTextFromRichText(data?.rich_text ?? [])

      if (insideObjectif && blockType === 'paragraph') {
        goal = goal ? `${goal}\n${text}` : text
        continue
      }

      // Check if this is a Gherkin line
      const trimmed = text.trim()
      if (GHERKIN_PATTERN.test(trimmed)) {
        // A new "Scenario:" line starts a fresh block — flush any in-progress
        // scenario first so multiple consecutive scenarios aren't merged.
        // Only flush when the current block already contains a Scenario line
        // (a leading "Feature:" alone should stay attached to the first scenario).
        if (
          SCENARIO_START_PATTERN.test(trimmed) &&
          currentGherkinBlock.some((line) => SCENARIO_START_PATTERN.test(line.trim()))
        ) {
          gherkinFeatures.push(currentGherkinBlock.join('\n'))
          currentGherkinBlock = []
        }
        currentGherkinBlock.push(text)
      } else if (currentGherkinBlock.length > 0) {
        // Part of an ongoing gherkin block (continuation lines)
        currentGherkinBlock.push(text)
      }
      continue
    }

    if (blockType === 'code') {
      const codeData = block.code as { rich_text?: unknown[]; language?: string } | undefined
      const codeText = extractTextFromRichText(codeData?.rich_text ?? [])

      // Check if the code block contains Gherkin
      if (GHERKIN_PATTERN.test(codeText.trim())) {
        if (currentGherkinBlock.length > 0) {
          gherkinFeatures.push(currentGherkinBlock.join('\n'))
          currentGherkinBlock = []
        }
        // Split the code block on each "Scenario:"/"Scénario:" boundary so that
        // multiple scenarios in a single Notion code block become separate
        // acceptance criteria. A leading "Feature:" (if present) stays attached
        // to the first scenario.
        const sections: string[] = []
        let current: string[] = []
        for (const line of codeText.split('\n')) {
          if (SCENARIO_START_PATTERN.test(line.trim()) && current.some((l) => SCENARIO_START_PATTERN.test(l.trim()))) {
            sections.push(current.join('\n').trimEnd())
            current = []
          }
          current.push(line)
        }
        if (current.length > 0) {
          sections.push(current.join('\n').trimEnd())
        }
        for (const section of sections) {
          if (section.trim()) gherkinFeatures.push(section)
        }
      }
      insideObjectif = false
      continue
    }

    // Any other block type resets objectif context
    if (blockType !== 'paragraph') {
      insideObjectif = false
    }
  }

  // Flush remaining gherkin block
  if (currentGherkinBlock.length > 0) {
    gherkinFeatures.push(currentGherkinBlock.join('\n'))
  }

  return { goal, todos, gherkinFeatures }
}

/** Title, unique id and status of a page, whatever the properties are called. */
function readPageProperties(page: unknown): { title: string; ticketId: string; status: string; statusId: string } {
  let title = ''
  let ticketId = ''
  let status = ''
  let statusId = ''
  const properties = (page as { properties?: Record<string, unknown> } | null)?.properties
  for (const prop of Object.values(properties ?? {})) {
    const propObj = prop as Record<string, unknown>
    if (propObj.type === 'title' && Array.isArray(propObj.title)) {
      title = extractTextFromRichText(propObj.title as unknown[])
    }
    if (propObj.type === 'unique_id' && propObj.unique_id) {
      const uid = propObj.unique_id as Record<string, unknown>
      const prefix = (uid.prefix as string) ?? ''
      const number = uid.number as number | undefined
      if (number !== undefined) {
        ticketId = prefix ? `${prefix}-${number}` : String(number)
      }
    }
    if (propObj.type === 'status' && propObj.status) {
      const s = propObj.status as Record<string, unknown>
      status = (s.name as string) ?? ''
      statusId = (s.id as string) ?? ''
    }
  }
  return { title, ticketId, status, statusId }
}

/** Top-level blocks as plain text; nested content and tables are left out. */
export function blocksToText(blocks: NotionBlock[]): string {
  const prefixes: Record<string, string> = {
    heading_1: '# ',
    heading_2: '## ',
    heading_3: '### ',
    bulleted_list_item: '- ',
    numbered_list_item: '- ',
    to_do: '- ',
  }
  return blocks
    .map((block) => {
      const text = extractTextFromRichText(
        (block[block.type] as { rich_text?: unknown[] } | undefined)?.rich_text ?? [],
      )
      return text.trim() ? `${prefixes[block.type] ?? ''}${text}` : ''
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * Extract content from a Notion page via MCP.
 */
export async function extractNotionPage(notionUrl: string): Promise<NotionPageContent> {
  const pageId = parseNotionUrl(notionUrl)
  const global = getGlobalSettings()

  const mcpProcess = spawnNotionMcp(global.notionMcpKey)

  // Give the process a moment to start
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => resolve(), 1000)
    mcpProcess.on('error', () => {
      clearTimeout(timeout)
      reject(new Error('Failed to start MCP Notion server; check the configured executable'))
    })
  })

  try {
    // Initialize the MCP server
    await initializeMcp(mcpProcess)

    // Retrieve the page metadata (title)
    const pageRaw = await callMcpTool(mcpProcess, 'API-retrieve-a-page', { page_id: pageId })
    const pageResult = unwrapMcpResult(pageRaw)

    const { title, ticketId, status } = readPageProperties(pageResult)

    // Retrieve the page blocks (content)
    const blocksRaw = await callMcpTool(mcpProcess, 'API-get-block-children', {
      block_id: pageId,
    })
    const blocksResult = unwrapMcpResult(blocksRaw)

    let blocks: NotionBlock[] = []
    if (blocksResult && typeof blocksResult === 'object') {
      const result = blocksResult as Record<string, unknown>
      if (Array.isArray(result.results)) {
        blocks = result.results as NotionBlock[]
      }
    }

    const { goal, todos, gherkinFeatures } = parseBlocks(blocks)

    return { title, ticketId, status, goal, todos, gherkinFeatures, content: blocksToText(blocks) }
  } finally {
    stopMcpProcess(mcpProcess)
  }
}

type NotionCall = (tool: string, args: object) => Promise<unknown>

interface NotionPage {
  object?: string
  url?: string
  in_trash?: boolean
  archived?: boolean
  parent?: { data_source_id?: string; database_id?: string }
  properties?: Record<string, { id?: string; type?: string; relation?: Array<{ id: string }>; has_more?: boolean }>
}

/** A page, or null when it does not exist or is not shared. Any other refusal throws, so nothing goes missing silently. */
async function readNotionPage(call: NotionCall, pageId: string): Promise<NotionPage | null> {
  const page = (await call('API-retrieve-a-page', { page_id: pageId })) as (NotionPage & { code?: string }) | null
  if (page?.object === 'page') return page
  if (page?.code === 'object_not_found' || page?.code === 'restricted_resource') return null
  throw new Error(`Notion could not return a page (${page?.code ?? 'invalid response'}); try again`)
}

/** Every page id of a relation; a page response only carries the first ones. */
async function readRelationIds(
  call: NotionCall,
  pageId: string,
  property: NonNullable<NotionPage['properties']>[string],
) {
  if (!property.has_more) return (property.relation ?? []).map((entry) => entry.id)
  const ids: string[] = []
  let cursor: string | undefined
  do {
    const page = (await call('API-retrieve-a-page-property', {
      page_id: pageId,
      property_id: property.id,
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    })) as { results?: Array<{ relation?: { id?: string } }>; has_more?: boolean; next_cursor?: string | null } | null
    if (!Array.isArray(page?.results)) throw new Error('Notion returned an invalid relation page')
    for (const entry of page.results) if (entry.relation?.id) ids.push(entry.relation.id)
    cursor = page.has_more ? (page.next_cursor ?? undefined) : undefined
  } while (cursor && ids.length <= MAX_LINKED_TICKETS)
  return ids
}

interface TicketSchema {
  /** Status ids of the "Complete" group. */
  complete: Set<string>
  /** Relations pointing to the tickets' own database; null when the schema is unknown. */
  ticketRelations: string[] | null
}

/** Best effort: without the schema, no ticket is considered done and every relation may link tickets. */
async function readTicketSchema(call: NotionCall, parent: NotionPage['parent']): Promise<TicketSchema> {
  try {
    const schema = (await (parent?.data_source_id
      ? call('API-retrieve-a-data-source', { data_source_id: parent.data_source_id })
      : call('API-retrieve-a-database', { database_id: parent?.database_id }))) as {
      properties?: Record<
        string,
        {
          status?: { groups?: Array<{ name: string; option_ids: string[] }> }
          relation?: {
            data_source_id?: string
            database_id?: string
            dual_property?: { synced_property_name?: string }
          }
        }
      >
    } | null
    const properties = schema?.properties
    if (!properties) return { complete: new Set(), ticketRelations: null }
    return {
      complete: new Set(
        Object.values(properties).flatMap(
          (property) => property.status?.groups?.find((group) => group.name === 'Complete')?.option_ids ?? [],
        ),
      ),
      ticketRelations: Object.entries(properties)
        .filter(([, { relation }]) => {
          if (parent?.data_source_id) return relation?.data_source_id === parent.data_source_id
          // A database can hold several sources; a relation within one has its twin in this very schema.
          const twin = relation?.dual_property?.synced_property_name
          return relation?.database_id && relation.database_id === parent?.database_id && (!twin || twin in properties)
        })
        .map(([name]) => name),
    }
  } catch {
    return { complete: new Set(), ticketRelations: null }
  }
}

/** Read a ticket group, its relation properties, and the tickets linked through the selected ones. */
export async function readTicketGroup(
  call: NotionCall,
  groupUrl: string,
  selected: string[],
  blockedBy: string[] = [],
): Promise<NotionTicketGroup> {
  const pageId = parseNotionUrl(groupUrl)
  const group = await readNotionPage(call, pageId)
  if (!group) throw new Error('Notion page not found or not shared with the integration')
  const relations = Object.entries(group.properties ?? {}).filter(([, property]) => property.type === 'relation')

  // Saved names are trimmed; a Notion name can carry outer spaces.
  const names = new Set(selected.map((name) => name.trim()))
  const applied = relations.filter(([name]) => names.has(name.trim()))

  const ids = new Set<string>()
  for (const [, property] of applied) {
    for (const id of await readRelationIds(call, pageId, property)) ids.add(id)
  }
  if (ids.size > MAX_LINKED_TICKETS) throw new Error(`This group has more than ${MAX_LINKED_TICKETS} tickets`)

  const blockerNames = new Set(blockedBy.map((name) => name.trim()))
  const ticketRelations = new Set<string>()
  const schemas = new Map<string, Promise<TicketSchema>>()
  type Ticket = Omit<NotionGroupTicket, 'blockedBy'> & { blockerIds: string[] }
  const read = new Map<string, Ticket | 'unreadable' | null>()
  const readTicket = async (id: string): Promise<Ticket | 'unreadable' | null> => {
    const page = await readNotionPage(call, id)
    if (!page?.url) return 'unreadable'
    if (page.in_trash || page.archived) return null
    const { title, status, statusId } = readPageProperties(page)
    const schemaKey = page.parent?.data_source_id ?? page.parent?.database_id ?? ''
    if (!schemas.has(schemaKey)) schemas.set(schemaKey, readTicketSchema(call, page.parent))
    const schema = await schemas.get(schemaKey)!
    const links = Object.entries(page.properties ?? {}).filter(
      ([name, property]) => property.type === 'relation' && (schema.ticketRelations?.includes(name) ?? true),
    )
    for (const name of schema.ticketRelations ?? links.map(([name]) => name)) ticketRelations.add(name)
    const blockerIds: string[] = []
    for (const [name, property] of links)
      if (blockerNames.has(name.trim())) blockerIds.push(...(await readRelationIds(call, id, property)))
    const done = Boolean(statusId) && schema.complete.has(statusId)
    return { url: page.url, title: title || page.url, status, done, blockerIds: [...new Set(blockerIds)] }
  }

  const readAll = async (queue: string[]) => {
    // Notion allows about three requests per second.
    while (queue.length > 0) {
      const batch = queue.splice(0, 3).map(async (id) => void read.set(id, await readTicket(id)))
      const pause = queue.length > 0 ? new Promise((resolve) => setTimeout(resolve, 1000)) : undefined
      await Promise.all(batch)
      await pause
    }
  }
  await readAll([...ids])
  const results = [...ids].map((id) => read.get(id) ?? null)
  const tickets = results.filter((result): result is Ticket => result !== null && result !== 'unreadable')
  // Blockers outside the group: their title, and whether they are finished.
  const outside = new Set(tickets.flatMap((ticket) => ticket.blockerIds).filter((id) => !read.has(id)))
  if (ids.size + outside.size > MAX_LINKED_TICKETS)
    throw new Error(`This group and its blocking tickets exceed ${MAX_LINKED_TICKETS} tickets`)
  await readAll([...outside])
  const toBlockers = (blockerIds: string[]): TicketRef[] =>
    blockerIds.flatMap((id) => {
      const blocker = read.get(id)
      if (!blocker) return []
      // Not shared with the integration: still a blocker, or the ticket would silently start too early.
      const pageUrl = `https://www.notion.so/${id.replace(/-/g, '')}`
      if (blocker === 'unreadable') return [{ url: pageUrl, title: pageUrl }]
      return blocker.done ? [] : [{ url: blocker.url, title: blocker.title }]
    })

  return {
    title: readPageProperties(group).title,
    relations: relations.map(([name, property]) => ({
      name,
      count: property.relation?.length ?? 0,
      more: property.has_more === true,
    })),
    selected: applied.map(([name]) => name),
    tickets: tickets.map(({ blockerIds, ...ticket }) => ({ ...ticket, blockedBy: toBlockers(blockerIds) })),
    ticketRelations: [...ticketRelations],
    blockedBySelected: [...ticketRelations].filter((name) => blockerNames.has(name.trim())),
    unreadable: results.filter((result) => result === 'unreadable').length,
  }
}

export async function extractNotionTicketGroup(
  groupUrl: string,
  selected: string[],
  blockedBy: string[],
): Promise<NotionTicketGroup> {
  const mcpProcess = spawnNotionMcp(getGlobalSettings().notionMcpKey)
  try {
    await initializeMcp(mcpProcess)
    return await readTicketGroup(
      async (tool, args) => unwrapMcpResult(await callMcpTool(mcpProcess, tool, args)),
      groupUrl,
      selected,
      blockedBy,
    )
  } finally {
    stopMcpProcess(mcpProcess)
  }
}

export interface NotionUser {
  id: string
  name: string
  email: string
  avatarUrl: string | null
}

export interface IntegrationTestResult {
  ok: boolean
  durationMs: number
  detail: string
}

/** Lightweight MCP/auth smoke test; does not read a user page or mutate Notion. */
export async function testNotionConnection(): Promise<IntegrationTestResult> {
  const startedAt = Date.now()
  const global = getGlobalSettings()
  const mcpProcess = spawnNotionMcp(global.notionMcpKey)
  try {
    await initializeMcp(mcpProcess)
    await callMcpTool(mcpProcess, 'API-get-users', { page_size: 1 })
    return {
      ok: true,
      durationMs: Date.now() - startedAt,
      detail: 'MCP connection and Notion authentication succeeded',
    }
  } finally {
    stopMcpProcess(mcpProcess)
  }
}

export async function listNotionUsers(): Promise<NotionUser[]> {
  const global = getGlobalSettings()
  const mcpProcess = spawnNotionMcp(global.notionMcpKey)

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => resolve(), 1000)
      mcpProcess.on('error', () => {
        clearTimeout(timeout)
        reject(new Error('Failed to start MCP Notion server; check the configured executable'))
      })
      mcpProcess.stdout?.once('data', () => {
        clearTimeout(timeout)
        resolve()
      })
    })

    await initializeMcp(mcpProcess)

    const collected: NotionUser[] = []
    let startCursor: string | undefined
    for (let i = 0; i < 50; i++) {
      const args: Record<string, unknown> = { page_size: 100 }
      if (startCursor) args.start_cursor = startCursor
      const raw = await callMcpTool(mcpProcess, 'API-get-users', args)
      const result = unwrapMcpResult(raw)
      if (!result || typeof result !== 'object') break
      const page = result as Record<string, unknown>
      const results = Array.isArray(page.results) ? (page.results as Array<Record<string, unknown>>) : []
      for (const entry of results) {
        if (entry.type !== 'person') continue
        const id = typeof entry.id === 'string' ? entry.id : ''
        const name = typeof entry.name === 'string' ? entry.name.trim() : ''
        const person = entry.person as Record<string, unknown> | undefined
        const email = person && typeof person.email === 'string' ? person.email : ''
        if (!id || !email) continue
        const avatarUrl = typeof entry.avatar_url === 'string' && entry.avatar_url.length > 0 ? entry.avatar_url : null
        collected.push({ id, name: name || email, email, avatarUrl })
      }
      if (!page.has_more) break
      startCursor = typeof page.next_cursor === 'string' ? page.next_cursor : undefined
      if (!startCursor) break
    }
    collected.sort((a, b) => a.name.localeCompare(b.name, 'fr'))
    return collected
  } finally {
    stopMcpProcess(mcpProcess)
  }
}

export async function assignNotionPageToSelf(
  notionUrl: string,
  propertyName: string,
): Promise<{ assigned: boolean; reason: string }> {
  if (!propertyName) return { assigned: false, reason: 'no property name configured' }

  const global = getGlobalSettings()
  const userId = global.notionUserId.trim()
  if (!userId) return { assigned: false, reason: 'no Notion user UUID configured in settings' }

  let pageId: string
  try {
    pageId = parseNotionUrl(notionUrl)
  } catch (err) {
    return { assigned: false, reason: err instanceof Error ? err.message : String(err) }
  }

  let mcpProcess: ChildProcess
  try {
    mcpProcess = spawnNotionMcp(global.notionMcpKey)
  } catch (err) {
    return { assigned: false, reason: err instanceof Error ? err.message : String(err) }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => resolve(), 1000)
      mcpProcess.on('error', () => {
        clearTimeout(timeout)
        reject(new Error('Failed to start MCP Notion server; check the configured executable'))
      })
      mcpProcess.stdout?.once('data', () => {
        clearTimeout(timeout)
        resolve()
      })
    })

    await initializeMcp(mcpProcess)

    const pageRaw = await callMcpTool(mcpProcess, 'API-retrieve-a-page', { page_id: pageId })
    const pageResult = unwrapMcpResult(pageRaw)
    if (pageResult && typeof pageResult === 'object') {
      const props = (pageResult as Record<string, unknown>).properties as Record<string, unknown> | undefined
      const prop = props?.[propertyName] as Record<string, unknown> | undefined
      if (prop && Array.isArray(prop.people) && prop.people.length > 0) {
        return { assigned: false, reason: 'property already has an assignee' }
      }
    }

    await callMcpTool(mcpProcess, 'API-patch-page', {
      page_id: pageId,
      properties: {
        [propertyName]: { people: [{ id: userId }] },
      },
    })
    return { assigned: true, reason: `assigned ${userId} to "${propertyName}"` }
  } catch (err) {
    return { assigned: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    stopMcpProcess(mcpProcess)
  }
}

/** Update a status property on a Notion page. Best-effort, does not throw. */
export async function updateNotionStatus(notionUrl: string, propertyName: string, statusValue: string): Promise<void> {
  const pageId = parseNotionUrl(notionUrl)
  const global = getGlobalSettings()
  const mcpProcess = spawnNotionMcp(global.notionMcpKey)

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => resolve(), 1000)
      mcpProcess.on('error', () => {
        clearTimeout(timeout)
        reject(new Error('Failed to start MCP Notion server; check the configured executable'))
      })
      mcpProcess.stdout?.once('data', () => {
        clearTimeout(timeout)
        resolve()
      })
    })

    await initializeMcp(mcpProcess)

    await callMcpTool(mcpProcess, 'API-patch-page', {
      page_id: pageId,
      properties: {
        [propertyName]: {
          status: { name: statusValue },
        },
      },
    })
  } catch (err) {
    console.error('[notion] Failed to update status:', err instanceof Error ? err.message : err)
  } finally {
    stopMcpProcess(mcpProcess)
  }
}
