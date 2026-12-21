import { z } from 'zod'
import { reportPage } from './analysis.ts'
import type { Principal } from './auth.ts'
import type { Reader, Row } from './db.ts'
import { QueryError } from './query.ts'
import { segments, telemetrySchema, telemetrySelection } from './telemetry.ts'

export const behaviorSchema = telemetrySchema.extend({
  topDrivesBy: z.enum(['hard_events', 'peak_power', 'max_speed']).optional()
    .describe('Rank individual drives instead of grouping them. Use limit for the number of outliers.'),
})

// Keep raw speed and power. Only acceleration steps between the selected observations within each drive.
export function events(rankOnly = false, contributors = false, live = false) {
  const order = rankOnly ? 'ORDER BY date,id' : 'PARTITION BY anchor ORDER BY date,id'
  return `WITH points AS (
    SELECT *, (speed >= 0 AND next_speed >= 0 AND ${live ? 'dt <= 2' : 'dt IS NOT NULL'}) IS TRUE AS speed_pair,
      date_bin('1 second', date, d.start_date) AS bin
    FROM (${segments(false, live)}) raw
  ), anchors AS (
    -- Keep points within a second of the gap limit so binning cannot stretch a valid pair past it.
    SELECT *, NOT speed_pair OR NOT lag(speed_pair,1,false) OVER w OR bin <> lag(bin) OVER w OR dt >= ${live ? 1 : 4}
      OR (dt >= 0.5 AND (lag(dt) OVER w >= 0.5 OR NOT lead(speed_pair,1,false) OVER w)) AS anchor
    FROM points WINDOW w AS (ORDER BY date,id)
  ), pairs AS (
    SELECT *, anchor AND row_number() OVER w = 1 AS first_point,
      CASE WHEN anchor AND speed_pair THEN extract(epoch FROM lead(date) OVER w - date)::float8 END AS motion_dt,
      lead(speed) OVER w AS target_speed
    FROM anchors ${rankOnly ? 'WHERE anchor' : ''} WINDOW w AS (${order})
  ), motion AS (
    SELECT *, CASE WHEN motion_dt BETWEEN 0.5 AND ${live ? 2 : 5} AND target_speed >= 0
      THEN (target_speed::int - speed) / (3.6 * motion_dt) END AS a
    FROM pairs
  ), classified AS (
    SELECT *, CASE WHEN a > 3 THEN 1 WHEN a < -3.5 THEN -1 ELSE 0 END AS event
    FROM motion
  )
  -- A sub-half-second bin edge can split one run. Missing readings and long gaps still reset it.
  SELECT *, CASE WHEN lag(motion_dt) OVER w < 0.5 THEN lag(event,2,0) OVER w
      ELSE lag(event,1,0) OVER w END AS prior_event,
    bool_or(a IS NOT NULL) OVER () AS measured
    ${contributors ? ', bool_or(dt IS NOT NULL AND power IS NOT NULL) OVER () AS powered' : ''}
  FROM classified WINDOW w AS (${order})`
}

// Score all candidates first. Only drives on this page need full distributions and time integrals.
function rankedDrives(metric: NonNullable<z.infer<typeof behaviorSchema>['topDrivesBy']>, paging: string) {
  const score = metric === 'hard_events'
    ? `SELECT count(*) FILTER (WHERE event <> 0 AND event <> prior_event) AS score
       FROM (${events(true)}) e HAVING count(a) > 0`
    : `SELECT ${metric === 'peak_power' ? 'greatest(d.power_max,max(power))' : 'greatest(d.speed_max,max(speed))'}
       AS score FROM (${segments(false)}) p`
  return `SELECT d.*, r.score FROM selected d CROSS JOIN LATERAL (${score}) r
    WHERE r.score ${metric === 'peak_power' ? '> 0' : '>= 0'}
    ORDER BY score DESC, start_date DESC, id DESC ${paging}`
}

function rounded(n: unknown, digits = 3) {
  return n == null || !Number.isFinite(Number(n)) ? null : Number(Number(n).toFixed(digits))
}
function ratio(value: unknown, denominator: unknown, scale = 1) {
  return value != null && Number(denominator) > 0 ? rounded(scale * Number(value) / Number(denominator)) : null
}

function behaviorRow(r: Row, byDrive: boolean) {
  const measured = Number(r.valid_pairs) > 0
  return {
    ...(byDrive ? { driveId: r.drive_id, start: r.start_date, end: r.end_date } : { bucket: r.bucket }),
    drives: r.drives, distanceKm: rounded(r.km), drivingSeconds: rounded(r.duration),
    speed: { distanceWeightedAvgKmh: rounded(r.weighted_speed), elapsedAvgKmh: rounded(r.elapsed_speed),
      p95Kmh: rounded(r.p95_speed), maxKmh: r.peak_speed,
      timePercent: { under50: ratio(r.slow, r.speed_seconds, 100), from50To80: ratio(r.urban, r.speed_seconds, 100),
        from80To110: ratio(r.road, r.speed_seconds, 100), atLeast110: ratio(r.fast, r.speed_seconds, 100) } },
    acceleration: { meanMps2: rounded(r.avg_accel), p95Mps2: rounded(r.p95_accel), peakMps2: rounded(r.peak_accel),
      hardEvents: measured ? r.accelerations : null, hardEventsPer100Km: ratio(r.measured_accels, r.event_km, 100) },
    braking: { meanMps2: rounded(r.avg_decel), p95Mps2: rounded(r.p95_decel), peakMps2: rounded(r.peak_decel),
      hardEvents: measured ? r.brakes : null, hardEventsPer100Km: ratio(r.measured_brakes, r.event_km, 100) },
    discharge: { avgKw: rounded(r.avg_kw), p95Kw: rounded(r.p95_kw), peakKw: r.peak_kw,
      energyKwh: rounded(r.drawn, 6) },
    regen: { avgKw: rounded(r.avg_regen), peakKw: r.peak_regen, energyKwh: rounded(r.recovered, 6),
      shareOfDischargePercent: ratio(r.recovered, r.drawn, 100) },
    coverage: { samples: r.samples, drivesWithSamples: r.observed, validSpeedIntervals: r.speed_pairs,
      ...('motion_drives' in r ? { motionDrives: r.motion_drives, powerDrives: r.power_drives } : {}),
      validAccelerationIntervals: r.valid_pairs, accelerationSeconds: rounded(r.motion_seconds ?? 0),
      accelerationTimePercent: ratio(r.motion_seconds ?? 0, r.duration, 100),
      duplicateTimes: r.duplicates, longGaps: r.gaps, rawShortIntervals: r.raw_short, tooShortForAcceleration: r.too_short,
      speedSeconds: rounded(r.speed_seconds ?? 0), powerSeconds: rounded(r.power_seconds ?? 0),
      speedTimePercent: ratio(r.speed_seconds ?? 0, r.duration, 100), powerTimePercent: ratio(r.power_seconds ?? 0, r.duration, 100),
      eventRateDistanceKm: rounded(r.event_km) },
  }
}

export async function drivingBehavior(read: Reader, client: Principal, input: z.infer<typeof behaviorSchema>, contributors = false) {
  const { carId, driveId, topDrivesBy, bucket = 'total' } = input
  const timeZone = bucket === 'total' ? 'UTC' : input.timeZone ?? 'UTC'
  if (topDrivesBy && (driveId || bucket !== 'total')) throw new QueryError('Rank drives over one unbucketed period.')
  const byDrive = !!driveId || !!topDrivesBy
  const { limit, offset, finish } = reportPage('driving_behavior', input, client)
  const { selected, values, coverage } = await telemetrySelection(read, client, input)
  const sort = topDrivesBy ? 'score DESC, start_date DESC, drive_id DESC'
    : byDrive ? 'drive_id' : 'bucket DESC'
  const paging = `LIMIT $${values.length+1} OFFSET $${values.length+2}`
  // Aggregate one requested bucket at a time. A global sort of full position rows exhausts the disk budget.
  const targets = topDrivesBy ? rankedDrives(topDrivesBy, paging) : byDrive ? `SELECT * FROM selected ${paging}`
    : `SELECT DISTINCT bucket FROM selected ORDER BY bucket DESC ${paging}`
  const rows = await read({ limit: limit + 1, text: `WITH ${selected}, targets AS (${targets}), metrics AS (
    SELECT ${topDrivesBy ? 't.score, ' : ''}${byDrive ? 't.id AS drive_id, t.start_date, t.end_date' : 't.bucket'}, m.*
    FROM targets t CROSS JOIN LATERAL (
      SELECT
        count(*) FILTER (WHERE once_per_drive)::int AS drives,
        count(*) FILTER (WHERE first_point)::int AS observed,
        ${contributors ? `count(km) FILTER (WHERE first_point AND measured)::int AS motion_drives,
        count(*) FILTER (WHERE first_point AND powered)::int AS power_drives,` : ''}
        sum(km) FILTER (WHERE once_per_drive) AS km,
        sum(seconds) FILTER (WHERE once_per_drive) AS duration,
        3600 * sum(km*km/seconds) FILTER (WHERE once_per_drive)
          / nullif(sum(km) FILTER (WHERE once_per_drive),0) AS weighted_speed,
        3600 * sum(km) FILTER (WHERE once_per_drive)
          / nullif(sum(seconds) FILTER (WHERE once_per_drive AND km IS NOT NULL),0) AS elapsed_speed,
        count(id)::int AS samples, count(a)::int AS valid_pairs, count(*) FILTER (WHERE speed_pair)::int AS speed_pairs,
        count(*) FILTER (WHERE elapsed = 0)::int AS duplicates,
        count(*) FILTER (WHERE elapsed > 5)::int AS gaps,
        count(*) FILTER (WHERE speed_pair AND dt < 0.5)::int AS raw_short,
        count(*) FILTER (WHERE motion_dt < 0.5)::int AS too_short,
        sum(dt) FILTER (WHERE speed_pair) AS speed_seconds,
        sum(motion_dt) FILTER (WHERE a IS NOT NULL) AS motion_seconds,
        sum(dt) FILTER (WHERE power IS NOT NULL) AS power_seconds,
        sum(km) FILTER (WHERE first_point AND measured) AS event_km,
        greatest(max(speed) FILTER (WHERE speed>=0), max(speed_max) FILTER (WHERE speed_max>=0)) AS peak_speed,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY speed) FILTER (WHERE speed>=0) AS p95_speed,
        sum(CASE WHEN speed_pair AND speed<50 THEN dt ELSE 0 END) AS slow,
        sum(CASE WHEN speed_pair AND speed>=50 AND speed<80 THEN dt ELSE 0 END) AS urban,
        sum(CASE WHEN speed_pair AND speed>=80 AND speed<110 THEN dt ELSE 0 END) AS road,
        sum(CASE WHEN speed_pair AND speed>=110 THEN dt ELSE 0 END) AS fast,
        sum(a*motion_dt) FILTER (WHERE a>0) / sum(motion_dt) FILTER (WHERE a>0) AS avg_accel,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY a) FILTER (WHERE a>0) AS p95_accel,
        max(a) FILTER (WHERE a>0) AS peak_accel,
        sum(-a*motion_dt) FILTER (WHERE a<0) / sum(motion_dt) FILTER (WHERE a<0) AS avg_decel,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY -a) FILTER (WHERE a<0) AS p95_decel,
        max(-a) FILTER (WHERE a<0) AS peak_decel,
        count(*) FILTER (WHERE event=1 AND prior_event<>1)::int AS accelerations,
        count(*) FILTER (WHERE event=-1 AND prior_event<>-1)::int AS brakes,
        count(km) FILTER (WHERE event=1 AND prior_event<>1)::int AS measured_accels,
        count(km) FILTER (WHERE event=-1 AND prior_event<>-1)::int AS measured_brakes,
        sum(power*dt) FILTER (WHERE power>0) / sum(dt) FILTER (WHERE power>0) AS avg_kw,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY power) FILTER (WHERE power>0) AS p95_kw,
        greatest(max(power) FILTER (WHERE power>0),max(power_max) FILTER (WHERE power_max>0)) AS peak_kw,
        sum(-1.0*power*dt) FILTER (WHERE power<0) / sum(dt) FILTER (WHERE power<0) AS avg_regen,
        -least(min(power) FILTER (WHERE power<0),min(power_min) FILTER (WHERE power_min<0))::int AS peak_regen,
        sum(greatest(power,0)*dt) FILTER (WHERE power IS NOT NULL)/3600 AS drawn,
        sum(greatest(-power::int,0)*dt) FILTER (WHERE power IS NOT NULL)/3600 AS recovered
      FROM (
        SELECT d.km, d.seconds, d.speed_max, d.power_max, d.power_min, p.*, coalesce(p.first_point,true) AS once_per_drive
        FROM ${byDrive ? '(SELECT t.*)' : 'selected'} d LEFT JOIN LATERAL (${events(false, contributors)}) p ON true
        ${byDrive ? '' : 'WHERE d.bucket IS NOT DISTINCT FROM t.bucket'}
      ) samples
    ) m
    )
    SELECT * FROM metrics ORDER BY ${sort}`,
    values: [...values, limit+1, offset] })
  return { carId, ...(driveId ? { driveId } : { start: input.start, end: input.end, bucket, timeZone, topDrivesBy }),
    ...finish(rows.map(row => behaviorRow(row, byDrive))), coverage,
    basis: 'Drives by start. Acceleration uses the first observation per drive second plus sparse readings and segment boundaries, with actual elapsed time of 0.5–5 s. Missing speeds, duplicates and gaps reset the run. rawShortIntervals counts original pairs below 0.5 s, tooShortForAcceleration counts remaining short pairs. Hard events are consecutive runs above 3 m/s² or below −3.5 m/s². Rates use km from drives with valid acceleration intervals. Braking and regen show positive magnitudes. Speed bands and signed power use the earlier point over 0 < dt ≤ 5 s. Means use elapsed seconds. P95 uses recorded samples or signed intervals. Peaks also consider logged drive maxima. Sampled results cover selected drives only.' }
}
