# Operating the EC2 deployment

**2.4.0 is live on EC2.** The 2.3.2 server image and matching source are available for rollback. The single-car calendar report for Atrium Drive retains the strict consumption-v1 format. A full client can read all cars, exact routes, identifiers, operational metadata and live signals for this owner. Keep one key per client and treat it as private dashboard access.

## Network and trust boundaries

The [2.4.0 catalog](upgrade-2.4.md) uses the existing column grants. The upgrade replaced only the server. Both 2.2.0 socket relays, the tunnel and all client grants remain unchanged. The Compose file provides no tag volume and no local writer credentials. Keep optional tag data outside release and registry directories.

The candidate passed the reader checks on all 198 columns, subscription readiness and all 12 owner tools inside EC2. The existing mobile report retained its restricted schema. The active image matches the 39 verified runtime files and the on-host release matches the 41 build files. Both standard history credentials discovered all 12 tools over both MCP revisions. The public route denied anonymous, invalid-key and cross-origin probes. The old image tag is `teslamate-mcp:2.3.2` and its source directory is `release-232`. The [index diagnostic](performance.md#telemetry-queries) found a BRIN pair on positions and a leading session ID B-tree on charges. The upgrade requires no database schema or index changes.

For a server-only patch, keep the existing relays running. Verify source checksums against the current image, preserve a rollback copy, check the candidate with the existing private sockets, and limit the Compose update to `server` with `--no-deps`. After the switch, verify the server version, reader permissions, MQTT subscription, connector health and tool schemas. Confirm the single-car client still decodes the previous calendar format. Its restricted key must never gain history options.

The [dedicated Compose project](../deploy/compose.yaml) adds four containers. All run as a non-root UID with read-only image filesystems, dropped capabilities, bounded CPU, memory and process counts, and no published ports. The stack uses the existing database and broker only as data sources. It leaves their configuration, the original tunnel, Access policies, mobile services, Fleet service and cost writer alone.

| Service | Resources it can reach | What it does |
| --- | --- | --- |
| `connector` | Outbound Cloudflare Tunnel, one private HTTPS socket, own tunnel credentials and origin CA | Routes only the dedicated hostname and exact `/mcp` path. Other paths return 404. |
| `server` | No IP network. Private sockets for requests, PostgreSQL and MQTT. Read-only server configuration and client registry. | Checks TLS routing, bearer key and permissions. Compiles bounded read-only queries and serves cached signals. |
| `reader` | Only the existing internal database network and one private socket | Forwards the PostgreSQL connection to the fixed database service. PostgreSQL requires SCRAM authentication and enforces the restricted column grants. The relay does not hold the password. |
| `live` | Only the existing internal broker network, a private socket, a dedicated subscriber verifier and an approved list of local IDs | Accepts a clean authenticated MQTT 5 subscription. Rebuilds only the permitted control packets and sends no publishes. |

Cloudflare terminates the client HTTPS connection and transports requests through an outbound tunnel. Use this route only if that trust boundary is acceptable. The connector verifies the private CA and hostname on the TLS connection to the server over a Unix socket. The isolated server has no general outbound network access. Its connections to the two local relays use owner-only Unix sockets. The final hops use the source services' existing unencrypted, single-host internal Docker bridges. No plaintext data connection leaves the machine. A privileged operator of that host or the original source networks remains trusted.

The existing broker has no per-client ACL. The [subscription gate](../src/subscription.ts) enforces the access boundary before the source broker. Its per-service credential is distinct from every MCP key. It generates a fresh anonymous upstream client ID, never forwards the local password, rejects wills, wildcards, duplicate or unknown topics, and permits only exact QoS 0 subscriptions, keepalive and disconnect. It preserves the broker's delivery packets, including the retain bit. New vehicles require operator review and adding the ID to both private configurations. The reader never issues vehicle commands or invokes paid reads.

## Access and key lifecycle

The secure operator notes on the deployment Mac contain the actual paths. The following commands assume a trusted operator shell in the production project checkout. Set `TMCP_SSM_HELPER` to the absolute path of the trusted Bash helper that accepts shell input on stdin, `TMCP_DEPLOY_ROOT` to the absolute service directory on EC2, and `PRIVATE` to the protected local key directory. The host helper is privileged. Never give an agent the helper, its AWS profile or the connector credential.

**The EC2 registry is authoritative.** The local registry is only a staging copy. Changing a local record by itself never changes production access. The [operator script](../scripts/ec2-record.ts) runs outside the service. It sends only a verification record encrypted with a fresh host-generated public key. It never reads the plaintext bearer file. The server checks the registry before and after tool calls, so a successful replacement requires no restart.

Check a deployed record without modifying it.

```sh
node scripts/ec2-record.ts check "$PRIVATE/clients" agent
```

For a separate bot that needs arbitrary UTC totals, create a new ID with a short-lived `summary` grant. Use `install` only for a new ID. Give that one client its token through a protected secret field after verification.

```sh
node src/keys.ts issue "$PRIVATE/clients" reports summary "$PRIVATE/tokens/reports.token" 7
node scripts/ec2-record.ts install "$PRIVATE/clients" reports
node scripts/ec2-record.ts check "$PRIVATE/clients" reports
```

For single-car calendar comparisons, first deploy a server that supports the [exclusive `reports` grant](setup.md#3-issue-rotate-and-revoke-client-credentials). The original 2.2.0 registry parser rejects these records. Issue the client with its approved car ID, then install and check its verifier with that client ID. Verify that discovery lists only `consumption_report` and that another car is rejected. The verifier includes the binding. Provision the bearer separately in the client's protected secret store.

For rotation, specify the complete intended grant list, a fresh output path and the desired lifetime in days. After the remote rotation and check succeed, replace the protected header in that client. Reconnect and verify discovery. The old token should receive 401. Remove obsolete delivery files securely. If a management command fails, first run `check` to establish which record is active. Avoid concurrent changes for the same ID.

```sh
node src/keys.ts rotate "$PRIVATE/clients" reports summary "$PRIVATE/tokens/reports-next.token" 7
node scripts/ec2-record.ts rotate "$PRIVATE/clients" reports
node scripts/ec2-record.ts check "$PRIVATE/clients" reports
```

Revoke on EC2 first, then remove the local record. Verify HTTP 401 with the retired key. Disconnect the client and remove its stored copy. Revocation cannot undo earlier delivery of private information.

```sh
node scripts/ec2-record.ts revoke "$PRIVATE/clients" reports
node src/keys.ts revoke "$PRIVATE/clients" reports
```

## Host operations

Use an authorized administrative session from the dedicated deployment directory. Avoid environment dumps, command traces, printing application configuration, SSM output containing vehicle data, and diagnostic requests that record headers or bodies.

- From `deploy/`, `docker compose ps` reports service state. A socket check and the expected anonymous 401 test local readiness. They do not guarantee source freshness or external availability. `docker compose exec -T server node src/check.ts` verifies metadata and permissions without reading vehicle rows. A client can separately call `tools/list` without requesting an owner's records.
- Check the remaining private origin certificate lifetime with `openssl x509 -in private/server/server.pem -noout -enddate` from the deployment root. The initial origin leaf expires **2027-12-21 00:10 UTC**. Renew the leaf and trust chain ahead of that date. Validate file ownership and permissions, the certificate hostname, the signed chain and the connector's CA file before a controlled restart. The public edge certificate is separate.
- The host holds server-only credentials in `private/server/`, the relay credential and permitted IDs in `private/relay/`, and connector material in `private/tunnel/`. Only that service's files are mounted into each container. Private files are mode 0600 and directories mode 0700. Protect membership of the operator group and the deployment root. Keep secrets and logs out of builds, support bundles and source control.
- Validate private JSON offline before replacement. The 2.x health command suppresses file and parsing errors. Docker retains health output even when container logging is disabled.
- For an approved deployment update, build the [pinned Dockerfile](../deploy/Dockerfile) from the repository root. The build excludes configuration, data, operator scripts and tests. Keep the host staging directory private. Verify that the container's non-root user can read the packaged source and manifests. A restrictive extraction umask can leave root-owned code inaccessible. Keep secrets owner-only and outside the build.
- Use an immutable release tag and keep the previous tag and source. Test the candidate with the existing relays before switching only the server. Preserve the connector and relays. Verify anonymous denial, discovery with both protocol versions and the expected reports in each client. If these checks fail, restore the previous application image and source. A process restart invalidates outstanding page cursors.
- To contain an incident, stop the dedicated connector, revoke affected client IDs, disable the dedicated database login as needed, and close the independent route. Do not change the original TeslaMate network or access policy. Do not remove the installed database or its volumes. A permanent teardown should retire only MCP resources and reader grants after checking for dependencies.
