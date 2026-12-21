# PostgreSQL coverage

The TeslaMate **4.5.0** deployment exposed **16 public tables, 198 columns and no public views** in the schema-only check. All 198 column names and SQL types match the [static catalog](../src/catalog.ts). It describes the fields, units, access scopes, pagination keys and 21 supported foreign-key joins. The [empty SQL fixture](../test/schema.sql) preserves the names, types, enums and keys with minimal constraints for synthetic inserts. It is only for a disposable test database.

The inventory was checked against the pinned [migrations](https://github.com/teslamate-org/teslamate/tree/v4.5.0/elixir/priv/repo/migrations) and [data model](https://github.com/teslamate-org/teslamate/tree/v4.5.0/elixir/lib/teslamate). TeslaMate [documents MQTT as its supported integration and warns that the internal schema can change](https://docs.teslamate.org/docs/faq/). Recheck the mapping on every upgrade. Never grant access to new fields automatically.

## Inventory

Every database query requires `history`. Additional scopes in the last column apply to the whole table unless a subset is named. For joins, both sides must be authorized. A history-only key can read 104 fields, including timestamps and vehicle activity. Treat even this key as confidential. The owner needs `history`, `location`, `identifiers` and `operations` for the full database surface. Live MQTT uses a separate `live` grant.

| Table | Fields | Primary time (UTC) | Contents and additional scopes |
| --- | ---: | --- | --- |
| `cars` | 16 | inserted_at | Configuration and efficiency. `identifiers` for name, VIN, eid and vid. `operations` for settings_id. |
| `drives` | 25 | start_date | Distance, duration, extrema, range, ascent and descent. `location` for endpoint position, address and geofence IDs. |
| `positions` | 30 | date | Motion, battery, climate and tires. `location` for coordinates and elevation. |
| `charging_processes` | 18 | start_date | Session energy, cost and state of charge. `location` for position, address and geofence IDs. |
| `charges` | 22 | date | Charging samples, temperatures and connector readings. |
| `states` | 5 | start_date | Connectivity and sleep intervals. |
| `updates` | 5 | start_date | Vehicle software installation intervals. |
| `addresses` | 19 | inserted_at | `location` for reverse geocoding, OpenStreetMap IDs and geocoder JSON. |
| `geofences` | 10 | inserted_at | `location` for named areas, radii and tariffs. |
| `car_settings` | 8 | — | `operations` for per-car logging and charging preferences. |
| `settings` | 11 | inserted_at | `operations` for display preferences. Also `identifiers` for URL origins. |
| `import_runs` | 9 | inserted_at | `operations` for state and cutoff. Also `identifiers` for the source path hash and `location` for the source time zone. |
| `import_file_checkpoints` | 7 | completed_at | `operations` for completion records. Also `identifiers` for basenames and file hashes. |
| `import_rejections` | 9 | inserted_at | `operations` for rows, reasons and field names. Also `identifiers` for basenames and file hashes. |
| `terrain_elevation_queue` | 2 | — | `operations` for queued drives and nullable attempt time. Key is drive_id. |
| `schema_migrations` | 2 | — | `operations` for applied migration history. Key is version. |

All other primary keys are `id`. The primary time selects the event used for range filters and sampling. Use an explicit field filter for a different timestamp, such as `end_date`, `attempted_at` or a migration's `inserted_at`. Timestamps are UTC stored without a time zone. Some have microsecond precision. Use an inclusive start and exclusive end.

### Interpreting results

- Follow a route by filtering `positions.drive_id` and ordering ascending. Multiple samples can share a timestamp. Streamed positions may lack climate or charge values. A geocoded feature can differ from the GPS point.
- Join by a local foreign key and target column, for example `start_address_id.city` on drives or `charging_process_id.car_id` on charges. Go the other way by filtering the child table. An external `osm_id` is meaningful together with `osm_type`.
- Use `charging_processes` for totals. Each `charges.charge_energy_added` is a cumulative reading. Energy added to the battery and estimated charger energy used can differ. Costs have owner-defined currency without a stored ISO currency code. Missing cost is unknown.
- Distances use km, speed km/h, elevation m, pressure bar, temperatures °C, energy kWh and power kW. Display preferences do not alter the stored values. The calculated `cars.efficiency` factor is kWh per km of preferred range. [TeslaMate derives it from charge sessions](https://github.com/teslamate-org/teslamate/blob/v4.5.0/elixir/lib/teslamate/log.ex). It can change retroactively.
- Open intervals and recent database rows are historical evidence. They cannot establish that a vehicle is currently online. Consult the live delivery and freshness information separately.

### Intentional boundaries

The entire `private.tokens` credential store is excluded, including metadata rows and encrypted values. No system catalogs, unrelated service schemas, database functions or arbitrary SQL are exposed as MCP data. Service URLs can contain credentials. Only recognized HTTP(S) origins are returned, with credentialed or unrecognized forms suppressed. Treat returned text as untrusted. Geocoder JSON is subject to credential screening and response limits. Structured JSON and arrays are projection-only. The importer stores rejected field names, not the original rejected row contents. No source CSV files are accessed.

## Independent verification

Run `node --test test/catalog.test.ts` to compare the mapping with the pinned metadata fingerprint. To print the entire dictionary offline without touching any database, run this command in the project root.

```sh
node --input-type=module -e "import { catalog } from './src/catalog.ts'; console.log(JSON.stringify(catalog, null, 2))"
```

An authorized operator can reproduce the fingerprint in a trusted PostgreSQL session. This diagnostic reads metadata only and returns two counts and one digest. It covers public ordinary, partitioned and foreign tables, views and materialized views. It excludes dropped and system columns. It checks names, relation kinds and exact column types, independent of column order. It cannot verify permissions, constraints, unit semantics or MQTT coverage.

```sql
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog, public;
WITH inventory AS (
  SELECT c.relname, concat_ws('|', c.relname, c.relkind, a.attname,
         format_type(a.atttypid, a.atttypmod)) AS entry
  FROM pg_class AS c JOIN pg_attribute AS a ON a.attrelid = c.oid
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relkind IN ('r','p','f','v','m')
    AND a.attnum > 0 AND NOT a.attisdropped
)
SELECT count(DISTINCT relname) AS relations, count(*) AS fields,
       encode(sha256(convert_to(string_agg(entry, E'\n' ORDER BY entry COLLATE "C"), 'UTF8')), 'hex') AS fingerprint
FROM inventory;
ROLLBACK;
```

The expected result is `16`, `198` and `f6664873ed47b0e7083432297a309c0ac998bbc6b9e71d03b7fb1fc0cfa6c1ad`. If the digest changes, review the upstream migration and local schema privately before updating the allowlist, grants, fixture and tests. A new public object can belong to another application.
