import type { Principal } from './auth.ts'
import type { status } from './data.ts'
import type { Reader, Row } from './db.ts'
import { currentMotion } from './motion.ts'
import { QueryError } from './query.ts'
import { maxLiveSpeedKmh } from './telemetry.ts'

const maxSamples = 100_000
const staleAfterSeconds = 60
type Recorded = Awaited<ReturnType<typeof status>>

// The open row has provisional timestamps. TeslaMate populates its summary and odometers on close.
async function observations(read: Reader, carId: number, driveId: number) {
  const [row] = await read({ values: [carId, driveId, maxSamples + 1], limit: 1, text: `
    WITH points AS MATERIALIZED (
      SELECT id, date, odometer, battery_level, rated_battery_range_km
      FROM public.positions WHERE car_id=$1 AND drive_id=$2 LIMIT $3
    ), bounds AS (
      SELECT count(*)::int AS samples, min(date) AS start, max(date) AS last FROM points
    ), ordered AS (
      SELECT *, lag(odometer) OVER w AS prev_km, lag(date) OVER w AS prev_time
      FROM points WHERE odometer IS NOT NULL AND (SELECT samples FROM bounds)<$3
      WINDOW w AS (ORDER BY date,id)
    ), quality AS (
      SELECT bool_or(odometer < 0 OR odometer >= 'Infinity' OR odometer < prev_km
          OR (date=prev_time AND odometer<>prev_km)) AS inconsistent,
        count(*)::int AS odometers FROM ordered
    ), distance AS (
      SELECT q.*, CASE WHEN NOT q.inconsistent AND b.last>b.start THEN
        (SELECT odometer::numeric FROM points ORDER BY date DESC,id DESC LIMIT 1) -
        (SELECT odometer::numeric FROM points ORDER BY date,id LIMIT 1) END AS km
      FROM quality q CROSS JOIN bounds b
    ), battery AS (
      SELECT * FROM points WHERE battery_level BETWEEN 0 AND 100
    ), rated AS (
      SELECT * FROM points WHERE rated_battery_range_km BETWEEN 0 AND 9999.99 AND odometer IS NOT NULL
    )
    SELECT b.samples,b.start,b.last,extract(epoch FROM b.last-b.start)::float8 AS seconds,
      d.inconsistent,d.odometers,d.km::float8 AS km,
      a.date AS first_battery, z.date AS last_battery, a.battery_level AS initial_soc, z.battery_level AS last_soc,
      CASE WHEN z.date>a.date THEN a.battery_level-z.battery_level END AS soc_drop,
      CASE WHEN t.date>f.date AND 10*(t.odometer::numeric-f.odometer::numeric) >= 9*d.km
        THEN (t.odometer::numeric-f.odometer::numeric)::float8 END AS range_km,
      (f.rated_battery_range_km-t.rated_battery_range_km)::float8 AS rated_drop
    FROM bounds b CROSS JOIN distance d
    LEFT JOIN (SELECT * FROM battery ORDER BY date,id LIMIT 1) a ON true
    LEFT JOIN (SELECT * FROM battery ORDER BY date DESC,id DESC LIMIT 1) z ON true
    LEFT JOIN (SELECT * FROM rated ORDER BY date,id LIMIT 1) f ON true
    LEFT JOIN (SELECT * FROM rated ORDER BY date DESC,id DESC LIMIT 1) t ON true` })
  return row
}

function round(value: number | null, digits: number) {
  return value == null || !Number.isFinite(value) ? null : Number(value.toFixed(digits))
}

export async function currentDrive(read: Reader, client: Principal, carId: number, recorded: Recorded) {
  if (!client.scopes.includes('history')) throw new QueryError('History access required.')
  const open = await read({ values: [carId], limit: 2, text: `
    SELECT id, start_date, EXISTS (SELECT FROM public.charging_processes
      WHERE car_id=$1 AND end_date IS NULL) AS charging
    FROM public.drives WHERE car_id=$1 AND end_date IS NULL ORDER BY start_date DESC,id DESC LIMIT 2` })
  if (!open.length) return null
  if (open.length > 1) return { status: 'ambiguous', reason: 'multiple_open_drives' }
  const [drive] = open
  const driveId = Number(drive.id)
  const at = Date.parse(recorded.asOf)
  const logged = Date.parse(String(drive.start_date))
  if (!Number.isFinite(logged) || logged > at) return { status: 'unknown', reason: 'invalid_start' }
  if (drive.charging) return { status: 'ambiguous', reason: 'open_charge' }
  const sample: Row | null = recorded.latestPosition
  if (!sample || sample.car_id !== carId || sample.drive_id !== driveId) {
    return { status: 'unknown', driveId, reason: sample ? 'unmatched_latest_position' : 'no_position' }
  }
  const observed = Date.parse(String(sample.date))
  if (!Number.isFinite(observed) || observed > at) return { status: 'unknown', driveId, reason: 'invalid_sample_time' }
  const ageSeconds = Math.floor((at-observed)/1000)
  const reference = { driveId, lastSampleAt: sample.date, ageSeconds, staleAfterSeconds }
  if (ageSeconds >= staleAfterSeconds) return { ...reference, status: 'stale', reason: 'stale_position' }
  const state = recorded.lastStateInterval
  if (state && state.end_date == null && ['asleep','offline'].includes(String(state.state)) &&
      Date.parse(String(state.start_date)) >= observed) {
    return { ...reference, status: 'ambiguous', reason: 'conflicting_state' }
  }
  const basic = { ...reference, status: 'active', provisional: true,
    speedKmh: typeof sample.speed === 'number' && sample.speed >= 0 && sample.speed <= maxLiveSpeedKmh ? sample.speed : null,
    powerKw: sample.power ?? null }
  const r = await observations(read, carId, driveId)
  if (Number(r.samples) > maxSamples) {
    return { ...basic, coverage: { reason: 'sample_limit', maxSamples }, regen:null, acceleration:null, braking:null }
  }
  if (r.last !== sample.date || !Number.isFinite(r.seconds)) return { ...reference, status: 'unknown', reason: 'invalid_samples' }
  const seconds = Number(r.seconds)
  const inconsistent = r.inconsistent || (typeof r.km === 'number' && r.km * 3600 > maxLiveSpeedKmh * seconds)
  const km = !inconsistent && typeof r.km === 'number' && Number.isFinite(r.km) && r.km >= 0 ? r.km : null
  const reason = seconds < 60 ? 'short_duration' : km === null ? 'unverified_distance' : km < 0.5 ? 'short_distance' : null
  let motion: Awaited<ReturnType<typeof currentMotion>> | undefined
  let budget = false
  if (!reason) {
    try {
      motion = await currentMotion(read, carId, driveId, String(r.start), String(r.last))
    } catch (e) {
      if (!['57014','53400'].includes((e as {code?:string}).code ?? '')) throw e
      budget = true
    }
  }
  const gate = { reason: budget ? 'query_budget' : reason }
  const factor = Number(recorded.vehicle.efficiency)
  const rangeKm = km != null && typeof r.range_km === 'number' ? r.range_km : null
  const matched = rangeKm != null && rangeKm >= 1 &&
    Number(r.rated_drop) >= 0.1 && factor > 0 && Number.isFinite(factor)
  const integrated = motion?.regen ? motion.regen.dischargeKwh - motion.regen.energyKwh : null
  const energy = matched ? Number(r.rated_drop) * factor : integrated
  const energyKm = matched ? rangeKm : motion?.regen && motion.coverage.regen.complete ? km : null
  return { ...basic, start: r.start, elapsedSeconds: Math.floor(seconds),
    distanceKm: round(km,3), averageSpeedKmh: round(km != null && seconds > 0 ? 3600 * km / seconds : null,1),
    battery: { firstAt:r.first_battery, firstPercent:r.initial_soc, lastAt:r.last_battery, lastPercent:r.last_soc,
      dropPercentagePoints:r.soc_drop },
    estimatedNetKwh: round(energy,3), whPerKm: round(energy != null && energyKm && energyKm >= 1 ? 1000 * energy / energyKm : null,1),
    regen:motion?.regen ?? null, acceleration:motion?.acceleration ?? null, braking:motion?.braking ?? null,
    coverage: { samples:r.samples, odometerSamples:r.odometers,
      distance:inconsistent ? 'inconsistent' : km == null ? 'missing' : 'measured',
      energySource:matched ? 'rated_range' : integrated != null ? 'observed_power' : null,
      energyDistanceKm:round(energyKm,3),
      ...(motion?.coverage ?? { regen:gate, acceleration:gate }) } }
}
