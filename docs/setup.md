# Private setup and operations

For the existing hosted service, follow [EC2 operations](deployment.md) from the production checkout. The steps below apply to a fresh installation. Local key changes need a separate [EC2 registry update](deployment.md#access-and-key-lifecycle) to take effect remotely.

The [analytics reports](telemetry.md) work with the existing reader grants. Omit `tags` and `localWrites` to keep the server read-only. See [private tags and local corrections](corrections.md) for the separate opt-ins.

## Deployment boundary

Use a dedicated OS account for the service and a separate key for each client. Only the operator and server should be able to read the database or broker configuration. Keep the service account and registry inaccessible to other agents. Prevent untrusted changes to the executable files. An agent running as the same OS user could bypass client scopes by reading local files. Use stdio only for fully trusted clients on that account. For other clients use an isolated HTTPS service.

TeslaMate's installed 4.5.0 schema is the source of truth. Discovery verified the PostgreSQL 18 metadata, the separate private token store and the broker configuration. The optional mobile views are projections. No non-token vehicle tables were found in the private schema. Keep separate from the mobile reader, command, cost and access-control services. No credentials, hostnames or runtime files from those services are needed.

## 1. Prepare a PostgreSQL reader

**Production changes require explicit owner approval.** This command only writes a proposed script for local review.

```sh
umask 077
export PRIVATE="$HOME/.config/teslamate-mcp"
mkdir -p "$PRIVATE/clients" "$PRIVATE/tokens"
chmod 700 "$PRIVATE" "$PRIVATE/clients" "$PRIVATE/tokens"
node scripts/grants.ts > "$PRIVATE/reader.sql"
```

On an approved target, a database administrator should inspect the generated SQL, restrict authentication for `teslamate_mcp` to the intended database and source in `pg_hba.conf`, and run the script in that database using `psql -X`. Use verified TLS and SCRAM-SHA-256 for network authentication. Avoid passwordless trust rules. The script deliberately fails if that role already exists. It creates a dedicated role with login disabled and grants only the listed columns. In the secured administrative psql session use `\password teslamate_mcp` to set a new random password of at least 20 characters. After verifying the password policy and authentication rules, enable it with `ALTER ROLE teslamate_mcp LOGIN;` in that session. Use the same secure prompt for later rotation, then update the private configuration, restart the MCP service and terminate old reader sessions. Never put a password in SQL, a connection URL, command-line arguments or a transcript.

The generated [column grants](https://www.postgresql.org/docs/18/sql-grant.html) do not automatically cover new fields. The script sets read-only defaults, statement, lock and temporary-file limits, and disables [parameter logging](https://www.postgresql.org/docs/18/runtime-config-logging.html) for this role. It does not change shared PUBLIC privileges. Review inherited PUBLIC defaults, search paths, audit extensions, access to other databases and server logging with the database administrator. Restrict the role at the network and database authentication layers. PostgreSQL PUBLIC defaults can include temporary objects, catalog access and execution of ordinary functions. Keep reader credentials server-side.

The reader rejects unexpected privileges such as role membership, schema creation, access to other application schemas, broad table grants, write grants, grant options and executable public security-definer functions. It uses [read-only transactions](https://www.postgresql.org/docs/18/sql-set-transaction.html), `pg_catalog` as its search path, fixed public relations, parameterized values and rollback. The reader checks privileges for each transaction. Startup also checks the complete public column inventory, types, primary keys, enum labels and non-null pagination times. Restart and recheck after schema or privilege changes. For an upgrade, review all changes privately before updating the catalog, grants, fingerprint and synthetic tests. Do not grant broad access to make a mismatch disappear.

## 2. Store server configuration

Create a private copy once. Use absolute paths. Edit it with a secure local editor or secrets manager. Substitute an actual directory path for `clientsDir`, the approved database name and host, and the dedicated reader password. The example has an empty password and will fail validation.

```sh
export TMCP_CONFIG="$PRIVATE/server.json"
( set -C; umask 077; cat config.example.json > "$TMCP_CONFIG" )
chmod 600 "$TMCP_CONFIG"
```

- The PostgreSQL login is fixed to `teslamate_mcp`. No connection string or user override is accepted. TLS with certificate verification is the default. For an internal CA, put its PEM text in `database.ca`. TLS requires a certificate matching the database host. A literal loopback IP or an absolute Unix socket directory may use explicit `"tls": false` for an isolated local endpoint or the local end of an encrypted tunnel. Never send unencrypted traffic off the host.
- For live signals, add [the optional MQTT block](mqtt.md) only after provisioning and verifying a separate subscription-only account. Otherwise omit it entirely. Live data remains in memory. Restart to discard it.
- For a network client, add [the optional HTTPS block](clients.md). Keep server certificates and key material separate from tokens.
- All secret files and certificate files must be regular, owned by the service user, mode `0600` or stricter and not linked. The registry and token directories must be owner-only. Use an operator-controlled parent directory and exclude secrets from backups, sync, tracing and version control.
- Start with a clean service environment. Do not set debug, TLS key logging, TLS verification overrides, PostgreSQL connection overrides or MQTT proxy variables. Do not enable HTTP body capture, request header logs, SQL bind logging, telemetry of tool arguments or results, crash dumps or agent transcripts containing private results.

Check the proposed reader before serving. The command reads catalog metadata only. Expect `ok: true`, 16 tables, 198 fields and zero missing, extra, changed and unauthorized fields. A configuration, connection or permission failure prints a generic message. Recheck files and role grants locally, without turning on sensitive logging.

```sh
npm run coverage:db
```

## 3. Issue, rotate and revoke client credentials

The operator CLI generates 32 random bytes per key. The private registry stores the SHA-256 digest, grants, expiry and any required vehicle binding. The plaintext key is written once to a new private file outside the registry. The CLI never prints the key. IDs use 1–40 lowercase letters, digits, underscores and hyphens, starting with a letter or digit. Expiry is 1–365 days, default 30. Keep each client ID unique.

For a single-car calendar report, use the exclusive `reports` grant. Supply both the lifetime in days and the approved TeslaMate car ID (1–32767) on issue and rotation. The final argument below binds the example client `atrium` to car 1. All other grants reject that argument. Report calls require an enabled car and a configured range preference.

```sh
node src/keys.ts issue "$PRIVATE/clients" owner history,live,location,identifiers,operations "$PRIVATE/tokens/owner.token" 30
node src/keys.ts issue "$PRIVATE/clients" reports summary "$PRIVATE/tokens/reports.token" 7
node src/keys.ts issue "$PRIVATE/clients" atrium reports "$PRIVATE/tokens/atrium.token" 7 1
```

Share only that client's key via an approved secure secret field. A hosted provider can see the key and the data it retrieves. Keep the owner key local. Avoid passing keys in arguments, URL parameters, environment dumps or ordinary chat. Remove unnecessary plaintext delivery copies once stored securely.

```sh
node src/keys.ts rotate "$PRIVATE/clients" reports summary "$PRIVATE/tokens/reports-next.token" 7
node src/keys.ts rotate "$PRIVATE/clients" atrium reports "$PRIVATE/tokens/atrium-next.token" 7 1
node src/keys.ts revoke "$PRIVATE/clients" reports
```

These are independent examples. Rotation replaces the registry entry atomically. Supply the complete intended grant list and a new output path. The old key immediately fails future checks. Update the client and reconnect. Revocation removes the entry. HTTP checks every request. Both transports also recheck before and after individual tool calls. Revocation cannot retract a result already delivered. For immediate containment stop the server, disconnect clients, revoke compromised credentials, remove any approved route and review access without collecting personal data. Revoke broker access separately and disable the reader login and terminate its sessions with DBA assistance if it was compromised.

## Operational limits

The listener accepts 64 connections on loopback. Authenticated HTTPS requests and stdio tool calls are limited to 120 per client per minute, three concurrent per client and 12 concurrent per process. These are process-local limits. HTTP 429 asks the client to wait. Add limits before authentication at any external proxy. One process has up to four PostgreSQL connections with a 3 s acquisition limit, a 5 s statement timeout and a 1 s lock timeout. The proposed role has a six-connection cap and a 64 MiB temporary-file limit. Each status and summary call uses one repeatable-read snapshot. Separate page requests can see different commits. Use narrower ranges for busy installations and check freshness in each response. Prefer a single HTTPS process for several clients.
