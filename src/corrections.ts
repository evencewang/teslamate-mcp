import pg from 'pg'
import { z } from 'zod'
import { readPrivate, sensitiveValue } from './auth.ts'
import { Confirmations, confirmToken, money, requireWrite, rowId, tariff } from './changes.ts'
import type { configSchema } from './config.ts'
import { periodSchema, statusSchema } from './data.ts'
import { connectionOptions, type DatabaseConfig } from './db.ts'
import { period, QueryError } from './query.ts'
import type { Access } from './tools.ts'
import { verifyWriter, writers, type WriterKind } from './writer-grants.ts'

export const costSchema = statusSchema.extend({
  sessionId: rowId.optional(), cost: money.optional(),
  start: periodSchema.shape.start.optional(), end: periodSchema.shape.end.optional(),
  ratePerKwh: tariff.optional(), geofenceId: rowId.optional(), confirmToken,
}).refine(v => v.sessionId !== undefined
  ? v.cost !== undefined && v.start === undefined && v.end === undefined && v.ratePerKwh === undefined && v.geofenceId === undefined
  : v.start !== undefined && v.end !== undefined && v.ratePerKwh !== undefined && v.cost === undefined,
'Choose sessionId and cost, or start, end and ratePerKwh with an optional geofenceId.')

const coordinate = (max: number) => z.number().min(-max).max(max)
  .refine(n => Math.round(n * 1e6) / 1e6 === n, 'Use at most six decimal places.')
export const fenceSchema = z.strictObject({
  id: rowId.optional().describe('Omit to create. Supply the existing geofence ID to update.'),
  name: z.string().trim().min(1).max(255).refine(v => !/[\x00-\x1f\x7f]/.test(v) && !sensitiveValue.test(v)),
  latitude: coordinate(90), longitude: coordinate(180), radiusMeters: z.int().min(1).max(4999),
  billingType: z.enum(['per_kwh', 'per_minute']).optional(),
  costPerUnit: tariff.nullable().optional().describe('Supply with billingType. Null clears the rate.'),
  sessionFee: money.nullable().optional().describe('Omit to preserve the fee on update. Null clears it.'),
  confirmToken,
}).refine(v => (v.billingType === undefined) === (v.costPerUnit === undefined), 'Supply billingType and costPerUnit together.')

type Cost = z.infer<typeof costSchema>
type Fence = z.infer<typeof fenceSchema>
type LocalConfig = NonNullable<z.infer<typeof configSchema>['localWrites']>

export class LocalWriter {
  #database: DatabaseConfig
  #paths: LocalConfig
  #confirm = new Confirmations()

  constructor(database: DatabaseConfig, paths: LocalConfig) {
    this.#database = database
    this.#paths = paths
  }

  enabled(kind: WriterKind) {
    return this.#paths.enabled === true && Boolean(this.#paths[kind === 'cost' ? 'costPasswordFile' : 'geofencePasswordFile'])
  }

  async #transaction<T>(kind: WriterKind, access: Access, apply: boolean, run: (db: pg.Client) => Promise<T>) {
    const scope = kind === 'cost' ? 'cost:write' : 'geofence:write'
    requireWrite(access, scope)
    if (!this.enabled(kind)) throw new QueryError('Local corrections unavailable.')
    const file = kind === 'cost' ? this.#paths.costPasswordFile : this.#paths.geofencePasswordFile
    const other = kind === 'cost' ? this.#paths.geofencePasswordFile : this.#paths.costPasswordFile
    const password = readPrivate(file!, 1024).trim()
    if (password === this.#database.password || (other && password === readPrivate(other, 1024).trim())) {
      throw new Error('Use independent database credentials')
    }
    const db = new pg.Client({ ...connectionOptions({ ...this.#database, password }), user: writers[kind].role })
    db.on('error', () => console.error('Correction connection unavailable.'))
    await db.connect()
    try {
      await db.query('BEGIN ISOLATION LEVEL SERIALIZABLE ' + (apply ? 'READ WRITE' : 'READ ONLY'))
      await verifyWriter(db, kind)
      const result = await run(db)
      requireWrite(access, scope)
      await db.query(apply ? 'COMMIT' : 'ROLLBACK')
      return result
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      throw error
    } finally { await db.end() }
  }

  async charge(access: Access, input: Cost) {
    const { carId, sessionId, cost, start, end, ratePerKwh, geofenceId } = input
    if (start && end) period({ start, end })
    if (geofenceId && !access.client.scopes.includes('location')) throw new QueryError('Location access required.')
    return this.#transaction('cost', access, !!input.confirmToken, async db => {
      const { rows } = await db.query(`WITH pending AS (
        SELECT id, start_date, end_date, CASE WHEN
          (charge_energy_used IS NULL OR charge_energy_used BETWEEN 0 AND 999999.99) AND
          (charge_energy_added IS NULL OR charge_energy_added BETWEEN 0 AND 999999.99)
          THEN greatest(charge_energy_used, charge_energy_added) END AS kwh
        FROM public.charging_processes
        WHERE car_id=$1 AND cost IS NULL AND end_date > start_date AND isfinite(end_date)
          AND isfinite(start_date) AND (($2::int IS NOT NULL AND id=$2) OR ($2 IS NULL AND start_date >= $3 AND start_date < $4
            AND ($5::int IS NULL OR geofence_id=$5)))
        ORDER BY id LIMIT 101 ${input.confirmToken ? 'FOR UPDATE' : ''}
      ) SELECT id AS "sessionId", start_date AS start, end_date AS "end", kwh AS "billableKwh",
        round(coalesce($6::numeric, kwh * $7::numeric), 2) AS cost FROM pending ORDER BY id`,
      [carId, sessionId, start, end, geofenceId, cost, ratePerKwh])
      if (rows.length > 100) throw new QueryError('More than 100 unpriced sessions. Narrow the period or select a geofence.')
      const prices = rows.filter(row => row.cost != null)
      if (!prices.length) throw new QueryError('No eligible completed sessions with missing cost.')
      const coverage = { missing: rows.length, eligible: prices.length, missingOrInvalidEnergy: rows.length - prices.length }
      const preview = this.#confirm.check(access, 'cost:write', input, rows)
      if (preview) return { ...preview, carId, rows, coverage,
        basis: sessionId ? 'Explicit cost in owner currency.' : 'Rate × greater known kWh of used and added, rounded per session. No extra fee.' }
      const changed = await db.query(`UPDATE public.charging_processes c SET cost=p.cost
        FROM unnest($1::int[], $2::numeric[]) AS p(id,cost)
        WHERE c.id=p.id AND c.car_id=$3 AND c.cost IS NULL AND c.end_date > c.start_date`,
      [prices.map(p => p.sessionId), prices.map(p => p.cost), carId])
      if (changed.rowCount !== prices.length) throw new QueryError('Sessions changed. Request a fresh preview.')
      return { applied: true, carId, changed: changed.rowCount, coverage }
    })
  }

  async geofence(access: Access, input: Fence) {
    if (!access.client.scopes.includes('location')) throw new QueryError('Location access required.')
    return this.#transaction('geofence', access, !!input.confirmToken, async db => {
      const { id, name, latitude, longitude, radiusMeters } = input
      const [old] = (await db.query(`SELECT name, latitude, longitude, radius, billing_type,
        cost_per_unit, session_fee, updated_at FROM public.geofences WHERE id=$1 ${input.confirmToken ? 'FOR UPDATE' : ''}`, [id])).rows
      if (id && !old) throw new QueryError('Geofence unavailable.')
      if (!id && (await db.query('SELECT id FROM public.geofences WHERE name=$1 AND latitude=$2 AND longitude=$3 LIMIT 1',
        [name, latitude, longitude])).rowCount) throw new QueryError('A matching geofence exists. Specify its ID to update.')
      const billingType = input.billingType ?? old?.billing_type ?? 'per_kwh'
      const costPerUnit = input.costPerUnit === undefined ? old?.cost_per_unit ?? null : input.costPerUnit
      const sessionFee = input.sessionFee === undefined ? old?.session_fee ?? null : input.sessionFee
      const fields = [name, latitude, longitude, radiusMeters, billingType, costPerUnit, sessionFee]
      const moved = !old || Number(old.latitude) !== latitude || Number(old.longitude) !== longitude || old.radius !== radiusMeters
      const changes = moved ? await assignments(db, input) : []
      const impact = { affectedCars: new Set(changes.map(c => c.car_id)).size,
        driveStarts: changes.filter(c => c.kind === 'start').length, driveEnds: changes.filter(c => c.kind === 'end').length,
        charges: changes.filter(c => c.kind === 'charge').length }
      const preview = this.#confirm.check(access, 'geofence:write', input, { old, changes })
      if (preview) return { ...preview, operation: id ? 'update' : 'create', id: id ?? null, name,
        latitude, longitude, radiusMeters, billingType, costPerUnit, sessionFee, impact,
        previous: old ? { ...old, name: sensitiveValue.test(old.name) ? '[redacted]' : old.name } : null,
        basis: 'Shared across all cars. Changes included in impact reassign historical positions to their nearest containing fence. Costs are unchanged.' }
      const saved = id ? await db.query(`UPDATE public.geofences SET name=$1, latitude=$2, longitude=$3, radius=$4,
        billing_type=$5, cost_per_unit=$6, session_fee=$7, updated_at=now() WHERE id=$8 RETURNING id`, [...fields, id])
        : await db.query(`INSERT INTO public.geofences(name, latitude, longitude, radius, billing_type, cost_per_unit,
          session_fee, inserted_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now(),now()) RETURNING id`, fields)
      const savedId = rowId.parse(saved.rows[0].id)
      for (const [kind, table, column] of endpoints) {
        const group = changes.filter(c => c.kind === kind)
        if (!group.length) continue
        const updated = await db.query(`UPDATE public.${table} e SET ${column}=p.destination
          FROM unnest($1::int[], $2::int[], $3::int[]) AS p(id,previous,destination)
          WHERE e.id=p.id AND e.${column} IS NOT DISTINCT FROM p.previous`,
        [group.map(c => c.id), group.map(c => c.previous), group.map(c => c.destination === 0 ? savedId : c.destination)])
        if (updated.rowCount !== group.length) throw new QueryError('Assignments changed. Request a fresh preview.')
      }
      return { applied: true, id: savedId, impact }
    })
  }
}

const endpoints = [
  ['start', 'drives', 'start_geofence_id', 'start_position_id'],
  ['end', 'drives', 'end_geofence_id', 'end_position_id'],
  ['charge', 'charging_processes', 'geofence_id', 'position_id'],
] as const

async function assignments(db: pg.Client, input: Fence) {
  // TeslaMate installs cube and earthdistance together. Their SQL functions resolve other extension functions by name.
  const { rows: [extensions] } = await db.query(`SELECT count(*)=2 AND NOT EXISTS (
    SELECT FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
    LEFT JOIN pg_roles r ON r.oid=a.grantee
    WHERE n.nspname='public' AND a.privilege_type='CREATE'
      AND a.grantee <> n.nspowner AND a.grantee <> (SELECT datdba FROM pg_database WHERE datname=current_database())
      AND NOT coalesce(r.rolsuper,false)) AS trusted
    FROM pg_extension WHERE extnamespace='public'::regnamespace AND extname IN ('cube','earthdistance')`)
  if (!extensions.trusted) throw new QueryError('A protected public schema with cube and earthdistance is required.')
  await db.query('SET LOCAL search_path = pg_catalog, public, pg_temp')
  const { rows } = await db.query(`WITH proposed AS (
      SELECT coalesce($1::int,0) AS id, ll_to_earth($2::float8,$3::float8) AS centre, $4::int AS radius
    ), fences AS (
      SELECT id, ll_to_earth(latitude,longitude) AS centre, radius FROM public.geofences WHERE id IS DISTINCT FROM $1
      UNION ALL SELECT * FROM proposed
    ), endpoints AS (
      ${endpoints.map(([kind,table,fence,position]) => `SELECT '${kind}' AS kind, id, car_id,
        ${fence} AS previous, ${position} AS position_id FROM public.${table}`).join(' UNION ALL ')}
    )
    SELECT e.*, p.id IS NULL AS unresolved, nearest.id AS destination
    FROM endpoints e LEFT JOIN public.positions p ON p.id=e.position_id AND p.car_id=e.car_id
      AND p.latitude BETWEEN -90 AND 90 AND p.longitude BETWEEN -180 AND 180
    CROSS JOIN proposed n
    LEFT JOIN LATERAL (
      SELECT f.id FROM fences f WHERE earth_distance(f.centre, ll_to_earth(p.latitude,p.longitude)) < f.radius
      ORDER BY earth_distance(f.centre, ll_to_earth(p.latitude,p.longitude)), f.id=0, f.id LIMIT 1
    ) nearest ON true
    WHERE (e.previous=$1 OR earth_distance(n.centre, ll_to_earth(p.latitude,p.longitude)) < n.radius)
      AND e.previous IS DISTINCT FROM nearest.id
    ORDER BY e.kind,e.id LIMIT 5001`, [input.id, input.latitude, input.longitude, input.radiusMeters])
  if (rows.length > 5000) throw new QueryError('More than 5,000 assignments would change. Use TeslaMate for this operation.')
  if (rows.some(row => row.unresolved)) throw new QueryError('Cannot move a geofence with unresolved historical positions.')
  return rows
}
