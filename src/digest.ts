import { z } from 'zod'
import type { Principal } from './auth.ts'
import { periodSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { parkedIntervals, parkedStates, unobservedSeconds } from './drain.ts'
import { driveFacts, efficiencyAnalysis } from './drives.ts'
import { aggregateSchema, period, QueryError } from './query.ts'

export const digestSchema = periodSchema.extend({
  includeLocation: z.boolean().optional().describe('Attach logged parking coordinates to the longest online stretch and drain spike. Requires location.'),
  timeZone: aggregateSchema.shape.timeZone.describe('IANA zone for local tire pressure days. Default UTC.'),
})

type Input = z.infer<typeof digestSchema>

async function ledger(read: Reader, { carId, start, end }: Input) {
  const [row] = await read({ values: [carId, start, end], limit: 1,
    text: `WITH ${driveFacts()}, driving AS (
      SELECT count(*) FILTER (WHERE usable)::int AS drives, count(*) FILTER (WHERE NOT usable)::int AS skipped_drives,
        count(km) FILTER (WHERE usable)::int AS distances, sum(km) FILTER (WHERE usable)::float8 AS distance,
        sum(seconds) FILTER (WHERE usable)::float8 AS duration,
        count(*) FILTER (WHERE matched)::int AS measured, sum(km) FILTER (WHERE matched)::float8 AS matched_km,
        sum(rated * factor) FILTER (WHERE matched)::float8 AS driving_kwh,
        10 * sum(km) FILTER (WHERE matched) >= 9 * sum(km) FILTER (WHERE usable) AS enough_km
      FROM (SELECT *, usable AND km > 0 AND rated >= 0.1 AND factor > 0 AS matched FROM marked) d
    ), sessions AS (
      SELECT isfinite(end_date) AND end_date > start_date AS done, cost IS NULL AS missing,
        CASE WHEN charge_energy_added BETWEEN 0 AND 999999.99 THEN charge_energy_added END AS added,
        CASE WHEN charge_energy_used BETWEEN 0 AND 999999.99 THEN charge_energy_used END AS drawn,
        CASE WHEN cost >= 0 AND cost < 'Infinity' THEN cost END AS price
      FROM public.charging_processes WHERE car_id=$1 AND start_date >= $2 AND start_date < $3
    ), charging AS (
      SELECT count(*) FILTER (WHERE done)::int AS charges, count(*) FILTER (WHERE done IS NOT TRUE)::int AS skipped_charges,
        sum(added) FILTER (WHERE done)::float8 AS added, sum(drawn) FILTER (WHERE done)::float8 AS drawn,
        count(added) FILTER (WHERE done)::int AS added_count, count(drawn) FILTER (WHERE done)::int AS drawn_count,
        sum(price) FILTER (WHERE done) AS known_cost, count(*) FILTER (WHERE done AND missing)::int AS missing_cost,
        count(*) FILTER (WHERE done AND NOT missing AND price IS NULL)::int AS invalid_cost,
        count(*) FILTER (WHERE paired)::int AS pairs, count(price) FILTER (WHERE paired)::int AS priced_pairs,
        sum(added) FILTER (WHERE paired) / nullif(sum(drawn) FILTER (WHERE paired),0) AS efficiency,
        sum(price) FILTER (WHERE paired) / nullif(sum(drawn) FILTER (WHERE paired AND price IS NOT NULL),0) AS rate
      FROM (SELECT *, done AND added > 0 AND added <= drawn AS paired FROM sessions) c
    )
    SELECT driving.*, charging.*, greatest(timestamp '0001-01-01', $2::timestamp - interval '30 days') AS prior
    FROM driving CROSS JOIN charging WHERE EXISTS (SELECT FROM public.cars WHERE id=$1)` })
  if (!row) throw new QueryError('Vehicle unavailable.')
  return row
}

// Closed short stops count toward energy. Sleep and rate comparisons use gaps of at least an hour.
async function parked(read: Reader, { carId, start, end, includeLocation }: Input, prior: unknown, location: boolean) {
  const point = includeLocation ? ', parked_at AS "parkedAt"' : ''
  const [row] = await read({ values: [carId, prior, end, 0, start], limit: 1,
    text: `WITH ${parkedIntervals('rated', location, includeLocation)}, eligible AS (
      SELECT *, CASE WHEN NOT unknown_movement AND (soc_loss < 0) IS NOT TRUE THEN kwh END AS energy
      FROM parked WHERE excluded IS NULL AND (t >= $5 OR stop <= $5)
    ), selected AS (
      SELECT *, energy * 3600000 / seconds AS rate FROM eligible WHERE t >= $5 AND seconds >= 3600
    ), ${parkedStates}, reference AS (
      SELECT count(energy)::int AS observations,
        percentile_cont(0.25) WITHIN GROUP (ORDER BY energy * 3600000 / seconds) AS q1,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY energy * 3600000 / seconds) AS median,
        percentile_cont(0.75) WITHIN GROUP (ORDER BY energy * 3600000 / seconds) AS q3
      FROM eligible WHERE stop <= $5 AND seconds >= 3600
    ), threshold AS (
      SELECT observations, median, CASE WHEN observations >= 4 AND q3 > 0 THEN q3 + 1.5 * (q3-q1) END AS cutoff
      FROM reference
    ), spike AS (
      SELECT replace(t::text,' ','T') || 'Z' AS start, replace(stop::text,' ','T') || 'Z' AS end,
        rate AS "whPerHour", median AS "priorMedianWhPerHour", cutoff AS "aboveWhPerHour",
        energy AS "energyLostKwh", CASE WHEN asleep+online+offline > 0 THEN online END AS "onlineSeconds",
        asleep+online+offline AS "observedStateSeconds"
        ${location ? ', place AS "geofenceId"' : ''}${point}
      FROM durations CROSS JOIN threshold WHERE rate > cutoff
      ORDER BY (rate - median) * seconds DESC, t DESC LIMIT 1
    ), online AS (
      SELECT mark, until, (gap).place, (lag(until) OVER (ORDER BY mark) IS DISTINCT FROM mark)::int AS new_run
        ${includeLocation ? ', (gap).parked_at' : ''}
      FROM clipped WHERE state='online' AND span > 0
    ), longest AS (
      SELECT replace(min(mark)::text,' ','T') || 'Z' AS start, replace(max(until)::text,' ','T') || 'Z' AS end,
        extract(epoch FROM max(until)-min(mark)) AS seconds ${location ? ', min(place) AS "geofenceId"' : ''}${point}
      FROM (SELECT *, sum(new_run) OVER (ORDER BY mark) AS run FROM online) runs
      GROUP BY run ${includeLocation ? ', parked_at' : ''} ORDER BY seconds DESC, min(mark) DESC LIMIT 1
    ), sleep AS (
      SELECT sum(seconds) AS seconds, sum(asleep) AS asleep, sum(online) AS online, sum(offline) AS offline
      FROM durations
    ), losses AS (
      SELECT count(*)::int AS gaps, count(energy)::int AS measured, sum(energy)::float8 AS kwh,
        sum(seconds) AS parked_seconds, sum(seconds) FILTER (WHERE energy IS NOT NULL) AS measured_seconds
      FROM eligible WHERE t >= $5
    )
    SELECT sleep.*, losses.*, observations, (SELECT row_to_json(spike) FROM spike) AS spike,
      (SELECT row_to_json(longest) FROM longest) AS longest,
      (SELECT count(*)::int FROM parked WHERE t >= $5 AND excluded IS NOT NULL) AS excluded
    FROM sleep CROSS JOIN losses CROSS JOIN threshold` })
  return row
}

async function pressure(read: Reader, { carId, start, end, timeZone = 'UTC' }: Input) {
  const [row] = await read({ values: [carId, start, end, timeZone], limit: 1,
    text: `WITH daily AS (
      SELECT (date AT TIME ZONE 'UTC' AT TIME ZONE $4)::date AS day,
        avg(tpms_pressure_fl) AS fl, avg(tpms_pressure_fr) AS fr, avg(tpms_pressure_rl) AS rl, avg(tpms_pressure_rr) AS rr
      FROM public.positions WHERE car_id=$1 AND date >= $2 AND date < $3
        AND tpms_pressure_fl >= 0 AND tpms_pressure_fr >= 0 AND tpms_pressure_rl >= 0 AND tpms_pressure_rr >= 0
        AND greatest(tpms_pressure_fl,tpms_pressure_fr,tpms_pressure_rl,tpms_pressure_rr) < 'Infinity'
      GROUP BY 1
    )
    SELECT wheel, count(*)::int AS days,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY (fl + fr + rl + rr - 4 * bar) / 3) AS deficit
    FROM daily CROSS JOIN LATERAL (VALUES ('fl',fl),('fr',fr),('rl',rl),('rr',rr)) AS sample(wheel,bar)
    GROUP BY wheel ORDER BY deficit DESC, wheel LIMIT 1` })
  return row
}

export async function vehicleDigest(read: Reader, client: Principal, input: Input) {
  if (!client.scopes.includes('history')) throw new QueryError('History access required.')
  if (input.includeLocation && !client.scopes.includes('location')) throw new QueryError('Location access required.')
  const { carId, start, end, timeZone = 'UTC' } = input
  period({ start, end })
  const ms = Date.parse(end) - Date.parse(start)
  const submillis = (s: string) => s.slice(23, -1).padEnd(3, '0')
  if (ms > 366 * 86400000 || (ms === 366 * 86400000 && submillis(end) > submillis(start))) {
    throw new QueryError('Use a digest interval of at most 366 days.')
  }

  const d = await ledger(read, input)
  const p = await parked(read, input, d.prior, client.scopes.includes('location'))
  const tire = await pressure(read, input)
  const baseline = d.distances === d.drives && Number(d.distance) >= 10
    ? (await efficiencyAnalysis(read, client, { carId, start, end, compareBaseline: true })).totals.baseline as Row
    : undefined

  const findings: { score: number, item: Row }[] = []
  if (p.spike) {
    const spike = p.spike as Row
    findings.push({ score: Number(spike.whPerHour) / Number(spike.aboveWhPerHour), item: { kind: 'parked_drain', ...spike } })
  }
  if (d.missing_cost) findings.push({ score: 1 + Number(d.missing_cost) / Number(d.charges),
    item: { kind: 'missing_cost', missing: d.missing_cost, charges: d.charges } })
  if (baseline && Number(baseline.distanceKm) >= Math.max(10, 0.8 * Number(d.distance)) &&
      Number(baseline.observedWhPerKm) > 0 && Math.abs(Number(baseline.changePercent)) >= 5) {
    const { distanceKm, observedWhPerKm, expectedWhPerKm, changePercent } = baseline
    findings.push({ score: Math.abs(Number(changePercent)) / 5,
      item: { kind: 'efficiency', distanceKm, observedWhPerKm, expectedWhPerKm, changePercent } })
  }
  if (tire && Number(tire.days) >= 3 && Number(tire.deficit) >= 0.08) {
    findings.push({ score: Number(tire.deficit) / 0.08, item: { kind: 'tire_pressure', wheel: tire.wheel,
      belowPeerMeanBar: Number(tire.deficit), days: tire.days } })
  }

  // Wall energy uses all validated pairs. Price uses grid kWh from their priced subset only.
  const efficiency = Number(d.efficiency), price = d.rate == null ? null : Number(d.rate)
  const battery = d.driving_kwh != null && p.kwh != null ? Number(d.driving_kwh) + Number(p.kwh) : null
  const wall = battery != null && efficiency > 0 ? battery / efficiency : null
  const cost = wall != null && price != null && d.distances === d.drives && d.enough_km
    ? wall * price / Number(d.matched_km) : null
  const complete = d.measured === d.drives && !d.skipped_drives && !d.skipped_charges &&
    p.measured === p.gaps && !p.excluded && d.priced_pairs === d.charges
  const share = (seconds: unknown) => Number(p.asleep) + Number(p.online) + Number(p.offline) > 0
    ? 100 * Number(seconds) / Number(p.seconds) : null
  return {
    carId, start, end, timeZone,
    totals: { drives: d.drives, distanceKm: d.distance, drivingSeconds: d.duration,
      meanSpeedKmh: d.distances === d.drives && d.duration ? 3600 * Number(d.distance) / Number(d.duration) : null,
      charges: d.charges, addedKwh: d.added, drawnKwh: d.drawn, knownCost: d.known_cost },
    wallToWheel: { ratedDrivingKwh: d.driving_kwh, matchedKm: d.matched_km, parkedKwh: p.kwh, parkedBasis: 'whole_closed_gaps',
      efficiencyPercent: efficiency > 0 ? 100 * efficiency : null, estimatedWallKwh: wall,
      estimatedLossKwh: wall != null && battery != null ? wall - battery : null,
      pricePerGridKwh: price == null ? null : Number(price.toFixed(4)),
      estimatedCostPerKm: cost == null ? null : Number(cost.toFixed(5)) },
    sleep: { minParkedMinutes: 60, parkedSeconds: p.seconds, asleepPercent: share(p.asleep), onlinePercent: share(p.online),
      offlineSeconds: p.offline, unobservedSeconds: unobservedSeconds(p), longestOnline: p.longest },
    findings: findings.sort((a, b) => b.score - a.score).map(f => f.item),
    coverage: { wallToWheel: cost == null ? 'insufficient' : complete ? 'supported' : 'partial',
      excludedDrives: d.skipped_drives, distanceDrives: d.distances, energyDrives: d.measured,
      excludedCharges: d.skipped_charges, addedCharges: d.added_count, drawnCharges: d.drawn_count,
      cost: !d.charges ? 'none' : d.invalid_cost ? 'invalid' : !d.missing_cost ? 'complete'
        : d.missing_cost === d.charges ? 'missing' : 'partial',
      missingCost: d.missing_cost, invalidCost: d.invalid_cost, chargePairs: d.pairs, pricedPairs: d.priced_pairs,
      parkedIntervals: p.gaps, excludedIntervals: p.excluded, measuredIntervals: p.measured,
      parkedSeconds: p.parked_seconds, measuredSeconds: p.measured_seconds,
      priorParkedIntervals: p.observations, baselineKm: baseline?.distanceKm ?? null, tireDays: tire?.days ?? 0 },
    basis: 'Completed events by start. Wall energy divides rated driving and measured non-charging losses by weighted charging efficiency. Cost uses the priced subset’s grid rate in owner currency per matched km and needs 90% distance coverage. Whole parked gaps of all lengths count toward energy. Sleep shares use gaps of at least one hour. Online time cannot identify a cause. Findings rank by relative thresholds.',
  }
}
