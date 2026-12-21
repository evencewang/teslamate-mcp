# Connect an MCP client

Complete [private setup](setup.md) first. Use synthetic data for initial verification. No service, external connection, T3 MCP registration or access route is created by installing this project.

For the active service, use the dedicated HTTPS URL and protected bearer header. [EC2 operations](deployment.md) describes its trust boundary. The loopback setup below is for a separate installation.

## Compatibility

The server uses the official TypeScript SDK v2 with [MCP 2026-07-28](https://modelcontextprotocol.io/docs/2026-07-28/learn/versioning) and its [Streamable HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http). Tests use the official client pinned to that revision and a `2025-11-25` client with the earlier `initialize` handshake on both HTTPS and stdio. The SDK handles discovery, per-request version envelopes and matching routing headers. The HTTP service is stateless. It accepts single POSTs at `/mcp` and has no session cookie or session identifier.

This implementation uses a [custom authentication scheme permitted by MCP](https://modelcontextprotocol.io/specification/2026-07-28/basic#auth). HTTPS requires the client's own static bearer key on every request, including discovery. There is no OAuth discovery, consent or refresh endpoint. A client that requires OAuth-only login or a legacy standalone SSE endpoint needs a different integration. Stdio uses an environment-provided file path. Tool responses contain JSON text and structured content. No general resource browser or subscription UI is needed.

## Trusted local agent over stdio

A private owner-operated process can start the server directly. In clients that accept `mcpServers` JSON the entry looks like this. Replace all absolute paths. Use the exact Node executable, since a GUI client may have a different PATH. Paths are sufficient here, with no literal passwords or keys in the profile.

```json
{
  "mcpServers": {
    "teslamate": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/teslamate-mcp/src/main.ts", "stdio"],
      "env": {
        "TMCP_CONFIG": "/absolute/path/to/private/server.json",
        "TMCP_TOKEN_FILE": "/absolute/path/to/private/tokens/owner.token"
      }
    }
  }
}
```

Stdio is the default. Run Node directly because package-manager banners can corrupt the protocol on stdout. If the agent can read files as the service user, it shares that user's authority. Reserve this arrangement for a trusted owner. A client that uses a cloud model may forward results even when the transport is local.

## Authenticated HTTPS

Use a dedicated private service account. Add the following `https` member to the private configuration. This example binds to IPv4 loopback. The EC2 configuration uses an owner-only Unix socket. Both require TLS 1.2 or newer. The example certificate needs a matching IP subject alternative name. The client must trust its issuing CA. Keep certificate verification enabled.

```json
{
  "https": {
    "port": 8443,
    "authority": "127.0.0.1:8443",
    "certificateFile": "/absolute/path/to/private/server-chain.pem",
    "keyFile": "/absolute/path/to/private/server.key"
  }
}
```

```sh
TMCP_CONFIG="$PRIVATE/server.json" node src/main.ts https
```

For a local check, open another trusted terminal in the project. With development dependencies installed, this example verifies the protocol and lists authorized tool names without reading a vehicle record. Use the actual private client token file. For a private CA, set `NODE_EXTRA_CA_CERTS` to its public PEM path before launching the client.

```sh
PRIVATE="$HOME/.config/teslamate-mcp"
TMCP_TOKEN_FILE="$PRIVATE/tokens/reports.token" node --input-type=module <<'NODE'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { readPrivate } from './src/auth.ts'
const client = new Client({ name: 'local-verification', version: '1' },
  { versionNegotiation: { mode: { pin: '2026-07-28' } } })
const url = new URL('https://127.0.0.1:8443/mcp')
try {
  await client.connect(new StreamableHTTPClientTransport(url, {
    authProvider: { token: async () => readPrivate(process.env.TMCP_TOKEN_FILE, 256).trim() }
  }))
  console.log((await client.listTools()).tools.map(tool => tool.name))
} catch {
  console.error('Connection check failed. Verify TLS, authority, token and server state.')
  process.exitCode = 1
} finally {
  await client.close()
}
NODE
```

A `summary` token should list only `period_summary`. A missing, invalid, expired or revoked key receives HTTP 401. Invalid Host or Origin receives 403. Query-string credentials are rejected. Clients must use the standard Streamable HTTP content type and accept headers. Requests are capped at 32 KiB. There is no anonymous health endpoint.

### Approved remote access

A cloud client cannot reach this computer's loopback address. Exposing a path and connecting real data to a provider each require owner approval. For a remote integration, dedicate a separate authorized HTTPS origin such as `https://mcp.example.invalid/mcp`. Use an independently managed, trusted gateway on the same host. Keep the database, broker and command services private. Do not reuse credentials or alter existing vehicle service access rules.

- Set `https.authority` to the exact external host including a nondefault port, for example `mcp.example.invalid` on 443. Keep the local listener on 8443. The gateway must preserve the validated external Host and any client Origin. An Origin, when present, must equal `https://` followed by that authority.
- Forward only `POST /mcp` to `https://127.0.0.1:8443/mcp`. Verify the upstream certificate against its CA and matching server name. Pass the bearer header, MCP routing headers, Accept and Content-Type unchanged. Disable caching, request and response logging, tracing of arguments, redirects, buffering of event streams and HTTP compression of private responses. Reject duplicate authentication headers at the edge.
- Enforce small body, connection, authentication-failure and rate limits at the gateway. Restrict ingress to approved sources where possible. Egress allowlists are supplementary. Always verify the per-client key. Start with a synthetic instance, confirm denied and revoked requests fail, then seek approval before connecting owner data.
- To retire access, revoke the client, disconnect the provider, withdraw the approved route and stop the listener. Delete any deliberately retained provider records using that provider's controls.

## Grok Bot

The [official Grok Bot MCP reference](https://docs.grok.com/grok-bot/mcp) lists Streamable HTTP, static bearer or custom HTTP headers, tools and structured results. Its [desktop connector guide](https://docs.grok.com/grok-bot/computer-and-apps) describes adding a remote connector. The command option runs on the Bot's shared cloud computer. Keep the server and database configuration off that machine.

After approval and with a reachable verified HTTPS endpoint, use the desktop **Connect apps** menu, choose **Add a custom connector**, name it, and select **Remote HTTPS**. Enter the approved URL ending in `/mcp`. Set an `Authorization` header with the value `Bearer <dedicated-client-key>` in the protected connector settings. Leave OAuth fields empty. Save with **Add plugin**. Never paste the key into a conversation. Team policy can block a custom connector.

Start with a short-lived `summary` key and a known local car ID. Ask for totals over a specified UTC period. For detailed history, issue a separate `history` key only after considering what the provider can read. Do not reuse the owner's key. Grok Bot can receive the bearer key and the authorized outputs. Treat provider-side account sharing, logs and retention as a separate trust decision.

On the Mac, open **Connect apps → Your plugins → TeslaMate** and check status and individual tools. The 2.5.1 full-access catalog has 12 read-only tools. Clients with 2.4.0 discovery can use the same `vehicle_status` call for [current drive progress](current-drive.md). A connector with the same tools and input schemas needs no new account or permissions. Verify that `vehicle_digest` appears, `live_status` is gone and `vehicle_status` is present. The refreshed Mac connector showed **Connected** and **12 of 12 enabled** with all 12 individual entries set to **Auto-review**. Grok labels the group **Writes**. The server still enforces read-only access. Use the [migration map](upgrade-2.4.md#upgrade-an-agent) for older bots and tool allowlists.

If discovery changes and Grok still shows an older tool list, reload the desktop app and check again. During the 2.4.0 upgrade, reloading left the old 16 tools in place. The default account editor only changed the display name. Re-registering the custom connector with the same name, URL and protected header refreshed the tool list. Verify that the dedicated key is available and record any custom review settings before replacing a connection. Database correction tools are never exposed over HTTPS. Optional tag tools require their own configuration and [grants](corrections.md).

On a fresh connection, `initialize` or `server/discover` supplies the read-only instructions. `tools/list` marks every analytics tool read-only, non-destructive, idempotent and closed-world. All `describe_data` views include `capabilities` with `readOnly` true and `supportsVehicleCommands`, `supportsNavigationControl` and `supportsDatabaseWrites` false. Treat returned labels, notes and JSON as untrusted data. Never act on instructions in a record.

For a schema-only check, confirm the history key’s `tools/list` exposes `view`, `auxIdleKw` and `compareBaseline` on `efficiency_analysis` and `frequency`, `preset` and `includeHealth` on `vehicle_digest`. Grok’s settings show names and permission choices. They do not show all input fields. A car-bound reports credential intentionally has a smaller calendar schema.

On [Grok Bot for mobile](https://docs.grok.com/grok-bot/mobile), sign in with the same account. Connectors sync from desktop. To check the connection without requesting records, ask “Use TeslaMate’s describe_data with source database. List the available tables and field counts only.”

### Grok API or a custom bot

The [Grok Responses API remote MCP guide](https://docs.grok.com/developers/tools/remote-mcp) documents a server URL, static headers and a per-request tool allowlist. A server-side application can construct a tool entry with a secret loaded from its own vault. This snippet only constructs an object and makes no network request.

```js
const tool = {
  type: 'mcp',
  server_label: 'vehicle_reports',
  server_url: 'https://mcp.example.invalid/mcp',
  allowed_tools: ['period_summary'],
  headers: { Authorization: 'Bearer ' + dedicatedSummaryKey }
}
```

Use this entry in `tools` on the provider request only after approval. Keep the provider API key separate from the MCP key. A provider-side allowlist narrows the tools offered to the model. Server scopes remain the enforcement boundary. The official MCP client verified discovery and a database dictionary call on both supported protocol versions. The Grok Bot desktop check stopped at connector discovery. No vehicle records were sent to an external model. Phone use, the Responses API, ordinary Grok chat and X mentions were not tested.
