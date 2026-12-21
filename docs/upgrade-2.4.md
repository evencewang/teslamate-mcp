# TeslaMate MCP 2.4.0

## Start with one question

Ask “How much did driving and parking cost per kilometre over the last 30 local days? Flag missing prices, poor sleep and unusual efficiency, and tell me how complete the evidence is.” An agent with `history` can use **one** `vehicle_digest` call.

```json
{"preset":"last_30d","timeZone":"America/Halifax"}
```

Use a local TeslaMate `carId` if more than one car exists. Keep results private. This release uses the existing database reader and MQTT subscriber. There are no new grants, schema changes, writes, third-party geocoding calls or Tesla requests.

## Upgrade an agent

Refresh tool discovery. Owner clients now see 12 read-only tools. Replace hard-coded calls and allowlists using the following map. Retired owner names are absent from discovery and cannot be invoked on a history credential.

| Earlier owner call | Request in 2.4 | How to read the result |
| --- | --- | --- |
| `live_status` | `vehicle_status` with `source: "live"` | MQTT-only snapshot. Omit `signals` for all permitted signals. |
| `vehicle_status` | Same name, default `source: "auto"` | Database fields remain at the top level. With both grants, `live` adds selected MQTT signals. Use `source: "database"` for stored observations alone. |
| `period_summary` | `vehicle_digest` with a preset or UTC dates | Read `totals`, `coverage`, `wallToWheel`, `sleep` and `findings`. Elapsed drive timestamps replace rounded log minutes. |
| `consumption_report` | `vehicle_digest` with `frequency` | Same history calendar comparison by completion time. No preset or start/end. Optional `asOf`, `range`, `includeHealth` and `includeHighlights` apply only here. |
| `energy_breakdown` | `efficiency_analysis` with `view: "breakdown"` | Thermal, elevation, propulsion and regen estimates. Mass, recovery, idle and sampling options belong to this view. |
| `trip_route` | `read_history` with `table: "positions"` and `driveId` | Chronological GPS samples. Only `sampleSeconds`, `limit` and `cursor` may accompany this pair. Requires `location`. |

`describe_data`, `read_history` and `aggregate_history` remain the general-purpose tools. Use `charging_analysis`, `driving_behavior`, `efficiency_analysis`, `battery_health`, `vampire_drain`, `trip_groups` and `data_gaps` for deeper questions. The two remaining entries are `vehicle_status` and `vehicle_digest`.

**Restricted clients retain their existing contracts.** A `summary` key still exposes only [period_summary](data-quality.md). The separate car-bound `reports` key still exposes only [consumption_report](telemetry.md#weekly-monthly-or-annual-consumption) with the strict mobile `consumption-v1` response. Neither accepts new controls. The mobile reader still requires full drive coverage. Digest findings and estimated cost per km are available to authorized history agents. This release leaves the native app unchanged.

## Defaults and precision

- For a car-specific history report or database status, omission of `carId` succeeds only when the database contains exactly one car. MQTT-only selection requires exactly one configured ID. Raw tables keep their original filters. Restricted clients and local mutations require their original explicit inputs.
- Supply `start` and `end` as UTC instants in a half-open interval, or pass `preset` with an optional IANA `timeZone` (UTC by default). `today` and `yesterday` cover one local calendar date. `last_7d` and `last_30d` include today and six or 29 preceding dates. `this_month` starts on local day one. All except yesterday end at the next local midnight. Today's records can still change. The server resolves both midnights independently, including on daylight saving transitions. Responses show UTC boundaries. Use fixed UTC dates for exports spanning midnight.
- A preset replaces both dates. Do not combine one with a single drive or charge, a GPS route, or a calendar comparison. Presets also work for raw rows and aggregates on tables with a primary time column. Never assume a single car when reading unfiltered raw tables.
- History analysis reports omit methodology by default. Set `includeBasis: true` for interpretation and sampling notes. Totals appear once for ungrouped energy, efficiency and charging reports. Read `totals` and top-level `coverage` even without `rows`. Charging by type, curves, calendar groups, individual drives and behavior rows remain available.
- Calculations use unrounded inputs. Analytical responses usually show km, kWh, percentages and bar to two decimal places, temperatures and kW to one, and seconds as integers. Cost per km uses five decimals. Assumptions, exact decimal strings, IDs, raw observations, coordinates and UTC timestamps retain their precision. A displayed zero can be a small rounded measurement. Null indicates missing or insufficient evidence.
- `includeRows: false` gives full-period totals and coverage for trips or parked drain. `topOutliers` from 1 to 10 returns an `outliers` list in place of normal rows. Do not combine either compact mode with `limit` or `cursor`, or request ordinary rows alongside outliers.

## How the digest works

Without a frequency, `vehicle_digest` defaults to the last seven local dates. Explicit ranges are limited to 366 days. The server takes one read-only snapshot. It assigns completed drives and charges by start time. Invalid, overlapping driving and open records have separate coverage counts. It includes only **whole** non-charging gaps between completed events inside the selection. An ongoing gap, or one crossing a boundary, cannot be measured this way.

### Estimated wall-to-wheel cost

1. Estimate driving kWh from a rated range drop of at least 0.1 km multiplied by current car efficiency. Match each estimate to that drive's distance.
2. Add measured parked energy from whole gaps of any length. Require known odometers with less than 1 km movement, valid range and efficiency, no reduced usable charge and no recorded battery gain. Missing observations stay missing.
3. For sessions with positive battery kWh added no greater than drawn kWh, divide total added by total drawn. Divide the driving-plus-parking sum by that efficiency to estimate wall energy. The difference is estimated charging loss. Adding logged grid kWh again would double-count energy.
4. Calculate a weighted grid price from those sessions with finite nonnegative known costs, including free sessions. Divide their cost by their own drawn kWh. Multiply estimated wall kWh by that rate and divide by matched driving km.

`estimatedCostPerKm` is a replacement-energy estimate in the owner's currency. Battery inventory can change between periods. The price mix on unpriced sessions may differ. Use `totals.knownCost` for recorded charging spend and check `coverage.cost`. The estimate requires all eligible drive distances known, at least 90% of km matched, measured parking, charging pairs and a price. `coverage.wallToWheel` is `insufficient` if the rate cannot be estimated, `partial` if some evidence is excluded, or `supported` for full eligible evidence. Even supported estimates omit parking outside closed gaps.

### Sleep and findings

Sleep covers whole parked intervals of at least 60 minutes. Asleep and online shares use all of that parked time. Unobserved time stays explicit. The two shares are null when no historical state is known. `longestOnline` identifies a continuous online span. An online state alone cannot identify what woke the car. A location-authorized key may see a geofence ID. Add `includeLocation: true` to request coordinates from the preceding drive end or charge position for the longest span and parked spike. They describe recorded parking locations.

The digest returns up to one finding of each kind. These are screening rules, with sparse observations left unranked.

| Finding | Evidence |
| --- | --- |
| `parked_drain` | Hour-long or longer gaps exceeding the preceding 30 days’ upper quartile plus 1.5 interquartile ranges. Requires at least four measured reference gaps and a positive upper quartile. Selects the largest excess energy over the prior median rate. |
| `missing_cost` | Number of completed charges with a null cost. Open sessions are available in `data_gaps`. |
| `efficiency` | At least a 5% change from the car’s prior 365-day temperature and speed baseline. Requires known distances and at least 10 km and 80% of eligible distance matched. Positive means higher Wh/km. |
| `tire_pressure` | At least three local days of simultaneous, valid four-wheel readings. The lowest wheel's median daily deficit against the other three averages at least 0.08 bar. Temperature and loading may affect readings. |

Ranking uses the observed value relative to the rule's threshold. Missing cost scores one plus the fraction missing. Ties follow table order. This ranks investigation priorities and makes no causal diagnosis.

## More examples

**Compare recurring trips by temperature** with `efficiency_analysis` and the location grant. The direction and both endpoints must match. This can group different roads between the same two places.

```json
{"preset":"last_30d","timeZone":"America/Halifax","groupBy":"route_cluster","radiusMeters":150,"splitByTemperature":true}
```

**Find high parked losses** with `vampire_drain`.

```json
{"preset":"this_month","timeZone":"America/Halifax","topOutliers":3}
```

**Compare calendar months** with `vehicle_digest`.

```json
{"frequency":"month","timeZone":"America/Halifax","includeHealth":true}
```

**Inspect a single drive's heating estimate** with `efficiency_analysis` using an invented drive ID.

```json
{"view":"breakdown","driveId":42,"includeBasis":true}
```

[Full analysis guide](analysis.md) · [Telemetry calculations](telemetry.md) · [Connection instructions](clients.md)
