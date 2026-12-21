import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createKey } from '../src/auth.ts'
import { catalog } from '../src/catalog.ts'
import { Database } from '../src/db.ts'
import { compileAggregate, compileRows } from '../src/query.ts'
import { testBattery } from './battery.ts'
import { testDrain } from './drain.ts'
import { testGaps } from './gaps.ts'
import { testDrives } from './drives.ts'
import { setupWriters, testCorrections } from './corrections.ts'
import { testCharging } from './charging.ts'
import { testBehavior } from './behavior.ts'
import { testConsumption, testHealth } from './consumption.ts'
import { testEnergy } from './energy.ts'
import { testDigest } from './digest.ts'
import { testCurrent } from './current.ts'
import { testMotion } from './motion.ts'
import { resolveDates, singleCar } from '../src/selection.ts'
import { summary } from '../src/data.ts'

const all = ['history', 'location', 'operations', 'identifiers', 'live']
const bin = (name: string) => process.env.PGBIN ? join(process.env.PGBIN, name) : name
const env = { PATH: join(process.cwd(), '.local', 'bin') + ':' + process.env.PATH, LC_ALL: 'C' }
const script = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')

test('disposable PostgreSQL, reader permissions, real MCP stdio and schema drift', async t => {
  const root = mkdtempSync('/tmp/tmcp-pg-')
  const data = join(root, 'pg')
  const dir = join(root, 'clients')
  mkdirSync(dir, { mode: 0o700 })
  const database = {
    host: root, port: 5432, database: 'postgres', tls: false, password: randomBytes(24).toString('hex'),
  }
  const configFile = join(root, 'config.json')
  const privateFile = (path: string, contents: string) => writeFileSync(path, contents, { mode: 0o600 })
  privateFile(configFile, JSON.stringify({ clientsDir: dir, database }))
  const psql = (sql: string, role = 'fixture_admin') => spawnSync(process.env.PSQL || 'psql',
    ['-X', '-w', '-Aqt', '-v', 'ON_ERROR_STOP=1', '-h', root, '-p', '5432', '-U', role, '-d', 'postgres'],
    { env, encoding: 'utf8', input: sql, timeout: 10000 })
  const admin = (sql: string) => {
    const result = psql(sql)
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return result.stdout.trim()
  }

  let started = false
  const db = new Database(database)
  try {
    execFileSync(bin('initdb'), ['-D', data, '-U', 'fixture_admin', '--no-locale', '-E', 'UTF8', '--no-sync', '-A', 'trust'], { env, stdio: 'pipe' })
    execFileSync(bin('pg_ctl'), ['-D', data, '-l', join(root, 'cluster.log'), '-w', '-t', '15',
      '-o', `-F -p 5432 -c listen_addresses='' -c unix_socket_directories=${root} -c unix_socket_permissions=0700`, 'start'], { env, stdio: 'pipe' })
    started = true
    const grants = execFileSync(process.execPath, ['scripts/grants.ts'], { env, encoding: 'utf8' })
    admin([script('schema.sql'), script('fixtures.sql'), grants].join('\n'))
    assert.equal(admin("SELECT rolcanlogin FROM pg_roles WHERE rolname='teslamate_mcp'"), 'f')
    admin('ALTER ROLE teslamate_mcp LOGIN')

    await t.test('production grant script restricts all 198 fields and blocks writes, private tokens and unrelated schemas', async () => {
      assert.deepEqual(await db.coverage(), {
        ok: true, tables: 16, expected: 198, found: 198, missing: 0, extra: 0, changed: 0, unauthorized: 0,
      })
      for (const table of Object.keys(catalog)) {
        const rows = await db.read(compileRows({ table, limit: 1 }, all))
        assert.ok(rows.length > 0)
        assert.deepEqual(Object.keys(rows[0]), [...Object.keys(catalog[table].columns), '__cursor'])
        for (const [foreignKey, target] of Object.entries(catalog[table].relations ?? {})) {
          const fields = Object.keys(catalog[target].columns).map(name => foreignKey + '.' + name)
          const [row] = await db.read(compileRows({ table, fields, limit: 1 }, all))
          assert.deepEqual(Object.keys(row), [...fields, '__cursor'])
        }
      }
      for (const sql of ['SELECT * FROM private.tokens', 'SELECT * FROM command_fixture.unrelated',
        'UPDATE public.cars SET model = NULL', 'INSERT INTO public.cars(id) VALUES (4)', 'CREATE TABLE public.example(id int)']) {
        const denied = psql('BEGIN READ WRITE; ' + sql + '; ROLLBACK;', 'teslamate_mcp')
        assert.notEqual(denied.status, 0)
        assert.match(denied.stderr, /permission denied/)
      }
      assert.equal(admin('SELECT count(*) FROM public.cars'), '2')
    })

    await t.test('a snapshot sees one committed version and expires before pool reuse', async () => {
      const query = compileRows({ table: 'charging_processes', fields: ['charge_energy_added'],
        filters: [{ field: 'id', op: 'eq', value: 1 }] }, all)
      try {
        const expired = await db.snapshot(async read => {
          const before = await read(query)
          assert.equal(before[0].charge_energy_added, '8.00')
          admin('UPDATE charging_processes SET charge_energy_added=7 WHERE id=1')
          assert.deepEqual(await read(query), before)
          return read
        })
        assert.equal((await db.read(query))[0].charge_energy_added, '7.00')
        await assert.rejects(expired(query), /Snapshot ended/)
      } finally {
        admin('UPDATE charging_processes SET charge_energy_added=8 WHERE id=1')
      }
    })

    await t.test('label masking applies before filtering, grouping and joining', async () => {
      admin("UPDATE public.cars SET name='pwd=omitted-example' WHERE id=2")
      const query = compileRows({ table: 'cars', fields: ['name'],
        filters: [{ field: 'name', op: 'eq', value: 'pwd=omitted-example' }] }, all)
      assert.deepEqual(await db.read(query), [])
      const masked = await db.read(compileAggregate({ table: 'drives', groupBy: ['car_id.name'],
        metrics: [{ op: 'max', field: 'car_id.name' }] }, all))
      assert.ok(masked.some(row => row['car_id.name'] === '[redacted]' && row['max_car_id.name'] === '[redacted]'))
      const [digest] = await db.read(compileRows({ table: 'import_runs' }, all))
      assert.equal(digest.source_key, 'a'.repeat(64))
    })

    const clientEnv = { TMCP_CONFIG: configFile, TMCP_TOKEN_FILE: join(root, 'client.token') }
    const launch = async (modern: boolean) => {
      const client = new Client({ name: 'local-check', version: '1' }, {
        versionNegotiation: { mode: modern ? { pin: '2026-07-28' } : 'legacy' },
      })
      const transport = new StdioClientTransport({
        command: process.execPath, args: ['src/main.ts'], env: clientEnv, stderr: 'pipe',
      })
      let log = ''
      transport.stderr?.on('data', chunk => { log += chunk.toString() })
      await client.connect(transport, { timeout: 10000 })
      assert.equal(client.getNegotiatedProtocolVersion(), modern ? '2026-07-28' : '2025-11-25')
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name, arguments: args })
        assert.ok(!result.isError, 'Tool failed: ' + name)
        assert.ok(!JSON.stringify(result).includes('omitted-example'))
        const data = JSON.parse((result.content[0] as { text: string }).text)
        assert.deepEqual(result.structuredContent, data)
        return data
      }
      return { client, call, close: async () => { await client.close(); assert.equal(log.length, 0) } }
    }
    const issue = (grants: string[], reportCarId?: number) => {
      const key = createKey('fixture', grants, 1, reportCarId)
      privateFile(join(dir, 'fixture.json'), JSON.stringify(key.record))
      privateFile(clientEnv.TMCP_TOKEN_FILE, key.token)
    }

    await t.test('reject missing stdio credentials and report coverage without data', () => {
      const result = spawnSync(process.execPath, ['src/main.ts'], { env: clientEnv, timeout: 5000, encoding: 'utf8' })
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.ok(!result.stderr.includes(root) && !result.stderr.includes(database.password))
      const raw = execFileSync(process.execPath, ['src/check.ts'], { env: clientEnv, encoding: 'utf8' })
      assert.equal(JSON.parse(raw).ok, true)
    })

    await t.test('current stdio client reads every table with exact paging and fresh authorization', async () => {
      issue(all)
      const { client, call, close } = await launch(true)
      try {
        const { tools } = await client.listTools()
        assert.equal(tools.length, 12)
        assert.ok(tools.every(tool => tool.annotations?.readOnlyHint))
        const inventory = await call('describe_data')
        assert.equal(Object.keys(inventory.database).length, 16)
        assert.equal(inventory.mqtt.signals.length, 81)
        for (const table of Object.keys(catalog)) {
          const dictionary = await call('describe_data', { table })
          const result = await call('read_history', { table })
          assert.deepEqual(Object.keys(result.rows[0]).sort(), Object.keys(dictionary.columns).sort())
        }
        const filters = [{ field: 'drive_id', op: 'eq', value: 1 }]
        const request = { table: 'positions', fields: ['id', 'date'], filters, order: 'asc', limit: 1 }
        const ids: number[] = []
        let cursor: string | undefined
        do {
          const result = await call('read_history', { ...request, cursor })
          ids.push(result.rows[0].id)
          assert.equal(ids.length <= 4, true)
          cursor = result.nextCursor
        } while (cursor)
        assert.deepEqual(ids, [1, 2, 3, 4])
        for (const extra of [{ table: 'drives' }, { fields: ['id'] }, { order: 'desc' }, { preset:'today' }, { filters: [] }]) {
          const bad = await client.callTool({ name: 'read_history', arguments: { table: 'positions', driveId: 1, ...extra } })
          assert.ok(bad.isError)
        }
        const route = await call('read_history', { table: 'positions', driveId: 1, sampleSeconds: 60 })
        assert.deepEqual(route.rows.map((row: { id: number }) => row.id), [1, 4])
        assert.equal(route.rows[0].date, '2000-01-01T00:00:00.100001Z')
        const joins = await call('read_history', { table: 'drives', fields: ['start_address_id.raw', 'car_id.vid'], order: 'asc' })
        assert.deepEqual(joins.rows[0]['start_address_id.raw'], { address: { city: 'Sampletown' } })
        assert.equal(joins.rows[0]['car_id.vid'], '9007199254740993')
        const group = await call('aggregate_history', { table: 'charges', groupBy: ['charging_process_id.car_id'],
          metrics: [{ op: 'avg', field: 'charger_power' }], bucket: 'month' })
        assert.equal(Number(group.rows[0].avg_charger_power), 11)
        assert.equal(group.rows[0].bucket, '2000-01-01T00:00:00Z')
        const speed = await call('aggregate_history', { table: 'positions', bucket: 'day', timeZone: 'America/Halifax',
          metrics: [50, 95].map(percentile => ({ op: 'percentile', field: 'speed', percentile })) })
        assert.equal(speed.rows[0].bucket, '1999-12-31T04:00:00Z')
        assert.equal(speed.rows[0].p50_speed, 15)
        assert.ok(Math.abs(speed.rows[0].p95_speed - 28.5) < 1e-9)
        const totals = await db.snapshot(r => summary(r, ['history'], { carId: 1, start: '2000-01-01T00:00:00Z', end: '2000-01-03T00:00:00Z' }))
        assert.equal(totals.meanSpeedKmh, 40)
        assert.equal(totals.charging.sum_cost, '2.50')
        assert.equal(totals.charging.count_cost, '1')
        assert.equal(totals.coverage.cost, 'partial')
        assert.equal(totals.coverage.charge_energy_added, 'complete')
        assert.equal(totals.coverage.charge_energy_used, 'partial')
        assert.equal(totals.matchedEnergy.count, '1')
        assert.equal(totals.matchedEnergy.addedToUsedPercent, 80)
        assert.equal(totals.matchedEnergy.aboveInput, false)
        const status = await call('vehicle_status', { carId: 1 })
        assert.equal(status.latestPosition.freshness, 'stale')
        assert.equal(status.latestBattery.source, 'positions')
        assert.equal(status.latestBattery.battery_level, 78)
        assert.equal(status.lastSessionSample.charger_power, 11)
        assert.equal(status.live.broker, 'disabled')
        assert.equal(Object.keys(status.live.signals).length, 8)
        assert.ok(!('live' in await call('vehicle_status', { carId: 1, source: 'database' })))
        assert.equal((await call('vehicle_status', { carId: 1, source: 'live' })).broker, 'disabled')
        const auto = await call('vehicle_status', { carId: 1, signals: ['locked'] })
        assert.deepEqual(Object.keys(auto.live.signals), ['locked'])
        assert.equal(auto.lastChargingSession.id, 2)
        const report = await call('vehicle_digest', { carId: 1, start: '2000-01-01T00:00:00Z', end: '2000-01-03T00:00:00Z' })
        assert.equal(report.totals.distanceKm, 40)
        assert.equal(report.totals.knownCost, '2.50')
        assert.equal(report.coverage.cost, 'partial')
        assert.equal(report.wallToWheel.estimatedCostPerKm, null)
        assert.ok(report.findings.some((f: { kind: string }) => f.kind === 'missing_cost'))
        assert.ok(!('basis' in report))
        issue(['history'])
        await assert.rejects(client.callTool({ name: 'vehicle_status', arguments: { carId: 1 } }))
      } finally { await close() }
    })

    await t.test('legacy stdio client can access only history and revocation takes effect in session', async () => {
      const { client, call, close } = await launch(false)
      try {
        assert.equal((await client.listTools()).tools.length, 12)
        const result = await call('vehicle_status', { carId: 1 })
        assert.ok(!('latitude' in result.latestPosition) && !('vin' in result.vehicle))
        const bad = await client.callTool({ name: 'read_history', arguments: { table: 'addresses' } })
        assert.ok(bad.isError)
        unlinkSync(join(dir, 'fixture.json'))
        await assert.rejects(client.listTools())
      } finally { await close() }
    })

    await t.test('presets independently resolve local midnights, including short and long days', async () => {
      const timeZone = 'America/Halifax'
      const at = (preset: 'today'|'yesterday'|'last_7d'|'last_30d'|'this_month', now: string) =>
        resolveDates(db.read, { preset, timeZone }, now)
      const spring = '2025-03-09T13:00:00Z'
      assert.deepEqual(await at('today', spring), { start:'2025-03-09T04:00:00Z', end:'2025-03-10T03:00:00Z' })
      assert.deepEqual(await at('yesterday', '2025-11-03T04:00:00Z'), { start:'2025-11-02T03:00:00Z', end:'2025-11-03T04:00:00Z' })
      assert.deepEqual(await at('this_month', '2025-04-01T02:00:00Z'), { start:'2025-03-01T04:00:00Z', end:'2025-04-01T03:00:00Z' })
      assert.deepEqual(await at('last_7d', spring), { start:'2025-03-03T04:00:00Z', end:'2025-03-10T03:00:00Z' })
      assert.deepEqual(await at('last_30d', spring), { start:'2025-02-08T04:00:00Z', end:'2025-03-10T03:00:00Z' })
      assert.deepEqual(await resolveDates(db.read, { preset:'today', timeZone:'Asia/Kathmandu' }, '2025-01-01T18:15:00Z'),
        { start:'2025-01-01T18:15:00Z', end:'2025-01-02T18:15:00Z' })
    })

    await t.test('one-car defaults apply to reports, never implicit multi-car selection or raw table filters', async () => {
      issue(all)
      const { client, call, close } = await launch(true)
      const timeZone = 'America/Halifax'
      try {
        await assert.rejects(singleCar(async () => []), /carId/)
        for (const name of ['vehicle_status','vehicle_digest','battery_health','trip_groups']) {
          const args = name === 'vehicle_status' ? {} : { preset:'yesterday' }
          assert.ok((await client.callTool({ name, arguments:args })).isError)
        }
        admin('DELETE FROM cars WHERE id = 2')
        assert.equal((await call('vehicle_status')).vehicle.id, 1)
        assert.equal((await call('vehicle_digest', { timeZone })).preset, 'last_7d')
        const args = { preset:'this_month', timeZone }
        for (const name of ['vehicle_digest','efficiency_analysis','charging_analysis','driving_behavior',
          'battery_health','trip_groups','vampire_drain','data_gaps']) {
          const result = await call(name, args)
          assert.equal(result.carId, 1)
          assert.equal(result.timeZone, timeZone)
          assert.equal(result.preset, args.preset)
          assert.ok(result.start < result.end)
        }
        const calendar = await call('vehicle_digest', { frequency:'week', timeZone, includeBasis:true })
        assert.equal(calendar.version, 'consumption-v2')
        assert.ok(calendar.basis)
        const rows = await call('read_history', { ...args, table:'drives' })
        const agg = await call('aggregate_history', { ...args, table:'drives', metrics:[{ op:'count' }] })
        assert.equal(rows.start, agg.start)
        assert.equal(rows.end, agg.end)
        assert.equal(Number(agg.rows[0].count), rows.rows.length)
      } finally {
        admin("INSERT INTO cars(id,model,name) VALUES(2,'Spare','pwd=omitted-example') ON CONFLICT DO NOTHING")
        await close()
      }
    })

    await t.test('summary-only bot key gets fixed totals and cannot request history or coordinates', async () => {
      issue(['summary'])
      const { client, call, close } = await launch(true)
      try {
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['period_summary'])
        const range = { carId: 1, start: '2000-01-01T00:00:00Z', end: '2000-01-03T00:00:00Z' }
        const totals = await call('period_summary', range)
        assert.equal(totals.meanSpeedKmh, 40)
        assert.doesNotMatch(JSON.stringify(totals), /latitude|longitude|name|vin|Sampletown/)
        const bad = await client.callTool({ name: 'period_summary', arguments: { ...range, groupBy: ['latitude'] } })
        assert.ok(bad.isError)
        await assert.rejects(client.callTool({ name: 'read_history', arguments: { table: 'cars' } }))
      } finally { await close() }
    })

    await t.test('both protocols isolate consumption reports to one enabled car and recheck the binding', async () => {
      const args = { carId: 34, frequency: 'month', timeZone: 'UTC', asOf: '2000-02-01T00:00:00Z' }
      const name = 'consumption_report'
      admin(`UPDATE settings SET preferred_range='rated' WHERE id=1;
        INSERT INTO car_settings(id,enabled) VALUES (34,true);
        INSERT INTO cars(id,settings_id,efficiency) VALUES (34,34,0.2);
        INSERT INTO drives(id,car_id,start_date,end_date,distance,start_geofence_id) VALUES
          (34000,34,'1999-12-02','1999-12-02 00:30',30,1),
          (34001,34,'2000-01-01','2000-01-01 00:00:05',0.1,1);
        INSERT INTO positions(id,car_id,drive_id,date,speed,power,battery_heater,latitude,longitude) VALUES
          (34001,34,34001,'2000-01-01 00:00:00',0,36,true,1,2),
          (34002,34,34001,'2000-01-01 00:00:01',18,-18,false,1,2),
          (34003,34,34001,'2000-01-01 00:00:02',0,0,false,1,2);
        INSERT INTO charging_processes(id,car_id,start_date,end_date,charge_energy_added) VALUES
          (34000,34,'1999-12-02 00:35','1999-12-02 01:00',15),
          (34001,34,'2000-01-01 00:01','2000-01-01 00:30',25);
        INSERT INTO charges(id,charging_process_id,date,fast_charger_present,fast_charger_brand,usable_battery_level,rated_battery_range_km)
          VALUES (34001,34001,'2000-01-01 00:30',true,'Private brand',75,300)`)
      const expected = {
        week: { drives: 1, observedDrives: 1, motionDrives: 1, powerDrives: 1, motionCoverage: 40, powerCoverage: 40,
          hardAccelerations: 1000, hardBraking: 1000, recoveredKWh: 0.005, regenPercent: 50 },
        month: { sessions: 1, fast: 1, other: 0, unknown: 0, heating: 1, heatingKnown: 1 },
        year: { samples: 1, recentSamples: 1, confidence: 'limited', usableKWh: 80, belowPeakPercent: null },
      }
      const periods = { week: '2000-01-03T00:00:00Z', month: args.asOf, year: '2001-01-01T00:00:00Z' }
      let monthRevision: string | undefined
      try {
        for (const modern of [true, false]) {
          issue(['reports'], args.carId)
          const { client, call, close } = await launch(modern)
          try {
            const { tools } = await client.listTools()
            assert.deepEqual(tools.map(t => t.name), [name])
            assert.match(client.getInstructions()!, /^Strictly read-only TeslaMate/)
            assert.deepEqual(tools[0].annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
            assert.ok(!('range' in (tools[0].inputSchema.properties ?? {})))
            assert.ok(!('includeHealth' in (tools[0].inputSchema.properties ?? {})))
            for (const other of ['read_history', 'period_summary', 'describe_data', 'vehicle_status', 'vehicle_digest', 'battery_health']) {
              await assert.rejects(client.callTool({ name: other, arguments: args }))
            }
            for (const patch of [{ carId: 1, includeHighlights: true }, { range: 'rated' }, { timeZone: undefined },
              { includeHighlights: 'true' }, { includeHealth: true }, { preset:'today' }, { includeBasis:true }, { sql: 'unexpected' }]) {
              assert.ok((await client.callTool({ name, arguments: { ...args, ...patch } })).isError)
            }
            for (const frequency of ['week', 'month', 'year'] as const) {
              const input = { ...args, frequency, asOf: periods[frequency] }
              const report = await call(name, input)
              assert.equal(report.version,'consumption-v1')
              assert.ok(!('comparisonQuality' in report) && !('matchedDistancePercent' in report.previous.coverage))
              assert.equal(report.current.trips, 1)
              assert.equal(report.rangeSource, 'settings.preferred_range')
              assert.ok(!('highlights' in report))
              const extended = await call(name, { ...input, includeHighlights: true })
              assert.match(extended.revision, /^[a-f0-9]{64}$/)
              assert.notEqual(extended.revision, report.revision)
              assert.deepEqual(extended, { ...report, revision: extended.revision, highlights: { [frequency]: expected[frequency] } })
              if (frequency === 'month') {
                monthRevision = extended.revision
                admin('UPDATE charges SET fast_charger_present=false WHERE id=34001')
                assert.notEqual((await call(name, { ...args, includeHighlights: true })).revision, monthRevision)
                assert.deepEqual(await call(name, { ...args, includeHighlights: false }), report)
                admin('UPDATE charges SET fast_charger_present=true WHERE id=34001')
              }
            }
            const empty = await call(name, { ...args, asOf: '1900-01-01T00:00:00Z', includeHighlights: true })
            assert.deepEqual(empty, { ...await call(name, { ...args, asOf: '1900-01-01T00:00:00Z' }), highlights: null })
            const file = join(dir, 'fixture.json')
            const record = JSON.parse(readFileSync(file, 'utf8'))
            privateFile(file, JSON.stringify({ ...record, reportCarId: 1 }))
            await assert.rejects(client.callTool({ name, arguments: args }))
          } finally { await close() }
        }
        issue(['history', 'operations'])
        const { call, close } = await launch(true)
        try {
          const extended = await call('vehicle_digest', { ...args, includeHighlights: true })
          assert.equal(extended.version,'consumption-v2')
          assert.notEqual(extended.revision, monthRevision)
          assert.deepEqual(extended.highlights,{month:expected.month})
          assert.equal((await call('vehicle_digest', { ...args, includeHighlights:true })).revision,extended.revision)
        } finally { await close() }
      } finally { admin('UPDATE settings SET preferred_range=NULL WHERE id=1') }
    })

    await t.test('local calendar buckets preserve distinct repeated hours, shifted days and fractional offsets', async () => {
      admin(`INSERT INTO positions (id, car_id, date) VALUES
        (10, 1, '2025-11-02 04:35'), (11, 1, '2025-11-02 05:35'), (12, 1, '2025-11-03 03:30'),
        (13, 1, '2025-11-03 04:00'), (14, 1, '2025-03-09 05:30'), (15, 1, '2025-03-09 06:30'),
        (16, 1, '2025-04-05 13:45'), (17, 1, '2025-04-05 14:05'), (18, 1, '2025-04-05 15:05'),
        (19, 1, '2025-10-04 15:45')`)
      const buckets = async (timeZone: string, first: number, last: number, bucket = 'hour') => {
        const result = await db.read(compileAggregate({ table: 'positions', timeZone, bucket, groupBy: ['car_id'],
          filters: [{ field: 'id', op: 'gte', value: first }, { field: 'id', op: 'lte', value: last }],
          metrics: [{ op: 'count' }, { op: 'percentile', field: 'speed', percentile: 50 }] }, all))
        assert.ok(result.every(row => row.car_id === 1 && row.p50_speed === null && !('__offset' in row)))
        return result.map(row => [row.bucket, row.count])
      }
      assert.deepEqual(await buckets('America/Halifax', 10, 11), [['2025-11-02T05:00:00Z', '1'], ['2025-11-02T04:00:00Z', '1']])
      assert.deepEqual(await buckets('America/Halifax', 10, 13, 'day'), [['2025-11-03T04:00:00Z', '1'], ['2025-11-02T03:00:00Z', '3']])
      assert.deepEqual(await buckets('America/Havana', 10, 11, 'day'), [['2025-11-02T04:00:00Z', '2']])
      assert.deepEqual(await buckets('America/Halifax', 14, 15), [['2025-03-09T06:00:00Z', '1'], ['2025-03-09T05:00:00Z', '1']])
      assert.deepEqual(await buckets('Asia/Kathmandu', 10, 10), [['2025-11-02T04:15:00Z', '1']])
      assert.deepEqual(await buckets('Pacific/Chatham', 16, 17), [['2025-04-05T14:00:00Z', '1'], ['2025-04-05T13:15:00Z', '1']])
      assert.deepEqual(await buckets('Australia/Lord_Howe', 17, 18), [['2025-04-05T15:00:00Z', '1'], ['2025-04-05T14:00:00Z', '1']])
      assert.deepEqual(await buckets('Australia/Lord_Howe', 19, 19), [['2025-10-04T15:30:00Z', '1']])
    })

    await t.test('sampled cursors never repeat a bin or skip another car with the same timestamp', async () => {
      admin(`INSERT INTO positions (id, car_id, date) VALUES
        (20, 1, '2025-12-01 00:00:00.001'), (21, 2, '2025-12-01 00:00:00.001'),
        (22, 1, '2025-12-01 00:00:05'), (23, 2, '2025-12-01 00:00:06'), (24, 1, '2025-12-01 00:01')`)
      for (const order of ['asc', 'desc']) {
        const request = { table: 'positions', fields: ['id'], order, sampleBy: ['car_id'],
          sampleSeconds: 60, start: '2025-12-01T00:00:00Z', limit: 1 }
        let cursor: string[] | undefined
        for (const id of order === 'asc' ? [20, 21, 24] : [24, 21, 20]) {
          const [row] = await db.read(compileRows(request, all, cursor))
          assert.equal(row.id, id)
          cursor = row.__cursor as string[]
        }
        assert.deepEqual(await db.read(compileRows(request, all, cursor)), [])
      }
    })

    await t.test('overlapping sessions and invalid totals are handled through the client', async () => {
      admin(`UPDATE charges SET battery_level=34 WHERE id=1;
             INSERT INTO charging_processes(id, car_id, start_date, end_date, cost)
               VALUES (40, 1, '2000-01-02 00:30', '2000-01-02 02:00', 'NaN');
             INSERT INTO charges(id, charging_process_id, date, battery_level)
               VALUES (40, 40, '2000-01-02 01:30', 64);
             UPDATE drives SET distance='NaN' WHERE id=1;`)
      issue(['history'])
      const { call, close } = await launch(true)
      try {
        const status = await call('vehicle_status', { carId: 1 })
        assert.equal(status.lastSessionSample.battery_level, 34)
        assert.equal(status.latestBattery.battery_level, 64)
        const totals = await db.snapshot(r => summary(r, ['history'], { carId: 1, start: '2000-01-01T00:00:00Z', end: '2000-01-03T00:00:00Z' }))
        assert.equal(totals.charging.sum_cost, null)
        assert.equal(totals.drives.sum_distance, null)
        assert.equal(totals.coverage.cost, 'invalid')
        assert.equal(totals.coverage.distance, 'invalid')
        assert.equal(totals.meanSpeedKmh, null)
      } finally { await close() }
    })

    await t.test('index diagnostic distinguishes partial, BRIN and ordered composite indexes', async () => {
      admin(`CREATE INDEX fixture_position_brin ON positions USING brin(drive_id,date);
        CREATE INDEX fixture_partial ON positions(drive_id,date) WHERE speed IS NOT NULL;
        CREATE INDEX fixture_charge_single ON charges(charging_process_id);`)
      assert.deepEqual(await db.analysisIndexes(), [
        {relation:'charges',key:'charging_process_id',leadingBtree:true,orderedByDate:false,brinWithDate:false},
        {relation:'positions',key:'drive_id',leadingBtree:false,orderedByDate:false,brinWithDate:true},
      ])
      admin('CREATE INDEX fixture_curve ON charges(charging_process_id,date,id)')
      assert.equal((await db.analysisIndexes())[0].orderedByDate, true)
      admin('DROP INDEX fixture_curve')
    })
    await t.test('charging groups, heater proxy, matched costs and ordered curves', () => testCharging(db, admin))
    await t.test('speed, acceleration bursts, braking, regenerative energy and deterministic drive ranks', () => testBehavior(db, admin))
    await t.test('sparse controls and calibrated thermal and elevation estimates', () => testEnergy(db, admin))
    await t.test('two closed calendar periods, attribution, comparisons and data revisions', () => testConsumption(db, admin))
    await t.test('optional health summary covers per-wheel drift, measured parked spikes and missing prices', () => testHealth(db, admin))
    await t.test('digest, matched wall cost, sleep and ranked anomalies', () => testDigest(db, admin))
    await t.test('current drive progress, sample freshness, matching evidence and bounded telemetry', () => testCurrent(db, admin))
    await t.test('in-progress regen and acceleration require meaningful moving and elapsed coverage', () => testMotion(db, admin))
    await t.test('calibrated capacity and baseline quality', () => testBattery(db, admin))
    await t.test('parked intervals, state attribution and missing evidence', () => testDrain(db, admin))
    await t.test('cost audit, location protection and proximity clusters', () => testGaps(db, admin))
    await t.test('weighted drive metrics, trip gaps, scoped sidecar and expense attribution', () => testDrives(db, admin, root))
    const { writer, files } = setupWriters(database, admin, root)
    await t.test('each correction role lacks unrelated column, private schema and writer authority', () => {
      for (const [role, forbidden] of [
        ['teslamate_mcp_cost', ['UPDATE public.geofences SET radius=1','UPDATE public.charging_processes SET car_id=2']],
        ['teslamate_mcp_geofence', ['UPDATE public.charging_processes SET cost=0','UPDATE public.drives SET distance=0']],
      ] as const) {
        for (const statement of [...forbidden, 'SELECT * FROM private.tokens','SELECT vin FROM public.cars',
          'DELETE FROM public.geofences','SELECT * FROM command_fixture.unrelated']) {
          const denied = psql('BEGIN READ WRITE; ' + statement + '; ROLLBACK;', role)
          assert.notEqual(denied.status, 0)
          assert.match(denied.stderr, /permission denied/)
        }
      }
    })
    await t.test('isolated corrections, aggregate preview, concurrency and historic assignments', async () => {
      await testCorrections(writer, admin)
      assert.ok((await db.coverage()).ok)
    })

    await t.test('both MCP protocols track a streamed drive through a stop and completion without revealing its route', async () => {
      issue(['history'])
      admin(`INSERT INTO cars(id,efficiency) VALUES(48,0.17);
        INSERT INTO drives(id,car_id,start_date) VALUES(48000,48,timezone('UTC',now())-interval '61 seconds');
        INSERT INTO positions(id,car_id,drive_id,date,speed,power,odometer,battery_level,latitude,longitude)
          SELECT 480000+i,48,48000,timezone('UTC',now())-(62-i)*interval '1 second',
            CASE WHEN i=60 THEN 0 ELSE 36 END,CASE WHEN i>=50 THEN -6 ELSE 12 END,
            10000+i/100.0,65,1,2 FROM generate_series(0,60) i`)
      for (const version of [true,false]) {
        const { call, close } = await launch(version)
        try {
          const args = { carId:48, source:'auto' }
          const { currentDrive: drive } = await call('vehicle_status', args)
          assert.equal(drive.status, 'active')
          assert.equal(drive.speedKmh, 0)
          assert.equal(drive.elapsedSeconds, 60)
          assert.equal(drive.distanceKm, 0.6)
          assert.equal(drive.regen.shareOfDischargePercent, 10)
          assert.equal(drive.braking.hardEvents, 1)
          assert.ok(!('live' in drive))
          assert.doesNotMatch(JSON.stringify(drive), /latitude|longitude|destination|geofence|address/i)
          admin("UPDATE drives SET end_date=timezone('UTC',now()) WHERE id=48000")
          const closed = await call('vehicle_status', args)
          assert.equal(closed.latestPosition.drive_id,48000)
          assert.equal(closed.currentDrive,null)
          if (version) admin('UPDATE drives SET end_date=NULL WHERE id=48000')
        } finally { await close() }
      }
    })

    await t.test('both MCP protocols discover and execute all analysis reports without activating a writer', async () => {
      const range = { carId: 24, start: '2025-01-03T00:00:00Z', end: '2025-01-04T00:00:00Z' }
      issue([...all, 'tags:read', 'tags:write', 'cost:write', 'geofence:write'])
      for (const version of [true, false]) {
        const { client, call, close } = await launch(version)
        try {
          const tools = (await client.listTools()).tools
          assert.equal(tools.length, 12)
          assert.ok(tools.every(t => t.annotations?.readOnlyHint))
          assert.equal((await call('trip_groups', range)).rows[0].stopCount, 29)
          assert.equal((await call('efficiency_analysis', { ...range, minDistanceKm: 0 })).totals.rated.totalKwh, 3)
          const compared = await call('efficiency_analysis', { carId:24, driveId:24002, compareBaseline:true })
          assert.equal(compared.totals.baseline.changePercent,-50)
          assert.equal((await call('battery_health', { ...range, bucket: 'month' })).rows[0].usableCapacityKwh, null)
          assert.equal((await call('vampire_drain', range)).totals.intervals, 0)
          assert.equal((await call('data_gaps', range)).coverage.drives, 30)
          assert.equal((await call('charging_analysis', {carId:30,sessionId:30000,curveBy:'soc'})).session.sessionId,30000)
          assert.equal((await call('driving_behavior', {carId:33,driveId:33001})).rows[0].acceleration.hardEvents,1)
          const breakdown = await call('efficiency_analysis', { ...range, view: 'breakdown' })
          assert.equal(breakdown.totals.netKwh,3)
          assert.ok(!('rows' in breakdown) && !('basis' in breakdown))
          const compact = await call('efficiency_analysis', { ...range, bucket:'total', includeBasis:true })
          assert.ok(!('rows' in compact) && compact.basis)
          const groups = await call('efficiency_analysis', { ...range, groupBy:'route_cluster', splitByTemperature:true })
          assert.ok(groups.rows.length && groups.coverage.missingEndpoints === 30)
          const aggregate = await call('charging_analysis', { carId:1, start:'2000-01-01T00:00:00Z',
            end:'2000-02-01T00:00:00Z', groupBy:'total' })
          assert.ok(!('rows' in aggregate) && aggregate.coverage.completed)
          const trips = await call('trip_groups', { ...range, includeRows:false })
          assert.equal(trips.totals.driveCount, 30)
          assert.ok(!('rows' in trips) && !('nextCursor' in trips))
          const ranked = await call('trip_groups', { ...range, topOutliers:1 })
          assert.equal(ranked.outliers[0].distanceKm, 15)
          assert.deepEqual(ranked.totals, trips.totals)
          const drain = await call('vampire_drain', { ...range, includeRows:false, topOutliers:3 })
          assert.deepEqual(drain.outliers, [])
          assert.ok(!('rows' in drain) && !('nextCursor' in drain))
          const report = await call('vehicle_digest', { carId: 24, asOf: range.end, frequency: 'year', includeHealth:true })
          assert.equal(report.comparisonQuality,'insufficient')
          assert.equal(report.health.parkedDrain.spikeCount,null)
          assert.equal(report.current.start,'2024-01-01T00:00:00Z')
          assert.equal(report.attribution,'end_date')
          assert.equal((await client.callTool({ name: 'trip_groups', arguments: { ...range, sql: 'unexpected' } })).isError, true)
          await assert.rejects(client.callTool({ name: 'set_charge_cost', arguments: { carId: 25, sessionId: 25006, cost: 0 } }))
        } finally { await close() }
      }
    })

    await t.test('local opt-in enables only explicitly scoped corrections and persistent tags', async () => {
      const tags = { directory: join(root, 'tags'), writable: true }
      privateFile(configFile, JSON.stringify({ clientsDir: dir, database, tags, localWrites: files }))
      const range = { carId: 24, start: '2025-01-03T00:00:00Z', end: '2025-01-04T00:00:00Z' }
      const { client, call, close } = await launch(true)
      try {
        const tools = (await client.listTools()).tools
        assert.equal(tools.length, 16)
        assert.equal(client.getServerVersion()?.name, 'teslamate-maintenance')
        assert.match(client.getInstructions()!, /explicit approval/)
        assert.equal((await call('describe_data')).capabilities.readOnly, false)
        assert.deepEqual(tools.filter(t => !t.annotations?.readOnlyHint).map(t => t.name).sort(),
          ['save_geofence', 'set_charge_cost', 'tag_drives'])
        assert.ok(tools.filter(t => !t.annotations?.readOnlyHint).every(t => t.annotations?.destructiveHint))
        const trip = (await call('trip_groups', range)).rows[0]
        const input = { carId: 24, driveIds: trip.driveIds, tag: 'delivery', note: 'Synthetic round' }
        const preview = await call('tag_drives', input)
        assert.equal(preview.applied, false)
        assert.equal((await call('tag_drives', { ...input, confirmToken: preview.confirmToken })).changed, 30)
        const bill = { carId: 25, sessionId: 25006, cost: '0.00' }
        const confirm = await call('set_charge_cost', bill)
        assert.equal((await call('set_charge_cost', { ...bill, confirmToken: confirm.confirmToken })).changed, 1)
        const fence = { id: 50000, name: 'Updated demo', latitude: 0.1, longitude: 0.2, radiusMeters: 100 }
        const change = await call('save_geofence', fence)
        assert.equal(change.impact.affectedCars, 0)
        assert.equal(change.billingType, 'per_minute')
        assert.equal((await call('save_geofence', { ...fence, confirmToken: change.confirmToken })).applied, true)
        assert.equal(admin('SELECT name FROM geofences WHERE id=50000'), 'Updated demo')
        for (const [name, args] of [
          ['tag_drives', { ...input, driveIds: [1,1] }], ['tag_drives', { ...input, note: 'token=omitted-example' }],
          ['set_charge_cost', { ...bill, ratePerKwh: 2 }], ['save_geofence', { ...fence, radiusMeters: 5000 }],
        ] as const) {
          const denied = await client.callTool({ name, arguments: args })
          assert.ok(denied.isError)
          assert.ok(!JSON.stringify(denied).includes('omitted-example'))
        }
      } finally { await close() }
      issue(['history','tags:read'])
      const basic = await launch(false)
      try {
        const tools = (await basic.client.listTools()).tools
        assert.equal(tools.length, 13)
        assert.equal(basic.client.getServerVersion()?.name, 'teslamate-mcp')
        assert.equal((await basic.call('describe_data')).capabilities.readOnly, true)
        assert.ok(tools.every(t => t.annotations?.readOnlyHint && t.annotations.destructiveHint === false))
        const totals = await basic.call('tag_summary', { ...range, ratePerKwh: '0.30' })
        assert.equal(totals.rows[0].tag, 'delivery')
        assert.equal(totals.rows[0].estimatedCost, '0.90')
        const trip = (await basic.call('trip_groups', range)).rows[0]
        assert.equal(trip.tags.length, 30)
        assert.equal(trip.tags[0].note, 'Synthetic round')
        assert.ok(!('startPlace' in trip))
      } finally {
        await basic.close()
        privateFile(configFile, JSON.stringify({ clientsDir: dir, database }))
      }
    })

    await t.test('scope drift, schema drift and overbroad grants fail closed', async () => {
      admin('ALTER TABLE public.cars ADD COLUMN unreviewed text')
      assert.equal((await db.coverage()).ok, false)
      assert.notEqual(spawnSync(process.execPath, ['src/check.ts'], { env: clientEnv, timeout: 5000 }).status, 0)
      admin('ALTER TABLE public.cars DROP COLUMN unreviewed')
      admin('ALTER TABLE public.positions ALTER COLUMN date DROP NOT NULL')
      assert.equal((await db.coverage()).changed, 1)
      admin('ALTER TABLE public.positions ALTER COLUMN date SET NOT NULL')
      admin('GRANT SELECT (id) ON public.cars TO teslamate_mcp WITH GRANT OPTION')
      await assert.rejects(db.coverage(), /Unsafe database permissions/)
      admin('REVOKE GRANT OPTION FOR SELECT (id) ON public.cars FROM teslamate_mcp')
      assert.equal((await db.coverage()).ok, true)
      for (const [grant, revoke] of [
        ['USAGE ON SCHEMA private', 'USAGE ON SCHEMA private'],
        ['UPDATE (model) ON public.cars', 'UPDATE (model) ON public.cars'],
        ['MAINTAIN ON public.cars', 'MAINTAIN ON public.cars'],
        ['SELECT ON public.cars', 'SELECT ON public.cars'],
      ]) {
        admin('GRANT ' + grant + ' TO teslamate_mcp')
        await assert.rejects(db.read(compileRows({ table: 'cars' }, all)), /Unsafe database permissions/)
        admin('REVOKE ' + revoke + ' FROM teslamate_mcp')
      }
    })
  } finally {
    await db.close()
    if (started) execFileSync(bin('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], { env, stdio: 'pipe' })
    rmSync(root, { recursive: true, force: true })
  }
})
