import { z } from 'zod'
import { sensitiveValue, type Principal } from './auth.ts'
import { page, pagination } from './data.ts'
import type { Row } from './db.ts'
import { QueryError, rowsSchema } from './query.ts'

export { period, calendar } from './query.ts'

export const paging = {
  limit: z.int().min(1).max(100).optional().describe('Rows per page, default 50.'),
  cursor: rowsSchema.shape.cursor,
}

export function detailOptions(description: string) {
  return {
    includeRows: z.boolean().optional().describe('Set false for totals only. Omit limit and cursor.'),
    topOutliers: z.int().min(1).max(10).optional().describe(description),
  }
}

export function validDetails(v: { includeRows?: boolean; topOutliers?: number; cursor?: string; limit?: number }) {
  if (v.topOutliers && v.includeRows) return false
  return v.includeRows !== false && !v.topOutliers || !v.limit && !v.cursor
}

// Reports build their own fixed objects. No raw JSON columns pass through this path.
export function mask(value: unknown): unknown {
  if (typeof value === 'string') return sensitiveValue.test(value) ? '[redacted]' : value
  if (Array.isArray(value)) return value.map(mask)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v)]))
  return value
}

export function reportPage(tool: string, input: { cursor?: string; limit?: number }, client: Principal) {
  if (!client.scopes.includes('history')) throw new QueryError('History access required.')
  const request = { ...input, tool }
  const { next, after } = pagination(request, client)
  const offset = after ?? 0
  const limit = input.limit ?? 50
  if (!Number.isSafeInteger(offset) || offset < 0) throw new QueryError('Invalid cursor.')
  return {
    offset: offset as number, limit,
    finish(raw: Row[], total?: number) {
      const rows = page(raw, limit, row => mask(row) as Row)
      const more = total === undefined ? raw.length > rows.length : offset + rows.length < total
      return { rows, nextCursor: more && rows.length ? next(offset + rows.length) : null }
    },
  }
}
