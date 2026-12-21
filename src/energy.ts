import { z } from 'zod'
import { reportPage } from './analysis.ts'
import type { Principal } from './auth.ts'
import type { Reader, Row } from './db.ts'
import { segments, telemetrySchema, telemetrySelection } from './telemetry.ts'

export const energySchema = telemetrySchema.extend({
  massKg: z.number().min(500).max(10000).optional().describe('Estimated vehicle plus occupants and cargo in kg. Illustrative default 2000.'),
  regenRecovery: z.number().min(0).max(1).optional().describe('Assumed fraction of downhill potential energy recovered. Illustrative default 0.65.'),
  auxIdleKw: z.number().min(0).max(5).optional().describe('Assumed idle kW when stationary controls-off observations are unavailable locally and historically. Default 0.30.'),
})

// Array order picks the latest non-null (second, position ID, value) independently for each sparse channel.
const flag = (field: string) => `max(ARRAY[t,id,${field}::int]) FILTER (WHERE ${field} IS NOT NULL) OVER w`
const fresh = (key: string) => `CASE WHEN t+dt <= ${key}[1]+60 THEN ${key}[3]=1 END`
const signals = ['hvac', 'defrost', 'heater', 'combined']
const sources = ['default_aux', 'car_history', 'bucket']

// Keep position windows inside a single drive. Only small temperature-band summaries leave this lateral query.
const controls = `WITH recorded AS (
    SELECT *, extract(epoch FROM date - d.start_date)::float8 AS t FROM (${segments(true)}) p
  ), carried AS (
    SELECT dt, t, power, speed, next_speed, ${flag('is_climate_on')} AS cabin,
      ${flag('is_front_defroster_on')} AS front, ${flag('is_rear_defroster_on')} AS rear,
      ${flag('battery_heater')} AS heat, ${flag('battery_heater_on')} AS charge_heat,
      max(ARRAY[t,id,abs(inside_temp-outside_temp)::float8])
        FILTER (WHERE abs(inside_temp-outside_temp) < 'Infinity') OVER w AS temps
    FROM recorded WINDOW w AS (ORDER BY date,id ROWS UNBOUNDED PRECEDING)
  ), known AS (
    SELECT dt, power, speed=0 AND next_speed=0 AND power>=0 AS stopped,
      ${fresh('cabin')} AS hvac, (${fresh('front')} OR ${fresh('rear')}) AS defrost,
      ${fresh('heat')} AS pack, ${fresh('charge_heat')} AS charging,
      CASE WHEN t+dt <= temps[1]+60 THEN temps[3] END AS delta
    FROM carried WHERE dt IS NOT NULL
  ), observed AS (
    SELECT *, coalesce(pack OR charging, pack, charging) AS heater FROM known
  ), states AS (
    -- Sum stationary power and duration in whole microseconds at streaming cadence.
    SELECT *, hvac OR defrost OR heater AS combined, round(dt*1000000) AS us FROM observed
  )`

const bands = `${controls}
  SELECT floor(delta/10) AS band, sum(dt) AS span, sum(dt) FILTER (WHERE power IS NOT NULL) AS powered,
    sum(greatest(power::float8,0)*dt) FILTER (WHERE power IS NOT NULL) AS drawn,
    sum(greatest(-power::float8,0)*dt) FILTER (WHERE power IS NOT NULL) AS recovered,
    ${signals.map(key => `sum(dt) FILTER (WHERE ${key} IS NOT NULL) AS ${key}_seen, sum(${key}::int*dt) AS ${key}_on`).join(', ')},
    sum(delta*dt) AS degrees, sum(dt) FILTER (WHERE delta IS NOT NULL) AS temperature_time,
    sum(us) FILTER (WHERE stopped AND combined) AS on_us,
    sum(us) FILTER (WHERE stopped AND NOT combined) AS off_us,
    sum(power*us) FILTER (WHERE stopped AND combined) AS on_demand,
    sum(power*us) FILTER (WHERE stopped AND NOT combined) AS off_demand
  FROM states GROUP BY 1`

const sums = ['span', 'powered', 'drawn', 'recovered', 'degrees', 'temperature_time', 'on_us', 'off_us',
  ...signals.flatMap(key => [key + '_seen', key + '_on'])].map(key => `sum(${key}) AS ${key}`).join(', ')

export async function energyBreakdown(read: Reader, client: Principal, input: z.infer<typeof energySchema>) {
  const { limit, offset, finish } = reportPage('energy_breakdown', input, client)
  const { selected, values, coverage } = await telemetrySelection(read, client, input)
  const { carId, driveId, start, end, bucket = 'total', massKg = 2000, regenRecovery = 0.65, auxIdleKw = 0.30 } = input
  const timeZone = bucket === 'total' ? 'UTC' : input.timeZone ?? 'UTC'
  const cutoff = driveId ? '(SELECT start_date FROM selected)' : '$2::timestamp'
  const bind = (v: number) => '$' + values.push(v)
  const result = await read({
    text: `WITH ${selected}, by_band AS (
      SELECT d.id, d.bucket, b.* FROM selected d LEFT JOIN LATERAL (${bands}) b ON true
    ), means AS (
      SELECT *, CASE WHEN band IS NOT NULL AND sum(on_us) OVER w >= 10000000
          THEN sum(on_demand) OVER w / sum(on_us) OVER w END AS on_kw,
        CASE WHEN sum(off_us) OVER w >= 10000000 THEN sum(off_demand) OVER w / sum(off_us) OVER w END AS off_kw
      FROM by_band WINDOW w AS (PARTITION BY bucket, band)
    ), history AS MATERIALIZED (
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY idle_kw) AS history_kw, count(*)::int AS history_drives
      FROM (
        SELECT id, start_date, end_date FROM public.drives
        WHERE car_id=$1 AND end_date > start_date AND end_date <= ${cutoff}
          AND start_date >= ${cutoff} - interval '1 year'
          AND EXISTS (SELECT FROM means WHERE on_kw IS NOT NULL AND off_kw IS NULL)
        -- Bound extra position scans within the same five-second statement budget.
        ORDER BY end_date DESC, id DESC LIMIT 32
      ) d CROSS JOIN LATERAL (${controls}
        SELECT sum(power*us)/sum(us) AS idle_kw FROM states WHERE stopped AND NOT combined HAVING sum(us) >= 10000000
      ) idle
    ), calibrated AS (
      SELECT *, on_kw - coalesce(off_kw, history_kw, ${bind(auxIdleKw)}::float8) AS increment_kw,
        CASE WHEN off_kw IS NOT NULL THEN 'bucket' WHEN history_kw IS NOT NULL THEN 'car_history' ELSE 'default_aux' END AS source
      FROM means CROSS JOIN history
    ), by_drive AS (
      SELECT id, ${sums},
        ${sources.map(s => `sum(combined_on) FILTER (WHERE source='${s}') AS ${s}_seconds`).join(', ')},
        sum(combined_on) FILTER (WHERE increment_kw IS NULL OR increment_kw <= 0) AS uncalibrated,
        sum(combined_on*increment_kw) FILTER (WHERE increment_kw > 0) AS extra
      FROM calibrated GROUP BY id
    ), estimates AS (
      SELECT d.bucket, d.seconds::float8 AS duration, d.km, d.rated, d.factor, m.*,
        CASE WHEN d.rated >= 0 THEN d.rated*d.factor END AS net,
        CASE WHEN d.ascent >= 0 AND d.descent >= 0 THEN ${bind(massKg)}::float8 * 9.80665
          * (d.ascent - d.descent*${bind(regenRecovery)}::float8) / 3600000 END AS elevation,
        round(coalesce(m.combined_seen,0)*1000000) >= 800000*d.seconds AS sufficient
      FROM selected d JOIN by_drive m USING(id)
    ), thermal_load AS (
      SELECT *, CASE WHEN sufficient AND coalesce(uncalibrated,0)=0
        THEN coalesce(extra,0)*duration/combined_seen/3600 END AS thermal FROM estimates
    ), components AS (
      SELECT *, net-elevation-thermal AS residual FROM thermal_load
    ), grouped AS (
      SELECT grouping(bucket) AS grand, bucket, count(*)::int AS drives, sum(km)::float8 AS "distanceKm",
        sum(net)::float8 AS "netKwh", sum(elevation) AS "elevationKwh", sum(thermal) AS "climateAndHeatingKwh",
        sum(drawn)/3600 AS "dischargeKwh", sum(recovered)/3600 AS "regenKwh",
        (sum(drawn)-sum(recovered))/3600 AS "integratedNetKwh",
        jsonb_build_object('matchedDrives', count(residual), 'netKwh', sum(net) FILTER (WHERE residual IS NOT NULL),
          'elevationKwh', sum(elevation) FILTER (WHERE residual IS NOT NULL),
          'climateAndHeatingKwh', sum(thermal) FILTER (WHERE residual IS NOT NULL),
          'propulsionResidualKwh', sum(residual), 'negativeResidualDrives', count(*) FILTER (WHERE residual < 0)) AS attribution,
        jsonb_build_object('drivingSeconds', sum(duration), 'segmentSeconds', coalesce(sum(span),0),
          'powerSeconds', coalesce(sum(powered),0), 'rangeDrives', count(net), 'rangeGainDrives', count(*) FILTER (WHERE rated < 0),
          'missingOrInvalidRange', count(*) FILTER (WHERE rated IS NULL), 'missingOrInvalidEfficiency', count(*) FILTER (WHERE factor IS NULL),
          'insufficientStateDrives', count(*) FILTER (WHERE NOT sufficient),
          'uncalibratedDrives', count(*) FILTER (WHERE uncalibrated > 0),
          'elevationDrives', count(elevation), 'thermalDrives', count(thermal), 'matchedDrives', count(residual)) AS coverage,
        jsonb_build_object(
          ${signals.map(key => `'${key}', jsonb_build_object('observedSeconds', coalesce(sum(${key}_seen),0),
             'activeSeconds', sum(${key}_on), 'activeFraction', sum(${key}_on)/nullif(sum(${key}_seen),0))`).join(', ')},
          'meanAbsoluteDeltaC', sum(degrees)/nullif(sum(temperature_time),0),
          'temperatureSeconds', coalesce(sum(temperature_time),0),
          'stationaryOnSeconds', coalesce(sum(on_us),0)/1000000, 'stationaryOffSeconds', coalesce(sum(off_us),0)/1000000,
          'historyDrives', (SELECT history_drives FROM history), 'historyIdleKw', (SELECT history_kw FROM history),
          'calibrationSeconds', jsonb_build_object(
            ${sources.map(s => `'${s}', coalesce(sum(${s}_seconds) FILTER (WHERE thermal > 0),0)`).join(', ')}),
          'uncalibratedActiveSeconds', coalesce(sum(uncalibrated),0)) AS "climateCoverage"
      FROM components GROUP BY ROLLUP(bucket)
    )
    SELECT * FROM grouped WHERE grand=1
    UNION ALL (SELECT * FROM grouped WHERE grand=0 ORDER BY bucket DESC LIMIT ${bind(limit+1)} OFFSET ${bind(offset)})
    ORDER BY grand DESC,bucket DESC`,
    values, limit: limit + 2,
  })
  for (const row of result) {
    const seconds = (row.climateCoverage as Row).calibrationSeconds as Row
    row.calibrationSource = sources.find(s => Number(seconds[s]) > 0) ?? null
  }
  const [{ grand: _, bucket: _b, ...totals }, ...groups] = result
  return { carId, ...(driveId ? { driveId } : { start, end }), bucket, timeZone,
    ...finish(groups.map(({ grand, ...row }) => row)), totals, coverage: { ...coverage, ...totals.coverage as Row },
    assumptions: { massKg, regenRecovery, auxIdleKw, defaultMass: input.massKg === undefined,
      defaultRecovery: input.regenRecovery === undefined, defaultAuxIdle: input.auxIdleKw === undefined },
    basis: 'Estimates on selected drives only. Net uses nonnegative rated range loss × current efficiency. Signed elevation uses mass × gravity × (ascent − recovery × descent). Separate power totals integrate preceding kW over gaps up to 5 s. Regen is already reflected in net. Sparse signals carry within a drive for up to 60 s. Active fractions use observed seconds. Joint HVAC, defroster and battery heating requires ≥10 s stationary on per 10°C absolute temperature difference band and bucket. Subtract ≥10 s stationary off mean there, else the median of ≥10 s off means in the same car’s last 32 completed drives in the year before the selection, else assumed auxIdleKw. Requires positive excess in each active band and ≥80% observed control coverage. calibrationSource reports the weakest baseline used for positive thermal estimates. calibrationSeconds splits observed active time by source. Attribution uses matched drives. The propulsion residual includes other loads. Negative residuals signal model mismatch.' }
}
