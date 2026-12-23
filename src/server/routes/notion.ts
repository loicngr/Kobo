import { Hono } from 'hono'
import {
  extractNotionPage,
  extractNotionTicketGroup,
  listNotionUsers,
  testNotionConnection,
} from '../services/notion-service.js'
import { getGlobalSettings } from '../services/settings-service.js'

/** Hono sub-router for Notion page extraction. */
const app = new Hono()

app.post('/test', async (c) => {
  try {
    if (!getGlobalSettings().notionEnabled) return c.json({ error: 'Notion integration is disabled in Settings' }, 403)
    return c.json(await testNotionConnection())
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }
})

// GET /api/notion/users — list workspace users (humans only, for the settings dropdown)
app.get('/users', async (c) => {
  try {
    if (!getGlobalSettings().notionEnabled) {
      return c.json({ error: 'Notion integration is disabled in Settings' }, 403)
    }
    const users = await listNotionUsers()
    return c.json({ users })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return c.json({ error: message }, 500)
  }
})

// POST /api/notion/extract — extract a Notion page
app.post('/extract', async (c) => {
  try {
    if (!getGlobalSettings().notionEnabled) {
      return c.json({ error: 'Notion integration is disabled in Settings' }, 403)
    }
    const body = await c.req.json<{ url: string }>().catch(() => ({}) as { url: string })

    if (!body.url) {
      return c.json({ error: 'Missing required field: url' }, 400)
    }

    const content = await extractNotionPage(body.url)

    return c.json({
      title: content.title,
      goal: content.goal,
      todos: content.todos,
      gherkinFeatures: content.gherkinFeatures,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return c.json({ error: message }, 500)
  }
})

// POST /api/notion/ticket-group - list the relations of a ticket group page and the tickets of the selected ones
app.post('/ticket-group', async (c) => {
  try {
    const { notionEnabled, notionGroupTicketProperties, notionBlockedByProperties } = getGlobalSettings()
    if (!notionEnabled) return c.json({ error: 'Notion integration is disabled in Settings' }, 403)
    const body = await c.req.json<{ url?: unknown; properties?: unknown; blockedBy?: unknown }>().catch(() => null)
    if (typeof body?.url !== 'string' || !body.url) return c.json({ error: 'Missing required field: url' }, 400)
    const isNames = (value: unknown) =>
      value === undefined || (Array.isArray(value) && value.every((name) => typeof name === 'string'))
    if (!isNames(body.properties)) return c.json({ error: 'properties must be an array of strings' }, 400)
    if (!isNames(body.blockedBy)) return c.json({ error: 'blockedBy must be an array of strings' }, 400)
    return c.json(
      await extractNotionTicketGroup(
        body.url,
        (body.properties as string[]) ?? notionGroupTicketProperties,
        (body.blockedBy as string[]) ?? notionBlockedByProperties,
      ),
    )
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500)
  }
})

export default app
