import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Principal } from '../src/auth.ts'
import * as data from '../src/data.ts'
import { Database, type Reader, type Row } from '../src/db.ts'
import * as query from '../src/query.ts'

const client: Principal = { id: 'bench', scopes: ['history'], digest: '0'.repeat(64), expiresAt: Number.MAX_SAFE_INTEGER }
const { scopes } = client
const period = { carId: 1, start: '2000-01-01T00:00:00Z', end: '2000-07-19T00:00:00Z' }
const env = { PATH: join(process.cwd(), '.local', 'bin') + ':' + process.env.PATH, LC_ALL: 'C' }
const bin = (name: string) => process.env.PGBIN ? join(process.env.PGBIN, name) : name
const run = (file: string, args: string[], input?: string) =>
  execFileSync(file, args, { env, input, encoding: 'utf8', stdio: 'pipe', timeout: 45000 })

type Version = { label: string, db: Database, query: typeof query, data: typeof data }
type Scenario = (version: Version, read: Reader) => Promise<Row[]>

async function cases(db: Database) {
  const positions = { table: 'positions', fields: ['id','date','car_id','speed','power'], order: 'asc', limit: 50 }
  const perCar = { ...positions, filters: [{ field: 'car_id', op: 'eq', value: 1 }] }
  const sampled = { ...positions, sampleSeconds: 300, sampleBy: ['car_id'] }
  const cursor = async (id: number) => {
    const [row] = await db.read(query.compileRows({ ...positions, filters: [{ field: 'id', op: 'eq', value: id }] }, scopes))
    assert(Array.isArray(row.__cursor))
    return row.__cursor
  }
  const deep = await cursor(239998)
  const asc = await cursor(240001)
  const desc = await cursor(59853)
  const page = (input: unknown, after?: string[], offset = false): Scenario => async (v, read) => {
    const sql = v.query.compileRows(input, scopes, after)
    // Only the benchmark control discards the first 80,000 matching rows.
    if (offset) sql.text += ' OFFSET 80000'
    return (await read(sql)).slice(0, sql.limit)
  }
  const aggregate = (input: unknown): Scenario => (v, read) => read(v.query.compileAggregate(input, scopes))
  const scenarios: Record<string, Scenario> = {
    keyset_first: page(perCar),
    keyset_deep: page(perCar, deep),
    offset_deep: page(perCar, undefined, true),
    sample_first: page(sampled),
    sample_deep_asc: page(sampled, asc),
    sample_deep_desc: page({ ...sampled, order: 'desc' }, desc),
    monthly_positions: aggregate({ table: 'positions', bucket: 'month', groupBy: ['car_id'],
      metrics: [{ op: 'count' }, { op: 'avg', field: 'power' }, { op: 'max', field: 'speed' }] }),
    monthly_charges: aggregate({ table: 'charges', bucket: 'month', groupBy: ['charging_process_id.car_id'],
      metrics: [{ op: 'count' }, { op: 'avg', field: 'charger_power' }] }),
    local_day_p95: aggregate({ table: 'positions', bucket: 'day', timeZone: 'America/New_York', limit: 200,
      metrics: [{ op: 'count' }, { op: 'percentile', field: 'speed', percentile: 95 }] }),
    period_summary: async (v, read) => {
      const { drives, charging, meanSpeedKmh } = await v.data.summary(read, scopes, period)
      return [{ drives, charging, meanSpeedKmh }]
    },
    vehicle_status: async (v, read) => {
      const result = await v.data.status(read, client, 1)
      return [{ position: result.latestPosition?.id, session: result.lastChargingSession?.id,
        battery: result.latestBattery?.battery_level, source: result.latestBattery?.source,
        date: result.latestBattery?.date, freshness: result.latestBattery?.freshness }]
    },
  }
  return scenarios
}

function check(name: string, rows: Row[]) {
  if (/^(keyset|offset)/.test(name)) {
    const start = name === 'keyset_first' ? 1 : 240001
    assert.deepEqual(rows.map(r => r.id), Array.from({ length: 50 }, (_, i) => start + i*3))
  } else if (name.startsWith('sample')) {
    assert.deepEqual(rows.map(r => r.id), Array.from({ length: 50 }, (_, i) => {
      const rank = name === 'sample_first' ? i : name === 'sample_deep_asc' ? 4801+i : 1198-i
      return Math.floor(rank/3)*150 + rank%3 + 1
    }))
  } else if (name.startsWith('monthly')) {
    assert.equal(rows.length, 21)
    assert.equal(rows.reduce((sum, row) => sum + Number(row.count), 0), name === 'monthly_positions' ? 300000 : 36000)
  } else if (name === 'local_day_p95') {
    assert.equal(rows.length, 200)
    assert(rows.every(r => r.count === '1500'))
    assert.equal(rows[0].bucket, '2000-07-18T04:00:00Z')
    assert.equal(rows[199].bucket, '2000-01-01T05:00:00Z')
    const speeds = Array.from({ length: 1500 }, (_, i) => {
      const n = i%250, drive = Math.floor(i/250)+1
      return n%25 === 0 ? 0 : 10 + (drive+n*7)%90
    }).sort((a, b) => a-b)
    const p = (speeds.length-1)*0.95, k = Math.floor(p)
    const expected = speeds[k] + (p-k)*(speeds[k+1]-speeds[k])
    assert(Math.abs(Number(rows[199].p95_speed) - expected) < 1e-10)
  } else if (name === 'period_summary') {
    assert.equal((rows[0].drives as Row).count, '400')
    assert.equal((rows[0].charging as Row).count_cost, '80')
    assert.equal((rows[0].charging as Row).sum_cost, '280.00')
  } else if (name === 'vehicle_status') {
    assert.deepEqual(rows, [{ position: 299998, session: 298, battery: 74, source: 'charges',
      date: '2000-07-18T19:24:00Z', freshness: 'stale' }])
  }
}

async function measure(versions: Version[]) {
  const current = versions.at(-1)!
  const totals = await current.db.snapshot(read => current.data.summary(read, scopes, period))
  assert.equal(totals.matchedEnergy.count, '87')
  assert.equal(totals.matchedEnergy.addedToUsedPercent, 90)
  assert.equal(totals.coverage.cost, 'partial')
  const measurements = ['version,scenario,trial,elapsed_ms,rows,db_reads']
  for (const [name, operation] of Object.entries(await cases(versions[0].db))) {
    const eligible = name === 'local_day_p95' ? [current] : versions
    let expected: Row[] | undefined
    for (let trial = -1; trial <= 21; trial++) {
      for (const version of trial % 2 ? eligible : eligible.toReversed()) {
        let reads = 0
        const start = performance.now()
        const execute = (read: Reader) => operation(version, sql => { reads++; return read(sql) })
        const rows = version === current && (name === 'period_summary' || name === 'vehicle_status')
          ? await version.db.snapshot(execute) : await execute(version.db.read)
        const elapsed = performance.now() - start
        if (!expected) {
          check(name, rows)
          expected = rows
        } else {
          assert.deepEqual(rows, expected, name + ' changed results')
        }
        if (trial > 0) measurements.push([version.label, name, trial, elapsed.toFixed(4), rows.length, reads].join(','))
      }
    }
  }
  console.log(measurements.join('\n'))
}

const root = mkdtempSync('/tmp/tmcp-bench-')
const cluster = join(root, 'data')
const config = { host: root, port: 5432, database: 'postgres', tls: false, password: randomBytes(24).toString('hex') }
const versions: Version[] = [{ label: 'v2', db: new Database(config), data, query }]
let started = false
try {
  if (process.argv[2]) {
    const source = pathToFileURL(resolve(process.argv[2], 'src') + '/')
    const load = (name: string) => import(new URL(name + '.ts', source).href)
    const baseline = await load('db')
    versions.unshift({ label: 'v1', db: new baseline.Database(config), query: await load('query'), data: await load('data') })
  }
  run(bin('initdb'), ['-D', cluster, '-U', 'fixture_admin', '--no-locale', '-E', 'UTF8', '--no-sync', '-A', 'trust'])
  run(bin('pg_ctl'), ['-D', cluster, '-l', join(root, 'cluster.log'), '-w', '-t', '15',
    '-o', `-F -p 5432 -c listen_addresses='' -c unix_socket_directories=${root} -c unix_socket_permissions=0700`, 'start'])
  started = true
  const fixture = ['schema.sql','benchmark.sql'].map(file => readFileSync(new URL(file, import.meta.url), 'utf8'))
  run(process.env.PSQL || 'psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', root, '-p', '5432',
    '-U', 'fixture_admin', '-d', 'postgres'], [...fixture, run(process.execPath, ['scripts/grants.ts']),
      'ALTER ROLE teslamate_mcp LOGIN;'].join('\n'))
  for (const v of versions) assert.ok((await v.db.coverage()).ok)
  await measure(versions)
} finally {
  await Promise.all(versions.map(v => v.db.close()))
  if (started) run(bin('pg_ctl'), ['-D', cluster, '-m', 'fast', '-w', 'stop'])
  rmSync(root, { recursive: true, force: true })
}
