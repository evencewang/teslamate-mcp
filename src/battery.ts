import { z } from 'zod'
import { calendar, period } from './analysis.ts'
import type { Principal } from './auth.ts'
import { periodSchema } from './data.ts'
import type { Reader } from './db.ts'
import { aggregateSchema, QueryError } from './query.ts'

export const batterySchema = periodSchema.extend({
  bucket: z.literal('month').optional(),
  timeZone: aggregateSchema.shape.timeZone,
  baselineKwh: z.number().positive().max(1000).optional()
    .describe('Known usable capacity when new. Defaults to the highest qualifying estimate through each period.'),
})

// Mid-month anchors stay in the intended local month even across date-line offsets.
const months = `SELECT ${calendar('anchor', '$4::text', '$5::text')} AS bucket
  FROM generate_series(
    date_trunc('month', $2::timestamp AT TIME ZONE 'UTC' AT TIME ZONE $5) + INTERVAL '14 days',
    date_trunc('month', ($3::timestamp - INTERVAL '1 microsecond') AT TIME ZONE 'UTC' AT TIME ZONE $5) + INTERVAL '14 days',
    INTERVAL '1 month') AS series(anchor) LIMIT 121`

const ranges = `CASE WHEN p.rated_battery_range_km > 0 AND p.rated_battery_range_km <= 9999.99
    THEN p.rated_battery_range_km * 100 / p.usable_battery_level END AS rated,
  CASE WHEN p.ideal_battery_range_km > 0 AND p.ideal_battery_range_km <= 9999.99
    THEN p.ideal_battery_range_km * 100 / p.usable_battery_level END AS ideal`
const observed = `p.date >= w.lo AND p.date < w.hi AND p.usable_battery_level BETWEEN 1 AND 100 AND
  ((p.rated_battery_range_km > 0 AND p.rated_battery_range_km <= 9999.99)
    OR (p.ideal_battery_range_km > 0 AND p.ideal_battery_range_km <= 9999.99))`

function distribution(field: 'capacity' | 'rated' | 'ideal') {
  return `json_build_object('count', count(${field}), 'min', min(${field}),
    'median', percentile_cont(0.5) WITHIN GROUP (ORDER BY ${field}::float8), 'max', max(${field}))`
}

export async function batteryHealth(read: Reader, client: Principal, input: z.infer<typeof batterySchema>) {
  if (!client.scopes.includes('history')) throw new QueryError('History access required.')
  period(input)
  const { carId, start, end, bucket, timeZone = 'UTC', baselineKwh } = input
  const results = await read({
    values: bucket ? [carId, start, end, bucket, timeZone] : [carId, start, end],
    limit: 121,
    text: `WITH markers AS (${bucket ? months : 'SELECT NULL::timestamp AS bucket'}),
    windows AS (
      SELECT bucket, greatest(bucket, $2::timestamp) AS lo,
        lead(bucket, 1, $3::timestamp) OVER (ORDER BY bucket) AS hi FROM markers
    ), sessions AS MATERIALIZED (
      SELECT s.id, s.end_date, ${ranges},
        CASE WHEN s.end_date > s.start_date AND s.charge_energy_added > 0 AND s.charge_energy_added <= 999999.99
          THEN s.charge_energy_added END AS added,
        CASE WHEN s.end_date > s.start_date AND s.duration_min > 10 AND s.end_battery_level BETWEEN 0 AND 95
          AND s.charge_energy_added > 0 AND s.charge_energy_added <= 999999.99
          AND s.start_rated_range_km >= 0 AND s.end_rated_range_km <= 9999.99
          AND s.end_rated_range_km > s.start_rated_range_km
          THEN round(s.charge_energy_added / (s.end_rated_range_km - s.start_rated_range_km), 3) END AS ratio
      FROM public.charging_processes s
      LEFT JOIN LATERAL (
        SELECT usable_battery_level, rated_battery_range_km, ideal_battery_range_km FROM public.charges
        WHERE charging_process_id = s.id AND usable_battery_level BETWEEN 1 AND 100
          AND date BETWEEN s.start_date AND s.end_date ORDER BY date DESC, id DESC LIMIT 1
      ) p ON true
      WHERE s.car_id = $1 AND s.end_date < $3
    )
    SELECT w.bucket, w.lo, w.hi, f.factor::float8, cal.votes, history.peak::float8, stats.*,
      latest.date, latest.source, latest.rated::float8, latest.ideal::float8
    FROM windows w JOIN public.cars car ON car.id = $1
    LEFT JOIN LATERAL (
      SELECT ratio, count(*)::int AS votes FROM sessions WHERE end_date < w.hi AND ratio > 0
      GROUP BY ratio ORDER BY votes DESC, ratio LIMIT 1
    ) cal ON true
    CROSS JOIN LATERAL (
      SELECT coalesce(cal.ratio, CASE WHEN car.efficiency > 0 AND car.efficiency < 'Infinity'::float8
        THEN car.efficiency::numeric END) AS factor
    ) f
    CROSS JOIN LATERAL (
      SELECT max(rated) * f.factor AS peak FROM sessions WHERE end_date < w.hi AND added >= 100 * f.factor
    ) history
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS completed, count(added)::int AS valid_energy,
        count(*) FILTER (WHERE eligible)::int AS qualifying,
        count(capacity) FILTER (WHERE rank <= 10)::int AS recent,
        (avg(capacity) FILTER (WHERE rank <= 10))::float8 AS current_kwh,
        ${distribution('capacity')} AS capacity_stats, ${distribution('rated')} AS rated_stats,
        ${distribution('ideal')} AS ideal_stats
      FROM (
        SELECT added, eligible, CASE WHEN eligible THEN rated * f.factor END AS capacity,
          CASE WHEN eligible THEN rated END AS rated, CASE WHEN eligible THEN ideal END AS ideal,
          row_number() OVER (PARTITION BY eligible ORDER BY end_date DESC, id DESC) AS rank
        FROM sessions CROSS JOIN LATERAL (SELECT added >= 100 * f.factor AS eligible) gate
        WHERE end_date >= w.lo AND end_date < w.hi
      ) estimates
    ) stats
    LEFT JOIN LATERAL (
      (SELECT p.date, CASE WHEN d.id IS NULL THEN 'position' ELSE 'drive_position' END AS source, ${ranges}
       FROM public.positions p LEFT JOIN public.drives d ON d.id = p.drive_id AND d.car_id = p.car_id
       WHERE p.car_id = $1 AND ${observed} ORDER BY p.date DESC, p.id DESC LIMIT 1)
      UNION ALL
      (SELECT p.date, 'charge' AS source, ${ranges}
       FROM public.charges p JOIN public.charging_processes s ON p.charging_process_id = s.id
       WHERE s.car_id = $1 AND s.start_date < w.hi AND (s.end_date IS NULL OR s.end_date >= w.lo)
         AND p.date >= s.start_date AND (s.end_date IS NULL OR p.date <= s.end_date)
         AND ${observed} ORDER BY p.date DESC, p.id DESC LIMIT 1)
      ORDER BY date DESC, source LIMIT 1
    ) latest ON true
    ORDER BY w.lo DESC LIMIT 121`,
  })
  if (!results.length) throw new QueryError('Vehicle unavailable.')
  if (results.length > 120) throw new QueryError('Request at most 120 calendar months per battery report.')

  const rows = results.map(r => {
    const baseline = baselineKwh ?? r.peak
    const current = r.current_kwh
    const comparable = typeof baseline === 'number' && baseline > 0 && typeof current === 'number'
    const samples = (r.capacity_stats as { count: number }).count
    const completed = Number(r.completed), qualifying = Number(r.qualifying)
    const supported = r.recent === 10 && Number(r.votes) >= 2 && comparable && current <= baseline
    return { bucket: r.bucket, start: r.lo, end: r.hi, efficiencyKwhPerKm: r.factor,
      efficiencySource: r.votes ? 'charging_processes' : r.factor ? 'cars.efficiency' : null,
      usableCapacityKwh: current, baselineKwh: baseline,
      degradationPercent: comparable ? Math.max(0, 100 - current * 100 / baseline) : null,
      capacityKwh: r.capacity_stats, projectedRatedKm: r.rated_stats, projectedIdealKm: r.ideal_stats,
      latest: r.date ? { date: r.date, source: r.source, projectedRatedKm: r.rated, projectedIdealKm: r.ideal } : null,
      coverage: { completed, qualifying, samples, excluded: completed - qualifying,
        invalidSessionOrEnergy: completed - Number(r.valid_energy), missingCapacity: qualifying - samples,
        recentSamples: r.recent, calibrationMatches: r.votes ?? 0,
        aboveBaseline: comparable ? current > baseline : null,
        confidence: !comparable ? 'none' : supported ? 'supported' : 'limited' },
    }
  })
  return { carId, start, end, bucket: bucket ?? null, timeZone, rows,
    baselineSource: baselineKwh ? 'supplied' : 'observed_peak',
    coverage: { completed: rows.reduce((n, r) => n + r.coverage.completed, 0),
      samples: rows.reduce((n, r) => n + r.coverage.samples, 0),
      periodsWithoutCapacity: rows.filter(r => r.usableCapacityKwh === null).length },
    basis: 'Sessions ending in each UTC interval. Projected range = range × 100 / usable SOC. Capacity uses the final positive usable SOC per session and the historical modal kWh per rated km through each interval, falling back to current cars.efficiency. Sessions require added kWh >= 100 × factor. Current capacity averages valid samples from the last 10 qualifying sessions in the interval. Degradation uses the supplied baseline or historical peak through the interval and floors at zero. Confidence reflects coverage, supported with 10 valid recent samples, at least 2 matching calibrations and no baseline overshoot. Latest projections use the newest valid charge or position independently of session eligibility.' }
}
