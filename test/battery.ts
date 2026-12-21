import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import { batteryHealth, batterySchema } from '../src/battery.ts'
import type { Database } from '../src/db.ts'
import { QueryError } from '../src/query.ts'

export async function testBattery(db: Database, admin: (sql: string) => string) {
  const client: Principal = { id: 'fixture', scopes: ['history'], digest: '1'.repeat(64), expiresAt: Number.MAX_SAFE_INTEGER }
  const range = { carId: 21, start: '2025-01-01T04:00:00Z', end: '2025-04-01T03:00:00Z' }
  const report = (opts: Record<string, unknown> = {}) => batteryHealth(db.read, client, batterySchema.parse({ ...range, ...opts }))
  for (const bad of [{ baselineKwh: NaN }, { baselineKwh: 0 }, { baselineKwh: 1001 }, { timeZone: 'UTC+1' },
    { bucket: 'day' }, { start: '2025-01-01' }, { sql: 'unexpected' }]) {
    assert.equal(batterySchema.safeParse({ ...range, ...bad }).success, false)
  }
  await assert.rejects(batteryHealth(db.read, { ...client, scopes: ['summary'] }, range), QueryError)
  await assert.rejects(report({ timeZone: 'UTC' }), QueryError)
  await assert.rejects(report({ end: range.start }), QueryError)

  admin(`INSERT INTO cars(id, efficiency) VALUES (21, 0.25);
    INSERT INTO charging_processes(id, car_id, start_date, end_date, duration_min, charge_energy_added,
      start_rated_range_km, end_rated_range_km, end_battery_level) VALUES
      (21000,21,'2024-12-30 10:00','2024-12-30 10:10',10,25,150,250,50),
      (21001,21,'2025-01-07 10:00','2025-01-07 10:30',30,20,100,200,50),
      (21002,21,'2025-01-09 10:00','2025-01-09 10:30',30,20,80,180,50),
      (21003,21,'2025-01-10 10:00','2025-01-10 10:30',30,20,0,'NaN',50),
      (21004,21,'2025-01-11 10:00','2025-01-11 10:10',10,19,0,310,50),
      (21005,21,'2025-01-12 10:00','2025-01-12 10:30',30,'NaN',0,320,50),
      (21006,21,'2025-02-01 03:30','2025-02-01 04:00',30,20,120,220,50),
      (21007,21,'2025-04-01 02:30','2025-04-01 03:00',30,30,300,400,50),
      (21008,21,'2025-02-20 10:00',NULL,NULL,20,100,200,50);
    INSERT INTO charging_processes(id, car_id, start_date, end_date, duration_min, charge_energy_added,
      start_rated_range_km, end_rated_range_km, end_battery_level)
      SELECT 21100+i, 21, t, t + INTERVAL '30 minutes', 30, 30,
        CASE WHEN i=0 THEN 200 ELSE 100 END, CASE WHEN i=0 THEN 300 ELSE 200 END, 50
      FROM (SELECT i, TIMESTAMP '2025-03-01 10:00' + i * INTERVAL '1 day' AS t FROM generate_series(0,10) i) days;
    INSERT INTO charges(id, charging_process_id, date, rated_battery_range_km, ideal_battery_range_km, usable_battery_level)
      SELECT id, id, end_date, end_rated_range_km, end_rated_range_km + 10, 50
      FROM charging_processes WHERE car_id=21 AND end_date IS NOT NULL;
    INSERT INTO charges(id, charging_process_id, date, rated_battery_range_km, usable_battery_level) VALUES
      (21200,21002,'2025-01-09 10:29',500,50), (21201,21002,'2025-01-09 10:30',500,0),
      (21202,21002,'2025-01-09 10:31',500,50);
    INSERT INTO drives(id, car_id, start_date, end_date) VALUES (21000,21,'2025-02-01 03:50','2025-02-01 04:10');
    INSERT INTO positions(id, car_id, drive_id, date, rated_battery_range_km, ideal_battery_range_km, usable_battery_level)
      VALUES (21000,21,21000,'2025-02-01 03:59:59.999999',160,172,40),
             (21001,21,NULL,'2025-04-01 03:00',450,490,90)`)

  const { rows, coverage } = await report({ bucket: 'month', timeZone: 'America/Halifax' })
  assert.equal(rows.length, 3)
  const [march, feb, jan] = rows
  assert.deepEqual(coverage, { completed: 17, samples: 14, periodsWithoutCapacity: 0 })
  assert.equal(jan.end, feb.start)
  assert.equal(feb.bucket, '2025-02-01T04:00:00Z')
  assert.equal(march.end, range.end)
  assert.equal(jan.efficiencyKwhPerKm, 0.2)
  assert.equal(jan.usableCapacityKwh, 76)
  assert.equal(jan.baselineKwh, 100)
  assert.equal(jan.degradationPercent, 24)
  assert.equal(jan.coverage.qualifying, 3)
  assert.equal(jan.coverage.missingCapacity, 1)
  assert.equal(jan.coverage.excluded, 2)
  assert.equal(jan.coverage.invalidSessionOrEnergy, 1)
  assert.equal(jan.coverage.confidence, 'limited')
  assert.deepEqual(jan.capacityKwh, { count: 2, min: 72, median: 76, max: 80 })
  assert.deepEqual(jan.projectedRatedKm, { count: 2, min: 360, median: 380, max: 400 })
  assert.deepEqual(jan.projectedIdealKm, { count: 2, min: 380, median: 400, max: 420 })
  assert.deepEqual(jan.latest, { date: '2025-02-01T03:59:59.999999Z', source: 'drive_position',
    projectedRatedKm: 400, projectedIdealKm: 430 })
  assert.equal(feb.usableCapacityKwh, 88)
  assert.equal(feb.latest?.source, 'charge')
  assert.equal(march.efficiencyKwhPerKm, 0.3)
  assert.equal(march.coverage.recentSamples, 10)
  assert.equal(march.coverage.confidence, 'supported')
  assert.equal(march.usableCapacityKwh, 120)
  assert.equal(march.baselineKwh, 180)
  assert.equal(march.latest?.date, '2025-03-11T10:30:00Z')

  const [custom] = (await report({ start: feb.start, end: feb.end, baselineKwh: 80 })).rows
  assert.equal(custom.degradationPercent, 0)
  assert.equal(custom.coverage.aboveBaseline, true)
  const [instant] = (await report({ start: feb.start, end: '2025-02-01T04:00:00.000001Z' })).rows
  assert.equal(instant.coverage.samples, 1)
  assert.equal(instant.latest?.date, feb.start)
  const prior = { start: '2024-12-01T00:00:00Z', end: range.start }
  const [fallback] = (await report(prior)).rows
  assert.equal(fallback.efficiencySource, 'cars.efficiency')
  assert.equal(fallback.usableCapacityKwh, 125)
  admin("UPDATE cars SET efficiency='NaN' WHERE id=21")
  const [unknown] = (await report(prior)).rows
  assert.equal(unknown.usableCapacityKwh, null)
  assert.equal(unknown.degradationPercent, null)
  assert.equal(unknown.coverage.confidence, 'none')
  assert.equal(unknown.latest?.projectedRatedKm, 500)
  const [empty] = (await report({ start: '2024-01-01T00:00:00Z', end: prior.start })).rows
  assert.equal(empty.latest, null)
  assert.equal(empty.usableCapacityKwh, null)
  await assert.rejects(report({ bucket: 'month', start: '2000-01-01T00:00:00Z' }), /120 calendar months/)
}
