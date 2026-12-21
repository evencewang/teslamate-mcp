import { z } from 'zod'
import { calendar, paging, period, reportPage } from './analysis.ts'
import type { Principal } from './auth.ts'
import { rowId } from './changes.ts'
import { periodSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { cachedAddresses, clusterPlaces, validPosition } from './places.ts'
import { aggregateSchema, QueryError } from './query.ts'

export const efficiencySchema = periodSchema.partial({ start: true, end: true }).extend({
  ...paging,
  driveId: rowId.optional().describe('One completed drive in this car. Omit dates, bucket and timeZone. Defaults to grouping by drive.'),
  compareBaseline: z.boolean().optional().describe('Compare rated Wh/km with the preceding 365 days in matching temperature and speed bands. Requires at least three prior drives per band.'),
  groupBy: z.enum(['total', 'drive', 'temperature', 'speed', 'elevation', 'geofence', 'route', 'route_cluster']).optional()
    .describe('Elevation uses ascent m/km. Geofence, route by recorded places and route_cluster by nearby start and end coordinates require location.'),
  radiusMeters: z.int().min(1).max(4999).optional().describe('Only route_cluster. Match each endpoint within this radius, default 150 m.'),
  splitByTemperature: z.boolean().optional().describe('Only route_cluster. Split each direction by outside temperature band in °C.'),
  bucket: z.enum(['day', 'week', 'month']).optional(),
  timeZone: aggregateSchema.shape.timeZone,
  minDistanceKm: z.number().min(0).max(1000).optional().describe('Exclude shorter drives, default 1 km.'),
}).refine(v => v.driveId === undefined ? !!v.start && !!v.end : !v.start && !v.end && !v.bucket && !v.timeZone,
  'Supply start and end, or driveId without dates or calendar settings.')
  .refine(v => v.groupBy === 'route_cluster' || (v.radiusMeters === undefined && v.splitByTemperature === undefined),
    'radiusMeters and splitByTemperature require groupBy route_cluster.')

const driveTarget = (single: boolean) => single ? 'd.id = $2' : 'd.start_date >= $2 AND d.start_date < $3'

// $1 selects a car. The remaining parameters select a drive ID or a UTC start window.
export function driveFacts(location = false, single = false, compareBaseline = false) {
  const target = driveTarget(single)
  const cutoff = single ? '(SELECT start_date FROM public.drives WHERE car_id = $1 AND id = $2)' : '$2::timestamp'
  const delta = (basis: 'rated' | 'ideal') => `CASE WHEN d.start_${basis}_range_km BETWEEN 0 AND 9999.99
    AND d.end_${basis}_range_km BETWEEN 0 AND 9999.99 THEN d.start_${basis}_range_km - d.end_${basis}_range_km END`
  return `facts AS (SELECT d.id, d.start_date, d.end_date,
    CASE WHEN isfinite(d.start_date) AND isfinite(d.end_date) AND d.end_date > d.start_date THEN extract(epoch FROM d.end_date - d.start_date) END AS seconds,
    CASE WHEN d.distance > 0 AND d.distance < 'Infinity' THEN d.distance::numeric END AS km,
    CASE WHEN c.efficiency > 0 AND c.efficiency < 'Infinity' THEN c.efficiency::numeric END AS factor,
    ${delta('rated')} AS rated, ${delta('ideal')} AS ideal,
    d.outside_temp_avg AS temp, d.ascent, d.descent, d.speed_max, d.power_max, d.power_min
    ${location ? ', d.start_geofence_id, d.end_geofence_id, d.start_address_id, d.end_address_id' : ''}
    ${compareBaseline ? `, (${target}) AS target` : ''}
    FROM public.drives d JOIN public.cars c ON c.id = d.car_id
    ${compareBaseline ? `CROSS JOIN (SELECT ${cutoff} AS boundary) ref` : ''}
    WHERE d.car_id = $1 AND (${target}
      ${compareBaseline ? `OR (d.start_date >= boundary - interval '365 days' AND d.start_date < boundary AND d.end_date <= boundary)` : ''})
  ), ordered AS (
    SELECT *, max(end_date) FILTER (WHERE seconds IS NOT NULL)
      OVER (ORDER BY start_date, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end
    FROM facts
  ), marked AS (
    SELECT *, seconds IS NOT NULL AND (prior_end IS NULL OR start_date >= prior_end) AS usable FROM ordered
  )`
}

export function place(side: 'start' | 'end', geofenceOnly = false) {
  return `CASE WHEN ${side}_geofence_id IS NOT NULL THEN
    jsonb_build_object('geofenceId', ${side}_geofence_id, 'name',
      (SELECT name FROM public.geofences WHERE id = ${side}_geofence_id))
    ${geofenceOnly ? '' : `WHEN ${side}_address_id IS NOT NULL THEN
      jsonb_build_object('addressId', ${side}_address_id, 'address',
        (SELECT display_name FROM public.addresses WHERE id = ${side}_address_id))`} END`
}

const dimensions = {
  total: 'NULL::jsonb',
  drive: `jsonb_build_object('driveId', id, 'start', to_char(start_date, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'distanceKm', km, 'ascentM', ascent, 'outsideTempC', CASE WHEN temp < 'NaN' THEN temp END,
    'averageSpeedKmh', round(km * 3600 / seconds, 2))`,
  temperature: `to_jsonb(CASE WHEN temp < 0 THEN '<0' WHEN temp < 10 THEN '0–<10'
    WHEN temp <= 20 THEN '10–20' WHEN temp < 'NaN' THEN '>20' END)`,
  speed: `to_jsonb(CASE WHEN km IS NULL OR seconds IS NULL THEN NULL
    WHEN km * 3600 < 30 * seconds THEN '<30' WHEN km * 3600 < 60 * seconds THEN '30–<60'
    WHEN km * 3600 < 90 * seconds THEN '60–<90' ELSE '>=90' END)`,
  elevation: `to_jsonb(CASE WHEN km IS NULL OR ascent IS NULL OR ascent < 0 THEN NULL
    WHEN ascent < 5 * km THEN '<5' WHEN ascent < 15 * km THEN '5–<15' ELSE '>=15' END)`,
  geofence: place('end', true),
  route: `jsonb_build_object('from', ${place('start')}, 'to', ${place('end')})`,
}

// Assign endpoints once for the full selection. Every date and temperature bucket uses the same places.
async function routeClusters(read: Reader, values: unknown[], single: boolean, radius: number) {
  const cap = 8192
  const points = await read({ limit: 2 * (cap + 1), values: [...values], text: `
    WITH selected AS (
      SELECT id, start_position_id, end_position_id, start_address_id, end_address_id
      FROM public.drives d WHERE d.car_id = $1 AND ${driveTarget(single)} LIMIT ${cap + 1}
    )
    SELECT p.latitude, p.longitude, min(ad.id) AS "addressId",
      array_agg(d.id) FILTER (WHERE e.origin) AS origin, array_agg(d.id) FILTER (WHERE NOT e.origin) AS destination
    FROM selected d CROSS JOIN LATERAL (VALUES
      (d.start_position_id, d.start_address_id, true), (d.end_position_id, d.end_address_id, false)
    ) e(position_id, address_id, origin)
    LEFT JOIN public.positions p ON p.id = e.position_id AND ${validPosition}
    LEFT JOIN public.addresses ad ON ad.id = e.address_id AND nullif(btrim(ad.display_name), '') IS NOT NULL
    GROUP BY p.latitude, p.longitude ORDER BY count(*) DESC, p.latitude, p.longitude` })
  const { places, indices } = clusterPlaces(points, radius)
  const routes = new Map<number, { id: number; origin: number | null; destination: number | null }>()
  for (const [i, point] of points.entries()) {
    for (const side of ['origin', 'destination'] as const) {
      for (const id of (point[side] as number[] | null) ?? []) {
        const pair = routes.get(id) ?? { id, origin: null, destination: null }
        pair[side] = indices[i]
        routes.set(id, pair)
      }
    }
  }
  if (routes.size > cap) throw new QueryError(`More than ${cap} drives for route clustering. Narrow the period.`)
  return { places, pairs: JSON.stringify([...routes.values()]) }
}

function metrics(basis: 'rated' | 'ideal') {
  const kwh = `sum(${basis} * factor) FILTER (WHERE valid AND ${basis} >= 0)`
  const km = `sum(km) FILTER (WHERE valid AND ${basis} >= 0)`
  return `jsonb_build_object(
    'matchedDrives', count(*) FILTER (WHERE valid AND ${basis} >= 0),
    'distanceKm', ${km}, 'totalKwh', round(${kwh}, 6),
    'whPerKm', round(1000 * ${kwh} / NULLIF(${km}, 0), 2),
    'negativeDelta', count(*) FILTER (WHERE ${basis} < 0),
    'zeroDelta', count(*) FILTER (WHERE ${basis} = 0),
    'missingRange', count(*) FILTER (WHERE ${basis} IS NULL)) AS ${basis}`
}

// Apply each historical band rate to its matched target distance before aggregating.
const baseline = `history AS (
    SELECT temperature_band, speed_band, count(*) AS support,
      CASE WHEN count(*) >= 3 AND sum(rated) > 0 THEN sum(rated * factor) / sum(km) END AS rate
    FROM eligible WHERE NOT target AND valid AND rated >= 0 AND temperature_band IS NOT NULL
    GROUP BY temperature_band, speed_band
  ), compared AS (
    SELECT *, CASE WHEN valid AND rated >= 0 THEN km * rate END AS expected
    FROM eligible LEFT JOIN history USING (temperature_band, speed_band) WHERE target
  )`

const comparison = `jsonb_build_object(
    'matchedDrives', count(expected), 'distanceKm', sum(km) FILTER (WHERE expected IS NOT NULL),
    'observedWhPerKm', round(1000 * sum(rated * factor) FILTER (WHERE expected IS NOT NULL)
      / sum(km) FILTER (WHERE expected IS NOT NULL), 2),
    'expectedWhPerKm', round(1000 * sum(expected) / sum(km) FILTER (WHERE expected IS NOT NULL), 2),
    'changePercent', round(100 * (sum(rated * factor) FILTER (WHERE expected IS NOT NULL) / nullif(sum(expected),0) - 1), 2),
    'minHistoryDrives', min(coalesce(support,0)) FILTER (WHERE valid AND rated >= 0 AND temperature_band IS NOT NULL),
    'unknownBand', count(*) FILTER (WHERE valid AND rated >= 0 AND temperature_band IS NULL),
    'insufficientHistory', count(*) FILTER (WHERE valid AND rated >= 0 AND temperature_band IS NOT NULL AND rate IS NULL)
  ) AS baseline`

export async function efficiencyAnalysis(read: Reader, client: Principal, input: z.infer<typeof efficiencySchema>) {
  const { carId, start, end, driveId, compareBaseline, minDistanceKm = 1, bucket, timeZone = 'UTC',
    groupBy = driveId ? 'drive' : 'total', radiusMeters = 150, splitByTemperature = false } = input
  if (start && end) period({ start, end, bucket, timeZone: input.timeZone })
  const { limit, offset, finish } = reportPage('efficiency_analysis', input, client)
  const location = groupBy === 'geofence' || groupBy === 'route'
  if ((location || groupBy === 'route_cluster') && !client.scopes.includes('location')) throw new QueryError('Location access required.')
  const values: unknown[] = driveId ? [carId, driveId] : [carId, start, end]
  const routes = groupBy === 'route_cluster' ? await routeClusters(read, values, !!driveId, radiusMeters) : null
  const bind = (v: unknown) => '$' + values.push(v)
  const min = bind(minDistanceKm), group = bind(groupBy)
  const bucketSql = bucket ? calendar('start_date', bind(bucket), bind(timeZone)) : 'NULL::timestamp'
  const dimension = groupBy === 'route_cluster' ? `CASE WHEN origin IS NOT NULL AND destination IS NOT NULL
    THEN jsonb_build_object('from', origin, 'to', destination${splitByTemperature ? ", 'temperature', " + dimensions.temperature : ''}) END`
    : dimensions[groupBy]
  const order = routes ? 'bucket DESC, drives DESC, dimension' : 'bucket DESC, dimension'
  const raw = await read({
    text: `WITH ${driveFacts(location, !!driveId, compareBaseline)}, eligible AS (
      SELECT *, usable AND km >= ${min} AND factor IS NOT NULL AS valid
        ${compareBaseline ? `, ${dimensions.temperature} AS temperature_band, ${dimensions.speed} AS speed_band` : ''}
      FROM marked
    ), ${compareBaseline ? baseline + ',' : ''} prepared AS (
      SELECT *, ${bucketSql} AS bucket, ${dimension} AS dimension FROM ${compareBaseline ? 'compared' : 'eligible'}
      ${routes ? `LEFT JOIN jsonb_to_recordset(${bind(routes.pairs)}) AS r(id integer, origin integer, destination integer) USING (id)` : ''}
    ), grouped AS (
      SELECT grouping(bucket, dimension) AS grand, bucket, dimension, count(*)::int AS drives,
        ${metrics('rated')}, ${metrics('ideal')},
        ${compareBaseline ? comparison + ',' : ''}
        jsonb_build_object('open', count(*) FILTER (WHERE end_date IS NULL),
          'invalidDuration', count(*) FILTER (WHERE end_date IS NOT NULL AND seconds IS NULL),
          'overlapping', count(*) FILTER (WHERE NOT usable AND seconds IS NOT NULL),
          'missingOrInvalidDistance', count(*) FILTER (WHERE km IS NULL),
          'short', count(*) FILTER (WHERE km < ${min}),
          'missingOrInvalidEfficiency', count(*) FILTER (WHERE factor IS NULL),
          ${routes ? `'missingStart', count(*) FILTER (WHERE origin IS NULL),
          'missingEnd', count(*) FILTER (WHERE destination IS NULL),
          'missingEndpoints', count(*) FILTER (WHERE dimension IS NULL),
          'clusteredDrives', count(dimension),` : ''}
          ${routes && splitByTemperature ? "'missingTemperature', count(*) FILTER (WHERE temp IS NULL OR temp = 'NaN')," : ''}
          'unknownGroup', count(*) FILTER (WHERE (dimension IS NULL AND ${group}::text <> 'total')
            OR (${group}='route' AND (dimension->>'from' IS NULL OR dimension->>'to' IS NULL)))) AS coverage
      FROM prepared GROUP BY GROUPING SETS ((bucket, dimension), ())
    )
    SELECT * FROM grouped WHERE grand <> 0
    UNION ALL (SELECT * FROM grouped WHERE grand = 0 ORDER BY ${order} LIMIT ${bind(limit+1)} OFFSET ${bind(offset)})
    ORDER BY grand DESC, ${order}`,
    values, limit: limit + 2,
  })
  const [{ grand: _, bucket: _b, dimension: _d, ...totals }, ...rows] = raw
  const quality = totals.coverage as Row
  if (driveId && (!totals.drives || quality.open || quality.invalidDuration)) throw new QueryError('Completed drive unavailable for this car.')
  if (routes) {
    const groups = rows.slice(0, limit).map(row => row.dimension as Row | null).filter(d => d != null)
    const at = (index: unknown) => routes.places[Number(index)]
    const label = await cachedAddresses(read, groups.flatMap(d => [at(d.from), at(d.to)]))
    for (const d of groups) {
      d.from = label(at(d.from))
      d.to = label(at(d.to))
    }
  }
  return { carId, ...(driveId ? { driveId } : { start, end }), groupBy, bucket: bucket ?? null, timeZone, minDistanceKm,
    ...(routes && { radiusMeters, splitByTemperature }),
    ...finish(rows.map(({ grand, ...rest }) => rest)), totals,
    coverage: { ...quality, drives: totals.drives, ...(compareBaseline ? { baselineMatched: (totals.baseline as Row).matchedDrives } : {}),
      ratedMatched: (totals.rated as Row).matchedDrives, idealMatched: (totals.ideal as Row).matchedDrives },
    basis: (driveId ? 'Single completed drive. ' : 'Completed drives starting in [start,end). ') +
      'Net range loss × current cars.efficiency estimates battery kWh. Each range uses its own matched km. Negative changes are excluded, zero changes flagged. Groups use °C, elapsed km/h or ascent m/km. Null groups have missing data. Quality counts can overlap.' +
      (routes ? ' Routes pair nearby start and end points in order. Nearest anchors use the most frequent points in the selected window. Cached labels may be from nearby members. Matching endpoints do not guarantee the same path.' : '') +
      (compareBaseline ? ' Baseline uses this car’s previous 365 days before the selection start, with at least three eligible drives and a positive rated Wh/km per temperature and speed band. Observed and expected rates use the same target km. Positive change means higher consumption.' : '') }
}
