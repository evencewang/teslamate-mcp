import { z } from 'zod'
import { detailOptions, paging, period, reportPage, validDetails } from './analysis.ts'
import type { Principal } from './auth.ts'
import { periodSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { QueryError } from './query.ts'

export const drainSchema = periodSchema.extend({
  ...paging,
  minParkedMinutes: z.int().min(0).max(525600).optional().describe('Inclusive minimum, default 60 minutes.'),
  geofenceId: z.int().positive().max(2147483647).optional().describe('Filter by parked geofence. Requires location.'),
  range: z.enum(['rated', 'ideal']).optional().describe('Range for km and energy losses. Defaults to rated.'),
  ...detailOptions('Return only the worst measured Wh/h intervals alongside totals. Omit paging.'),
}).refine(validDetails, 'Use paging only with ordinary rows. topOutliers replaces ordinary rows.')

export function unobservedSeconds(row: Row) {
  if (typeof row.seconds !== 'number') return null
  const missing = row.seconds - Number(row.asleep) - Number(row.online) - Number(row.offline)
  return Math.max(0, Math.round(missing * 1e6) / 1e6)
}

function measurements(row: Row) {
  const { seconds, pct, km, kwh, asleep, online, offline } = row
  function rate(loss: unknown, duration: unknown, scale: number) {
    if (typeof loss !== 'number' || typeof duration !== 'number' || duration <= 0) return null
    const value = loss * scale / duration
    return Number.isFinite(value) ? value : null
  }
  return { parkedSeconds: seconds, percentLost: pct, rangeLostKm: km, energyLostKwh: kwh,
    percentPerDay: rate(pct, row.pct_seconds ?? seconds, 86400),
    kmPerDay: rate(km, row.km_seconds ?? seconds, 86400),
    whPerHour: rate(kwh, row.kwh_seconds ?? seconds, 3600000),
    stateSeconds: { asleep, online, offline, suspended: null, unobserved: unobservedSeconds(row) },
    climateSamples: row.samples, climateOnObserved: row.climate, sentryMode: null, preconditioning: null }
}

// $1–$4 are car, UTC bounds and minimum minutes.
export function parkedIntervals(range: 'rated' | 'ideal', location: boolean, coordinates = false) {
  const point = (alias: 'b' | 'p') => location && coordinates ? `,
        CASE WHEN ${alias}.latitude BETWEEN -90 AND 90 AND ${alias}.longitude BETWEEN -180 AND 180
          THEN jsonb_build_object('latitude', ${alias}.latitude::text, 'longitude', ${alias}.longitude::text) END AS parked_at` : ''
  const basis = range === 'ideal' ? 'ideal' : 'rated'
  const sample = (order: 'ASC' | 'DESC') => `SELECT battery_level, usable_battery_level, ${basis}_battery_range_km AS km
    FROM public.charges WHERE charging_process_id = c.id AND date BETWEEN c.start_date AND c.end_date
    ORDER BY date ${order}, id ${order} LIMIT 1`
  // Count active events at each edge. A nested drive or charge cannot end the enclosing event early.
  return `events AS (
      SELECT d.id, 0 AS kind, d.start_date, d.end_date,
        coalesce(d.start_km, a.odometer) AS odo1, coalesce(d.end_km, b.odometer) AS odo2,
        a.battery_level AS pct1, b.battery_level AS pct2, a.usable_battery_level AS usable1, b.usable_battery_level AS usable2,
        coalesce(d.start_${basis}_range_km, a.${basis}_battery_range_km) AS km1,
        coalesce(d.end_${basis}_range_km, b.${basis}_battery_range_km) AS km2,
        ${location ? 'd.start_geofence_id' : 'NULL::int'} AS fence1, ${location ? 'd.end_geofence_id' : 'NULL::int'} AS fence2${point('b')}
      FROM public.drives d
      LEFT JOIN public.positions a ON a.id = d.start_position_id AND a.car_id = d.car_id
      LEFT JOIN public.positions b ON b.id = d.end_position_id AND b.car_id = d.car_id
      WHERE d.car_id = $1 AND d.start_date <= $3 AND (d.end_date >= $2 OR d.end_date IS NULL OR d.start_date >= $2)
      UNION ALL
      SELECT c.id, 1, c.start_date, c.end_date, p.odometer, p.odometer,
        coalesce(c.start_battery_level, a.battery_level, p.battery_level), coalesce(c.end_battery_level, b.battery_level),
        coalesce(a.usable_battery_level, p.usable_battery_level), b.usable_battery_level,
        coalesce(c.start_${basis}_range_km, a.km, p.${basis}_battery_range_km), coalesce(c.end_${basis}_range_km, b.km),
        ${location ? 'c.geofence_id, c.geofence_id' : 'NULL, NULL'}${point('p')}
      FROM public.charging_processes c
      LEFT JOIN public.positions p ON p.id = c.position_id AND p.car_id = c.car_id
      LEFT JOIN LATERAL (${sample('ASC')}) a ON true
      LEFT JOIN LATERAL (${sample('DESC')}) b ON true
      WHERE c.car_id = $1 AND c.start_date <= $3 AND (c.end_date >= $2 OR c.end_date IS NULL OR c.start_date >= $2)
    ), edges AS (
      SELECT e.kind, e.id, isfinite(e.start_date) AND isfinite(e.end_date) AND e.end_date > e.start_date AS complete, edge.*
        ${location && coordinates ? ', e.parked_at' : ''}
      FROM events e CROSS JOIN LATERAL (VALUES
        (start_date, 1, odo1, pct1, usable1, km1, fence1),
        (greatest(start_date, coalesce(end_date, 'infinity')), -1, odo2, pct2, usable2, km2, fence2)
      ) edge(t, step, odo, pct, usable, km, fence)
    ), timeline AS (
      SELECT *, sum(step) OVER w AS active, lead(t) OVER w AS stop, lead(complete) OVER w AS closed,
        lead(odo) OVER w AS next_odo, lead(pct) OVER w AS next_pct, lead(usable) OVER w AS next_usable,
        lead(km) OVER w AS next_km, lead(fence) OVER w AS next_fence
      FROM edges WINDOW w AS (ORDER BY t, step DESC, kind, id)
    ), gaps AS (
      SELECT t, stop, extract(epoch FROM stop-t)::float8 AS seconds,
        CASE WHEN (complete AND closed) IS NOT TRUE THEN 'incomplete'
             WHEN stop-t < $4::int * interval '1 minute' THEN 'short'
             WHEN odo < 0 OR next_odo < 0 OR abs(next_odo - odo) >= 1 THEN 'movement' END AS excluded,
        odo IS NULL OR next_odo IS NULL AS unknown_movement,
        coalesce(pct > usable, false) OR coalesce(next_pct > next_usable, false) AS reduced,
        CASE WHEN pct BETWEEN 0 AND 100 AND next_pct BETWEEN 0 AND 100 THEN pct-next_pct END AS soc_loss,
        CASE WHEN km BETWEEN 0 AND 9999.99 AND next_km BETWEEN 0 AND 9999.99 THEN km-next_km END AS range_loss,
        CASE WHEN fence IS NULL OR next_fence IS NULL OR fence = next_fence THEN coalesce(fence, next_fence) END AS place
        ${location && coordinates ? ', parked_at' : ''}
      FROM timeline WHERE active = 0 AND t >= $2 AND t < stop AND stop <= $3
    ), parked AS (
      SELECT g.*, CASE WHEN range_loss >= 0 AND NOT reduced AND c.efficiency > 0 AND c.efficiency < 'Infinity'
          THEN range_loss * c.efficiency::numeric END AS kwh
      FROM gaps g JOIN public.cars c ON c.id = $1
    )`
}

export async function parkedSpikes(read: Reader, carId: number, range: 'rated' | 'ideal', start: string, split: string, end: string) {
  const [result] = await read({
    values: [carId, start, end, 60, split], limit: 1,
    text: `WITH ${parkedIntervals(range, false)}, rates AS (
      SELECT t >= $5 AS recent, CASE WHEN NOT unknown_movement THEN kwh * 3600000 / seconds END AS rate
      FROM parked WHERE excluded IS NULL AND (stop <= $5 OR t >= $5)
    ), quartiles AS (
      SELECT percentile_cont(0.25) WITHIN GROUP (ORDER BY rate) AS q1,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY rate) AS q3
      FROM rates WHERE NOT recent HAVING count(rate) >= 4
    ), threshold AS (
      SELECT q3 + 1.5 * (q3 - q1) AS cutoff FROM quartiles WHERE q3 > 0
    )
    SELECT count(*) FILTER (WHERE recent)::int AS "currentIntervals",
      count(*) FILTER (WHERE NOT recent)::int AS "previousIntervals",
      count(rate) FILTER (WHERE recent)::int AS "currentMeasured",
      count(rate) FILTER (WHERE NOT recent)::int AS "previousMeasured",
      max(rate) FILTER (WHERE recent) AS "peakWhPerHour",
      (SELECT cutoff FROM threshold) AS "spikeAboveWhPerHour",
      sum((rate > (SELECT cutoff FROM threshold))::int) FILTER (WHERE recent)::int AS "spikeCount"
    FROM rates`,
  })
  return result
}

export const parkedStates = `transitions AS (
      SELECT DISTINCT ON (start_date) start_date AS since, least(end_date, $3) AS until, state
      FROM public.states WHERE car_id = $1 AND start_date < $3 AND start_date >= coalesce(
        (SELECT max(start_date) FROM public.states WHERE car_id = $1 AND start_date < $2), $2)
      ORDER BY start_date, id DESC
    ), changes AS (
      -- Cut gaps once at each transition. A newer state supersedes any overlapping older one.
      SELECT t AS mark, t AS parked, NULL::timestamp AS since FROM selected WHERE excluded IS NULL
      UNION ALL SELECT since, NULL, since FROM transitions
    ), spans AS (
      SELECT mark, lead(mark) OVER w AS next_mark, max(parked) OVER w AS parked, max(since) OVER w AS since
      FROM changes WINDOW w AS (ORDER BY mark)
    ), clipped AS (
      SELECT g AS gap, s.state, x.mark, least(x.next_mark, s.until, g.stop) AS until,
        extract(epoch FROM least(x.next_mark, s.until, g.stop) - x.mark)::float8 AS span
      FROM spans x JOIN selected g ON g.t = x.parked AND x.mark < g.stop
        LEFT JOIN transitions s ON s.since = x.since AND x.mark < s.until
    ), durations AS (
      SELECT (gap).*, coalesce(sum(span) FILTER (WHERE state = 'asleep'),0) AS asleep,
        coalesce(sum(span) FILTER (WHERE state = 'online'),0) AS online,
        coalesce(sum(span) FILTER (WHERE state = 'offline'),0) AS offline
      FROM clipped GROUP BY gap
    )`

export async function vampireDrain(read: Reader, client: Principal, input: z.infer<typeof drainSchema>) {
  period(input)
  const { limit, offset, finish } = reportPage('vampire_drain', input, client)
  const { carId, start, end, minParkedMinutes = 60, geofenceId, range = 'rated', topOutliers } = input
  const location = client.scopes.includes('location')
  if (geofenceId !== undefined && !location) throw new QueryError('Location access required.')
  const paged = input.includeRows !== false && !topOutliers
  const [result] = await read({
    text: `WITH ${parkedIntervals(range, location)}, selected AS (
      SELECT * FROM parked WHERE $5::int IS NULL OR place = $5
    ), ${parkedStates}, measured AS (
      SELECT g.*, CASE WHEN soc_loss >= 0 THEN soc_loss END AS pct,
        CASE WHEN range_loss >= 0 AND NOT reduced THEN range_loss END AS km, p.*
      FROM durations g
      CROSS JOIN LATERAL (
        SELECT count(is_climate_on) AS samples, bool_or(is_climate_on) AS climate
        FROM public.positions WHERE car_id = $1 AND drive_id IS NULL AND date >= g.t AND date < g.stop
      ) p
    )
    SELECT count(*)::int AS intervals, sum(seconds) AS seconds, sum(pct)::float8 AS pct,
      sum(km)::float8 AS km, sum(kwh)::float8 AS kwh, sum(samples)::float8 AS samples, bool_or(climate) AS climate,
      sum(asleep) AS asleep, sum(online) AS online, sum(offline) AS offline,
      sum(seconds) FILTER (WHERE pct IS NOT NULL) AS pct_seconds, sum(seconds) FILTER (WHERE km IS NOT NULL) AS km_seconds,
      sum(seconds) FILTER (WHERE kwh IS NOT NULL) AS kwh_seconds,
      jsonb_build_object('candidates', (SELECT count(*) FROM selected),
        'openEvents', (SELECT count(*) FROM events WHERE end_date IS NULL),
        'incomplete', (SELECT count(*) FROM selected WHERE excluded = 'incomplete'),
        'tooShort', (SELECT count(*) FROM selected WHERE excluded = 'short'),
        'movement', (SELECT count(*) FROM selected WHERE excluded = 'movement'),
        'missingOdometer', count(*) FILTER (WHERE unknown_movement), 'reducedUsable', count(*) FILTER (WHERE reduced),
        'missingOrInvalidPercent', count(*) FILTER (WHERE soc_loss IS NULL), 'percentGain', count(*) FILTER (WHERE soc_loss < 0),
        'missingOrInvalidRange', count(*) FILTER (WHERE range_loss IS NULL), 'rangeGain', count(*) FILTER (WHERE range_loss < 0),
        'missingOrInvalidEfficiency', count(*) FILTER (WHERE km IS NOT NULL AND kwh IS NULL),
        'percentIntervals', count(pct), 'rangeIntervals', count(km), 'energyIntervals', count(kwh),
        'climateIntervals', count(climate)) AS coverage,
      (SELECT coalesce(json_agg(page), '[]'::json) FROM (
        SELECT replace(t::text,' ','T') || 'Z' AS start, replace(stop::text,' ','T') || 'Z' AS end,
          seconds, pct, km, kwh, asleep, online, offline, samples, climate, place,
          unknown_movement, reduced, soc_loss < 0 AS percent_gain, range_loss < 0 AS range_gain
        FROM measured ${topOutliers ? `WHERE NOT unknown_movement AND kwh > 0 AND (soc_loss < 0) IS NOT TRUE
          ORDER BY kwh / seconds DESC,` : 'ORDER BY'} t DESC LIMIT $6 OFFSET $7
      ) page) AS details
    FROM measured`,
    values: [carId, start, end, minParkedMinutes, geofenceId ?? null, topOutliers ?? (paged ? limit : 0), offset], limit: 1,
  })
  const rows = (result.details as Row[]).map(row => ({
    start: row.start, end: row.end, ...measurements(row), ...(location ? { geofenceId: row.place } : {}),
    missingOdometer: row.unknown_movement, reducedUsable: row.reduced, percentGain: row.percent_gain, rangeGain: row.range_gain,
  }))
  const coverage: Row = { ...result.coverage as Row, percentSeconds: result.pct_seconds,
    rangeSeconds: result.km_seconds, energySeconds: result.kwh_seconds }
  return { carId, start, end, range, minParkedMinutes,
    ...(paged ? finish(rows, result.intervals as number) : { rows: [], nextCursor: null }),
    ...(topOutliers ? { outliers: rows } : {}), coverage,
    totals: { intervals: result.intervals, ...measurements(result) },
    basis: 'Whole parked gaps inside [start,end) between completed drives or charges. Rates use only seconds with matching observations. Increases are excluded per measure. Reduced usable charge suppresses range and energy. Energy uses current cars.efficiency. Climate reflects parked samples only. Suspended, Sentry and preconditioning have no historical fields.' }
}
