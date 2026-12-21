import { z } from 'zod'
import { calendar, mask, paging, period, reportPage } from './analysis.ts'
import { sensitiveValue, type Principal } from './auth.ts'
import { periodSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { aggregateSchema, QueryError } from './query.ts'

export const chargingSchema = periodSchema.partial({ start: true, end: true }).extend({
  ...paging,
  bucket: z.enum(['total', 'day', 'week', 'month']).optional(),
  timeZone: aggregateSchema.shape.timeZone.describe('IANA calendar zone, default UTC. Ignored for totals and individual sessions.'),
  groupBy: z.enum(['type', 'brand', 'geofence', 'total']).optional()
    .describe('Default type. Brand and geofence split each type further. Geofence requires location.'),
  homeGeofenceId: z.int().positive().max(2147483647).optional()
    .describe('Known home fence. Split each type by home, another fence or unknown. Requires location.'),
  lookbackMinutes: z.int().min(15).max(45).optional().describe('Heater evidence before fast charging, default 30 minutes.'),
  sessionId: z.int().positive().max(2147483647).optional().describe('A single completed charge. Omit both dates or supply both to constrain its start.'),
  curveBy: z.enum(['soc', 'time']).optional().describe('Session only. Default time.'),
  sampleSeconds: z.int().min(1).max(86400).optional().describe('Time bins measured from session start, default 60 seconds.'),
  socStep: z.int().min(1).max(100).optional().describe('SOC step in percentage points, default 1.'),
}).refine(v => !!v.start === !!v.end && (v.sessionId !== undefined || v.start !== undefined),
  'Supply both start and end, or a sessionId.')
  .refine(v => !v.homeGeofenceId || v.groupBy !== 'total', 'Home classification requires grouped results.')
  .refine(v => v.sessionId === undefined
    ? !v.curveBy && !v.sampleSeconds && !v.socStep
    : !v.groupBy && (!v.bucket || v.bucket === 'total') && (v.curveBy === 'soc' ? !v.sampleSeconds : !v.socStep),
  'Use grouping only for a period and matching curve options only for a single session.')

type Input = z.infer<typeof chargingSchema>

function priceRate(energy: 'added' | 'drawn') {
  const eligible = `price IS NOT NULL AND ${energy} > 0`
  return `round(sum(price) FILTER (WHERE ${eligible}) / nullif(sum(${energy}) FILTER (WHERE ${eligible}), 0), 4)`
}

// Match only the latest completed drive before each fast charge, including drives starting before the report.
const heater = `drive_ends AS (
    SELECT DISTINCT ON (end_date) id, start_date, end_date FROM public.drives
    WHERE car_id=$1 AND isfinite(start_date) AND start_date < end_date
      AND end_date BETWEEN (SELECT min(start_date) FROM sessions WHERE fast) - $5::int * interval '1 minute'
                       AND (SELECT max(start_date) FROM sessions WHERE fast)
    ORDER BY end_date, id DESC
  ), timeline AS (
    SELECT id, t, max(t) FILTER (WHERE id IS NULL) OVER (ORDER BY t) AS previous_end
    FROM (SELECT id, start_date AS t FROM sessions WHERE fast
      UNION ALL SELECT NULL, end_date FROM drive_ends) events
  ), preceding AS (
    SELECT t.id, t.t AS charge_start, d.id AS drive_id, d.end_date,
      greatest(d.start_date, t.t - $5::int * interval '1 minute') AS lo
    FROM timeline t JOIN drive_ends d ON d.end_date=t.previous_end
    WHERE t.id IS NOT NULL AND d.end_date >= t.t - $5::int * interval '1 minute'
  ), heat AS (
    SELECT b.id, count(p.id)::int AS samples,
      count(coalesce(p.battery_heater, p.battery_heater_on))::int AS known,
      bool_or(p.battery_heater IS TRUE OR p.battery_heater_on IS TRUE) AS detected
    FROM preceding b LEFT JOIN public.positions p ON p.drive_id=b.drive_id AND p.car_id=$1
      -- The global bounds let the planner scan a date range once instead of rechecking BRIN blocks per drive.
      AND p.date BETWEEN (SELECT min(lo) FROM preceding) AND (SELECT max(end_date) FROM preceding)
      AND p.date BETWEEN b.lo AND b.end_date AND p.date < b.charge_start
    GROUP BY b.id
  )`

async function curve(read: Reader, input: Input, offset: number, limit: number) {
  const soc = input.curveBy === 'soc'
  const axis = soc ? 'c.battery_level' : 'extract(epoch FROM c.date-s.start_date)'
  const step = soc ? input.socStep ?? 1 : input.sampleSeconds ?? 60
  return read({ values: [input.carId, input.sessionId, step, limit + 1, offset], limit: limit + 1,
    text: `WITH points AS (
      SELECT DISTINCT ON (floor(${axis} / $3::numeric)) c.id, c.date,
        CASE WHEN c.battery_level BETWEEN 0 AND 100 THEN c.battery_level END AS "batteryLevel",
        CASE WHEN c.charger_power >= 0 THEN c.charger_power END AS "chargerPowerKw",
        CASE WHEN c.charger_voltage >= 0 THEN c.charger_voltage END AS "chargerVoltageV",
        CASE WHEN c.charger_actual_current >= 0 THEN c.charger_actual_current END AS "chargerActualCurrentA"
      FROM public.charges c JOIN public.charging_processes s ON c.charging_process_id=s.id
      WHERE s.car_id=$1 AND s.id=$2 AND c.date BETWEEN s.start_date AND s.end_date
        ${soc ? 'AND c.battery_level BETWEEN 0 AND 100' : ''}
      ORDER BY floor(${axis} / $3::numeric), c.date, c.id
    ) SELECT date, "batteryLevel", "chargerPowerKw", "chargerVoltageV", "chargerActualCurrentA"
      FROM points ORDER BY date, id LIMIT $4 OFFSET $5` })
}

export async function chargingAnalysis(read: Reader, client: Principal, input: Input) {
  const { carId, start, end, sessionId, bucket = 'total', groupBy = 'type', lookbackMinutes = 30 } = input
  const timeZone = bucket === 'total' ? 'UTC' : input.timeZone ?? 'UTC'
  if (start && end) period({ start, end })
  const page = reportPage('charging_analysis', input, client)
  const home = input.homeGeofenceId
  if ((groupBy === 'geofence' || home) && !client.scopes.includes('location')) throw new QueryError('Location access required.')
  const location = groupBy === 'geofence' || (sessionId !== undefined && client.scopes.includes('location'))
  const brand = groupBy === 'brand' || sessionId !== undefined
  const dimension = groupBy === 'total' ? 'NULL::jsonb' : `jsonb_build_object(
    'type', CASE WHEN fast THEN 'fast' WHEN NOT fast THEN 'non_fast' ELSE 'unknown' END
    ${brand ? ", 'brand', brand" : ''}
    ${location ? ", 'geofenceId', geofence_id, 'geofence', (SELECT name FROM public.geofences WHERE id=s.geofence_id)" : ''}
    ${home ? ", 'home', geofence_id=$10::int" : ''}
    ${sessionId ? `, 'sessionId', s.id, 'start', replace(start_date::text,' ','T')||'Z', 'end', replace(end_date::text,' ','T')||'Z',
       'preconditioning', conditioning` : ''})`
  const raw = await read({ limit: page.limit + 2, values: [carId, start ?? null, end ?? null, sessionId ?? null,
    lookbackMinutes, bucket === 'total' ? null : bucket, timeZone, page.limit + 1, sessionId ? 0 : page.offset, ...(home ? [home] : [])],
    text: `WITH selected AS (
      SELECT id, start_date, end_date, isfinite(start_date) AND isfinite(end_date) AND end_date > start_date AS done,
        CASE WHEN charge_energy_added BETWEEN 0 AND 999999.99 THEN charge_energy_added END AS added,
        CASE WHEN charge_energy_used BETWEEN 0 AND 999999.99 THEN charge_energy_used END AS drawn,
        CASE WHEN abs(cost) < 'Infinity' THEN cost END AS price, cost IS NULL AS missing_cost
        ${location || home ? ', geofence_id' : ''}
      FROM public.charging_processes WHERE car_id=$1 AND ($4::int IS NULL OR id=$4)
        AND ($2::timestamp IS NULL OR (start_date >= $2 AND start_date < $3))
    ), samples AS (
      SELECT s.id, c.fast_charger_present, c.battery_level, c.charger_power, c.charger_voltage, c.charger_actual_current
        ${brand ? ", nullif(btrim(c.fast_charger_brand),'') AS raw_brand" : ''}
      FROM selected s JOIN public.charges c ON c.charging_process_id=s.id AND c.date BETWEEN s.start_date AND s.end_date
      WHERE s.done
    ), ${brand ? `labels AS MATERIALIZED (
      SELECT raw_brand, CASE WHEN raw_brand ~* $tmcp$${sensitiveValue.source}$tmcp$ THEN '[redacted]' ELSE raw_brand END AS brand
      FROM (SELECT DISTINCT raw_brand FROM samples WHERE raw_brand IS NOT NULL) names
    ),` : ''} flags AS (
      SELECT id, count(*) AS raw, count(*) FILTER (WHERE battery_level BETWEEN 0 AND 100) AS soc,
        count(fast_charger_present) AS known_flags, count(*) FILTER (WHERE charger_power >= 0) AS power,
        count(*) FILTER (WHERE charger_voltage >= 0) AS voltage, count(*) FILTER (WHERE charger_actual_current >= 0) AS current_samples,
        bool_or(fast_charger_present) AS fast, NOT bool_and(fast_charger_present) AS nonfast
        ${brand ? ", CASE WHEN min(brand) <> max(brand) THEN '[mixed]' ELSE min(brand) END AS brand" : ''}
      FROM samples ${brand ? 'LEFT JOIN labels USING (raw_brand)' : ''} GROUP BY id
    ), sessions AS (
      SELECT * FROM selected LEFT JOIN flags USING (id) WHERE done
    ), ${heater}, evidence AS (
      SELECT s.*, h.samples, h.known, CASE WHEN fast THEN CASE WHEN h.detected THEN 'detected'
        WHEN h.known > 0 THEN 'not_detected' ELSE 'unknown' END END AS conditioning
      FROM sessions s LEFT JOIN heat h ON h.id=s.id
    ), prepared AS (
      SELECT *, ${dimension} AS dimension,
        CASE WHEN $6::text IS NOT NULL THEN ${calendar('start_date', '$6::text', '$7::text')} END AS bucket
      FROM evidence s
    ), grouped AS (
      SELECT grouping(bucket, dimension) AS grand, bucket, dimension, count(*)::int AS sessions,
        sum(added) AS "addedKwh", sum(drawn) AS "drawnKwh", sum(price) AS cost,
        ${priceRate('added')} AS "costPerAddedKwh", ${priceRate('drawn')} AS "costPerDrawnKwh",
        round(100 * sum(added) FILTER (WHERE drawn > 0) /
          nullif(sum(drawn) FILTER (WHERE added IS NOT NULL AND drawn > 0), 0), 2)::float8 AS "efficiencyPercent",
        round(100 * sum(added) FILTER (WHERE drawn > 0 AND added <= drawn) /
          nullif(sum(drawn) FILTER (WHERE drawn > 0 AND added <= drawn), 0), 2)::float8 AS "validatedEfficiencyPercent",
        jsonb_build_object(
          'cost', CASE WHEN count(*)=0 THEN 'none' WHEN bool_or(NOT missing_cost AND price IS NULL) THEN 'invalid'
            WHEN count(price)=0 THEN 'missing' WHEN bool_or(missing_cost) THEN 'partial' ELSE 'complete' END,
          'missingCost', count(*) FILTER (WHERE missing_cost), 'priced', count(price),
          'added', count(added), 'drawn', count(drawn), 'pricedAdded', count(price) FILTER (WHERE added > 0),
          'pricedDrawn', count(price) FILTER (WHERE drawn > 0),
          'efficiencyPairs', count(added) FILTER (WHERE drawn > 0),
          'validatedPairs', count(*) FILTER (WHERE drawn > 0 AND added <= drawn),
          'aboveInput', count(*) FILTER (WHERE added > drawn AND drawn > 0),
          'chargeSamples', coalesce(sum(raw),0), 'socSamples', coalesce(sum(soc),0),
          'knownFastSamples', coalesce(sum(known_flags),0), 'powerSamples', coalesce(sum(power),0),
          'voltageSamples', coalesce(sum(voltage),0), 'currentSamples', coalesce(sum(current_samples),0),
          'unknownType', count(*) FILTER (WHERE fast IS NULL), 'mixedFlags', count(*) FILTER (WHERE fast AND nonfast),
          'preconditioning', jsonb_build_object(
            'detected', count(*) FILTER (WHERE conditioning='detected'),
            'not_detected', count(*) FILTER (WHERE conditioning='not_detected'),
            'unknown', count(*) FILTER (WHERE conditioning='unknown'),
            'samples', coalesce(sum(samples),0), 'knownSamples', coalesce(sum(known),0))) AS coverage
      FROM prepared GROUP BY GROUPING SETS ((bucket,dimension), ())
    )
    SELECT *, (SELECT count(*)::int FROM selected WHERE end_date IS NULL) AS open,
      (SELECT count(*)::int FROM selected WHERE end_date IS NOT NULL AND NOT done) AS invalid
    FROM (SELECT * FROM grouped WHERE grand <> 0
      UNION ALL (SELECT * FROM grouped WHERE grand=0 ORDER BY bucket DESC, dimension LIMIT $8 OFFSET $9)
    ) result ORDER BY grand DESC, bucket DESC, dimension` })
  const [{ grand, bucket: _b, dimension: _d, coverage: counts, open, invalid, ...totals }, ...groups] = raw
  const coverage = { ...counts as Row, completed: totals.sessions, open, invalid }
  const basis = 'Completed charges by start. Cost rates and efficiencies use matched sums. Efficiency includes above-input pairs. Validated efficiency excludes them as in consumption_report. Any true fast flag yields fast. Only false flags yield non_fast. Missing flags yield unknown. Home requires a known place. Heater activity on the preceding drive is a proxy for preconditioning. Missing evidence yields unknown.'
  const common = { carId, start, end, lookbackMinutes, totals, coverage, basis }
  if (sessionId) {
    if (!groups.length) throw new QueryError('Completed session unavailable in this selection.')
    const { curveBy = 'time', sampleSeconds = 60, socStep = 1 } = input
    const points = await curve(read, input, page.offset, page.limit)
    return { ...common, session: mask(groups[0].dimension), curveBy, ...(curveBy === 'time' ? { sampleSeconds } : { socStep }),
      ...page.finish(points), sampling: 'First recorded row by timestamp and ID per bin. Time bins start at the session. SOC bins start at 0%. Missing SOC is excluded only in SOC mode.' }
  }
  return { ...common, groupBy, bucket, timeZone,
    ...page.finish(groups.map(({ grand, open, invalid, ...row }) => row)) }
}
