# Efficiency, battery, parked drain, trips and gaps

For acceleration, charging curves, estimated energy components and closed calendar comparisons, see [driving, charging and consumption reports](telemetry.md).

Give an agent one question at a time. For example, ask “Group last month's drives by outside temperature. Show rated Wh/km, matched km and excluded drives in each band. Flag any band with fewer than five matched drives.” The agent can get the result in one call to `efficiency_analysis`.

## Shared contract

All five reports require `history`. The optional expense report also requires [private tag access](corrections.md). The existing `summary` grant stays limited to `period_summary`.

| Field | Accepted value |
| --- | --- |
| `carId` | Local TeslaMate integer from 1 through 32767. Optional when the database has one car. |
| `start`, `end` | For a period, UTC timestamps ending in Z, including seconds and up to six fractional digits. Start is inclusive and end exclusive. End must follow start. Efficiency also accepts a single `driveId` in place of both dates. |
| `preset`, `timeZone` | [Local calendar presets](upgrade-2.4.md#defaults-and-precision) replace the UTC interval. The default zone is UTC. Weeks start Monday. Efficiency and battery reports also support calendar buckets. |
| `limit`, `cursor` | Only on efficiency, drain, trips and gaps. Request 1–100 rows, default 50. Repeat the same arguments with `nextCursor` as `cursor` until null. |

Inputs are strict. Unknown keys, unauthorized filters and invalid dates fail. Calendar groups use [TeslaMate's UTC timestamp convention](https://docs.teslamate.org/docs/development/). A local day can span 23 or 25 hours. Convert both boundaries independently.

Each result includes the selection and `coverage`. Request `includeBasis: true` for methodology. Ungrouped efficiency totals omit duplicate rows. A null measurement is unknown. A recorded zero is meaningful. Whole-report totals and coverage repeat on every page. Never add these across pages. Pages can shrink to fit 128 KiB. Signed report cursors bind the tool, credential, scopes and arguments for 15 minutes. They track the position in a computed report. Each call has its own read snapshot. Restart paging if source data changes or a key rotates.

## Driving efficiency

```json
{
  "carId": 1,
  "start": "2025-01-01T04:00:00Z",
  "end": "2025-02-01T04:00:00Z",
  "bucket": "week",
  "timeZone": "America/Halifax",
  "groupBy": "temperature",
  "minDistanceKm": 1
}
```

`efficiency_analysis` accepts an optional `bucket` of `day`, `week` or `month`. Combine it with one optional `groupBy` dimension. Without a bucket, each dimension covers the entire window.

| Dimension | Meaning of `dimension` |
| --- | --- |
| `total` | Default. Null represents all drives together. |
| `drive` | Local drive ID, start, distance, outside temperature, ascent and average speed. |
| `temperature` | Average outside °C bands below 0, [0,10), [10,20] and above 20. |
| `speed` | Average km/h from distance and elapsed time. Bands below 30, [30,60), [60,90) and 90 or more. |
| `elevation` | Metres climbed per km from `drives.ascent`. Bands below 5, [5,15) and 15 or more. |
| `geofence` | Destination fence. Requires `location`. |
| `route` | Ordered departure and arrival places, preferring the geofence and falling back to an address. Requires `location`. Use `read_history` with `table: "positions"` and `driveId` for the actual path. |
| `route_cluster` | Ordered pair of nearby recorded endpoints. Requires `location`. Use `splitByTemperature: true` for seasonal comparisons. |

For `route_cluster`, set `radiusMeters` to 1–4999, default 150. A maximum of 8,192 drives can be grouped per selection. The most frequently observed coordinates seed anchors. Each endpoint joins the nearest anchor within the radius. All buckets in this request share anchors. Reversing direction changes the pair. Missing or invalid endpoints give a null dimension. Check `coverage.missingEndpoints` and `clusteredDrives`. Representative labels come from TeslaMate’s cached addresses. A match does not prove the vehicle followed the same road.

The window selects drives by start time. The default minimum is 1 km. Set `minDistanceKm` from 0 to 1000 to change it. Each row and `totals` provide parallel `rated` and `ideal` results. Each variant multiplies the corresponding range decrease in km by the current `cars.efficiency` in kWh/km. The [TeslaMate efficiency dashboard](https://github.com/teslamate-org/teslamate/blob/v4.5.0/grafana/dashboards/efficiency.json) uses this range-based approach. The stored factor reflects the preferred range, so the other variant is a sensitivity check.

Use `1000 × totalKwh / distanceKm` over the **same matched drives** for Wh/km. A drive with missing ideal range can still contribute to the rated result. Negative changes, missing ranges, invalid distance, invalid duration, short drives and missing factors are excluded as appropriate. Flat changes count as zero and are flagged. Unknown groups and unusable drives stay visible for auditing. Quality counts can overlap.

### Compare with similar drives

Ask “How did this drive compare with my usual Wh/km at similar temperatures and speeds? Show the matched kilometres and how many prior drives support the estimate.”

```json
{ "carId": 1, "driveId": 42, "compareBaseline": true }
```

For a single completed drive omit the dates, bucket and time zone. The default grouping is `drive`. For a day, week or longer window, pass both UTC boundaries and the optional calendar bucket and zone. `compareBaseline` defaults to false. Both modes keep the same distance threshold and location restrictions.

With `compareBaseline: true`, `totals.baseline` and each row's `baseline` compare rated Wh/km with the same car's 365 days before the drive or the window started. Reference drives must start in the lookback, finish by the cutoff, and pass the same quality and distance checks. The reference stays fixed across buckets. Each temperature and average-speed combination above needs at least three eligible prior drives and a positive aggregate rate.

Expected energy is the sum of each matched drive's kilometres times its historical band's kWh/km. `observedWhPerKm` and `expectedWhPerKm` use that same matched distance. Positive `changePercent` means higher consumption. Check `matchedDrives`, `distanceKm`, `minHistoryDrives`, `unknownBand` and `insufficientHistory`. The minimum support includes sparse known bands. Unknown or unsupported bands never receive an estimate. Differences in wind, load or traffic can still affect the comparison.

## Battery health

```json
{"carId":1,"start":"2025-01-01T00:00:00Z","end":"2026-01-01T00:00:00Z","bucket":"month"}
```

`battery_health` returns one row for the interval or one per local month, including months without measurements. Limit monthly requests to 120 months. Set `baselineKwh` to a known usable capacity when new, greater than zero and at most 1000. Otherwise the baseline is the peak estimate observed up to the end of each window. A car first logged years after delivery may already have lost capacity.

The calculation follows the [4.5.0 Battery Health dashboard](https://github.com/teslamate-org/teslamate/blob/v4.5.0/grafana/dashboards/battery-health.json) with window-specific sampling and explicit missing results.

1. Calibrate from completed positive-energy charges with more than 10 recorded minutes, final state of charge at most 95% and positive rated range gain. Use the most common added kWh per rated km rounded to three decimals. Ties prefer the smaller ratio. Fall back to the car's current efficiency if needed.
2. For sessions **ending** in the interval, require added kWh at least 100 times that factor. Take the last valid usable state of charge in each session. Project range to 100% by multiplying range by 100 and dividing by usable percent. Multiply projected rated km by the factor for usable capacity.
3. Report count, minimum, median and maximum across eligible samples in `capacityKwh`, `projectedRatedKm` and `projectedIdealKm`. The `latest` field separately reports the newest usable charge or position reading inside the interval, including drive positions.
4. Average available capacity samples from the latest ten qualifying sessions in that interval. Estimated degradation is the percentage shortfall against the baseline, floored at zero. Flag an overshoot. No eligible data gives null.

Confidence is `supported` with ten recent valid estimates, at least two matching calibration sessions and no baseline overshoot. Fewer supporting readings give `limited`. Missing capacity or baseline gives `none`. This grades coverage. Temperature, battery management recalibration and the start of logging can affect the estimate.

## Parked drain

```json
{"carId":1,"start":"2025-01-01T00:00:00Z","end":"2025-02-01T00:00:00Z","minParkedMinutes":60,"range":"rated"}
```

`vampire_drain` accepts `range` of `rated` (default) or `ideal`, integer `minParkedMinutes` from 0 to 525600 (default 60) and an optional positive `geofenceId` requiring `location`. The minimum is inclusive. Use `includeRows: false` for totals or `topOutliers: 3` for the three highest positive Wh/h rates with known movement, valid energy and no observed charge gain. Both modes omit paging.

The interval must fit fully between recorded events and inside the requested window. A gap may close exactly at the exclusive end. The sweep combines drive and charge boundaries so nested or overlapping events cannot contribute charging time. Open events block ambiguous gaps. A measured odometer change of at least 1 km excludes the gap. An unknown odometer is flagged. Conflicting endpoint fences yield an unknown location.

The report follows [TeslaMate's parked-drain approach](https://github.com/teslamate-org/teslamate/blob/v4.5.0/grafana/dashboards/vampire-drain.json). Gains are excluded separately for percent and range. Reduced usable state of charge suppresses range and energy loss. Percent loss is in percentage points. The totals divide each measured sum by its own covered seconds to get percentage points/day, km/day and Wh/h. Missing evidence never counts as zero drain.

State seconds cover asleep, online, offline and unobserved time. The latest transition wins on overlap. `climateOnObserved` describes parked position samples only. TeslaMate 4.5.0 has no historical suspended state, Sentry flag or preconditioning flag in these tables. These fields return null. A [live MQTT signal](https://docs.teslamate.org/docs/integrations/mqtt/) cannot establish past activity.

## Multi-stop trips and expenses

```json
{"carId":1,"start":"2025-01-01T00:00:00Z","end":"2025-01-02T00:00:00Z","maxGapMinutes":20}
```

`trip_groups` groups consecutive drives whose gap is at most `maxGapMinutes`, an integer from 0 to 1440, default 20. Drive starts must fall in the window. A drive ending later contributes its entire recorded amount. A trip spanning the boundary can therefore split between reports. Open, reversed and later overlapping drives break groups and are counted separately. The efficiency and expense reports also exclude those overlapping records.

Use `includeRows: false` for full-period totals or `topOutliers: 3` for the three longest trips by fully measured distance. Omit `limit` and `cursor` in either mode. Coverage and totals include all eligible drives regardless of which rows appear.

Thirty linked drives give 29 internal stops. Elapsed drive seconds come from timestamps and the balance is stopped time. Stops can include time spent charging. Trips retain short hops. Distance and rated energy totals include only known measurements. Compare their matched counts with the drive count. `location` adds start and end places. Each page covers at most 2,000 drive IDs. If one group exceeds the budget, reduce the gap or narrow the window.

Pass the explicit `driveIds` to [tag_drives](corrections.md) in batches of at most 100. Use `tag_summary` over a UTC window to obtain km, miles, driving seconds, battery kWh and estimated costs per category. The optional `ratePerKwh` takes up to four decimal places in owner currency per battery kWh. Without it, the effective rate divides total cost by total positive battery kWh added on the same completed, priced charges. Coverage distinguishes missing rates, excluded drives and partial energy. The null category means untagged. Charging costs are estimates for the distance driven. Retain actual receipts for accounting.

## Charging and location gaps

```json
{"carId":1,"start":"2025-01-01T00:00:00Z","end":"2025-02-01T00:00:00Z","kind":"all","radiusMeters":100}
```

`data_gaps` accepts `all` (default), `missing_cost`, `unassigned` or `incomplete`. A missing price means SQL null. Free charges have a known zero price. Session rows carry ID, times, minutes, energy added and used, cost and quality reasons. Reasons include open or invalid ends, missing or invalid duration, distance or energy, and nonfinite or negative prices. Check a flagged `negative_cost` against credits or refunds. The combined list shows a session only once, with missing costs first, followed by other incomplete sessions and finally clusters.

Only clients with `location` can see addresses, fences, coordinates or clusters. Others may use `all` without a radius for the permitted session rows. Clusters count unfenced drive destinations and charging positions separately. Set `radiusMeters` from 1 to 4999, default 100. Frequent exact positions seed clusters first. Each remaining point joins the nearest qualifying centre using distance on a sphere. Clusters rank by event count. Each includes a cached `address` from the anchor or a nearby member when available, otherwise null. No coordinates go to an external geocoder. Centres are observed positions. Missing coordinates are counted, and periods exceeding 8,192 distinct coordinates require a shorter window. The other audit modes remain available.
