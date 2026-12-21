import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import { chargingAnalysis, chargingSchema } from '../src/charging.ts'
import type { Database, Row } from '../src/db.ts'
import { QueryError } from '../src/query.ts'

export async function testCharging(db: Database, admin: (sql: string) => string) {
  const basic: Principal = { id: 'charging', scopes: ['history'], digest: '3'.repeat(64), expiresAt: 2e12 }
  const owner: Principal = { ...basic, scopes: ['history','location'], digest: '4'.repeat(64) }
  const range = { carId: 30, start: '2025-03-09T04:00:00Z', end: '2025-03-11T03:00:00Z' }
  const one = { carId: 30, sessionId: 30000 }
  const run = (input: object, client = basic) => db.snapshot(read => chargingAnalysis(read, client, chargingSchema.parse(input)))
  for (const invalid of [
    { carId: 30 }, { ...one, start: range.start }, { ...range, curveBy: 'time' }, { ...range, timeZone: 'Not/A_Zone' },
    { ...range, lookbackMinutes: 46 }, { ...range, lookbackMinutes: 14 }, { ...range, sql: 'invalid' },
    { ...one, bucket: 'day' }, { ...one, socStep: 2 }, { ...one, curveBy: 'soc', sampleSeconds: 1 },
    { ...one, curveBy: 'soc', socStep: 0 }, { ...one, sampleSeconds: 0 }, { ...one, limit: 101 },
  ]) assert.equal(chargingSchema.safeParse(invalid).success, false)
  await assert.rejects(run({ ...range, end: range.start }), QueryError)
  await assert.rejects(run({ ...range, groupBy: 'geofence' }), QueryError)
  await assert.rejects(run({ ...range, homeGeofenceId: 30000 }), QueryError)
  await assert.rejects(run(range, { ...basic, scopes: ['summary'] }), QueryError)

  admin(`INSERT INTO cars (id) VALUES (30);
    INSERT INTO geofences (id,name) VALUES (30000,'Test charger');
    INSERT INTO charging_processes(id,car_id,start_date,end_date,charge_energy_added,charge_energy_used,cost,geofence_id) VALUES
      (30000,30,'2025-03-09 04:00','2025-03-09 04:14',10,12.5,5,30000),
      (30001,30,'2025-03-09 05:00','2025-03-09 05:20',5,5,NULL,NULL),
      (30002,30,'2025-03-09 06:00','2025-03-09 06:30',10,8,0,NULL),
      (30003,30,'2025-03-09 07:00','2025-03-09 07:30',3,NULL,1.25,30000),
      (30004,30,'2025-03-09 08:00','2025-03-09 08:30',NULL,2.5,0.75,NULL),
      (30005,30,'2025-03-09 09:00','2025-03-09 09:30',0,0,1,NULL),
      (30006,30,'2025-03-09 10:00',NULL,9,10,NULL,NULL),
      (30007,30,'2025-03-09 11:00','2025-03-09 10:59',7,7,7,NULL),
      (30008,30,'2025-03-09 12:00','infinity',7,7,7,NULL),
      (30009,30,'2025-03-10 03:00','2025-03-10 03:30',0,2.5,NULL,NULL),
      (30010,30,'2025-03-11 03:00','2025-03-11 03:30','NaN','NaN','NaN',NULL);
    INSERT INTO charges(id,charging_process_id,date,battery_level,charger_power,charger_voltage,charger_actual_current,
      charge_energy_added,fast_charger_present,fast_charger_brand) VALUES
      (30000,30000,'2025-03-09 04:00:00.000001',0,100,400,250,1,true,'Test fast'),
      (30001,30000,'2025-03-09 04:00:00.000001',0,144,400,360,2,true,'Test fast'),
      (30002,30000,'2025-03-09 04:00:30',1,130,400,325,3,false,NULL),
      (30003,30000,'2025-03-09 04:01:05',2,120,400,300,4,true,'Test fast'),
      (30004,30000,'2025-03-09 04:02',NULL,NULL,-1,NULL,5,NULL,NULL),
      (30005,30000,'2025-03-09 04:14',100,80,400,200,10,true,'Test fast'),
      (30006,30000,'2025-03-09 04:14:00.000001',98,9,100,90,90,false,'Outside'),
      (30007,30001,'2025-03-09 05:01',50,125,400,300,5,true,'token=omitted-example'),
      (30008,30002,'2025-03-09 06:01',50,120,400,300,6,true,'one'),
      (30009,30002,'2025-03-09 06:02',55,110,400,275,9,true,'two'),
      (30010,30003,'2025-03-09 07:02',62,11,400,16,3,false,NULL),
      (30011,30005,'2025-03-09 09:02',67,0,0,0,0,NULL,NULL);
    INSERT INTO drives(id,car_id,start_date,end_date) VALUES
      (30000,30,'2025-03-09 03:25','2025-03-09 04:00'),
      (30001,30,'2025-03-09 04:48','2025-03-09 04:55'),
      (30002,30,'2025-03-09 05:40','2025-03-09 05:55'),
      (30003,30,'2025-03-09 04:35','2025-03-09 04:42');
    INSERT INTO positions(id,car_id,drive_id,date,battery_heater,battery_heater_on) VALUES
      (30000,30,30000,'2025-03-09 03:29:59',true,true),
      (30001,30,30000,'2025-03-09 03:30',NULL,true),
      (30002,30,30000,'2025-03-09 03:52',NULL,NULL),
      (30003,30,30000,'2025-03-09 03:59:59',false,NULL),
      (30004,30,30000,'2025-03-09 04:00',true,true),
      (30005,30,30001,'2025-03-09 04:49',false,false),
      (30006,30,30002,'2025-03-09 05:50',NULL,NULL),
      (30007,30,30003,'2025-03-09 04:40',true,true)`)

  const report = await run(range)
  assert.deepEqual(await run({ ...range, timeZone: 'America/Halifax' }), report)
  assert.deepEqual(await run({ ...range, timeZone: 'America/Halifax', bucket: 'total' }), report)
  assert.deepEqual(await run({ ...one, timeZone: 'America/Halifax' }), await run(one))
  assert.deepEqual(report.totals, { sessions: 7, addedKwh: '28.00', drawnKwh: '30.50', cost: '8.00',
    costPerAddedKwh: '0.2717', costPerDrawnKwh: '0.2500', efficiencyPercent: 89.29, validatedEfficiencyPercent: 75 })
  const coverage: Row = report.coverage
  assert.equal(coverage.open, 1)
  assert.equal(coverage.invalid, 2)
  assert.equal(coverage.cost, 'partial')
  assert.equal(coverage.missingCost, 2)
  assert.equal(coverage.efficiencyPairs, 4)
  assert.equal(coverage.validatedPairs, 3)
  assert.equal(coverage.aboveInput, 1)
  assert.equal(coverage.mixedFlags, 1)
  assert.equal(coverage.unknownType, 3)
  assert.deepEqual(coverage.preconditioning, { detected: 1, not_detected: 1, unknown: 1, samples: 5, knownSamples: 3 })
  assert.equal(report.rows.length, 3)
  assert.doesNotMatch(JSON.stringify(report), /geofence|Test charger/)
  assert.deepEqual(report.rows.map(r => (r.dimension as Row).type).sort(), ['fast','non_fast','unknown'])
  const brands = await run({ ...range, groupBy: 'brand' })
  assert.doesNotMatch(JSON.stringify(brands), /omitted-example|Outside/)
  assert.match(JSON.stringify(brands), /\[redacted\]/)
  assert.match(JSON.stringify(brands), /\[mixed\]/)
  const fences = await run({ ...range, groupBy: 'geofence' }, owner)
  assert.equal(fences.rows.filter(r => (r.dimension as Row).geofenceId === 30000).length, 2)
  const home = await run({ ...range, homeGeofenceId: 30000 }, owner)
  assert.equal(home.rows.filter(r => (r.dimension as Row).home === true).length, 2)
  assert.ok(home.rows.some(r => (r.dimension as Row).home === null))
  const local = await run({ ...range, groupBy: 'total', bucket: 'day', timeZone: 'America/Halifax', limit: 1 })
  assert.equal(local.rows[0].bucket, '2025-03-10T03:00:00Z')
  assert.ok(local.nextCursor)
  const prior = await run({ ...range, groupBy: 'total', bucket: 'day', timeZone: 'America/Halifax', limit: 1, cursor: local.nextCursor })
  assert.equal(prior.rows[0].bucket, '2025-03-09T04:00:00Z')
  assert.equal(prior.nextCursor, null)
  assert.deepEqual(prior.coverage, local.coverage)
  const bad = await run({ ...range, start: range.end, end: '2025-03-12T00:00:00Z' })
  assert.equal((bad.coverage as Row).cost, 'invalid')
  assert.equal(bad.totals.costPerAddedKwh, null)
  assert.equal(bad.totals.efficiencyPercent, null)
  const empty = await run({ ...range, start: '2024-01-01T00:00:00Z', end: '2024-01-02T00:00:00Z' })
  assert.equal((empty.coverage as Row).cost, 'none')
  assert.equal(empty.rows.length, 0)
  await assert.rejects(run({ ...one, carId: 1 }), QueryError)
  await assert.rejects(run({ ...one, sessionId: 30006 }), QueryError)
  await assert.rejects(run({ ...one, ...range, start: '2025-03-09T04:00:00.000001Z' }), QueryError)
  const first = await run({ ...one, limit: 2 })
  assert.ok('session' in first)
  assert.equal((first.session as Row).preconditioning, 'detected')
  assert.equal((first.session as Row).brand, 'Test fast')
  assert.equal(first.totals.addedKwh, '10.00')
  assert.equal((first.coverage as Row).chargeSamples, 6)
  for (const key of ['knownFastSamples','powerSamples','voltageSamples','currentSamples','socSamples']) {
    assert.equal((first.coverage as Row)[key], 5)
  }
  const masked = await run({ ...one, sessionId: 30001 })
  assert.equal((masked.coverage as Row).cost, 'missing')
  assert.match(JSON.stringify(masked), /\[redacted\]/)
  assert.doesNotMatch(JSON.stringify(masked), /omitted-example/)
  assert.equal(first.rows.length, 2)
  assert.deepEqual(first.rows[0], { date: '2025-03-09T04:00:00.000001Z', batteryLevel: 0, chargerPowerKw: 100,
    chargerVoltageV: 400, chargerActualCurrentA: 250 })
  assert.ok(first.nextCursor)
  assert.doesNotMatch(JSON.stringify(first), /geofence/)
  await assert.rejects(run({ ...one, limit: 2, cursor: first.nextCursor }, owner), QueryError)
  await assert.rejects(run({ ...one, limit: 2, cursor: first.nextCursor, curveBy: 'soc' }), QueryError)
  const second = await run({ ...one, limit: 2, cursor: first.nextCursor })
  assert.equal(second.rows[0].chargerVoltageV, null)
  assert.equal(second.rows[1].batteryLevel, 100)
  assert.equal(second.nextCursor, null)
  const soc = await run({ ...one, curveBy: 'soc', socStep: 10, lookbackMinutes: 15 }, owner)
  assert.ok('session' in soc)
  assert.equal((soc.session as Row).geofenceId, 30000)
  assert.equal((soc.session as Row).geofence, 'Test charger')
  assert.equal((soc.session as Row).preconditioning, 'not_detected')
  assert.deepEqual(soc.rows.map(p => p.batteryLevel), [0, 100])
  const noSample = await run({ ...one, sessionId: 30004 })
  assert.equal(noSample.rows.length, 0)
  assert.equal(noSample.totals.efficiencyPercent, null)
}
