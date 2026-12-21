import assert from 'node:assert/strict'
import test from 'node:test'
import { catalog } from '../src/catalog.ts'
import { accessibleColumns, compileAggregate, compileRows, QueryError } from '../src/query.ts'

const history = ['history']
const owner = ['history', 'location', 'identifiers', 'operations']
const count = [{ op: 'count' }]
const start = '2025-01-01T00:00:00.000001Z'
const end = '2025-01-01T00:00:00.000002Z'

function* paths(table: string) {
  const source = catalog[table]
  for (const [field, col] of Object.entries(source.columns)) {
    const scopes = [source.scope, col.scope]
    yield { field, scopes }
    const target = source.relations?.[field]
    if (!target) continue
    for (const [key, other] of Object.entries(catalog[target].columns)) {
      yield { field: `${field}.${key}`, scopes: [...scopes, catalog[target].scope, other.scope] }
    }
  }
}

test('all base and one-hop paths require the union of source, key, target and column permissions', () => {
  for (const [table, source] of Object.entries(catalog)) {
    assert.deepEqual(accessibleColumns(table, owner), Object.keys(source.columns))
    assert.throws(() => compileRows({ table }, owner.slice(1)), QueryError)
    assert.throws(() => compileAggregate({ table, metrics: count }, owner.slice(1)), QueryError)
    for (const { field, scopes } of paths(table)) {
      const needed = ['history', ...scopes.filter(scope => scope !== undefined)]
      const select = { table, fields: [field] }
      assert.ok(compileRows(select, needed).text.includes(`AS "${field}"`))
      for (const denied of new Set(needed)) {
        const client = owner.filter(scope => scope !== denied)
        assert.throws(() => compileRows(select, client), QueryError)
        assert.throws(() => compileRows({ table, filters: [{ field, op: 'is_null' }] }, client), QueryError)
        assert.throws(() => compileAggregate({ table, metrics: [{ field, op: 'count' }] }, client), QueryError)
        assert.throws(() => compileAggregate({ table, groupBy: [field], metrics: count }, client), QueryError)
        if (source.time) assert.throws(() => compileRows({ table, sampleSeconds: 60, sampleBy: [field] }, client), QueryError)
        if (client.includes('history') && (!source.scope || client.includes(source.scope)) && !field.includes('.')) {
          assert.ok(!accessibleColumns(table, client).includes(field))
          assert.ok(!compileRows({ table }, client).text.includes(`"${field}"`))
        }
      }
    }
  }
})

test('only allowlisted fields, tables and operations can shape SQL', () => {
  for (const table of ['tokens', 'pg_authid', 'public.cars', 'constructor', '__proto__', 'cars; --']) {
    assert.throws(() => compileRows({ table }, owner), QueryError)
    assert.throws(() => compileAggregate({ table, metrics: count }, owner), QueryError)
  }
  for (const field of ['*', 'constructor', '__proto__', 'toString', 'id" FROM cars --', 'id.vin', 'car_id.__proto__', 'car_id.settings_id.enabled']) {
    assert.throws(() => compileRows({ table: 'drives', fields: [field] }, owner), QueryError)
    assert.throws(() => compileAggregate({ table: 'drives', groupBy: [field], metrics: count }, owner), QueryError)
  }
  assert.throws(() => compileRows(JSON.parse('{"table":"cars","__proto__":{"fields":["vin"]}}'), owner), QueryError)
  const value = "fake' OR true --"
  const query = compileRows({ table: 'drives', fields: ['car_id.model', 'car_id.efficiency'],
    filters: [{ field: 'car_id.model', op: 'eq', value }, { field: 'car_id', op: 'in', value: [1, 2] }] }, history)
  assert.ok(!query.text.includes(value))
  assert.equal(query.text.match(/LEFT JOIN/g)?.length, 1)
  assert.deepEqual(query.values, [value, 1, 2, 51])
})

test('typed, precise filters and half-open UTC ranges reject malformed inputs', () => {
  const table = 'positions'
  const query = compileRows({ table, start, end, filters: [
    { field: 'outside_temp', op: 'lte', value: '-1.50' },
    { field: 'battery_heater', op: 'eq', value: false },
    { field: 'car_id.vid', op: 'eq', value: '9223372036854775807' },
    { field: 'drive_id', op: 'not_null' },
  ] }, owner)
  assert.match(query.text, /"date" >= \$1 AND b\."date" < \$2/)
  assert.deepEqual(query.values, [start, end, '-1.50', false, '9223372036854775807', 51])
  for (const [field, op, value] of [
    ['battery_heater', 'eq', 'true'], ['power', 'lt', 32768], ['power', 'eq', '5.1'], ['date', 'eq', 'today'],
    ['id', 'eq', '1 OR 1'], ['car_id.vid', 'eq', 2 ** 53], ['car_id.vid', 'eq', '9223372036854775808'],
    ['outside_temp', 'gt', 'NaN'], ['id', 'is_null', 1], ['id', 'in', []], ['id', 'in', 1],
    ['id', 'in', [1, false]], ['id', 'eq', [1]], ['id', 'eq', undefined], ['id', 'in', Array(33).fill(1)],
    ['id', 'gt;--', 1], ['id', 'eq', { value: 1 }], ['car_id.model', 'eq', 'x\u0000y'],
  ]) assert.throws(() => compileRows({ table, filters: [{ field, op, value }] }, owner), QueryError)
  for (const invalid of [
    { start: end, end: start }, { start, end: start }, { start: '2025-01-01T00:00:00.0000001Z' },
    { end: '2025-02-29T00:00:00Z' }, { start: '2025-01-01T00:00:00-05:00' }, { start: '2025-01-01' },
    { limit: 0 }, { limit: 201 }, { fields: ['id', 'id'] }, { fields: Array(65).fill('power') },
    { sampleBy: ['car_id'] }, { sampleSeconds: -1 }, { filters: Array(13).fill({ field: 'id', op: 'is_null' }) },
    { order: 'DESC NULLS FIRST' }, { offset: 1 }, { sql: 'SELECT 1' }, { cursor: 'x'.repeat(2049) },
  ]) assert.throws(() => compileRows({ table, ...invalid }, owner), QueryError)
})

test('sample before seeking, preserve exact tie-break keys and use a bounded lookahead', () => {
  const input = { table: 'positions', fields: ['power'], order: 'asc', sampleSeconds: 60, sampleBy: ['car_id'], limit: 1 }
  const after = ['2025-01-01 00:00:00.000001', '42']
  const query = compileRows(input, history, after)
  assert.match(query.text, /DISTINCT ON .*date_bin.*"car_id".*ORDER BY .*"date", b\."id"\) AS d WHERE \(__k0, __k1\) > \(\$2, \$3\)/)
  assert.match(query.text, /WHERE b\."date" >= pg_catalog\.date_bin\(\$1::integer .* \$2::timestamp,/)
  const reverse = compileRows({ ...input, order: 'desc' }, history, after)
  assert.match(reverse.text, /WHERE b\."date" <= \$2 .*AS d WHERE \(__k0, __k1\) < \(\$2, \$3\)/)
  assert.match(query.text, /ORDER BY __k0 ASC, __k1 ASC LIMIT \$4$/)
  assert.deepEqual(query.values, [60, ...after, 2])
  assert.equal(query.limit, 1)
  assert.throws(() => compileRows({ ...input, cursor: 'forged' }, history), QueryError)
  assert.throws(() => compileRows(input, history, ['1']), QueryError)
  assert.throws(() => compileRows({ table: 'schema_migrations', start }, owner), QueryError)
  assert.match(compileRows({ table: 'schema_migrations' }, owner, ['1']).text, /WHERE \(__k0\) < \(\$1\)/)
})

test('aggregate groups and metrics are bounded, typed and named predictably', () => {
  const table = 'charges'
  const query = compileAggregate({ table, bucket: 'week', groupBy: ['charging_process_id.car_id'],
    metrics: [...count, { op: 'avg', field: 'charger_power' }, { op: 'max', field: 'date' }] }, history)
  assert.match(query.text, /pg_catalog\.date_trunc\(\$1, b\."date"\) AS "bucket"/)
  assert.match(query.text, /pg_catalog\.count\(\*\) AS "count".*AS "avg_charger_power".*AS "max_date"/)
  assert.match(query.text, /GROUP BY 1, 2 ORDER BY 1 DESC, 2 LIMIT \$2/)
  assert.deepEqual(query.values, ['week', 51])
  for (const invalid of [
    { metrics: [] }, { metrics: [...count, ...count] }, { metrics: [{ op: 'sum' }] },
    { metrics: [{ op: 'avg', field: 'date' }] }, { metrics: [{ op: 'max', field: 'battery_heater' }] },
    { metrics: [{ op: 'sum', field: 'conn_charge_cable' }] }, { metrics: [{ op: 'now()' }] },
    { groupBy: ['id', 'id'] }, { bucket: 'second' }, { bucket: 'day;--' }, { limit: 201 },
  ]) assert.throws(() => compileAggregate({ table, metrics: count, ...invalid }, owner), QueryError)
})

test('raw objects are projection-only and URL predicates see the same sanitized origin as results', () => {
  for (const [table, field] of [['addresses', 'raw'], ['drives', 'start_address_id.raw'], ['import_rejections', 'fields']]) {
    assert.match(compileRows({ table, fields: [field] }, owner).text, /octet_length/)
    assert.throws(() => compileRows({ table, filters: [{ field, op: 'is_null' }] }, owner), QueryError)
    assert.throws(() => compileAggregate({ table, metrics: count, groupBy: [field] }, owner), QueryError)
  }
  const query = compileRows({ table: 'settings', fields: ['base_url'], filters: [{ field: 'base_url', op: 'not_null' }] }, owner)
  const [selected, filtered] = query.text.split(' WHERE ')
  for (const clause of [selected, filtered]) assert.match(clause, /pg_catalog\.substring\(b\."base_url"/)
})

test('calendar grouping parameterizes supported IANA names, keeps UTC filters and rejects ambiguous input', () => {
  const base = { table: 'positions', metrics: count, bucket: 'hour', start, end }
  assert.deepEqual(compileAggregate({ ...base, timeZone: 'UTC' }, history), compileAggregate(base, history))
  for (const timeZone of ['America/Halifax', 'America/Indiana/Indianapolis', 'Asia/Kathmandu', 'Australia/Lord_Howe']) {
    const query = compileAggregate({ ...base, timeZone }, history)
    assert.deepEqual(query.values, [start, end, 'hour', timeZone, 51])
    assert(!query.text.includes(timeZone))
    assert.match(query.text, /pg_catalog\.date_trunc\(\$3, b\."date" AT TIME ZONE 'UTC' AT TIME ZONE \$4\)/)
    assert.match(query.text, /WHERE b\."date" >= \$1 AND b\."date" < \$2/)
  }
  for (const timeZone of ['', 'UTC+2', '+05:45', 'CST', 'Foo/Unknown', 'America/..', 'US/Eastern;--', 'x'.repeat(65)]) {
    assert.throws(() => compileAggregate({ ...base, timeZone }, history), QueryError)
  }
  assert.throws(() => compileAggregate({ ...base, bucket: undefined, timeZone: 'UTC' }, history), QueryError)
  assert.throws(() => compileAggregate({ ...base, table: 'schema_migrations', timeZone: 'UTC' }, owner), QueryError)
})

test('continuous percentiles are separate numeric metrics with all join and scope checks', () => {
  const median = { op: 'percentile', field: 'speed', percentile: 50 }
  const compile = (metrics: unknown[], scopes = history) => compileAggregate({ table: 'positions', metrics }, scopes)
  const query = compile([median, { ...median, percentile: 95 }, { ...median, field: 'drive_id.distance' }])
  assert.deepEqual(query.values, [0.5, 0.95, 0.5, 51])
  assert.match(query.text, /pg_catalog\.percentile_cont\(\$1\) WITHIN GROUP \(ORDER BY b\."speed"::double precision\) AS "p50_speed"/)
  assert.match(query.text, /AS "p95_speed".*AS "p50_drive_id\.distance"/)
  for (const percentile of [0, 100, -1, 0.95, '50', null, undefined]) {
    assert.throws(() => compile([{ ...median, percentile }]), QueryError)
  }
  for (const field of [undefined, 'date', 'is_climate_on', 'car_id.model', 'car_id.vid', 'speed;--']) {
    assert.throws(() => compile([{ ...median, field }], owner), QueryError)
  }
  assert.throws(() => compile([{ ...median, field: 'latitude' }]), QueryError)
  assert.throws(() => compile([{ ...median, field: 'drive_id.end_position_id' }]), QueryError)
  assert.throws(() => compile([median, median]), QueryError)
  assert.throws(() => compile([{ ...median, op: 'sum' }]), QueryError)
})

test('enum comparisons reject invalid choices before execution, including joins', () => {
  for (const [table, field, value] of [['states', 'state', 'online'], ['settings', 'unit_of_length', 'km'],
    ['settings', 'unit_of_temperature', 'C'], ['settings', 'unit_of_pressure', 'psi'],
    ['settings', 'preferred_range', 'rated'], ['drives', 'start_geofence_id.billing_type', 'per_minute']]) {
    const compare = (values: string[]) => compileRows({ table, filters: [{ field, op: 'in', value: values }] }, owner)
    assert.doesNotThrow(() => compare([value]))
    assert.throws(() => compare([value, 'invalid']), QueryError)
  }
})

test('wide fields lower the effective page size before the driver buffers rows', () => {
  const query = compileRows({ table: 'drives', fields: ['start_address_id.raw', 'end_address_id.raw'], limit: 200 }, owner)
  assert.equal(query.limit, 8)
  assert.equal(query.values.at(-1), 9)
})
