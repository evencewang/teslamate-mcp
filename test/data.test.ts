import assert from 'node:assert/strict'
import test from 'node:test'
import type { Principal } from '../src/auth.ts'
import { aggregate, databaseCatalog, history, route, status, summary } from '../src/data.ts'
import type { Reader } from '../src/db.ts'
import { QueryError, rowsSchema } from '../src/query.ts'

const basic: Principal = { id: 'basic', scopes: ['history'], digest: '1'.repeat(64), expiresAt: Number.MAX_SAFE_INTEGER }
const owner: Principal = { ...basic, id: 'owner', digest: '2'.repeat(64),
  scopes: ['history', 'location', 'identifiers', 'operations'] }
const neverRead: Reader = async () => assert.fail('Invalid request reached the database')
const stamp = '2000-01-01 00:00:00.000001'

test('discovery only advertises accessible tables, fields and joins', () => {
  assert.equal(Object.keys(databaseCatalog(owner.scopes)).length, 16)
  assert.deepEqual(Object.keys(databaseCatalog(basic.scopes)).sort(),
    ['cars', 'charges', 'charging_processes', 'drives', 'positions', 'states', 'updates'])
  for (const table of ['geofences', 'addresses', 'settings', 'import_runs']) {
    assert.throws(() => databaseCatalog(basic.scopes, table), QueryError)
  }
  assert.throws(() => databaseCatalog(['live', 'location']), QueryError)
  assert.throws(() => databaseCatalog(owner.scopes, 'private.tokens'), QueryError)
  assert.deepEqual(databaseCatalog(basic.scopes, 'drives').relations, { car_id: 'cars' })
  assert.deepEqual(databaseCatalog(basic.scopes, 'cars').relations, {})
  assert.ok(!Object.hasOwn(databaseCatalog(basic.scopes, 'cars').columns, 'vin'))
  assert.ok(!Object.hasOwn(databaseCatalog(basic.scopes, 'positions').columns, 'latitude'))
  assert.ok(Object.hasOwn(databaseCatalog(owner.scopes, 'positions').columns, 'latitude'))
})

test('keyset pages preserve microsecond ties and bind to the key, grants, query and expiry', async t => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const input = rowsSchema.parse({ table: 'positions', fields: ['power'], limit: 2,
    filters: [{ field: 'car_id', op: 'eq', value: 1 }] })
  const records = [3, 2, 1].map(id => ({ power: 10 * id, __cursor: [stamp, String(id)] }))
  const first = await history(async () => records, owner, input)
  assert.deepEqual(first.rows, [{ power: 30 }, { power: 20 }])
  const cursor = first.nextCursor
  assert.ok(cursor && cursor.length < 2048 && !cursor.includes(owner.digest))
  const next = rowsSchema.parse({ cursor, fields: ['power'], table: 'positions', limit: 2,
    filters: [{ value: 1, op: 'eq', field: 'car_id' }] })
  const last = await history(async query => {
    assert.deepEqual(query.values, [1, stamp, '2', 3])
    return records.slice(2)
  }, owner, next)
  assert.deepEqual(last, { table: 'positions', rows: [{ power: 10 }], nextCursor: null })
  for (const client of [basic, { ...owner, digest: '3'.repeat(64) }, { ...owner, scopes: basic.scopes }]) {
    await assert.rejects(history(neverRead, client, next), QueryError)
  }
  for (const change of [{ fields: ['speed'] }, { limit: 1 }, { filters: [] },
    { cursor: 'invalid' }, { cursor: 'x' + cursor }, { cursor: 'z'.repeat(2049) }]) {
    await assert.rejects(history(neverRead, owner, { ...next, ...change }), QueryError)
  }
  now += 900_000
  await assert.rejects(history(neverRead, owner, next), QueryError)
})

test('byte limits count UTF-8 and continue from the last delivered row, not the lookahead', async () => {
  const raw = { display_name: '字'.repeat(16000) }
  const records = [3, 2, 1].map(id => ({ raw, __cursor: [stamp, String(id)] }))
  const input = { table: 'addresses', fields: ['raw'] }
  const { rows, nextCursor } = await history(async () => records, owner, input)
  assert.equal(rows.length, 2)
  assert.ok(nextCursor)
  const last = await history(async query => {
    assert.deepEqual(query.values, [stamp, '2', 17])
    return records.slice(2)
  }, owner, { ...input, cursor: nextCursor })
  assert.equal(last.nextCursor, null)
  assert.equal(last.rows.length, 1)
  await assert.rejects(history(async () => [{ raw: { display_name: '字'.repeat(45000) } }], owner, input), QueryError)
})

test('raw and joined geocoder data retain ordinary fields while dropping nested credentials', async () => {
  const raw = { display_name: 'Synthetic', unknown: 'omit', address: { city: 'Sample', 'API-Key': 'omit' },
    extratags: { access: 'public', 'x-amz-signature': 'omit', pwd: 'omit', pin: 'omit', pass: 'omit',
      access_key: 'omit', access_key_id: 'omit', client_key: 'omit', db_pwd: 'omit', user_pass: 'omit',
      client_assertion: 'omit', refresh: 'omit', otp: 'omit', totp: 'omit',
      values: ['safe', 'Bearer synthetic', 'pwd=omit', { 'access_token': 'omit', road: 'Sample' }] },
    namedetails: JSON.parse('{"__proto__":"omit","constructor":"omit","name":"Sample"}') }
  const expected = { display_name: 'Synthetic', address: { city: 'Sample' },
    extratags: { access: 'public', values: ['safe', '[redacted]', '[redacted]', { road: 'Sample' }] },
    namedetails: { name: 'Sample' } }
  for (const [table, name] of [['addresses', 'raw'], ['drives', 'start_address_id.raw']]) {
    const result = await history(async () => [{ [name]: raw }], owner, { table, fields: [name] })
    assert.deepEqual(result.rows, [{ [name]: expected }])
    const malformed = ['omit', 42, true, [{ name: 'omit' }]]
    const rejected = await history(async () => malformed.map(value => ({ [name]: value })), owner, { table, fields: [name] })
    assert.deepEqual(rejected.rows, malformed.map(() => ({ [name]: '[redacted]' })))
    await assert.rejects(history(neverRead, basic, { table, fields: [name] }), QueryError)
  }
})

test('only reviewed import digests are preserved in rows, joins and grouped results', async () => {
  const digest = 'ab'.repeat(32)
  const table = 'import_rejections'
  const fields = ['file_fingerprint', 'run_id.source_key', 'reason', 'fields']
  const row = { file_fingerprint: digest, 'run_id.source_key': digest, reason: digest, fields: ['sample', 'secret=omit'] }
  const result = await history(async () => [row], owner, { table, fields })
  assert.deepEqual(result.rows, [{ ...row, reason: '[redacted]', fields: ['sample', '[redacted]'] }])
  const group = { max_file_fingerprint: digest, 'run_id.source_key': digest }
  const page = await aggregate(async () => [group, group], owner.scopes, {
    table, groupBy: ['run_id.source_key'], metrics: [{ op: 'max', field: 'file_fingerprint' }], limit: 1 })
  assert.deepEqual(page, { table, rows: [group], truncated: true })
})

test('vehicle status keeps the last session sample separate from the latest battery reading', async t => {
  const now = Date.parse('2000-01-01T00:10:00Z')
  t.mock.method(Date, 'now', () => now)
  for (const [seconds, freshness] of [[299, 'recent_record'], [300, 'stale'], [-1, 'unknown']] as const) {
    const date = new Date(now - seconds * 1000).toISOString()
    const pending = [{ id: 2 }, { date, battery_level: 50 }, { state: 'asleep' }, { id: 7 },
      { date, battery_level: 50 }, { date, battery_level: 50 }]
    const result = await status(async query => {
      assert.doesNotMatch(query.text, /"vin"|"latitude"|"longitude"|"address_id"/)
      assert.equal(query.values[0], pending.length === 2 ? 7 : 2)
      return [{ ...pending.shift(), __cursor: ['sample'] }]
    }, basic, 2)
    assert.equal(result.latestPosition?.freshness, freshness)
    assert.equal(result.lastSessionSample?.ageSeconds, seconds < 0 ? null : seconds)
    assert.deepEqual(result.lastStateInterval, { state: 'asleep' })
    assert.ok(!JSON.stringify(result).includes('__cursor'))
  }
  const empty = await status(async q => q.text.includes('"cars"') ? [{ id: 2 }] : [], basic, 2)
  assert.equal(empty.latestPosition, null)
  assert.equal(empty.latestBattery, null)
  assert.equal(empty.lastSessionSample, null)
  await assert.rejects(status(async () => [], owner, 3), QueryError)
})

test('sparse position and charge updates preserve the actual battery timestamp across sessions', async () => {
  const later = '2000-01-01T00:02:00Z'
  const pending = [{ id: 2 }, { date: later, battery_level: null }, { state: 'online' }, { id: 7 },
    { date: later, battery_level: null }, { date: '2000-01-01T00:01:00.000001Z', battery_level: 15 },
    { date: '2000-01-01T00:01:00.000002Z', battery_level: 16 }]
  const result = await status(async query => {
    if (pending.length <= 2) assert.match(query.text, /"battery_level" IS NOT NULL/)
    if (pending.length === 1) assert.match(query.text, /"charging_process_id"\."car_id"/)
    return [{ ...pending.shift() }]
  }, basic, 2)
  assert.equal(result.latestBattery?.date, '2000-01-01T00:01:00.000002Z')
  assert.equal(result.latestBattery?.source, 'charges')
  assert.equal(result.latestBattery?.battery_level, 16)
  assert.equal(result.latestPosition?.battery_level, null)
})

test('route access requires location and binds drive and sample interval in chronological order', async () => {
  const input = { driveId: 7, sampleSeconds: 60 }
  await assert.rejects(route(neverRead, basic, input), QueryError)
  await assert.rejects(route(neverRead, { ...owner, scopes:['live','location'] }, input), QueryError)
  const result = await route(async query => {
    if (query.text.includes('public.drives')) {
      assert.deepEqual(query.values, [7])
      return [{car_id:2}]
    }
    assert.deepEqual(query.values, [7, 2, 60, 51])
    assert.match(query.text, /date_bin.*"drive_id" = \$1.*"car_id" = \$2.*ORDER BY __k0 ASC, __k1 ASC/)
    return []
  }, owner, input)
  assert.deepEqual(result, { table: 'positions', rows: [], nextCursor: null })
})

test('period summary counts completed events, preserves exact costs and handles missing durations', async () => {
  const input = { carId: 2, start: '2000-01-01T00:00:00Z', end: '2000-01-02T00:00:00Z' }
  const drives = { count: '2', count_distance: '2', count_duration_min: '2', sum_distance: 15.55, sum_duration_min: '30' }
  const charging = { count: '2', count_cost: '1', sum_cost: '2.00', count_charge_energy_added: '2',
    sum_charge_energy_added: '13.00', count_charge_energy_used: '1', sum_charge_energy_used: '10.00' }
  const read: Reader = async query => {
    assert.deepEqual(query.values.slice(0, 3), [input.start, input.end, input.carId])
    assert.match(query.text, /"end_date" IS NOT NULL/)
    assert.doesNotMatch(query.text, /"vin"|"name"|"latitude"|"longitude"|"address_id"|"geofence_id"|JOIN/)
    if (query.text.includes('"charge_energy_added" >= ')) {
      assert.match(query.text, /"charge_energy_used" > \$/)
      assert.deepEqual(query.values.slice(3, 7), [0, 0, '999999.99', '999999.99'])
      assert.match(query.text, /"charge_energy_added" <= \$6 AND b\."charge_energy_used" <= \$7/)
      return [{ count: '1', sum_charge_energy_added: '8.00', sum_charge_energy_used: '10.00' }]
    }
    return [query.text.includes('"drives"') ? drives : charging]
  }
  const result = await summary(read, basic.scopes, input)
  assert.equal(result.meanSpeedKmh, 31.1)
  assert.deepEqual(result.charging, charging)
  assert.deepEqual(result.coverage, { distance: 'complete', duration_min: 'complete', cost: 'partial',
    charge_energy_added: 'complete', charge_energy_used: 'partial' })
  assert.deepEqual(result.matchedEnergy, {
    count: '1', addedKwh: '8.00', usedKwh: '10.00', addedToUsedPercent: 80, aboveInput: false,
  })
  assert.deepEqual(await summary(read, ['summary'], input), result)
  await assert.rejects(summary(neverRead, ['live'], input), QueryError)
  drives.count_duration_min = '1'
  assert.equal((await summary(read, basic.scopes, input)).meanSpeedKmh, null)
  drives.count_duration_min = '2'
  drives.sum_duration_min = '0'
  assert.equal((await summary(read, basic.scopes, input)).meanSpeedKmh, null)
  drives.sum_duration_min = '30'
  for (const km of [-1, NaN, Infinity]) {
    drives.sum_distance = km
    assert.equal((await summary(read, basic.scopes, input)).meanSpeedKmh, null)
  }
})

test('no events, unrecorded amounts and recorded zero costs have distinct meanings', async () => {
  const input = { carId: 1, start: '2000-01-01T00:00:00Z', end: '2000-01-02T00:00:00Z' }
  const drives = { count: '0', count_distance: '0', count_duration_min: '0', sum_distance: null, sum_duration_min: null }
  const charging = { count: '1', count_cost: '1', sum_cost: '0.00', count_charge_energy_added: '0',
    sum_charge_energy_added: null, count_charge_energy_used: '0', sum_charge_energy_used: null }
  const pairs = { count: '0', sum_charge_energy_added: null, sum_charge_energy_used: null }
  const result = await summary(async q => [q.text.includes('"drives"') ? drives : q.text.includes('"cost"') ? charging : pairs],
    ['summary'], input)
  assert.deepEqual(result.coverage, { distance: 'none', duration_min: 'none', cost: 'complete',
    charge_energy_added: 'missing', charge_energy_used: 'missing' })
  assert.equal(result.charging.sum_cost, '0.00')
  assert.equal(result.meanSpeedKmh, null)
  assert.deepEqual(result.matchedEnergy, {
    count: '0', addedKwh: null, usedKwh: null, addedToUsedPercent: null, aboveInput: null,
  })
})

test('matched charging ratio rounds once and flags inconsistent estimates before rounding', async () => {
  const input = { carId: 1, start: '2000-01-01T00:00:00Z', end: '2000-01-02T00:00:00Z' }
  for (const [added, used, percent, above] of [
    ['0.00', '1.00', 0, false], ['64.35', '100.00', 64.4, false], ['7.00', '9.00', 77.8, false],
    ['100.01', '100.00', 100, true], ['11.00', '10.00', 110, true], ['NaN', '1.00', null, null],
    ['1.00', '0.00', null, null], [null, null, null, null],
  ] as const) {
    const row = { count: '2', sum_charge_energy_added: added, sum_charge_energy_used: used }
    const { matchedEnergy } = await summary(async () => [row], ['summary'], input)
    assert.equal(matchedEnergy.addedToUsedPercent, percent)
    assert.equal(matchedEnergy.aboveInput, above)
  }
})
