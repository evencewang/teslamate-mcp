# Current drive in MCP 2.5.0

Ask “How far have I driven on this trip? Include battery change and regen if the samples support them. Tell me how old the last reading is.”

Use `vehicle_status` with `history`. The normal `auto` call returns a `currentDrive` property alongside the existing recorded status. Omit `carId` when the database has only one car. This release keeps the 12-tool catalog and existing input schemas. The reader never wakes the car or makes a Tesla request.

```json
{"source":"database"}
```

For a key with both history and live permissions, request independent MQTT readings in the same response.

```json
{"source":"auto","signals":["state","since","speed","power","shift_state","battery_level"]}
```

## Interpreting the result

| Result | Meaning |
| --- | --- |
| `currentDrive: null` | The snapshot contains no open drive. The latest position may still reference a completed drive. |
| `status: "active"` | Exactly one open drive, with an associated latest car position less than 60 seconds old. Speed can be zero at a stop. |
| `status: "stale"` | The last matching position is at least 60 seconds old. Use the timestamp and age only. |
| `status: "ambiguous"` | Multiple open drives, an open charge, or a conflicting offline/asleep transition. |
| `status: "unknown"` | Missing, mismatched, future or invalid observations. |

A recent observation confirms recent logging. It cannot guarantee that the car is still moving. The 60-second drive threshold is stricter than the five-minute label on `latestPosition`. Each [MQTT signal](mqtt.md) has independent delivery and retention metadata. Retained messages never promote stale drives. Explicit `source: "live"` and live-only keys return MQTT alone.

TeslaMate [opens a drive and attaches samples](https://github.com/teslamate-org/teslamate/blob/v4.5.0/elixir/lib/teslamate/vehicles/vehicle.ex#L2226-L2237) before it [finalizes distance, duration and range](https://github.com/teslamate-org/teslamate/blob/v4.5.0/elixir/lib/teslamate/log.ex#L350-L470). The first streamed sample can precede the provisional drive start. This calculation orders samples by time and ID, and matches both vehicle and drive within the same read-only snapshot.

- `start`, `lastSampleAt`, `elapsedSeconds` and `ageSeconds` separate recorded trip duration from time since the last sample. Elapsed time includes stops. It never advances past the last observation.
- `distanceKm` is the change between endpoint odometers. Missing endpoints, rollbacks, conflicting values at one timestamp and implied averages above 500 km/h suppress distance and dependent estimates. `averageSpeedKmh` includes stops. `speedKmh` and `powerKw` use the latest sample only.
- `battery` uses the first and last valid state-of-charge readings with their own timestamps. `dropPercentagePoints` is signed and requires two distinct instants. A negative value means an observed gain.
- `estimatedNetKwh` prefers a rated range decrease of at least 0.1 km times current car efficiency. The interval with both valid rated range and odometer must cover at least 1 km and 90% of measured distance. `coverage.energyDistanceKm` identifies the denominator. When range support is weak, qualified observed power gives discharge minus recovered energy. It does not fill gaps. `whPerKm` requires at least 1 km and, for the power method, complete powered time. Net energy already accounts for recovery.
- `provisional` stays true until TeslaMate closes the session. Final totals can differ, and TeslaMate can discard a very short drive. Completed-drive reports continue to exclude open drives.

## When motion data is meaningful

These are conservative reporting rules for a partial trip. They do not grade driving safety. They apply to live progress only. The [completed-drive methodology](telemetry.md) stays unchanged.

1. Require at least 60 observed seconds and 0.5 km of verified distance. Count moving time when both speed readings are valid and at least one is 5 km/h or faster. The server discards speed values outside 0–500 km/h in this calculation.
2. Test acceleration and regen independently. Each needs at least 30 usable moving intervals and 30 usable moving seconds, with at least 90% of elapsed time **and** 90% of observed moving time covered. A burst of samples in a few seconds cannot pass. A long idle period cannot mask missing motion samples. Time comparisons use microseconds before presentation rounding.
3. Regen integrates the earlier power reading over valid speed intervals greater than zero and no longer than two seconds, including stops. Negative power contributes its magnitude to `energyKwh`. Positive power contributes to `dischargeKwh`. `shareOfDischargePercent` needs at least 0.10 kWh of discharge. Descents can exceed 100%.
4. Acceleration uses speed changes between roughly one-second observations with actual separation of 0.5–2 seconds. Missing readings, duplicates and gaps split consecutive events. Hard acceleration exceeds +3 m/s² and hard braking falls below −3.5 m/s². Braking magnitudes are positive. Each direction needs five matching intervals for mean and peak and 20 for p95. Counts represent consecutive runs.
5. Read `coverage.regen` and `coverage.acceleration` for the reason, moving intervals, moving seconds and coverage percentages. A supported zero means zero was observed. Unsupported values remain null. A short or insufficiently measured drive can still show basic progress. Above 100,000 attached samples, the response keeps recent status, indicates `sample_limit`, and skips full-drive calculations. A motion query exceeding the SQL budget reports `query_budget`.

## Route and privacy

For GPS history, a key with `history` and `location` can supply the active `driveId` to `read_history`. This example uses a synthetic ID. Repeat with the returned cursor, or omit `sampleSeconds` for every recorded point.

```json
{"table":"positions","driveId":42,"sampleSeconds":30}
```

For a destination, request `active_route` explicitly with a live and location key. Check the route signal's own freshness. A navigation destination can change or be absent. No destination or coordinates are copied into `currentDrive`.

```json
{"source":"auto","signals":["active_route","state"]}
```

The one-car mobile `reports` key remains limited to `consumption_report`. The `summary` key still sees only `period_summary`. Mobile drive progress belongs in the app's own restricted snapshot. Keep MCP credentials on the server.
