import { z } from 'zod'
import { paging, period, reportPage } from './analysis.ts'
import type { Principal } from './auth.ts'
import { periodSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { cachedAddresses, clusterPlaces, validPosition } from './places.ts'
import { QueryError } from './query.ts'

export const gapsSchema = periodSchema.extend({
  ...paging,
  kind: z.enum(['all', 'missing_cost', 'unassigned', 'incomplete']).optional().describe('Default all permitted checks.'),
  radiusMeters: z.int().min(1).max(4999).optional().describe('For unassigned clusters only. Default 100 m. Requires location.'),
})

const inPeriod = 'car_id = $1 AND start_date >= $2 AND start_date < $3'

async function clusters(read: Reader, values: unknown[], radius: number) {
  const cap = 8192
  const points = await read({ limit: cap + 2, values: [...values, cap + 2], text: `
    WITH stops AS (
      SELECT end_position_id AS position_id, end_address_id AS address_id, false AS charge FROM public.drives
      WHERE ${inPeriod} AND end_date > start_date AND isfinite(end_date) AND end_geofence_id IS NULL
      UNION ALL
      SELECT position_id, address_id, true FROM public.charging_processes
      WHERE ${inPeriod} AND geofence_id IS NULL
    )
    SELECT p.latitude, p.longitude, min(ad.id) AS "addressId", count(*) FILTER (WHERE NOT charge) AS stops,
      count(*) FILTER (WHERE charge) AS charges
    FROM stops s LEFT JOIN public.positions p ON p.id = s.position_id AND ${validPosition}
    LEFT JOIN public.addresses ad ON ad.id = s.address_id AND nullif(btrim(ad.display_name), '') IS NOT NULL
    GROUP BY p.latitude, p.longitude ORDER BY count(*) DESC, p.latitude, p.longitude LIMIT $4` })
  if (points.filter(p => p.latitude != null).length > cap) {
    throw new QueryError('More than 8192 distinct unassigned coordinates. Narrow the period or choose missing_cost or incomplete.')
  }

  const { places, indices } = clusterPlaces(points, radius)
  const rows = places.map(place => ({ kind: 'unassigned', ...place, stops: 0, charges: 0, events: 0 }))
  let stops = 0, charges = 0, missingCoordinates = 0
  for (const [i, point] of points.entries()) {
    const driveCount = Number(point.stops), chargeCount = Number(point.charges)
    stops += driveCount
    charges += chargeCount
    const index = indices[i]
    if (index == null) missingCoordinates += driveCount + chargeCount
    else {
      rows[index].stops += driveCount
      rows[index].charges += chargeCount
      rows[index].events += driveCount + chargeCount
    }
  }
  rows.sort((a, b) => b.events - a.events)
  const coordinates = !stops && !charges ? 'none' : !rows.length ? 'missing' : missingCoordinates ? 'partial' : 'complete'
  return { rows, coverage: { stops, charges, coordinates, missingCoordinates, clusters: rows.length } }
}

async function sessions(read: Reader, values: unknown[], location: boolean, kind: string, offset: number, limit: number) {
  const match = kind === 'missing_cost' ? 'missing' : kind === 'incomplete' ? 'incomplete' : 'missing OR incomplete'
  const result = await read({ limit: Math.max(1, limit), values: [...values, offset, limit], text: `
    WITH events AS (
      SELECT id, true AS charge, start_date, end_date, duration_min, NULL::float8 AS distance,
        charge_energy_added AS added, charge_energy_used AS used, cost
        ${location ? ', position_id, geofence_id, address_id' : ''}
      FROM public.charging_processes WHERE ${inPeriod}
      UNION ALL
      SELECT id, false, start_date, end_date, duration_min, distance, NULL, NULL, NULL
        ${location ? ', end_position_id, end_geofence_id, end_address_id' : ''}
      FROM public.drives WHERE ${inPeriod}
    ), checked AS (
      SELECT *, charge AND cost IS NULL AS missing, array_remove(ARRAY[
        CASE WHEN end_date IS NULL THEN 'open' WHEN end_date <= start_date OR NOT isfinite(end_date) THEN 'invalid_end' END,
        CASE WHEN duration_min IS NULL OR duration_min < 0 THEN 'duration' END,
        CASE WHEN charge AND (added IS NULL OR added < 0 OR added >= 'Infinity') THEN 'energy_added' END,
        CASE WHEN charge AND (used IS NULL OR used < 0 OR used >= 'Infinity') THEN 'energy_used' END,
        CASE WHEN charge AND abs(cost) >= 'Infinity' THEN 'invalid_cost'
             WHEN charge AND cost < 0 THEN 'negative_cost' END,
        CASE WHEN NOT charge AND (distance IS NULL OR distance < 0 OR distance >= 'Infinity') THEN 'distance' END
      ], NULL) AS reasons FROM events
    ), audit AS (
      SELECT *, cardinality(reasons) > 0 AS incomplete FROM checked
    ), counts AS (
      SELECT json_build_object(
        'charges', count(*) FILTER (WHERE charge), 'drives', count(*) FILTER (WHERE NOT charge),
        'missingCost', count(*) FILTER (WHERE missing), 'incomplete', count(*) FILTER (WHERE incomplete),
        'cost', CASE WHEN count(*) FILTER (WHERE charge) = 0 THEN 'none'
          WHEN bool_or(cost < 0 OR cost >= 'Infinity') THEN 'invalid'
          WHEN count(cost) = 0 THEN 'missing' WHEN bool_or(missing) THEN 'partial' ELSE 'complete' END,
        'openCharges', count(*) FILTER (WHERE charge AND end_date IS NULL),
        'openDrives', count(*) FILTER (WHERE NOT charge AND end_date IS NULL),
        'matchingSessions', count(*) FILTER (WHERE ${match})
      ) AS coverage FROM audit
    ), page AS (
      SELECT * FROM audit WHERE ${match} ORDER BY missing DESC, start_date DESC, charge DESC, id DESC OFFSET $4 LIMIT $5
    )
    SELECT counts.coverage, a.id, CASE WHEN a.charge THEN 'charge' ELSE 'drive' END AS event,
      a.start_date AS start, CASE WHEN isfinite(a.end_date) THEN a.end_date END AS "end",
      CASE WHEN a.duration_min >= 0 THEN a.duration_min END AS "durationMinutes",
      CASE WHEN a.added >= 0 AND a.added < 'Infinity' THEN a.added END AS "energyAddedKwh",
      CASE WHEN a.used >= 0 AND a.used < 'Infinity' THEN a.used END AS "energyUsedKwh",
      CASE WHEN a.distance >= 0 AND a.distance < 'Infinity' THEN a.distance END AS "distanceKm",
      CASE WHEN abs(a.cost) < 'Infinity' THEN a.cost END AS cost,
      a.missing AS "missingCost", a.reasons AS "incompleteReasons"
      ${location ? ', p.latitude, p.longitude, a.geofence_id AS "geofenceId", g.name AS geofence, ad.display_name AS address' : ''}
    FROM counts LEFT JOIN page a ON true
    ${location ? `LEFT JOIN public.positions p ON p.id = a.position_id AND ${validPosition}
      LEFT JOIN public.geofences g ON g.id = a.geofence_id LEFT JOIN public.addresses ad ON ad.id = a.address_id` : ''}
    ORDER BY a.missing DESC, a.start_date DESC, a.charge DESC, a.id DESC` })
  const coverage = result[0].coverage as Row
  const rows = result.filter(r => r.id != null).map(({ coverage, ...r }) =>
    ({ kind: r.missingCost && kind !== 'incomplete' ? 'missing_cost' : 'incomplete', ...r }))
  return { rows, coverage }
}

export async function dataGaps(read: Reader, client: Principal, input: z.infer<typeof gapsSchema>) {
  period(input)
  const page = reportPage('data_gaps', input, client)
  const { carId, start, end, kind = 'all', radiusMeters = 100 } = input
  const location = client.scopes.includes('location')
  const places = location && (kind === 'unassigned' || kind === 'all')
  if (!location && kind === 'unassigned') throw new QueryError('Location access required.')
  if (!places && input.radiusMeters !== undefined) throw new QueryError('radiusMeters requires a location-enabled cluster report.')
  const values = [carId, start, end]
  const grouped = places ? await clusters(read, values, radiusMeters) : null
  const events = kind === 'unassigned' ? null :
    await sessions(read, values, location, kind, page.offset, page.limit)
  const rows: Row[] = events?.rows ?? []
  const sessionCount = Number(events?.coverage.matchingSessions ?? 0)
  if (grouped && rows.length < page.limit) {
    const offset = Math.max(0, page.offset - sessionCount)
    const slice = grouped.rows.slice(offset, offset + page.limit - rows.length)
    const label = await cachedAddresses(read, slice)
    rows.push(...slice.map(label))
  }
  const total = sessionCount + (grouped?.rows.length ?? 0)
  return { carId, start, end, kind, ...page.finish(rows, total),
    coverage: { ...events?.coverage, totalRows: total, ...(grouped && { unassigned: grouped.coverage }) },
    basis: 'Events starting in [start,end) UTC. Missing costs first, then other incomplete events. Missing cost includes open charges and excludes recorded zeros. Each event appears once even when incomplete.',
    ...(grouped && { radiusMeters, clustering: 'Unfenced drive ends and charge starts count separately. Nearest anchor within radius, most frequent exact points first. Address is a cached label from the anchor or a nearby member.' }),
  }
}
