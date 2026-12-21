# Synthetic query benchmark

## MCP response sizes in 2.4.0

Two local MCP servers read the same PostgreSQL [synthetic fixture](../test/benchmark.sql). Both used one car and January 2000, with a factor of 0.17 kWh/km, fixed 20.3 km rated range decreases and a 1°C outside average. Measurements count UTF-8 bytes of serialized structured content before transport wrapping. Model tokens and conversation savings depend on the client and question.

| Report | 2.3.2 bytes | 2.4.0 bytes | Reduction |
| --- | ---: | ---: | ---: |
| Efficiency, total | 1,543 | 629 | 59% |
| Charging, total across types | 1,840 | 798 | 57% |
| Driving behavior, total | 2,003 | 1,268 | 37% |
| Energy breakdown, total | 4,085 | 1,594 | 61% |

The two newer totals-only modes also avoid returning pages of detail. The original default trip page used 13,651 bytes and the 2.4.0 totals request used 342. Parked drain used 24,724 and 832 respectively. Those comparisons deliberately omit row detail in the newer calls. This fixture's digest used 1,099 bytes. The catalog itself shrank by 1.5% because the 12 tools expose more options.

The two versions returned identical results on 36 car-bound mobile comparisons across three frequencies, two time zones, three reference instants, with and without highlights. The summary-only schema and fixture response also matched.

## Historical pagination and reporting tests

At 80% of the way through the sampled results, v2 reduced median page time by about **78%** in either direction. It skipped completed time bins before sorting and kept the current bin to resolve ties correctly. Both directions returned the same rows as v1 in all 21 paired trials. First-page times were effectively unchanged. One consistent read-only snapshot per tool reduced median summary time by **30%** and status time by **35%**.

## Measurements

Elapsed milliseconds on one arm64 Mac with Node 24.20.0 and PostgreSQL 18.7, using a private Unix socket and one caller. Each column shows a median or a nearest-rank 95th percentile. These figures describe the fixture only. They exclude MCP transport, network transit, production load and startup.

| Operation | v1 median | v2 median | v1 p95 | v2 p95 |
| --- | ---: | ---: | ---: | ---: |
| First page for one car | 0.77 | 0.76 | 1.02 | 0.91 |
| Same car, cursor after 80,000 rows | 0.65 | 0.66 | 0.78 | 0.75 |
| Same car, offset 80,000 control | 18.58 | 18.45 | 19.10 | 19.44 |
| First sampled page | 84.88 | 83.43 | 89.52 | 87.74 |
| Deep sampled page, oldest first | 82.35 | 18.39 | 86.02 | 20.20 |
| Deep sampled page, newest first | 80.85 | 18.18 | 87.06 | 20.99 |
| Monthly position groups by car | 33.04 | 33.10 | 34.88 | 35.32 |
| Monthly charge groups by joined car | 5.14 | 5.15 | 5.36 | 5.36 |
| Daily speed percentile in a local time zone | — | 85.69 | — | 87.85 |
| Period summary | 1.03 | 0.72 | 1.15 | 0.87 |
| Vehicle status with sparse samples | 7.22 | 4.73 | 9.70 | 6.09 |

The local-day case computes the 95th percentile of speed for each of 200 days. The p95 column measures the run time of that entire query. V1 lacks this operation.

## What to use

- Follow `nextCursor` when reading long histories. The deep cursor took under a millisecond here. The control [discarded 80,000 rows](https://www.postgresql.org/docs/18/queries-limit.html) to return the same 50. Raw history uses keyset pagination. Derived reports can page over a bounded, ordered set of groups.
- Ask for a narrow UTC range when sampling. The first page still has to consider all matching bins. Use `sampleBy: ["car_id"]` to preserve a separate point for each car.
- Use `aggregate_history` when the question needs counts, totals, extrema or percentiles. The monthly groups replaced 300,000 position samples with 21 rows. First narrow the observation range for percentiles, which require ordering values.
- Use a single [repeatable-read transaction](https://www.postgresql.org/docs/18/transaction-iso.html#XACT-REPEATABLE-READ) for related reads. An early v2 build used three transactions for a summary and took 1.77 ms versus 1.22 ms for its paired baseline. Sharing one snapshot now checks permissions once and keeps results consistent during writes. The final code beat its own paired baseline on all 21 summary and all 21 sparse-status trials. The table reports that final run.

## Reproduce

Use the [setup prerequisites](../README.md) for PostgreSQL tests. Run from the v2 repository root. Set `PGBIN` and `PSQL` if needed. The optional directory argument imports code from a **trusted** local v1 source checkout with dependencies installed. Omit it to verify v2 alone.

```sh
node test/benchmark.ts ../teslamate-mcp > /tmp/teslamate-comparison.csv
```

The [runner](../test/benchmark.ts) creates an isolated database in a fresh private directory, disables TCP, loads the [test schema](../test/schema.sql), adds [deterministic synthetic records and indexes](../test/benchmark.sql), applies the reader grants, and checks coverage for each version. It stops and removes the cluster afterward. No live credentials, vehicle records or production schema changes are needed.

Each of three cars has 400 drives over 200 days, 250 positions per drive, 100 charging sessions and 120 samples per session. This yields 300,000 positions, 1,200 drives, 300 charging sessions and 36,000 charging samples. The fixture models secondary indexes explicitly. Real data distributions, physical layout and indexes can differ.

The runner discards two warmups per operation and version, then alternates execution order for 21 paired trials. It times query compilation, read-only permission checks, PostgreSQL execution, transfer and decoding. Summary and status measurements include their helper logic. It verifies results outside the timer, including shared fields across versions, ties across cars at the cursor, fallback battery timestamps, incomplete coverage, 87 matched sessions with a 90% energy ratio, and daylight-saving boundaries. The 21 observations provide a local comparison with limited tail precision. Differences of a few percent may reflect background activity.

The [441 recorded observations](benchmark-trials.csv) contain only `version`, `scenario`, `trial`, `elapsed_ms`, `rows` and `db_reads`. Pair by scenario and trial. For each version and scenario, sort elapsed times ascending and take observations 11 and 20 for the median and p95. There are 441 observations with the baseline or 231 for v2 alone.

## Telemetry queries

Run `npm run coverage:db` with the configured service reader. The `analysisIndexes` entry checks for a valid, ready, nonpartial B-tree with the relevant ID first, a B-tree with that ID then date, and a BRIN with that pair. It reports only key names and availability. A BRIN can skip physical block ranges. The query must still order consecutive samples by date and ID. The diagnostic never changes indexes or privileges.

The checked 4.5.0 installation had BRIN on `positions(drive_id, date)` and a B-tree on `charges(charging_process_id)`. Neither table had a full B-tree beginning with its target ID and date. The reports process each drive's position window separately in PostgreSQL to avoid a global sort of all raw telemetry.

A 2.2.0 local sizing check used one synthetic car, 1,460 drives of 1,000 positions each and 175,200 charge samples across a year with the observed index layout. In one pass exact annual driving behavior took 3.10 s, monthly groups 2.87 s and the top ten drives 2.90 s. Monthly energy attribution took 4.30 s. Selecting 100 drives deterministically reduced the two monthly queries to 0.21 s and 0.31 s. Grouped charging took 0.21 s and the yearly consumption comparison took 0.32 s. These single runs on the test Mac are sizing examples only. EC2 latency depends on data, load and physical layout.

In a separate 2.3.1 test, 1,460 synthetic drives each had 1,000 positions spaced one third of a second apart. Ranking scored the full year and computed detailed distributions only for the ten returned drives. The same fixture took 4.12 s for hard-event ranking before this change and 2.52–2.59 s afterward. Ranking by maximum speed and peak power took 1.11 s and 1.17 s. Exact annual driving behavior took 4.28 s and a deterministic 100-drive monthly sample took 0.30 s. The full-year energy query with heating on throughout took 4.18 s. The aggregate calendar report with its health summary took 0.24 s. These local runs use the original five-second statement budget. Keep the sampling fallback for larger data sets or concurrent load.

Use [the report guide](telemetry.md#large-drive-windows) to choose exact windows or explicit sampling. The statement timeout and temporary file limit still apply. A small output limit alone cannot bound the work of ranking every drive.
