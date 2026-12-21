# Driving, charging and consumption reports

The `history` grant enables all four reports below. See the [2.4 migration guide](upgrade-2.4.md) for the updated calls. The exclusive `reports` grant enables only `consumption_report` for one enabled car. A summary-only key retains access to `period_summary` alone. These tools use existing TeslaMate records and never contact the vehicle. All IDs and dates below are synthetic.

| Question | Tool | Event selection |
| --- | --- | --- |
| How often did I accelerate or brake hard last month? | `driving_behavior` | Drive start or one drive |
| What did fast charging cost per kWh and did the heater run beforehand? | `charging_analysis` | Session start or one charge |
| How much could hills and climate control explain? | `efficiency_analysis` with `view: "breakdown"` | Drive start or one drive |
| Was the increase in energy use due to distance or Wh/km? | `vehicle_digest` with `frequency` | Completion time in two closed calendar periods |

## Shared inputs

- Supply `carId` (integer 1–32767) for multi-car databases and restricted clients. Use TeslaMate's local ID. A drive or charge ID must belong to that car.
- For the first three reports use a local `preset` or `start` and `end` in UTC, including seconds, optional microseconds and the final Z. Filters are inclusive at the start and exclusive at the end. Each completed event belongs wholly to its start window. Open and malformed events are counted separately.
- `bucket` accepts `total` (default), `day`, `week` or `month`. A valid IANA `timeZone` resolves presets and calendar buckets and defaults to UTC. Explicit timestamps remain UTC. Invalid zones fail. Weeks start Monday. UTC boundaries can move across daylight saving changes.
- For paged results, use `limit` from 1 to 100, default 50. Repeat the same arguments with `nextCursor` as `cursor` until null. Pages can shrink to fit 128 KiB. A signed cursor expires after 15 minutes. A new call uses a new snapshot. Restart after data or key changes. Count report-wide totals once.
- Read `coverage` before comparing values. Use `includeBasis: true` on history reports to see methodology. Missing evidence yields null. A measured zero is meaningful. Monetary values are in the owner's configured currency. Exact database decimals can be strings.

## Driving behavior and acceleration

This report uses completed drives. Use [current drive status](current-drive.md) for provisional measurements and the stricter coverage checks applied before a drive ends.

Ask “Compare acceleration and braking by week. Give the mean, 95th percentile, peak, hard events per 100 km and the percentage of driving time with valid acceleration readings.”

```json
{
  "carId": 1,
  "start": "2025-01-01T04:00:00Z",
  "end": "2025-02-01T04:00:00Z",
  "bucket": "week",
  "timeZone": "America/Halifax"
}
```

To find outliers use an unbucketed period and `topDrivesBy` set to `hard_events`, `peak_power` or `max_speed`. The ranking uses the same measurements as a single-drive query. Drives without the ranking measurement are excluded. Ties use the newest start and then the highest ID.

```json
{
  "carId": 1,
  "start": "2025-01-01T00:00:00Z",
  "end": "2025-02-01T00:00:00Z",
  "topDrivesBy": "hard_events",
  "limit": 5
}
```

```json
{ "carId": 1, "driveId": 42 }
```

- **Acceleration and braking** use timestamped speeds ordered by time and position ID within a drive. For dense streams the first observation in each drive-relative second provides a reference point. Sparse readings, segment ends and the endpoints of long gaps are retained. Use actual elapsed time, `(next km/h − current km/h) / (3.6 × seconds)`, for intervals of 0.5 through 5 seconds. Speed and power retain their original cadence. Each direction has a time-weighted mean, sample p95 and peak in m/s². Braking is shown as a positive magnitude. TeslaMate 4.5.0 supplies no pedal, drive mode or direct acceleration measurement here.
- **Hard events** count consecutive runs above +3 or below −3.5 m/s² once per run. A missing speed, duplicate timestamp, gap over five seconds or measured return inside the thresholds ends the run. One short pair between two same-direction hard intervals leaves the event intact. Rates use drives with measurable acceleration and a positive distance. Check `eventRateDistanceKm`, `validAccelerationIntervals` and `accelerationTimePercent`. `rawShortIntervals` counts original speed pairs under 0.5 s. `tooShortForAcceleration` counts the ones still too short after resampling. Very brief peaks can be smoothed, and sparse records can miss events.
- **Speed** gives the distance-weighted mean of individual drive averages, the elapsed mean (total km divided by matching drive hours), sample p95 and peak. Time shares use the first speed of each valid pair in bands below 50, 50–<80, 80–<110 and at least 110 km/h.
- **Power** reports positive discharge and the magnitude of negative regenerative power. Mean kW uses valid elapsed seconds of that sign. P95 uses recorded positive samples. Peaks also consider drive-level extrema. Discharge and recovered kWh integrate the earlier power value over positive intervals up to 5 seconds. Regen share divides recovered kWh by discharge kWh. Review speed and power time coverage separately.

## Charging analysis

```json
{
  "carId": 1,
  "start": "2025-01-01T00:00:00Z",
  "end": "2025-04-01T00:00:00Z",
  "bucket": "month",
  "groupBy": "type",
  "lookbackMinutes": 30
}
```

- `groupBy` accepts `type` (default), `brand`, `geofence` or `total`. Any true fast-charger flag makes the session `fast`. Known flags all false yield `non_fast`. All missing yields `unknown`. Treat these as proxies for DC and AC. Check `mixedFlags`. Brand and geofence subdivide each type.
- With `location`, supply `homeGeofenceId` to split by a known home fence, another fence or an unknown location. Omit `groupBy: "total"` for this split. Geofence grouping also requires `location`. The tool never infers home from visit frequency.
- Cost per added and drawn kWh divides known cost by matched positive energy for each measure. Free sessions contribute zero cost. Missing prices never count as free. Check `coverage.cost`, `pricedAdded` and `pricedDrawn`. `efficiencyPercent` uses the ratio of matched sums. `validatedEfficiencyPercent` excludes above-input pairs, which are counted in `coverage.aboveInput`.
- For fast charges, `lookbackMinutes` accepts 15–45, default 30. The immediately preceding completed drive contributes only heater observations within this window before charging. A true flag yields `detected`, only known false values yield `not_detected` and no known observations yield `unknown`. This is evidence of heating. It cannot establish the driver's intent or prove navigation-triggered preconditioning.

For a curve, supply a completed `sessionId` and omit grouping. A pair of UTC bounds may constrain that session's start. The first recorded row per bin gives battery percent, kW, voltage in V and current in A. `curveBy: "time"` is the default with `sampleSeconds` 1–86400, default 60, measured from session start. For `soc`, use `socStep` 1–100 percentage points, default 1. SOC bins start at zero and omit missing state of charge. Returned points are chronological.

```json
{ "carId": 1, "sessionId": 75, "curveBy": "soc", "socStep": 5 }
```

## Energy breakdown

```json
{ "view": "breakdown", "carId": 1, "driveId": 42, "massKg": 2050, "regenRecovery": 0.65, "auxIdleKw": 0.3 }
```

TeslaMate does not sub-meter individual loads. Use this report to explore possible causes, and keep the estimates separate from measured charging energy.

- `netKwh` uses a nonnegative drop in rated range multiplied by the car's current kWh/km factor. Range gains are flagged. `integratedNetKwh` separately subtracts integrated regen from discharge over observed power intervals. Regen is already reflected in both net measures.
- `elevationKwh` uses `massKg × 9.80665 × (ascent m − regenRecovery × descent m) / 3600000`. A net descent can yield a credit. Use loaded mass in kg (500–10000) and a recovery fraction (0–1). The defaults of 2000 kg and 0.65 are illustrative assumptions. Override them for the vehicle and load.
- `climateCoverage` reports active and observed seconds for HVAC, defrost, battery heating and their union. Sparse flags and paired temperatures carry forward within one drive for up to 60 seconds. No power or speed measurement is carried across a gap longer than 5 seconds.
- Combined heating and climate demand uses mean stationary power while controls are active. Each active 10°C band of absolute cabin-to-outdoor temperature difference must have at least ten stationary-on seconds in the bucket. A drive also needs at least 80% observed control time. The idle baseline below is subtracted from that demand. A nonpositive measured difference leaves the estimate null. An observed fully inactive drive can have zero thermal energy.
- Use `attribution` to compare components over exactly the same drives. `propulsionResidualKwh` includes other unmeasured loads. A negative residual signals model mismatch. Independent totals can cover different drives and need not sum.

### Winter calibration

When heating stays on all day, look at `totals.calibrationSource` or the equivalent field on each row. The first available baseline wins.

| Source | Idle power used |
| --- | --- |
| `bucket` | Time-weighted stationary controls-off mean in the same temperature band and bucket, with at least ten seconds observed. |
| `car_history` | Median of per-drive stationary controls-off means. Each contributing drive needs ten seconds off. The search covers the same car's latest 32 completed drives in the year before the requested window or individual drive. |
| `default_aux` | Assumed idle load, default 0.30 kW. Supply `auxIdleKw` from 0 to 5 to override the assumption. `assumptions.defaultAuxIdle` identifies the default. |

A mixed group reports its weakest contributing source. `climateCoverage.calibrationSeconds` splits observed active seconds on calibrated drives by source. `historyDrives` and `historyIdleKw` describe the historical sample if needed. A null source means no positive thermal estimate contributed. Check `uncalibratedDrives` and `insufficientStateDrives`. An assumed baseline cannot fill missing controls, temperatures, or stationary-on evidence.

### Large drive windows

Both driving and energy tools accept a single `driveId` without dates, calendar buckets, ranking or sampling. For periods, `sampleMode: "none"` is exact and rejects more than `maxDrives` eligible drives (default 4000). `deterministic` selects whole drives evenly by rank in start time and ID order (default 100). Both modes accept 1–10000. Open, invalid and overlapping drives are counted separately. The sample covers the entire window before grouping. Compare `drivesAnalyzed`, `eligibleDrives` and `totalDrives`. Sampled totals describe only that subset.

```json
{
  "carId": 1,
  "view": "breakdown",
  "start": "2025-01-01T00:00:00Z",
  "end": "2026-01-01T00:00:00Z",
  "bucket": "month",
  "sampleMode": "deterministic",
  "maxDrives": 100
}
```

For exact results over a busy year, split at calendar boundaries if a statement exceeds its resource budget. Never average percentiles or add sampled totals to extrapolate a full year. For energy attribution, changing the bucket also changes the pool of stationary observations.

## Weekly, monthly or annual consumption

Use `vehicle_digest` with `frequency` for history access. The car-bound mobile credential continues to call `consumption_report`.

```json
{ "carId": 1, "frequency": "month", "timeZone": "America/Halifax", "asOf": "2025-04-15T12:00:00Z" }
```

`frequency` accepts `week`, `month` or `year`. `asOf` is an optional UTC reference instant no later than now. The report excludes its containing calendar period and compares the two previous complete periods. The example compares March with February. Omit `asOf` to use the current instant. The tool returns data on demand and schedules nothing.

A `reports` key requires its bound `carId`, `frequency` and an explicit IANA `timeZone`. It accepts optional `asOf` and `includeHighlights`. It rejects range overrides and requires the car to be enabled with a configured TeslaMate range preference. A `history` key keeps its UTC default and optional `range` override. Set `includeHighlights` to true to request additional aggregates for the latest completed period in the same read snapshot. The default result omits `highlights`.

Weekly highlights use drive starts for acceleration, braking, regeneration and measurement coverage. Monthly highlights use charge starts for charger types and heater evidence. Annual highlights use charge end times for capacity estimates and confidence. Only supported estimates show a shortfall from peak capacity. Missing highlights return `null` and preserve the core revision. When available, the highlights contribute to `revision` so telemetry corrections can invalidate an earlier report.

- The report assigns completed drives and charges by **end time** in each UTC `[start, end)` interval to match the mobile reporting convention. A drive crossing midnight can count in a different period from the start-based tools.
- For `history`, `range` accepts `rated` or `ideal`. Without an override, a history client with `operations` gets the configured preference when available. Other history calls default to rated. Check `rangeSource`. Driving energy requires positive distance and a range decrease of at least 0.1 km. Wh/km uses the matched distance.
- Charging efficiency pairs positive input with added energy between zero and input. `knownCost` is a subtotal. Grid pricing uses only matched, priced positive grid energy.
- For `history` clients, `consumption-v2` sets `comparisonQuality` to `complete` when every trip qualifies, `partial` when some trips are excluded but both periods have at least 90% matched distance, and `insufficient` when a prerequisite fails. Each period needs prior history, known distances for all trips and positive matched distance, energy and Wh/km. The threshold uses unrounded values. Inspect `current.coverage.matchedDistancePercent` and its previous-period counterpart. `comparableDriving` is true for complete and partial comparisons.
- The car-bound `reports` scope retains the strict `consumption-v1` mobile response. It requires complete trip coverage for comparisons and excludes the extra quality fields and `includeHealth`. A short unmatched trip can still suppress its comparisons.
- Changes are null when evidence is insufficient. History coverage checks the earliest recorded start and cannot prove uninterrupted logging. Contributions use matched kilometres and energy only. Distance contribution holds the previous rate constant. Rate contribution uses the current matched distance. Both use unrounded inputs before independent rounding.
- `version` and `revision` identify the calculation and the aggregate evidence for both periods. Recompute after corrections. This tool returns no raw positions, trip IDs or AI-generated narrative.

### Optional health summary

```json
{ "carId": 1, "frequency": "week", "timeZone": "America/Halifax", "includeHealth": true }
```

A `history` client can request `health` alongside the two period totals. The extension is off by default and can be combined with `includeHighlights`. The queries share a read snapshot and contribute to the report revision.

- `tpms` includes front left, front right, rear left and rear right (`fl`, `fr`, `rl`, `rr`). Pressures in bar use the median of local daily means to limit the impact of dense logging. Each wheel shows day and sample counts. Delta requires at least three observed days in each period. Temperature can affect the readings.
- `parkedDrain` uses the [parked interval checks](analysis.md) and requires known odometers, usable energy measurements and a whole gap of at least 60 minutes within a period. A spike exceeds the previous period's 75th percentile plus 1.5 times its interquartile range in Wh/h. The threshold requires four measured prior gaps and a positive upper quartile. A missing threshold or no measured current interval yields a null spike count.
- `unpricedCharges` counts completed charges with missing cost in each period. An explicit zero is priced. Check the separate invalid cost count for malformed values. The summary makes no changes to bills or locations.
