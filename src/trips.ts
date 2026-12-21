import { z } from 'zod'
import { detailOptions, paging, period, reportPage, validDetails } from './analysis.ts'
import type { Principal } from './auth.ts'
import type { Reader, Row } from './db.ts'
import { driveFacts, place } from './drives.ts'
import { periodSchema } from './data.ts'
import { QueryError } from './query.ts'
import type { TagStore } from './tags.ts'

export const tripsSchema = periodSchema.extend({
  ...paging,
  ...detailOptions('Return the longest trips by fully measured km alongside totals. Omit paging.'),
  maxGapMinutes: z.int().min(0).max(1440).optional().describe('Join consecutive drives up to and including this gap. Default 20 minutes.'),
}).refine(validDetails, 'Use paging only with ordinary rows. topOutliers replaces ordinary rows.')

export async function tripGroups(read: Reader, client: Principal, input: z.infer<typeof tripsSchema>, store?: TagStore) {
  const { carId, start, end, maxGapMinutes = 20, topOutliers } = input
  period(input)
  const { limit, offset, finish } = reportPage('trip_groups', input, client)
  const paged = input.includeRows !== false && !topOutliers
  const take = topOutliers ?? (paged ? limit : 0)
  const order = topOutliers ? 'distance DESC, trip DESC' : 'trip DESC'
  const location = take && client.scopes.includes('location')
  const tags = take && client.scopes.includes('tags:read') ? store : undefined
  const locations = location ? `, (SELECT ${place('start')} FROM public.drives WHERE id = t.ids[1]) AS "startPlace",
    (SELECT ${place('end')} FROM public.drives WHERE id = t.ids[t.n]) AS "endPlace"` : ''
  const raw = await read({
    text: `WITH ${driveFacts()}, numbered AS (
      SELECT *, CASE WHEN usable AND lag(usable) OVER w
        AND start_date - prior_end <= $4::int * INTERVAL '1 minute' THEN 0 ELSE 1 END AS new_trip
      FROM marked WINDOW w AS (ORDER BY start_date, id)
    ), grouped AS (
      SELECT *, sum(new_trip) OVER (ORDER BY start_date, id) AS trip FROM numbered
    ), trips AS (
      SELECT trip, min(start_date) AS start, max(end_date) AS end_time, count(*)::int AS n,
        CASE WHEN count(*) <= 2000 THEN array_agg(id ORDER BY start_date, id) END AS ids,
        ${tags ? 'CASE WHEN count(*) <= 2000 THEN array_agg(start_date::text ORDER BY start_date, id) END AS starts,' : ''}
        sum(seconds) AS active, sum(km) AS distance,
        sum(rated * factor) FILTER (WHERE rated >= 0) AS energy,
        count(km)::int AS distances, count(factor) FILTER (WHERE rated >= 0)::int AS energies
      FROM grouped WHERE usable GROUP BY trip ${topOutliers ? 'HAVING count(km) = count(*)' : ''}
      ORDER BY ${order} LIMIT $5 OFFSET $6
    ), limited AS (
      SELECT *, sum(n) OVER (ORDER BY ${order}) AS running, count(*) OVER () AS requested FROM trips
    ), quality AS (
      SELECT count(*)::int AS drives, count(*) FILTER (WHERE usable)::int AS included,
        count(*) FILTER (WHERE end_date IS NULL)::int AS open,
        count(*) FILTER (WHERE end_date IS NOT NULL AND seconds IS NULL)::int AS invalid,
        count(*) FILTER (WHERE NOT usable AND seconds IS NOT NULL)::int AS overlapping,
        count(*) FILTER (WHERE usable AND new_trip = 1)::int AS trips,
        count(km) FILTER (WHERE usable)::int AS "distanceDrives",
        count(factor) FILTER (WHERE usable AND rated >= 0)::int AS "energyDrives",
        json_build_object('stopCount', count(*) FILTER (WHERE new_trip = 0),
          'distanceKm', sum(km) FILTER (WHERE usable),
          'totalKwh', sum(rated * factor) FILTER (WHERE usable AND rated >= 0),
          'drivingSeconds', sum(seconds) FILTER (WHERE usable),
          'stopSeconds', coalesce(sum(extract(epoch FROM start_date-prior_end)) FILTER (WHERE new_trip = 0), 0)) AS totals
      FROM numbered
    )
    SELECT row_to_json(q) AS quality, t.requested, t.start, t.end_time AS "end", t.ids AS "driveIds",
      ${tags ? 't.starts,' : ''} t.n AS "driveCount", t.n - 1 AS "stopCount",
      t.distance::float8 AS "distanceKm", round(t.energy, 6)::float8 AS "totalKwh",
      t.active::float8 AS "drivingSeconds", (extract(epoch FROM t.end_time - t.start) - t.active)::float8 AS "stopSeconds",
      jsonb_build_object('distanceDrives', t.distances, 'energyDrives', t.energies) AS coverage
      ${locations}
    FROM quality q LEFT JOIN limited t ON t.running <= 2000 OR t.running = t.n ORDER BY ${order}`,
    values: [carId, start, end, maxGapMinutes, take, offset], limit,
  })
  const { totals, ...coverage } = raw[0].quality as Row
  const rows: Row[] = []
  for (const { quality, starts, requested, ...row } of raw) {
    if (row.start == null) break
    if (!row.driveIds) throw new QueryError('A trip exceeds 2,000 drives. Narrow the range or reduce maxGapMinutes.')
    if (tags) row.tags = tags.matches(client.id, carId, row.driveIds as number[], starts as string[])
    rows.push(row)
  }
  const details = finish(rows, Number(coverage.trips))
  if (topOutliers && details.rows.length < Number(raw[0].requested)) {
    throw new QueryError('Outliers exceed the result budget. Reduce topOutliers.')
  }
  return { carId, start, end, maxGapMinutes, ...(paged ? details : { rows: [], nextCursor: null }),
    ...(topOutliers ? { outliers: details.rows } : {}), coverage,
    totals: { trips: coverage.trips, driveCount: coverage.included, ...totals as Row },
    basis: 'Completed drives starting in [start,end). Newest first or ranked by fully measured distance. Open, invalid and overlapping drives break groups. Stops are gaps between drives. Active time uses timestamps. Rated-range kWh includes short hops and omits missing or negative changes. Check matched counts before using subtotals.' }
}
