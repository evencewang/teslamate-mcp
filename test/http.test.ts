import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createKey } from '../src/auth.ts'
import type { Reader } from '../src/db.ts'
import { Live } from '../src/live.ts'
import { httpsServer, quota } from '../src/transport.ts'
import { listenPrivate } from '../src/socket.ts'
import { TagStore } from '../src/tags.ts'

const modern = '2026-07-28'
const legacy = '2025-11-25'
const expectedInstructions = 'Strictly read-only TeslaMate telemetry and historical analytics (PostgreSQL + MQTT). This server can ONLY read vehicle status, drives, trips, efficiency, charging, battery health, and vampire drain. It CANNOT send commands to the vehicle (no navigation/set or cancel destination, climate, locks, charging control, trunk, Sentry, or car settings) and CANNOT write to TeslaMate (no editing costs, geofences, or tags). If the user asks to control the car or change navigation, tell them immediately that this connector is read-only and do not call any tool.'
const readHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const readCapabilities = { readOnly: true, supportsVehicleCommands: false, supportsNavigationControl: false, supportsDatabaseWrites: false }
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
const args = { table: 'cars', fields: ['id'], limit: 1 }
const read = { ...list, method: 'tools/call', params: { name: 'read_history', arguments: args } }

test('authenticated Streamable HTTP over verified TLS', { timeout: 25_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tmcp-https-'))
  const dir = join(root, 'clients')
  const certificateFile = join(root, 'test.crt')
  const keyFile = join(root, 'test.key')
  const originalCAs = getCACertificates()
  t.after(() => {
    setDefaultCACertificates(originalCAs)
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(dir, { mode: 0o700 })
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=test.invalid', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:test.invalid',
    '-keyout', keyFile, '-out', certificateFile], { stdio: 'pipe' })
  chmodSync(certificateFile, 0o600)
  setDefaultCACertificates([readFileSync(certificateFile)])
  function issue(id: string, grants: string[]) {
    const { token, record } = createKey(id, grants, 1)
    writeFileSync(join(dir, id + '.json'), JSON.stringify(record), { mode: 0o600 })
    return token
  }
  const owner = issue('owner', ['history', 'location', 'identifiers', 'operations', 'live'])
  const limited = issue('limited', ['history'])
  let reads = 0
  let reader: Reader = async () => [{ id: 2, __cursor: ['2000-01-02', '2'] }, { id: 1 }]
  const config = { authority: '127.0.0.1', port: 0, certificateFile, keyFile }
  const tags = await TagStore.open(root, true)
  const server = httpsServer(config, dir, {
    read: query => { reads++; return reader(query) }, live: new Live(), liveCarIds: [], tags,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections(); tags.close() })
  const bound = server.address()
  assert(bound && typeof bound !== 'string')
  config.authority += ':' + bound.port
  const url = new URL('https://' + config.authority + '/mcp')
  const clients: Client[] = []
  t.after(async () => { await Promise.all(clients.map(client => client.close())) })
  async function connect(token: string, version: string) {
    const client = new Client({ name: 'synthetic', version: '1' }, {
      versionNegotiation: { mode: version === modern ? { pin: modern } : 'legacy' },
    })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(url, { authProvider: { token: async () => token } }))
    assert.equal(client.getNegotiatedProtocolVersion(), version)
    return client
  }
  function send(token = limited, body: unknown = list, headers: Record<string, string | string[]> = {},
    method = 'POST', path = '/mcp') {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(url, { method, path, headers: {
        accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        ...(token && { authorization: 'Bearer ' + token }), ...headers,
      } }, res => {
        let text = ''
        res.setEncoding('utf8').on('data', chunk => { text += chunk })
        res.on('error', reject).on('end', () => {
          if (!res.headers['cache-control']?.includes('no-store') || res.headers['mcp-session-id']) {
            reject(new Error('Responses must be uncacheable and sessionless'))
          }
          resolve({ status: res.statusCode!, text })
        })
      })
      req.on('error', reject)
      req.end(method === 'POST' ? typeof body === 'string' ? body : JSON.stringify(body) : undefined)
    })
  }

  await t.test('private TLS listener rejects anonymous traffic and malformed health configuration stays silent', async () => {
    const socketPath = join(root, 'probe.sock'), file = join(root, 'health.json')
    const https = { authority: 'test.invalid', socketPath, keyFile, certificateFile }
    const probe = httpsServer({ ...https, port: 8443 }, dir, { read: reader, live: new Live(), liveCarIds: [] })
    await listenPrivate(probe, socketPath)
    try {
      const run = () => promisify(execFile)(process.execPath, ['src/health.ts'],
        { env: { TMCP_CONFIG: file }, timeout: 6000 })
      writeFileSync(file, JSON.stringify({ clientsDir: dir, https,
        database: { host: 'db.invalid', database: 'fixture', password: 'never-transmit-this-test-secret' } }), { mode: 0o600 })
      assert.deepEqual(await run(), { stdout: '', stderr: '' })
      writeFileSync(file, '{"private-marker": invalid}')
      await assert.rejects(run(), { code: 1, stdout: '', stderr: '' })
    } finally {
      probe.close()
    }
  })

  await t.test('invalid credentials, routing, protocol headers, payloads and methods never reach a reader', async () => {
    await assert.rejects(send('', list, { host: 'wrong.invalid' }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    for (const token of ['', 'invalid', issue('unknown', ['history']).replace('unknown', 'limited')]) {
      assert.equal((await send(token, read)).status, 401)
    }
    assert.equal((await send('', read, { authorization: 'Basic ' + owner })).status, 401)
    assert.equal((await send('', read, { authorization: ['Bearer ' + owner, 'Bearer ' + limited] })).status, 401)
    assert.equal((await send(owner, read, { host: 'test.invalid' })).status, 403)
    assert.equal((await send(owner, read, { origin: 'https://other.invalid' })).status, 403)
    assert.equal((await send(owner, read, { origin: 'null' })).status, 403)
    assert.equal((await send(owner, read, {}, 'POST', '/mcp?key=ignored')).status, 404)
    for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await send(owner, read, {}, method)).status, 405)
    assert.equal((await send(owner, '{')).status, 400)
    assert.equal((await send(owner, [read, read])).status, 400)
    assert.equal((await send(owner, 'x'.repeat(32769))).status, 413)
    assert.equal((await send(owner, read, { 'content-type': 'text/plain' })).status, 415)
    assert.equal((await send(owner, read, { accept: 'text/plain' })).status, 406)
    const envelope = { ...read, params: { ...read.params, _meta: {
      'io.modelcontextprotocol/protocolVersion': modern,
      'io.modelcontextprotocol/clientInfo': { name: 'synthetic', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } } }
    const headers = { 'MCP-Protocol-Version': modern, 'Mcp-Method': 'tools/call' }
    const invalidHeaders: Record<string, string>[] = [
      { 'Mcp-Method': 'tools/list', 'Mcp-Name': 'read_history' }, { 'Mcp-Name': 'trip_route' }, {},
    ]
    for (const changes of invalidHeaders) {
      const response = await send(owner, envelope, { ...headers, ...changes })
      assert.equal(response.status, 400)
      assert.equal(JSON.parse(response.text).error.code, -32020)
    }
    const catalog = await send(owner, { ...list, params: { _meta: envelope.params._meta } }, {
      ...headers, 'Mcp-Method': 'tools/list', origin: url.origin,
    })
    assert.equal(catalog.status, 200)
    const { cacheScope, ttlMs } = JSON.parse(catalog.text).result
    assert.equal(cacheScope, 'private')
    assert.equal(ttlMs, 0)
    assert.equal(reads, 0)
  })

  await t.test('initialize and server/discover advertise a compact, strictly read-only catalog', async () => {
    const before = reads
    for (const version of [legacy, modern]) {
      const client = await connect(owner, version)
      assert.equal(client.getServerVersion()?.name, 'teslamate-mcp')
      assert.equal(client.getInstructions(), expectedInstructions)
      const catalog = await client.listTools()
      const bytes = Buffer.byteLength(JSON.stringify(catalog))
      // Full v2.5.0 HTTPS results, including the modern protocol's cache metadata.
      assert.ok(bytes <= (version === legacy ? 31_672 : 31_795), `tools/list grew to ${bytes} bytes`)
      assert.equal(catalog.tools.length, 12)
      for (const tool of catalog.tools) assert.deepEqual(tool.annotations, readHints, tool.name)
      const description = (name: string) => catalog.tools.find(t => t.name === name)!.description!
      assert.ok(description('vehicle_status').startsWith('Read-only snapshot of current battery, state, last charge, and unfinished drive progress. Cannot control the car or send commands.'))
      assert.ok(description('charging_analysis').startsWith('Read-only analysis of logged charging sessions (cannot start, stop, or schedule charging).'))
      assert.match(description('trip_groups'), /Read-only historical trips/)
      assert.match(description('read_history'), /Read-only historical route.*Cannot set or cancel navigation destinations/)
      for (const input of [{}, { source: 'mqtt' }, { source: 'database' }, { table: 'positions' }]) {
        const result = await client.callTool({ name: 'describe_data', arguments: input })
        const data = result.structuredContent
        assert.ok(data && typeof data === 'object' && 'capabilities' in data)
        assert.deepEqual(data.capabilities, readCapabilities)
        assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.structuredContent) }])
      }
    }
    assert.equal(reads, before)
  })

  await t.test('SDK discovery, legacy handshake, scoped simultaneous clients and cursor isolation', async () => {
    const [full, basic] = await Promise.all([connect(owner, modern), connect(limited, legacy)])
    const [all, some] = await Promise.all([full.listTools(), basic.listTools()])
    assert.deepEqual(all.tools.map(t => t.name).sort(), ['aggregate_history','battery_health','charging_analysis',
      'data_gaps','describe_data','driving_behavior','efficiency_analysis','read_history','trip_groups',
      'vampire_drain','vehicle_digest','vehicle_status'])
    assert.equal(basic.getInstructions(), expectedInstructions)
    for (const tool of some.tools) assert.deepEqual(tool.annotations, readHints, tool.name)
    const properties = (tools: typeof all.tools, name: string) => tools.find(t => t.name === name)!.inputSchema.properties ?? {}
    assert.ok('driveId' in properties(all.tools, 'read_history'))
    assert.ok(!('driveId' in properties(some.tools, 'read_history')))
    assert.ok(!('signals' in properties(some.tools, 'vehicle_status')))
    assert.ok(!('includeLocation' in properties(some.tools, 'vehicle_digest')))
    assert.ok('includeLocation' in properties(all.tools, 'vehicle_digest'))
    assert.ok('view' in properties(all.tools, 'efficiency_analysis'))
    for (const name of ['live_status', 'trip_route', 'period_summary', 'consumption_report', 'energy_breakdown']) {
      await assert.rejects(full.callTool({ name, arguments: {} }))
    }
    const describe = { name: 'describe_data', arguments: { table: 'cars' } }
    const [a, b] = await Promise.all([full.callTool(describe), basic.callTool(describe)])
    assert.match(JSON.stringify(a.structuredContent), /"vin"/)
    assert.doesNotMatch(JSON.stringify(b.structuredContent), /"vin"/)
    const page = (await full.callTool(read.params)).structuredContent
    assert(page && typeof page === 'object' && 'rows' in page && 'nextCursor' in page)
    assert.deepEqual(page.rows, [{ id: 2 }])
    const cursor = page.nextCursor
    assert(typeof cursor === 'string')
    const before = reads
    for (const fields of [{ cursor }, { fields: ['vin'] }, { sql: 'not allowed' }, { limit: -1 }]) {
      const result = await basic.callTool({ name: 'read_history', arguments: { ...args, ...fields } })
      assert.equal(result.isError, true)
    }
    assert.equal(reads, before)
    const result = (await basic.callTool(read.params)).structuredContent
    assert(result && typeof result === 'object' && 'rows' in result)
    assert.deepEqual(result.rows, [{ id: 2 }])
    reader = async () => { throw new Error('synthetic-internal-marker') }
    const failure = await full.callTool(read.params)
    assert.equal(failure.isError, true)
    assert(!JSON.stringify(failure).includes('synthetic-internal-marker'))
  })

  await t.test('report grants, strict inputs and safe retry hints hold over HTTPS', async () => {
    const basic = await connect(limited, modern)
    const summary = await connect(issue('summary-only', ['summary']), legacy)
    assert.equal(summary.getInstructions(), expectedInstructions)
    const { tools } = await summary.listTools()
    assert.deepEqual(tools.map(t => t.name), ['period_summary'])
    assert.deepEqual(tools[0].annotations, readHints)
    const window = { carId: 1, start: '2025-01-01T00:00:00Z', end: '2025-02-01T00:00:00Z' }
    const before = reads
    for (const name of ['driving_behavior', 'efficiency_analysis', 'charging_analysis', 'vehicle_digest']) {
      const input = name === 'vehicle_digest' ? { carId: 1, frequency: 'month' } : window
      await assert.rejects(summary.callTool({ name, arguments: input }))
      assert.equal((await basic.callTool({ name, arguments: { ...input, sql: 'unexpected' } })).isError, true)
    }
    for (const [name, input] of [
      ['vehicle_digest', { frequency: 'week', preset: 'today' }],
      ['vehicle_digest', { ...window, includeHighlights: true }],
      ['vehicle_digest', { ...window, asOf: window.end }],
      ['vehicle_digest', { ...window, timeZone: 'bad-zone' }],
      ['vehicle_digest', { preset:'yesterday', includeLocation:true }],
      ['vehicle_status', { carId: 1, source: 'live' }],
      ['vehicle_status', { carId: 1, signals: ['battery_level'] }],
      ['efficiency_analysis', { ...window, view: 'breakdown', groupBy: 'speed' }],
      ['efficiency_analysis', { ...window, massKg: 1300 }],
      ['efficiency_analysis', { groupBy: 'route_cluster', preset: 'today' }],
      ['vampire_drain', { preset: 'today', geofenceId: 3 }],
      ['data_gaps', { preset: 'today', kind: 'unassigned' }],
      ['read_history', { table: 'positions', driveId: 1 }],
      ['trip_groups', { ...window, topOutliers: 2, limit: 1 }],
      ['vampire_drain', { ...window, includeRows: false, limit: 1 }],
      ['battery_health', { ...window, preset: 'last_30d' }],
    ] as const) {
      assert.ok((await basic.callTool({ name, arguments: input })).isError, name)
    }
    const denied = await basic.callTool({ name: 'charging_analysis', arguments: { ...window, homeGeofenceId: 1 } })
    assert.equal(denied.isError, true)
    assert.equal(reads, before)
    for (const [name, code] of [['driving_behavior', '57014'], ['efficiency_analysis', '53400']]) {
      reader = async () => { throw Object.assign(new Error('private-internal-detail'), { code }) }
      const input = name === 'efficiency_analysis' ? { ...window, view:'breakdown' } : window
      const failed = await basic.callTool({ name, arguments: input })
      assert.equal(failed.isError, true)
      assert.match(JSON.stringify(failed), /deterministic/)
      assert.doesNotMatch(JSON.stringify(failed), /private-internal-detail/)
    }
  })

  await t.test('vehicle_status separates the database drive from live signals and protected routes', async () => {
    const both = await connect(issue('motion', ['history','live']), modern)
    const database = await connect(limited, legacy)
    const before = reads
    const name = 'vehicle_status'
    const live = await both.callTool({ name, arguments: { carId: 1, source: 'live', signals: ['speed'] } })
    assert.ok(!live.isError)
    assert.doesNotMatch(JSON.stringify(live), /currentDrive|latestPosition|drive_id/)
    for (const source of ['auto','live']) {
      assert.ok((await both.callTool({ name, arguments: { carId: 1, source, signals: ['active_route'] } })).isError)
    }
    assert.ok((await both.callTool({ name: 'read_history', arguments: { table: 'positions', driveId: 7 } })).isError)
    assert.equal(reads, before)
    reader = async q => q.text.includes('"cars"') ? [{ id: 1 }] : []
    const result = await database.callTool({ name, arguments: { carId: 1, source: 'database' } })
    const data = result.structuredContent
    assert.ok(data && typeof data === 'object' && 'currentDrive' in data && data.currentDrive === null)
    assert.ok(!('live' in data))
  })

  await t.test('HTTPS has no database correction path even with local writer grants', async () => {
    const extra = issue('local', ['history','location','cost:write','geofence:write'])
    const c = await connect(extra, modern)
    const { tools } = await c.listTools()
    assert.equal(c.getInstructions(), expectedInstructions)
    for (const tool of tools) assert.deepEqual(tool.annotations, readHints, tool.name)
    assert.equal(tools.length, 12)
    const before = reads
    for (const name of ['set_charge_cost', 'save_geofence', 'tag_drives']) {
      await assert.rejects(c.callTool({ name, arguments: {} }))
    }
    assert.equal(reads, before)
  })

  await t.test('tag consent survives stateless requests while keys, rotations and private notes stay isolated', async () => {
    const grants = ['history', 'tags:read', 'tags:write']
    const a = await connect(issue('a', grants), modern), b = await connect(issue('b', grants), legacy)
    assert.equal(a.getServerVersion()?.name, 'teslamate-maintenance')
    assert.match(a.getInstructions()!, /explicit approval/)
    const info = (await a.callTool({ name: 'describe_data', arguments: {} })).structuredContent
    assert.ok(info && typeof info === 'object' && 'capabilities' in info)
    assert.deepEqual(info.capabilities, { ...readCapabilities, readOnly: false, supportsDatabaseWrites: true })
    const tools = (await a.listTools()).tools
    assert.deepEqual(tools.filter(t => !t.annotations?.readOnlyHint).map(t => t.name), ['tag_drives'])
    reader = async () => [{ id: 1, started: '2020-01-01 00:00:00' }]
    const change = (client: Client, confirmToken?: unknown) => client.callTool({ name: 'tag_drives',
      arguments: { carId: 1, driveIds: [1], tag: 'delivery', note: 'Demo', confirmToken } })
    const review = (await change(a)).structuredContent
    assert.ok(review && typeof review === 'object' && 'confirmToken' in review)
    assert.equal((await change(b, review.confirmToken)).isError, true)
    assert.equal((await change(a, review.confirmToken)).isError, undefined)
    assert.equal((await change(a, review.confirmToken)).isError, true)
    const other = (await change(b)).structuredContent
    assert.ok(other && typeof other === 'object' && 'previous' in other)
    assert.deepEqual(other.previous, [])
    const prior = (await change(a)).structuredContent
    assert.ok(prior && typeof prior === 'object' && 'confirmToken' in prior)
    const replacement = await connect(issue('a', grants), modern)
    assert.equal((await change(replacement, prior.confirmToken)).isError, true)
    await assert.rejects(change(a))
  })

  await t.test('concurrent calls share a client limit and revocation blocks in-flight responses', async () => {
    const pending = Promise.withResolvers<void>()
    reader = async () => { await pending.promise; return [{ id: 9876543 }] }
    const before = reads
    const requests = Promise.all([send(owner, read), send(owner, read), send(owner, read)])
    try {
      await t.waitFor(() => assert.equal(reads, before + 3))
      assert.equal((await send(owner)).status, 429)
      assert.equal((await send(limited)).status, 200)
      unlinkSync(join(dir, 'owner.json'))
      assert.equal((await send(owner)).status, 401)
    } finally {
      pending.resolve()
    }
    for (const response of await requests) {
      assert(!response.text.includes('9876543'))
      assert(response.status === 401 || response.text.includes('error'))
    }
  })

  await t.test('rotated key grants only its new scopes without restarting HTTPS', async () => {
    const replacement = issue('limited', ['live'])
    assert.equal((await send(limited, read)).status, 401)
    const live = await connect(replacement, modern)
    assert.equal(live.getInstructions(), expectedInstructions)
    const { tools } = await live.listTools()
    assert.deepEqual(tools.map(t => t.name).sort(), ['describe_data', 'vehicle_status'])
    for (const tool of tools) assert.deepEqual(tool.annotations, readHints, tool.name)
    const before = reads
    const lookup = (signal: string) => live.callTool({ name: 'vehicle_status', arguments: { carId: 1, signals: [signal] } })
    const data = (await lookup('battery_level')).structuredContent
    assert(data && typeof data === 'object' && 'broker' in data && data.broker === 'disabled')
    assert.ok(!('currentDrive' in data))
    assert.equal((await lookup('latitude')).isError, true)
    for (const input of [{}, { carId:1, source:'database' }, { carId:1, source:'live', signals:['vin'] }]) {
      assert.ok((await live.callTool({ name: 'vehicle_status', arguments: input })).isError)
    }
    await assert.rejects(live.callTool(read.params))
    assert.equal(reads, before)
  })
})

test('quota limits each client, releases slots and bounds global concurrency', () => {
  const take = quota()
  for (let i = 0; i < 120; i++) take('first')!()
  assert.equal(take('first'), undefined)
  const active = Array.from({ length: 12 }, (_, i) => take('client' + i))
  assert(active.every(Boolean))
  assert.equal(take('next'), undefined)
  active[0]!()
  assert(take('next'))
})
