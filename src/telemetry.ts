import { z } from 'zod'
import { calendar, paging, period } from './analysis.ts'
import type { Principal } from './auth.ts'
import { rowId } from './changes.ts'
import { periodSchema, statusSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { driveFacts } from './drives.ts'
import { aggregateSchema, QueryError } from './query.ts'

export const telemetrySchema = statusSchema.extend({
  start: periodSchema.shape.start.optional(), end: periodSchema.shape.end.optional(),
  driveId: rowId.optional().describe('One completed drive in this car. Omit dates, calendar buckets and sampling.'),
  bucket: z.enum(['total', 'day', 'week', 'month']).optional().describe('By drive start, default total.'),
  timeZone: aggregateSchema.shape.timeZone.describe('IANA calendar zone, default UTC. Ignored for totals and individual drives.'),
  sampleMode: z.enum(['none', 'deterministic']).optional().describe('Exact by default. Deterministic picks evenly spaced whole drives in time order.'),
  maxDrives: z.int().min(1).max(10000).optional().describe('Exact mode rejects larger sets (default 4000). Deterministic mode samples up to this count (default 100).'),
  ...paging,
})

export async function telemetrySelection(read: Reader, client: Principal, input: z.infer<typeof telemetrySchema>) {
  if (!client.scopes.includes('history')) throw new QueryError('History access required.')
  const { carId, driveId, start, end, bucket = 'total', timeZone, sampleMode = 'none' } = input
  const single = driveId !== undefined
  if (single) {
    if (start || end || bucket !== 'total' || input.sampleMode || input.maxDrives) {
      throw new QueryError('Supply driveId without a period, bucket or sampling options.')
    }
  } else {
    if (!start || !end) throw new QueryError('Supply start and end, or a driveId.')
    period({ start, end })
  }
  const facts = driveFacts(false, single)
  const values: unknown[] = single ? [carId, driveId] : [carId, start, end]
  const [stats] = await read({ values: [...values], limit: 1, text: `WITH ${facts}
    SELECT count(*)::int AS "totalDrives", count(*) FILTER (WHERE usable)::int AS "eligibleDrives",
      count(*) FILTER (WHERE end_date IS NULL)::int AS "openDrives",
      count(*) FILTER (WHERE end_date IS NOT NULL AND seconds IS NULL)::int AS "invalidDrives",
      count(*) FILTER (WHERE NOT usable AND seconds IS NOT NULL)::int AS "overlappingDrives",
      sum(km) FILTER (WHERE usable)::float8 AS "eligibleDistanceKm"
    FROM marked` })
  const eligible = Number(stats.eligibleDrives)
  if (single && !eligible) throw new QueryError('Completed drive unavailable for this car.')
  const maxDrives = input.maxDrives ?? (sampleMode === 'deterministic' ? 100 : 4000)
  const sampled = eligible > maxDrives
  if (sampled && sampleMode === 'none') throw new QueryError('Too many drives. Narrow the period or select deterministic sampling.')
  const coverage: Row = { ...stats, sampleMode, sampled, drivesAnalyzed: Math.min(eligible, maxDrives) }
  const bind = (v: unknown) => '$' + values.push(v)
  const bucketSql = bucket === 'total' ? 'NULL::timestamp' : calendar('start_date', bind(bucket), bind(timeZone ?? 'UTC'))
  // Select the midpoint of each rank interval. No drive is sampled at the position level.
  let pick = ''
  if (sampled) {
    const size = bind(maxDrives) + '::bigint', n = bind(eligible) + '::bigint'
    pick = `WHERE (rank * ${size} + ${n}/2) / ${n} > ((rank-1) * ${size} + ${n}/2) / ${n}`
  }
  const selected = `${facts}, candidates AS (
    SELECT *, row_number() OVER (ORDER BY start_date, id) AS rank FROM marked WHERE usable
  ), selected AS MATERIALIZED (
    SELECT *, ${bucketSql} AS bucket FROM candidates ${pick}
  )`
  return { values, selected, coverage }
}

// Match the mobile reader's out-of-range guard for unfinished drives.
export const maxLiveSpeedKmh = 500

// The lateral window belongs to one car and drive. Never interpolate across a long gap.
export function segments(climate: boolean, live = false) {
  const speed = live ? `CASE WHEN p.speed BETWEEN 0 AND ${maxLiveSpeedKmh} THEN p.speed END` : 'p.speed'
  return `SELECT *, CASE WHEN elapsed > 0 AND elapsed <= 5 THEN elapsed END AS dt
    FROM (SELECT p.id, p.date, ${speed} AS speed, p.power, lead(${speed}) OVER w AS next_speed,
      extract(epoch FROM lead(p.date) OVER w - p.date)::float8 AS elapsed
      ${climate ? ', p.is_climate_on, p.is_front_defroster_on, p.is_rear_defroster_on, p.battery_heater, p.battery_heater_on, p.inside_temp, p.outside_temp' : ''}
      FROM public.positions p WHERE p.drive_id = d.id AND p.car_id = $1 AND p.date BETWEEN d.start_date AND d.end_date
      WINDOW w AS (ORDER BY p.date,p.id)) samples`
}
