import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import type { Database, Reader } from '../src/db.ts'
import { dataGaps, gapsSchema } from '../src/gaps.ts'
import { QueryError } from '../src/query.ts'

export async function testGaps(db: Database, admin: (sql: string) => string) {
  admin(`
    INSERT INTO cars (id) VALUES (23);
    INSERT INTO addresses (id, display_name) VALUES (23031, 'Fixture Lane'), (23032, 'token=omitted-example');
    INSERT INTO geofences (id, name, latitude, longitude, radius) VALUES (23031, 'token=omitted-example', 1, 1, 10);
    INSERT INTO positions (id, car_id, date, latitude, longitude) VALUES
      (23000, 23, '2010-01-01', 0, 179.9998), (23001, 23, '2010-01-01', 0, -179.9998),
      (23002, 23, '2010-01-01', 0, 0), (23003, 1, '2010-01-01', 12, 20),
      (23004, 23, '2010-01-01', 'NaN', 90), (23005, 23, '2010-01-01', 1, 1);
    INSERT INTO drives (id, car_id, start_date, end_date, duration_min, distance, end_position_id) VALUES
      (23000, 23, '2010-01-01', '2010-01-01 00:02', 2, 1, 23000),
      (23001, 23, '2010-01-02', NULL, NULL, NULL, NULL),
      (23002, 23, '2010-01-02 01:00', '2010-01-02', 10, 10, NULL),
      (23003, 23, '2010-01-02 02:00', '2010-01-02 02:01', 1, 'NaN', 23003),
      (23004, 23, '2009-12-31', '2010-01-01', NULL, NULL, 23000);
    INSERT INTO charging_processes (id, car_id, start_date, end_date, duration_min, charge_energy_added,
      charge_energy_used, cost, position_id, geofence_id, address_id) VALUES
      (23000, 23, '2010-01-01', '2010-01-01 00:30', 30, 2.50, 3.50, NULL, 23001, NULL, 23031),
      (23001, 23, '2010-01-02', NULL, NULL, 0, NULL, NULL, 23002, NULL, 23032),
      (23002, 23, '2010-01-01', '2010-01-01 00:10', 10, 0, 0, 0, 23005, 23031, NULL),
      (23003, 23, '2010-01-02', '2010-01-02 00:15', 15, 1, NULL, 1, 23004, NULL, NULL),
      (23004, 23, '2010-01-03', NULL, NULL, NULL, NULL, NULL, 23000, NULL, NULL),
      (23005, 23, '2010-01-02', '2010-01-02 00:01', 1, 0, 0, NULL, 23005, 23031, 23031),
      (23006, 23, '2010-01-01', '2010-01-01 00:15', 15, 1, 2, 0, 23000, NULL, NULL),
      (23007, 23, '2010-01-01', '2010-01-01 00:15', 15, 'NaN', 1, 'NaN', 23005, 23031, NULL);
  `)
  const owner: Principal = { id: 'owner', digest: 'a'.repeat(64), scopes: ['history', 'location'], expiresAt: 2e12 }
  const basic: Principal = { ...owner, digest: 'b'.repeat(64), scopes: ['history'] }
  const range = { carId: 23, start: '2010-01-01T00:00:00Z', end: '2010-01-03T00:00:00Z' }
  const run = (options: object = {}, client = owner) =>
    db.snapshot(read => dataGaps(read, client, gapsSchema.parse({ ...range, ...options })))
  const all = await run()
  assert.deepEqual(all.coverage, { charges: 7, drives: 4, cost: 'invalid', missingCost: 3, incomplete: 6,
    openCharges: 1, openDrives: 1, matchingSessions: 8, totalRows: 10,
    unassigned: { stops: 2, charges: 4, coordinates: 'partial', missingCoordinates: 2, clusters: 2 } })
  assert.equal(all.rows.length, 10)
  assert.equal(all.nextCursor, null)
  assert.deepEqual(all.rows.slice(0,3).map(r => r.id), [23005, 23001, 23000])
  assert.ok(all.rows.slice(0,3).every(r => r.kind === 'missing_cost'))
  assert.ok(all.rows.slice(3,8).every(r => r.kind === 'incomplete'))
  assert.deepEqual(all.rows.slice(8).map(r => r.kind), ['unassigned','unassigned'])
  assert.equal(all.rows[8].events, 3)
  assert.equal(all.rows[8].stops, 1)
  assert.equal(all.rows[8].charges, 2)
  assert.equal(all.rows[8].address, 'Fixture Lane')
  assert.equal(all.rows[9].address, '[redacted]')
  const nearby = await run({ kind: 'unassigned', radiusMeters: 10 })
  assert.equal(nearby.rows.length, 3)
  assert.equal(nearby.rows[0].address, null)
  assert.equal((await run({ limit: 9 })).rows[8].address, 'Fixture Lane')
  assert.doesNotMatch(JSON.stringify(all), /omitted-example|NaN|12\.000000/)
  const missing = await run({ kind: 'missing_cost' })
  assert.deepEqual(missing.rows.map(r => r.id), [23005, 23001, 23000])
  assert.equal(missing.rows[0].geofence, '[redacted]')
  assert.equal(missing.rows[0].address, 'Fixture Lane')
  assert.equal(missing.rows[0].energyAddedKwh, '0.00')
  assert.equal(missing.rows[2].longitude, '-179.999800')
  assert.equal(missing.rows[2].energyUsedKwh, '3.50')
  assert.equal(missing.rows[2].durationMinutes, 30)
  const incomplete = await run({ kind: 'incomplete' })
  assert.equal(incomplete.rows.length, 6)
  assert.ok(incomplete.rows.every(r => Array.isArray(r.incompleteReasons) && r.incompleteReasons.length))
  const small = await run({ limit: 1 })
  assert.ok(small.nextCursor)
  assert.equal(small.rows[0].kind, 'missing_cost')
  const rows = [...small.rows]
  let cursor = small.nextCursor
  while (cursor) {
    const page = await run({ limit: 1, cursor })
    assert.deepEqual(page.coverage, small.coverage)
    rows.push(...page.rows)
    assert.ok(rows.length <= all.rows.length)
    cursor = page.nextCursor ?? ''
  }
  assert.deepEqual(rows, all.rows)
  const forbidden = /latitude|longitude|geofence|address|position_id|public\.positions|unassigned/i
  const ordinary = await db.snapshot(read => dataGaps(q => {
    assert.doesNotMatch(q.text, forbidden)
    return read(q)
  }, basic, range))
  assert.equal(ordinary.rows.length, 8)
  assert.doesNotMatch(JSON.stringify(ordinary), forbidden)
  assert.ok(!Object.hasOwn(ordinary.coverage, 'unassigned'))
  admin('UPDATE charging_processes SET cost = 0 WHERE id = 23007; UPDATE charging_processes SET cost = -1.25 WHERE id = 23006')
  const credits = await run({ kind:'incomplete', end:'2010-01-01T12:00:00Z' }, basic)
  const credit = credits.rows.find(row => row.id === 23006)
  assert.equal(credit?.cost, '-1.25')
  assert.equal(credit?.missingCost, false)
  assert.deepEqual(credit?.incompleteReasons, ['negative_cost'])
  assert.ok('cost' in credits.coverage && credits.coverage.cost === 'invalid')
  assert.ok(!credits.rows.some(row => row.id === 23002))
  const empty = await run({ carId: 32767 })
  assert.equal(empty.rows.length, 0)
  assert.equal(empty.coverage.unassigned?.coordinates, 'none')
  const never: Reader = async () => { throw new Error('Should not read') }
  for (const options of [{ kind: 'unassigned' }, { radiusMeters: 5 }, { cursor: small.nextCursor, limit: 1 },
    { start: range.end }]) {
    await assert.rejects(dataGaps(never, basic, gapsSchema.parse({ ...range, ...options })), QueryError)
  }
  await assert.rejects(dataGaps(never, { ...owner, scopes: ['live'] }, range), QueryError)
  await assert.rejects(dataGaps(never, owner, { ...range, kind: 'incomplete', radiusMeters: 1 }), QueryError)
  await assert.rejects(dataGaps(async () => Array(8193).fill({ latitude: '0' }), owner,
    { ...range, kind: 'unassigned' }), /8192 distinct unassigned coordinates/)
  for (const extra of [{ radiusMeters: -1 }, { radiusMeters: 5000 }, { kind: 'custom' }, { sql: 'x' }, { limit: 101 }]) {
    assert.equal(gapsSchema.safeParse({ ...range, ...extra }).success, false)
  }
}
