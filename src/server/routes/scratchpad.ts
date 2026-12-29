import fs from 'node:fs/promises'
import { type Context, Hono } from 'hono'
import type { ScratchpadFile } from '../../shared/scratchpad.js'
import {
  deleteScratchpadFile,
  getScratchpadFile,
  listScratchpadFiles,
  resolveScratchpadShare,
  revokeScratchpadShare,
  ScratchpadError,
  scratchpadContentType,
  scratchpadFilePath,
} from '../services/scratchpad-service.js'
import { createShareLink } from '../services/scratchpad-share-link.js'
import { pagination } from '../utils/pagination.js'

const router = new Hono()
router.onError((error, c) => {
  if (error instanceof ScratchpadError) return c.json({ error: error.message }, error.status)
  if (error instanceof SyntaxError) return c.json({ error: 'Invalid JSON' }, 400)
  console.error('[scratchpad] Request failed', error)
  return c.json({ error: 'Scratchpad request failed' }, 500)
})

/** Files come from agents: nothing may run on Kōbō's origin, so HTML and SVG are sent as plain text. */
async function sendFile(c: Context, find: () => ScratchpadFile | null): Promise<Response> {
  let file = find()
  let data: Buffer<ArrayBuffer> | undefined
  while (file && !data) {
    const version: string = file.updatedAt
    try {
      data = await fs.readFile(scratchpadFilePath(file))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // Replaced meanwhile: serve the new version, with its own name and type.
      file = find()
      if (file?.updatedAt === version) file = null
    }
  }
  if (!file || !data) return c.json({ error: 'File not found' }, 404)
  const type = scratchpadContentType(file)
  const attachment = c.req.query('download') === '1' || type === 'application/octet-stream'
  const name = encodeURIComponent(file.name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)
  c.header('Content-Type', type)
  c.header('Content-Security-Policy', "sandbox; default-src 'none'")
  c.header('X-Content-Type-Options', 'nosniff')
  c.header(
    'Content-Disposition',
    `${attachment ? 'attachment' : 'inline'}; filename="download"; filename*=UTF-8''${name}`,
  )
  return c.body(data)
}

router.get('/', (c) => c.json(listScratchpadFiles(pagination(c))))
router.get('/:id/content', (c) => sendFile(c, () => getScratchpadFile(c.req.param('id'))))
router.delete('/:id', (c) => {
  deleteScratchpadFile(c.req.param('id'))
  return c.json({ ok: true })
})
router.post('/:id/share', async (c) => {
  const body = (await c.req.json()) as { days?: unknown } | null
  return c.json(createShareLink(c.req.param('id'), body?.days))
})
router.delete('/:id/share', (c) => c.json(revokeScratchpadShare(c.req.param('id'))))

/** Public: the token is the only credential. Mounted on /api/share, exempted in networkAuthMiddleware. */
export const shareRouter = new Hono()
shareRouter.get('/:token', (c) => sendFile(c, () => resolveScratchpadShare(c.req.param('token'))))
shareRouter.onError((error, c) => {
  console.error('[scratchpad] Shared file failed', error instanceof Error ? error.name : 'unknown')
  return c.json({ error: 'File not found' }, 404)
})

export default router
