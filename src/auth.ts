import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'

export const clientId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)
const scopes = z.array(z.enum(['history', 'live', 'location', 'identifiers', 'operations', 'summary', 'reports',
  'tags:read', 'tags:write', 'cost:write', 'geofence:write'])).min(1).max(9).refine(values => {
  if (values.includes('summary') || values.includes('reports')) return values.length === 1
  if (new Set(values).size !== values.length) return false
  if (values.includes('tags:write') && !values.includes('tags:read')) return false
  if (values.includes('geofence:write') && !values.includes('location')) return false
  return values.includes('history') || (values.includes('live') && !values.some(v => v.includes(':')))
})
const recordSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  scopes,
  expiresAt: z.int().positive(),
  reportCarId: z.int().min(1).max(32767).optional(),
}).refine(record => record.scopes.includes('reports') === (record.reportCarId !== undefined))
export type Principal = z.infer<typeof recordSchema> & { id: string }

export function checkDirectory(path: string) {
  const info = lstatSync(path)
  if (!isAbsolute(path) || !info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error('Expected private directory')
  }
}

export function readPrivate(path: string, max = 256 * 1024) {
  if (!isAbsolute(path)) throw new Error('Expected absolute path')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > max || info.nlink !== 1) {
      throw new Error('Expected private file')
    }
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export function createKey(id: string, grants: string[], days: number, reportCarId?: number) {
  const token = `tmcp_${clientId.parse(id)}.${randomBytes(32).toString('base64url')}`
  const record = recordSchema.parse({
    digest: createHash('sha256').update(token).digest('hex'),
    scopes: grants,
    expiresAt: Date.now() + z.int().min(1).max(365).parse(days) * 86_400_000,
    reportCarId,
  })
  return { token, record }
}

export function readRecord(file: string) {
  return recordSchema.parse(JSON.parse(readPrivate(file, 2048)))
}

export function authenticate(directory: string, token: string): Principal | undefined {
  const id = /^tmcp_([a-z0-9][a-z0-9_-]{0,39})\.[\w-]{43}$/.exec(token)?.[1]
  if (!id) return
  try {
    checkDirectory(directory)
    const record = readRecord(join(directory, id + '.json'))
    const actual = createHash('sha256').update(token).digest()
    if (timingSafeEqual(actual, Buffer.from(record.digest, 'hex')) && record.expiresAt > Date.now()) {
      return { id, ...record }
    }
  } catch {
    // Unknown, revoked and malformed records have the same failure response.
  }
}

// Shared with PostgreSQL's case-insensitive regular expression check on text fields.
export const sensitiveValue = /(?:[\w-]{40,}|(?:^|[^\w])(?:basic|bearer)\s+\S|tmcp_[\w-]+\.|(?:token|pass\w*|pwd|pin|otp|secret|key|client[_-]?assertion|refresh|auth\w*|cookie|session\w*|credential\w*|jwt|sig(?:nature)?)\s*["']?\s*[:=]|-----BEGIN |:\/\/[^\s/]+@|:\/\/[^\s?#]*[?#]|[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/i
