import { Hono } from 'hono'
import {
  createUserNote,
  deleteUserNote,
  listUserNotes,
  markUserNotesRead,
  readNote,
  UserNoteError,
  updateUserNote,
} from '../services/user-note-service.js'
import { pagination } from '../utils/pagination.js'

const router = new Hono()
router.onError((error, c) => {
  if (error instanceof UserNoteError) return c.json({ error: error.message }, error.status)
  if (error instanceof SyntaxError) return c.json({ error: 'Invalid JSON' }, 400)
  console.error('[user-notes] Request failed', error)
  return c.json({ error: 'Note request failed' }, 500)
})
router.get('/', (c) => c.json(listUserNotes({ unread: c.req.query('unread') === '1', ...pagination(c) })))
router.post('/', async (c) => c.json(createUserNote(await c.req.json())))
router.post('/read-all', async (c) =>
  c.json(markUserNotesRead(((await c.req.json()) as { through?: unknown } | null)?.through)),
)
router.get('/:id', (c) => c.json(readNote(c.req.param('id'))))
router.patch('/:id', async (c) => c.json(updateUserNote(c.req.param('id'), await c.req.json())))
router.delete('/:id', (c) => {
  deleteUserNote(c.req.param('id'))
  return c.json({ ok: true })
})
export default router
