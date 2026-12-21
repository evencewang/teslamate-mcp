import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Principal } from './auth.ts'
import { periodSchema, statusSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { parkedSpikes } from './drain.ts'
import { aggregateSchema, midnight, QueryError } from './query.ts'

export const consumptionSchema = statusSchema.extend({
  frequency: z.enum(['week', 'month', 'year']).describe('Compare the latest two completed calendar periods. Weeks start Monday.'),
  asOf: periodSchema.shape.start.optional().describe('UTC reference instant, default now. Excludes the period containing this instant.'),
  timeZone: aggregateSchema.shape.timeZone.describe('IANA calendar zone, default UTC. Boundaries are returned in UTC.'),
  range: z.enum(['rated', 'ideal']).optional().describe('Range used for driving energy. Defaults to the configured preference with operations access, otherwise rated.'),
  includeHealth: z.boolean().optional().describe('Include aggregate tire pressure changes, parked drain spikes and unpriced charges. Default false.'),
  includeHighlights: z.boolean().optional().describe('Include available driving, charging and battery highlights for the latest completed period.'),
})

export const boundConsumptionSchema = consumptionSchema.omit({ range: true, includeHealth: true }).extend({
  timeZone: aggregateSchema.shape.timeZone.unwrap().describe('IANA calendar zone. Boundaries are returned in UTC.'),
})

function coverage(total: number, known: number) {
  return !total ? 'none' : !known ? 'missing' : known === total ? 'complete' : 'partial'
}

function tenth(value: unknown) {
  const n = Number(value)
  if (value == null || !Number.isFinite(n * 10)) return null
  return Math.sign(n) * Math.round(Math.abs(n) * 10) / 10 || 0
}

function evidence(r: Row) {
  const trips = Number(r.trips), measured = Number(r.measured), consumption = Number(r.consumption)
  const charges = Number(r.charges), priced = Number(r.priced), paired = Number(r.paired)
  const addedCharges = Number(r.added_count), gridCharges = Number(r.grid_count), rateCharges = Number(r.rate_count)
  return {
    start: r.since, end: r.until, partial: r.partial,
    trips, measured, consumption, measuredKm: tenth(r.km), energyTripKm: tenth(r.energy_km),
    estimatedDrivingKWh: tenth(r.driving), consumptionWhKm: tenth(r.wh_km),
    charges, addedCharges, gridCharges, priced, paired, rateCharges, rangeCharges: r.range_count,
    addedKWh: tenth(r.added), gridKWh: tenth(r.grid), efficiencyPercent: tenth(r.efficiency),
    knownCost: r.price, gridPricePerKWh: r.grid_rate,
    coverage: {
      time: r.partial ? 'partial' : 'complete', distance: coverage(trips, measured), drivingEnergy: coverage(trips, consumption),
      ...('matched_pct' in r ? { matchedDistancePercent: r.matched_pct } : {}),
      added: coverage(charges, addedCharges), grid: coverage(charges, gridCharges),
      cost: Number(r.invalid_prices) ? 'invalid' : coverage(charges, priced),
      chargeEfficiency: coverage(charges, paired), gridPrice: coverage(charges, rateCharges),
      invalidCosts: r.invalid_prices, aboveInput: r.above_input,
    },
  }
}

async function healthSummary(read: Reader, carId: number, timeZone: string, current: Row, previous: Row) {
  const start = String(previous.since), split = String(current.since), end = String(current.until)
  const parkedDrain = await parkedSpikes(read, carId, current.basis === 'ideal' ? 'ideal' : 'rated', start, split, end)
  // Equal weight per observed local day prevents one densely sampled drive dominating a period.
  const pressure = await read({
    values: [carId, start, split, end, timeZone], limit: 4,
    text: `WITH daily AS (
      SELECT date >= $3 AS recent, (date AT TIME ZONE 'UTC' AT TIME ZONE $5)::date AS day,
        wheel, avg(bar) AS mean_bar, count(*) AS samples
      FROM public.positions CROSS JOIN LATERAL (VALUES ('fl',tpms_pressure_fl), ('fr',tpms_pressure_fr),
        ('rl',tpms_pressure_rl), ('rr',tpms_pressure_rr)) AS sensor(wheel,bar)
      WHERE car_id=$1 AND date >= $2 AND date < $4 AND bar >= 0 AND bar < 'Infinity'
        AND coalesce(tpms_pressure_fl,tpms_pressure_fr,tpms_pressure_rl,tpms_pressure_rr) IS NOT NULL
      GROUP BY 1,2,3
    )
    SELECT wheel, count(*) FILTER (WHERE recent)::int AS "currentDays",
      count(*) FILTER (WHERE NOT recent)::int AS "previousDays",
      coalesce(sum(samples) FILTER (WHERE recent),0)::int AS "currentSamples",
      coalesce(sum(samples) FILTER (WHERE NOT recent),0)::int AS "previousSamples",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY mean_bar) FILTER (WHERE recent) AS "currentBar",
      percentile_cont(0.5) WITHIN GROUP (ORDER BY mean_bar) FILTER (WHERE NOT recent) AS "previousBar"
    FROM daily GROUP BY wheel ORDER BY wheel LIMIT 4`,
  })
  const tpms = Object.fromEntries(['fl','fr','rl','rr'].map(wheel => {
    const sample = pressure.find(p => p.wheel === wheel)
    const currentDays = Number(sample?.currentDays ?? 0), previousDays = Number(sample?.previousDays ?? 0)
    const delta = currentDays >= 3 && previousDays >= 3 ? Number(sample?.currentBar) - Number(sample?.previousBar) : null
    return [wheel, { currentDays, previousDays, currentSamples: sample?.currentSamples ?? 0,
      previousSamples: sample?.previousSamples ?? 0, currentBar: tenth(sample?.currentBar),
      previousBar: tenth(sample?.previousBar), deltaBar: tenth(delta) }]
  }))
  const unpriced = (r: Row) => Number(r.charges) - Number(r.priced) - Number(r.invalid_prices)
  return { tpms, parkedDrain, unpricedCharges: { current: unpriced(current), previous: unpriced(previous) },
    basis: 'TPMS uses median daily mean bar per wheel. Delta requires three observed days per period and is sensitive to temperature. Parked drain uses whole gaps of at least 60 minutes within each period, with known odometers and valid energy. Spikes exceed prior Q3 + 1.5 × IQR, requiring four measured prior gaps and positive Q3. Unpriced counts only missing costs.' }
}

export async function consumptionReport(read: Reader, client: Principal, input: z.infer<typeof consumptionSchema>) {
  const reportsOnly = client.scopes.includes('reports')
  if (reportsOnly) {
    if (client.scopes.length !== 1 || client.reportCarId !== input.carId || !input.timeZone ||
        input.range !== undefined || input.includeHealth !== undefined) {
      throw new QueryError('Report unavailable.')
    }
  } else if (!client.scopes.includes('history')) throw new QueryError('History access required.')
  const { carId, frequency, asOf = new Date().toISOString(), timeZone = 'UTC' } = input
  if (Date.parse(asOf) > Date.now()) throw new QueryError('Use an asOf timestamp in the past or omit it for now.')
  const preference = !input.range && (reportsOnly || client.scopes.includes('operations'))
    ? '(SELECT preferred_range::text FROM public.settings WHERE preferred_range IS NOT NULL ORDER BY id LIMIT 1)' : 'NULL::text'
  const completed = `car_id=$1 AND isfinite(start_date) AND end_date >= start_date
    AND end_date < (SELECT boundary FROM markers WHERE n=0)`
  const selected = `${completed} AND end_date >= (SELECT boundary FROM markers WHERE n=2)`
  // Subtract calendar units in local time, then resolve each midnight independently across DST.
  const rows = await read({
    values: [carId, frequency, asOf, timeZone, input.range ?? null], limit: 2,
    text: `WITH anchor AS (
      SELECT date_trunc($2::text, $3::timestamp AT TIME ZONE 'UTC' AT TIME ZONE $4::text) AS local_end,
        CASE $2 WHEN 'week' THEN INTERVAL '1 week' WHEN 'month' THEN INTERVAL '1 month' ELSE INTERVAL '1 year' END AS step
    ), markers AS (
      SELECT n, ${midnight('(local_end - n * step)', '$4::text')} AS boundary
      FROM anchor CROSS JOIN generate_series(0, 2) n
    ), periods AS (
      SELECT a.n, a.boundary AS since, b.boundary AS until,
        NOT EXISTS (SELECT FROM public.drives WHERE ${completed} AND start_date <= a.boundary) AND
        NOT EXISTS (SELECT FROM public.charging_processes WHERE ${completed} AND start_date <= a.boundary) AS partial
      FROM markers a JOIN markers b ON b.n=a.n-1
    ), vehicle AS (
      SELECT CASE WHEN efficiency > 0 AND efficiency < 'Infinity' THEN efficiency::numeric END AS factor,
        coalesce($5::text, pref, 'rated') AS basis, pref IS NOT NULL AS configured
      FROM public.cars CROSS JOIN (SELECT ${preference} AS pref) settings WHERE id=$1
        ${reportsOnly ? "AND pref IN ('ideal', 'rated') AND settings_id IN (SELECT id FROM public.car_settings WHERE enabled)" : ''}
    ), activity AS (
      SELECT true AS trip, d.start_date, d.end_date, k.km,
        CASE WHEN k.km > 0 AND finish BETWEEN 0 AND 9999.99 AND initial BETWEEN 0 AND 9999.99 AND initial-finish >= 0.1
          THEN (initial-finish) * v.factor END AS driving,
        NULL::numeric AS added, NULL::numeric AS grid, NULL::numeric AS price, false AS invalid_price, false AS has_range
      FROM public.drives d CROSS JOIN vehicle v CROSS JOIN LATERAL (
        SELECT CASE WHEN d.distance >= 0 AND d.distance < 'Infinity' THEN d.distance::numeric END AS km,
          CASE v.basis WHEN 'ideal' THEN d.start_ideal_range_km ELSE d.start_rated_range_km END AS initial,
          CASE v.basis WHEN 'ideal' THEN d.end_ideal_range_km ELSE d.end_rated_range_km END AS finish
      ) k
      WHERE ${selected}
      UNION ALL
      SELECT false, c.start_date, c.end_date, NULL, NULL,
        CASE WHEN c.charge_energy_added BETWEEN 0 AND 999999.99 THEN c.charge_energy_added END,
        CASE WHEN c.charge_energy_used BETWEEN 0 AND 999999.99 THEN c.charge_energy_used END,
        CASE WHEN abs(c.cost) < 'Infinity' THEN c.cost END, abs(c.cost) >= 'Infinity',
        c.end_battery_level BETWEEN 50 AND 100 AND
          CASE v.basis WHEN 'ideal' THEN c.end_ideal_range_km ELSE c.end_rated_range_km END BETWEEN 0.01 AND 9999.99
      FROM public.charging_processes c CROSS JOIN vehicle v
      WHERE ${selected}
    ), samples AS (
      SELECT p.*, a.*, grid > 0 AND added BETWEEN 0 AND grid AS paired, grid > 0 AND price IS NOT NULL AS rated
      FROM periods p LEFT JOIN activity a ON a.end_date >= p.since AND a.end_date < p.until
    )
    SELECT v.basis, v.configured, since, until, partial,
      count(*) FILTER (WHERE trip)::int AS trips, count(km)::int AS measured, count(driving)::int AS consumption,
      sum(km) AS km, sum(km) FILTER (WHERE driving IS NOT NULL) AS energy_km, sum(driving) AS driving,
      ${reportsOnly ? '' : `CASE WHEN count(km) = count(*) FILTER (WHERE trip) THEN
        round(100 * coalesce(sum(km) FILTER (WHERE driving IS NOT NULL),0) / nullif(sum(km),0),4)::float8 END AS matched_pct,
      10 * sum(km) FILTER (WHERE driving IS NOT NULL) >= 9 * sum(km) AS enough_km,`}
      1000 * sum(driving) / nullif(sum(km) FILTER (WHERE driving IS NOT NULL),0) AS wh_km,
      count(*) FILTER (WHERE NOT trip)::int AS charges, count(price)::int AS priced,
      count(*) FILTER (WHERE invalid_price)::int AS invalid_prices, count(*) FILTER (WHERE paired)::int AS paired,
      count(*) FILTER (WHERE added > grid)::int AS above_input, count(*) FILTER (WHERE has_range)::int AS range_count,
      count(added)::int AS added_count, count(grid)::int AS grid_count, count(*) FILTER (WHERE rated)::int AS rate_count,
      sum(added) AS added, sum(grid) AS grid, sum(price) AS price,
      round(100 * sum(added) FILTER (WHERE paired) / nullif(sum(grid) FILTER (WHERE paired),0),1) AS efficiency,
      round(sum(price) FILTER (WHERE rated) / nullif(sum(grid) FILTER (WHERE rated),0),4) AS grid_rate
    FROM samples CROSS JOIN vehicle v GROUP BY n, since, until, partial, v.basis, v.configured ORDER BY n LIMIT 2`,
  })
  if (rows.length !== 2) throw new QueryError('Vehicle unavailable.')
  const [a, b] = rows
  // The car-bound mobile reader strictly decodes consumption-v1 and validates full trip coverage.
  const comparableDriving = rows.every(r => !r.partial && r.trips === r.measured &&
    (reportsOnly ? r.trips === r.consumption : r.enough_km) &&
    [r.energy_km, r.driving, r.wh_km].every(n => Number.isFinite(Number(n)) && Number(n) > 0))
  const comparisonQuality = !comparableDriving ? 'insufficient' :
    rows.every(r => r.trips === r.consumption) ? 'complete' : 'partial'
  const currentRate = Number(a.wh_km), previousRate = Number(b.wh_km)
  const version = reportsOnly ? 'consumption-v1' : 'consumption-v2'
  const rule = reportsOnly ? 'Comparisons require full driving coverage in both periods.' :
    'Comparisons require prior history, all distances known and at least 90% of km matched in each period. Partial results compare only matched km and energy.'
  const health = input.includeHealth ? await healthSummary(read, carId, timeZone, a, b) : undefined
  const revision = createHash('sha256').update(JSON.stringify([version, frequency, timeZone, rows, ...(health ? [health] : [])])).digest('hex')
  return {
    version, revision, frequency, timeZone, attribution: 'end_date', range: a.basis,
    rangeSource: input.range ? 'provided' : a.configured ? 'settings.preferred_range' : 'rated_default',
    current: evidence(a), previous: evidence(b), comparableDriving, ...(reportsOnly ? {} : { comparisonQuality }),
    ...(health ? { health } : {}),
    consumptionChangePercent: comparableDriving ? tenth(100 * (currentRate - previousRate) / previousRate) : null,
    energyChangeKWh: comparableDriving ? tenth(Number(a.driving) - Number(b.driving)) : null,
    distanceContributionKWh: comparableDriving ? tenth((Number(a.energy_km) - Number(b.energy_km)) * previousRate / 1000) : null,
    rateContributionKWh: comparableDriving ? tenth(Number(a.energy_km) * (currentRate - previousRate) / 1000) : null,
    basis: 'Completed events by end in [start,end). Time coverage checks the earliest recorded start only. Driving uses matched positive km and range decreases of at least 0.1 km times current car efficiency. ' + rule + ' Charging efficiency pairs positive input with 0 ≤ added ≤ input. Known cost is a subtotal in owner currency. Grid price uses priced positive grid kWh. Contributions use unrounded totals before rounding independently.',
  }
}
