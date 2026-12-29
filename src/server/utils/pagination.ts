import type { Context } from 'hono'

/** limit and offset of a list request; the service validates the numbers. */
export function pagination(c: Context): { limit?: number; offset?: number } {
  const limit = c.req.query('limit')
  const offset = c.req.query('offset')
  return {
    ...(limit === undefined ? {} : { limit: Number(limit) }),
    ...(offset === undefined ? {} : { offset: Number(offset) }),
  }
}
