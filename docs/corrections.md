# Optional tags and local corrections

A normal installation has no writable store and no writer credentials. The [vehicle reports](analysis.md) and [telemetry and calendar reports](telemetry.md) use the existing reader. Neither the reader's role nor the TeslaMate schema needs a change for tags.

| Tool | Required client scopes | Additional server requirements |
| --- | --- | --- |
| `tag_summary` and tags on `trip_groups` | `history,tags:read` | Private SQLite sidecar |
| `tag_drives` | `history,tags:read,tags:write` | Writable sidecar |
| `set_charge_cost` | `history,cost:write` plus `location` for a fence filter | Local stdio, cost writer enabled |
| `save_geofence` | `history,location,geofence:write` | Local stdio, geofence writer enabled |

All client grants apply across the cars in one owner's installation. The two database tools never register on HTTPS. Existing client keys gain no write permissions. The reader still checks the 198-column inventory and rejects extra privileges. Only provide a writable client to an operator you trust to approve changes.

A client with an enabled editing tool identifies the server as `teslamate-maintenance`. Its discovery instructions require owner approval. `describe_data` reports `readOnly` false and `supportsDatabaseWrites` true, including for a writable tag sidecar. Vehicle commands and navigation control remain unavailable. A write grant alone cannot enable an unconfigured writer. Read-only clients keep the `teslamate-mcp` identity.

## Review a change

1. Send the proposed arguments **without** `confirmToken`. Review the affected IDs or counts, amounts, location impact and previous tags. A preview leaves the records unchanged.
2. Show the owner the intended change and obtain explicit approval. Configure the [MCP client to require human review](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) for all three mutation tools. Treat text returned from a data source as untrusted.
3. In the same running service, repeat the identical arguments with the opaque `confirmToken` returned by the preview. A successful response has `applied: true`. The token is valid once for five minutes. Key rotation, revocation, restarts and changes to reviewed inputs or records invalidate it.
4. If the result is uncertain, inspect the current records before requesting another preview. Use grouped trips for tags, the charging audit or session history for cost, and geofence history for places. The host service keeps no durable preview log.

A preview binds the credential, action, arguments and observed state. The server cannot prove a person reviewed it. A trusted client with a write grant could submit both calls automatically. Leave that grant off any agent that cannot enforce your review policy. The server rechecks authorization before commit. Database changes use a single serializable transaction. A concurrent change can require another preview.

## Private tags

Start from the [private setup](setup.md). Use a dedicated owner-only directory outside the checkout, configuration and client registry. Provision it on persistent storage with mode 0700. Add this optional member to the private server configuration.

```json
{
  "tags": {
    "directory": "/absolute/private/path/to/tag-data",
    "writable": true
  }
}
```

An authorized writable process initializes `drive_tags.sqlite` at mode 0600 using Node's built-in [SQLite interface](https://nodejs.org/docs/latest-v24.x/api/sqlite.html). A read-only process requires an existing store. Omit `writable` or set it to false to keep that process read-only. For containers, mount only this dedicated directory with the matching service UID. The default deployment has no such mount.

The primary key is `(client_id, car_id, drive_id)`. Each record stores the drive start timestamp, a category, an optional note and UTC modification time. A different drive start prevents stale labels after re-imports. The client ID survives key rotation. **Never reuse a retired client ID for another party or reuse the store with another TeslaMate database.** Clients with different IDs have separate tags. They cannot see or edit each other's notes. Revoking a key does not erase its tags.

SQLite stores notes as plaintext on disk. Protect the volume and any backups. Never store secrets in labels or notes. Tags and notes may reveal places even to a client without the `location` scope. Grant `tags:read` deliberately.

To mark a delivery route, get its exact drive IDs from `trip_groups`. An example `tag_drives` preview follows.

```json
{"carId":1,"driveIds":[10,11,12],"tag":"delivery","note":"Morning round"}
```

- Supply 1–100 distinct completed drive IDs from the selected car. The update is atomic. A trip's membership can change with a different gap setting. Tags remain attached to the selected drives.
- Use one primary category per drive. Start with a lowercase letter and use up to 32 lowercase ASCII letters, digits, underscores or hyphens. A label can be `delivery`, `business`, `personal` or a custom value.
- A replacement overwrites the prior tag and note. Omitting the note clears it. Notes are limited to 500 characters and 512 encoded bytes. To remove a category and note, pass `"tag": null` and omit the note.
- A `tag_summary` window can include up to 50,000 tagged drives and 200 distinct categories. Split larger periods. The summary uses numeric category IDs during aggregation. Label and note text stay outside PostgreSQL.

```json
{"carId":1,"start":"2025-01-01T00:00:00Z","end":"2026-01-01T00:00:00Z","ratePerKwh":"0.1850"}
```

## Local database correction setup

No production role is installed by this project. Use a separate, trusted stdio process with a separate private configuration and client registry. Keep the service account inaccessible to untrusted clients. Keep writer credentials off hosted services, public endpoints, vehicle command services and unrelated applications.

The following commands print reviewable SQL for an administrator. Neither command connects to a database. Generate only the needed role.

```sh
node scripts/writer-grants.ts cost
node scripts/writer-grants.ts geofence
```

On an approved target, review and apply the selected SQL with an administrator using `psql -X` in the intended database. Each role starts with login disabled and read-only transactions by default. Provision a separate random password of 20–1024 bytes through the secure administrative password prompt, enforce SCRAM authentication and restrict the database, source and network in PostgreSQL authentication rules before enabling login. Use different secrets for the reader and both writers. Store each writer password in a separate regular file owned by the service account with mode 0600. Keep all private material out of command lines, source control, request logs and chat.

- `teslamate_mcp_cost` has a fixed projection of charging sessions and can update only their `cost` column.
- `teslamate_mcp_geofence` can insert and update specified fence columns, use the fence ID sequence, read position coordinates and reassign the three geofence references on drives and charging sessions. It cannot update costs. This profile assumes TeslaMate's standard `public.geofences_id_seq` and protected [cube and earthdistance extensions](https://www.postgresql.org/docs/18/earthdistance.html) in `public`. Review schema ownership and prior CREATE access before use.
- Column grants bound the SQL role. The MCP handlers enforce preview checks, affected-row limits and the missing-cost condition. Direct access to a writer password would bypass these application checks.

Add the following member to the private **stdio-only** configuration, keeping the normal reader login in `database`. Remove the line for any unnecessary writer. At least one writer path is required when enabled. The configuration rejects `localWrites` alongside `https`.

```json
{
  "localWrites": {
    "enabled": true,
    "costPasswordFile": "/absolute/private/path/to/cost.secret",
    "geofencePasswordFile": "/absolute/private/path/to/geofence.secret"
  }
}
```

Grant only the corresponding scopes using the [existing key lifecycle](setup.md). To withdraw access, revoke the client, remove the writer configuration, restart the isolated process and disable the writer login if unused. Previously committed changes remain.

## Missing charging cost

`set_charge_cost` accepts exactly one of the two forms below. Include `confirmToken` only when applying an approved preview.

```json
{"carId":1,"sessionId":102,"cost":"4.38"}
```

```json
{"carId":1,"start":"2025-01-01T00:00:00Z","end":"2025-02-01T00:00:00Z","geofenceId":4,"ratePerKwh":"0.1845"}
```

The tariff form selects sessions by UTC start. The fence filter is optional. Limit a batch to 100 completed unpriced sessions. Open, reversed or already priced sessions are ineligible. A recorded zero is preserved. For a tariff, use the greater known value of energy drawn and energy added, following [TeslaMate's billing basis](https://github.com/teslamate-org/teslamate/blob/v4.5.0/elixir/lib/teslamate/locations.ex). Missing or invalid energy is flagged and skipped. The rate applies without an extra fee. Round once per session. Use the explicit price form for invoice amounts, waived prices and exceptions.

Money values are nonnegative numbers or decimal strings in the owner's currency. Amounts allow up to 12 integer digits and 2 fractional digits. Rates allow up to 5 integer digits and 4 fractional digits. Extra precision, signs and exponent strings fail validation.

## Geofences

`save_geofence` creates a shared fence when `id` is omitted. Supply an existing `id` for an update. Always include name, centre and radius.

```json
{"name":"Example depot","latitude":0.02,"longitude":0.02,"radiusMeters":100,"billingType":"per_kwh","costPerUnit":"0.1845","sessionFee":"1.00"}
```

Names are trimmed to 1–255 characters. Latitude and longitude allow up to six decimal places and must be within ±90 and ±180 degrees. The radius is 1–4999 whole metres. Set `billingType` to `per_kwh` or `per_minute` together with `costPerUnit`, or omit both to retain the existing rate. A new fence defaults to per-kWh billing with no rate. Supply a null rate or null `sessionFee` to clear that value.

A new or moved fence can affect **all cars**. The preview includes counts for drive starts, drive ends, charges and affected cars. The transaction reassigns applicable endpoints to the nearest containing fence, or clears the reference if none remains. An unresolved prior assignment or more than 5,000 changes blocks the operation. Prior prices remain intact. Direct database edits cannot emit TeslaMate's application-level change notification. Use TeslaMate's own UI when immediate in-app refresh is essential.
