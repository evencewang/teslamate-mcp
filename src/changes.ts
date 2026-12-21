import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { QueryError } from './query.ts'
import type { Access } from './tools.ts'

export const confirmToken = z.string().regex(/^[\w-]{43}$/).optional()
  .describe('Omit for preview. Show the preview to the owner and wait for approval before repeating these exact arguments with the issued one-use token.')

export const rowId = z.int().positive().max(2147483647)

// Compare decimal text before PostgreSQL can round excess fractional digits.
export function decimal(whole: number, fraction: number) {
  const format = new RegExp(`^(?:0|[1-9][0-9]{0,${whole - 1}})(?:\\.[0-9]{1,${fraction}})?$`)
  return z.union([z.string().max(whole + fraction + 1), z.number()]).refine(value => format.test(String(value)))
}
export const tariff = decimal(5, 4)
export const money = decimal(12, 2)

type Mutation = 'tags:write' | 'cost:write' | 'geofence:write'
export function requireWrite({ client, valid }: Access, scope: Mutation) {
  if (!client.scopes.includes('history') || !client.scopes.includes(scope) || !valid()) {
    throw new QueryError('Write access required.')
  }
}

// Keep only fingerprints, with no notes, locations, amounts or submitted arguments in memory between calls.
export class Confirmations {
  #pending = new Map<string, { fingerprint: string; expires: number }>()

  check(access: Access, scope: Mutation, request: { confirmToken?: string }, state: unknown) {
    requireWrite(access, scope)
    const { confirmToken, ...args } = request
    const { id, digest, scopes } = access.client
    const fingerprint = createHash('sha256').update(JSON.stringify([id, digest, scopes, scope, args, state])).digest('hex')
    const now = Date.now()
    if (confirmToken) {
      const found = this.#pending.get(confirmToken)
      if (!found || found.expires <= now || found.fingerprint !== fingerprint) {
        throw new QueryError('Invalid, expired or changed preview. Request a fresh preview.')
      }
      this.#pending.delete(confirmToken)
      return
    }
    for (const [token, record] of this.#pending) if (record.expires <= now) this.#pending.delete(token)
    if (this.#pending.size >= 256) throw new QueryError('Too many pending changes. Try again later.')
    const token = randomBytes(32).toString('base64url')
    const expires = now + 300_000
    this.#pending.set(token, { fingerprint, expires })
    return { applied: false, confirmToken: token, expiresAt: new Date(expires).toISOString() }
  }
}
