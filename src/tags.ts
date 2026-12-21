import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { period } from './analysis.ts'
import { checkDirectory, sensitiveValue, type Principal } from './auth.ts'
import { Confirmations, confirmToken, requireWrite, rowId, tariff } from './changes.ts'
import { periodSchema, statusSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { driveFacts } from './drives.ts'
import { QueryError } from './query.ts'
import type { Access } from './tools.ts'

const label = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)
const note = z.string().trim().min(1).max(500).refine(v =>
  Buffer.byteLength(JSON.stringify(v)) <= 512 && !/[\x00-\x1f\x7f]/.test(v) && !sensitiveValue.test(v))
const storedNote = note.nullable()
export const tagSchema = statusSchema.extend({
  driveIds: z.array(rowId).min(1).max(100).refine(ids => new Set(ids).size === ids.length)
    .describe('Distinct IDs of completed drives, for example one trip_groups result.'),
  tag: label.nullable().describe('One category per drive. Use delivery, business, personal or a lowercase slug. Null clears the tag and note.'),
  note: note.optional().describe('Up to 500 characters and 512 encoded bytes. Omission clears an earlier note.'),
  confirmToken,
}).refine(v => v.tag !== null || v.note === undefined)
export const tagSummarySchema = periodSchema.extend({
  ratePerKwh: tariff.optional().describe('Owner currency per battery kWh. Omit to estimate from paired cost and added energy.'),
})

// ISO timestamp without zone, in PostgreSQL's UTC DateStyle text representation.
function stamp(utc: string) {
  return utc.slice(0, -1).replace('T', ' ').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

export class TagStore {
  #db: DatabaseSync
  #confirm = new Confirmations()
  readonly writable: boolean

  private constructor(db: DatabaseSync, writable: boolean) {
    this.#db = db
    this.writable = writable
  }

  static async open(directory: string, writable: boolean) {
    checkDirectory(directory)
    const path = join(directory, 'drive_tags.sqlite')
    const fd = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (writable ? constants.O_CREAT | constants.O_RDWR : constants.O_RDONLY), 0o600)
    try {
      const file = fstatSync(fd)
      if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o077)) {
        throw new Error('Insecure tag store')
      }
    } finally { closeSync(fd) }
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: !writable, defensive: true, timeout: 500 })
    try {
      db.exec('PRAGMA trusted_schema = OFF')
      if (writable) db.exec(`PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS drive_tags (
          client_id TEXT NOT NULL, car_id INTEGER NOT NULL, drive_id INTEGER NOT NULL, started TEXT NOT NULL,
          tag TEXT NOT NULL, note TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(client_id, car_id, drive_id)
        ) STRICT;`)
      db.prepare('SELECT tag, note FROM drive_tags LIMIT 0').all()
      return new TagStore(db, writable)
    } catch (error) {
      db.close()
      throw error
    }
  }

  close() { this.#db.close() }

  matches(client: string, carId: number, ids: number[], starts: string[]) {
    const current = new Map(ids.map((id, i) => [id, starts[i]]))
    return this.#db.prepare(`SELECT drive_id AS driveId, started, tag, note, updated_at AS updatedAt
      FROM drive_tags WHERE client_id=? AND car_id=? AND drive_id IN (SELECT value FROM json_each(?))
      ORDER BY drive_id`).all(client, carId, JSON.stringify(ids))
      .filter(row => current.get(Number(row.driveId)) === row.started)
      .map(row => ({ driveId: Number(row.driveId), tag: label.parse(row.tag),
        note: storedNote.parse(row.note), updatedAt: row.updatedAt }))
  }

  async change(read: Reader, access: Access, input: z.infer<typeof tagSchema>) {
    requireWrite(access, 'tags:write')
    if (!this.writable || !access.client.scopes.includes('tags:read')) throw new QueryError('Tag writes unavailable.')
    const { carId, driveIds, tag, note } = input
    const client = access.client.id
    const drives = await read({ text: `SELECT id, start_date::text AS started FROM public.drives
      WHERE car_id=$1 AND id=ANY($2::int[]) AND isfinite(start_date) AND isfinite(end_date)
        AND end_date > start_date ORDER BY id LIMIT 100`,
      values: [carId, driveIds], limit: 100 })
    if (drives.length !== driveIds.length) throw new QueryError('Select completed drives from the same car.')
    this.#db.exec(input.confirmToken ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const previous = this.matches(client, carId, drives.map(d => Number(d.id)), drives.map(d => String(d.started)))
      const preview = this.#confirm.check(access, 'tags:write', input, { drives, previous })
      if (preview) return { ...preview, carId, driveIds, tag, note: note ?? null, previous }
      const update = this.#db.prepare(`INSERT INTO drive_tags VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(client_id, car_id, drive_id) DO UPDATE SET started=excluded.started, tag=excluded.tag,
        note=excluded.note, updated_at=excluded.updated_at`)
      const remove = this.#db.prepare('DELETE FROM drive_tags WHERE client_id=? AND car_id=? AND drive_id=? AND started=?')
      const now = new Date().toISOString()
      let changed = 0
      for (const drive of drives) {
        const keys = [client, carId, Number(drive.id), String(drive.started)]
        changed += Number((tag === null ? remove.run(...keys) : update.run(...keys, tag, note ?? null, now)).changes)
      }
      requireWrite(access, 'tags:write')
      this.#db.exec('COMMIT')
      return { applied: true, carId, driveIds, tag, changed }
    } finally {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
    }
  }

  async summary(read: Reader, client: Principal, input: z.infer<typeof tagSummarySchema>) {
    if (!client.scopes.includes('history') || !client.scopes.includes('tags:read')) throw new QueryError('Tag access required.')
    period(input)
    const { carId, start, end, ratePerKwh } = input
    const tagged = this.#db.prepare(`SELECT drive_id, started, tag FROM drive_tags
      WHERE client_id=? AND car_id=? AND started >= ? AND started < ? ORDER BY drive_id LIMIT 50001`)
      .all(client.id, carId, stamp(start), stamp(end))
    if (tagged.length > 50000) throw new QueryError('More than 50,000 tagged drives. Narrow the period.')
    // Only ordinal group numbers go to PostgreSQL. Labels and notes stay in the sidecar.
    const labels = [...new Set(tagged.map(t => label.parse(t.tag)))].sort()
    if (labels.length > 200) throw new QueryError('More than 200 categories. Narrow the period.')
    const groups = tagged.map(t => ({ id: t.drive_id, started: t.started, category: labels.indexOf(String(t.tag)) }))
    const raw = await read({ values: [carId, start, end, JSON.stringify(groups), ratePerKwh ?? null], limit: 201,
      text: `WITH ${driveFacts()}, grouped AS (
        SELECT t.category, count(*)::int AS "driveCount", count(km)::int AS "distanceDrives",
          count(factor) FILTER (WHERE rated >= 0)::int AS "energyDrives",
          sum(km) AS km, sum(seconds) AS seconds, sum(rated * factor) FILTER (WHERE rated >= 0) AS energy
        FROM marked f LEFT JOIN jsonb_to_recordset($4) AS t(id integer, started timestamp, category integer)
          ON f.id=t.id AND f.start_date=t.started
        WHERE usable GROUP BY t.category
      ), sessions AS (
        SELECT cost, charge_energy_added AS added, cost BETWEEN 0 AND 999999999999.99
          AND charge_energy_added > 0 AND charge_energy_added <= 999999.99 AS paired
        FROM public.charging_processes
        WHERE car_id=$1 AND start_date >= $2 AND start_date < $3 AND end_date > start_date AND isfinite(end_date)
      ), price AS (
        SELECT count(*)::int AS sessions, count(*) FILTER (WHERE paired)::int AS paired,
          coalesce($5::numeric, sum(cost) FILTER (WHERE paired) / NULLIF(sum(added) FILTER (WHERE paired), 0)) AS rate
        FROM sessions
      )
      SELECT price.*, (SELECT count(*)::int FROM facts WHERE seconds IS NULL) AS excluded,
        (SELECT count(*)::int FROM marked WHERE NOT usable AND seconds IS NOT NULL) AS overlapping,
        category, "driveCount", "distanceDrives", "energyDrives", round(km, 6)::float8 AS "distanceKm",
        round(km/1.609344, 6)::float8 AS "distanceMi", seconds::float8 AS "drivingSeconds",
        round(energy, 6)::float8 AS "energyKwh", round(energy * rate, 2) AS "estimatedCost"
      FROM price LEFT JOIN grouped ON true ORDER BY category NULLS LAST LIMIT 201` })
    const { sessions, paired, rate, excluded, overlapping } = raw[0]
    const rows: Row[] = raw.filter(r => r.driveCount != null).map(({ sessions, paired, rate, excluded, overlapping, category, ...values }) =>
      ({ tag: category == null ? null : labels[Number(category)], ...values }))
    return { carId, start, end, rows, ratePerKwh: rate, rateSource: ratePerKwh !== undefined ? 'provided' : rate == null ? 'missing' : 'paired_charges',
      coverage: { completedCharges: sessions, matchedCharges: paired, openOrInvalidDrives: excluded, overlapping },
      basis: 'Completed drives by start. Untagged drives have a null tag. Estimated cost uses rated-range kWh times the supplied rate or total cost per battery kWh added on paired completed charges. Missing or negative changes do not contribute. Check partial sums against receipts.' }
  }
}
