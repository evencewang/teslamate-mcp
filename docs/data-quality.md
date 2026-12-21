# Interpreting period summaries

`period_summary` preserves the original totals and adds `coverage` and `matchedEnergy`. This fixed contract is for the `summary` grant. History clients use [vehicle_digest](upgrade-2.4.md#how-the-digest-works) with separate coverage semantics. No extra inputs are required. The tool returns aggregates only. Keep them private, since a short interval can reveal activity.

## Give totals their context

The period includes completed drives and charging sessions that **started** at or after `start` and before `end`, in UTC. A session that ends later still contributes its entire recorded amount. An open session is excluded. Records in a period can change as events finish.

Check `coverage` for `distance` and `duration_min` on drives, and `cost`, `charge_energy_added` and `charge_energy_used` on charging sessions.

| Coverage | Meaning | How to report it |
| --- | --- | --- |
| `none` | No completed records in that category | Say no completed events were recorded for the interval. |
| `missing` | Every record has a null value for the field | Say the amount is unknown. |
| `partial` | Only some records have a value | Give the recorded subtotal and the number of contributing events. |
| `complete` | Every record has a value and the sum is finite, including recorded zeros | Report the recorded total. |
| `invalid` | A populated metric produced a non-finite sum | The returned sum is null. Flag the input quality problem. |

Coverage measures whether a field was populated. It cannot detect missing events, validate a sensor, reconcile invoices or identify a currency. Preserve nulls. Use the original `count_<field>` and `count` strings to explain exactly how much of a total was observed. Mean speed uses total km divided by total logged hours and rounds once to one decimal. It is unavailable if either field has missing values, total duration is zero or the totals are invalid.

## Use the same sessions for both energy measurements

`matchedEnergy` selects sessions with finite, nonnegative battery energy added and finite, positive estimated charger energy used. These are session totals from `charging_processes`. Summing the cumulative readings from `charges` would double count energy.

- `count` is the number of matched sessions. `addedKwh` and `usedKwh` preserve the database decimal strings for this subset.
- `addedToUsedPercent` equals 100 times the matched sum added divided by the matched sum used. It weights by charger energy. The calculation uses integer hundredths of a kWh and rounds once to the nearest tenth of a percentage point, with ties rounded up.
- `aboveInput` compares the unrounded sums. A true value flags an estimate in which energy added exceeds estimated input, even if the displayed ratio rounds to 100%. Do not claim a measured physical efficiency, energy creation or an equipment fault from this ratio.
- With no matching pairs, `count` is `"0"`, and both sums, the ratio and the flag are null. The original charging totals remain available. The three bounded reads share one read-only, repeatable PostgreSQL snapshot. A later call can see newly committed values.

### Synthetic example

For the [test fixture](../test/fixtures.sql), request `period_summary` with the following arguments.

```json
{"carId":1,"start":"2000-01-01T00:00:00Z","end":"2000-01-03T00:00:00Z"}
```

| Completed session | Added (kWh) | Estimated input (kWh) | Recorded cost |
| --- | ---: | ---: | ---: |
| First | 8.00 | 10.00 | 2.50 |
| Second | 5.00 | Unknown | Unknown |

The two sessions added 13.00 kWh in total. Only the first session recorded both readings. Its matched ratio is 80.0% (8.00 ÷ 10.00). Dividing 13.00 by 10.00 would compare two sessions against one. Report the recorded cost of 2.50 for one of two sessions and mark the full cost as unknown.
