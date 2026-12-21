import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import type { Database, Row } from '../src/db.ts'
import { energyBreakdown, energySchema } from '../src/energy.ts'
import { QueryError } from '../src/query.ts'

export async function testEnergy(db: Database, admin: (sql: string) => string) {
  const client: Principal = { id: 'energy', scopes: ['history'], digest: 'a'.repeat(64), expiresAt: 2e12 }
  const range = { start: '2025-03-08T04:00:00Z', end: '2025-03-11T03:00:00Z' }
  const report = (patch: object) => db.snapshot(read =>
    energyBreakdown(read, client, energySchema.parse({ carId: 32, ...patch })))
  const drive = (driveId: number) => report({ driveId })
  for (const fields of [{ massKg: 499 }, { massKg: 10001 }, { massKg: '2000' }, { regenRecovery: -0.01 },
    { auxIdleKw: -0.01 }, { auxIdleKw: 5.01 }, { auxIdleKw: '0.3' }, { auxIdleKw: NaN },
    { regenRecovery: 1.1 }, { regenRecovery: NaN }, { sql: 'unexpected' }, { timeZone: 'Europe/Nonexistent' }]) {
    assert.ok(!energySchema.safeParse({ ...range, carId: 32, ...fields }).success)
  }
  await assert.rejects(energyBreakdown(db.read, { ...client, scopes: ['summary'] }, { ...range, carId: 32 }), QueryError)
  await assert.rejects(report({ ...range, driveId: 32001 }), QueryError)
  await assert.rejects(report({ ...range, end: range.start }), QueryError)

  // The first drive has overlapping HVAC, defrost and heating, with two matched 10 s stationary windows.
  admin(`INSERT INTO public.cars(id,efficiency) VALUES(32,0.2);
INSERT INTO public.drives(id,car_id,start_date,end_date,distance,ascent,descent,start_rated_range_km,end_rated_range_km)
 VALUES(32001,32,'2025-03-09 03:00','2025-03-09 03:00:40',1,50,20,400,398);
INSERT INTO public.positions(id,car_id,drive_id,date,speed,power,is_climate_on,is_front_defroster_on,is_rear_defroster_on,battery_heater,battery_heater_on,inside_temp,outside_temp)
 SELECT 32000+i,32,32001,TIMESTAMP '2025-03-09 03:00:00'+i*INTERVAL '5 seconds',
 CASE WHEN i<=4 THEN 0 ELSE 40 END,
 CASE WHEN i<2 THEN 1 WHEN i<4 THEN 4 WHEN i<6 THEN 10 ELSE -6 END,
 CASE WHEN i=0 THEN false WHEN i=2 THEN true WHEN i=6 THEN false END,
 CASE WHEN i=0 THEN false WHEN i=4 THEN true WHEN i=6 THEN false END,
 CASE WHEN i=0 THEN false END,
 CASE WHEN i=0 THEN false END,
 CASE WHEN i=4 THEN true WHEN i=5 THEN false END,
 CASE WHEN i=0 THEN 22 END,
 CASE WHEN i=0 THEN 10 END
 FROM generate_series(0,8) i;
    INSERT INTO public.drives(id,car_id,start_date,end_date,distance,ascent,descent,start_rated_range_km,end_rated_range_km)
    VALUES (32002,32,'2025-03-09 04:00','2025-03-09 04:00:30',1,0,20,390,391),
      (32003,32,'2025-03-10 03:00','2025-03-10 03:01',2,NULL,0,380,378),
      (32004,32,'2025-03-11 03:00','2025-03-11 03:01:20',1,1,1,375,375),
      (32005,32,'2025-03-11 04:00','2025-03-11 04:00:05',1,20,0,370,370);
    INSERT INTO public.positions(id,car_id,drive_id,date,power) VALUES
      (32020,32,32002,'2025-03-09 04:00:00',10),
      (32021,32,32002,'2025-03-09 04:00:05',-8),
      (32022,32,32002,'2025-03-09 04:00:20',3),
      (32023,32,32002,'2025-03-09 04:00:25',NULL),
      (32024,32,32002,'2025-03-09 04:00:30',10),
      (32025,32444,32002,'2025-03-09 04:00:02',990),
      (32026,32,32002,'2025-03-09 03:59:59',995);
    INSERT INTO public.positions(id,car_id,drive_id,date,power,is_climate_on,battery_heater,inside_temp,outside_temp)
      SELECT 32040+i,32,32004,TIMESTAMP '2025-03-11 03:00:00'+i*INTERVAL '5 seconds',0,
        CASE WHEN i=0 THEN false END, CASE WHEN i=0 THEN true END, 'NaN',1 FROM generate_series(0,16) i;
    INSERT INTO public.positions(id,car_id,drive_id,date,power,is_climate_on,is_front_defroster_on,is_rear_defroster_on,battery_heater)
      VALUES (32060,32,32005,'2025-03-11 04:00:00',999,true,true,true,true),
        (32061,32,32005,'2025-03-11 04:00:00',0,false,false,false,false),
        (32062,32,32005,'2025-03-11 04:00:05',0,NULL,NULL,NULL,NULL);`)

  await assert.rejects(report({ carId: 32444, driveId: 32001 }), QueryError)
  const one = await drive(32001)
  const close = (actual: unknown, expected: number) => assert.ok(typeof actual === 'number' && Math.abs(actual-expected) < 1e-9)
  assert.equal(one.assumptions.defaultMass, true)
  assert.equal(one.assumptions.defaultRecovery, true)
  assert.equal(one.totals.netKwh, 0.4)
  const elevation = 2000 * 9.80665 * (50 - 0.65 * 20) / 3600000
  close(one.totals.elevationKwh, elevation)
  close(one.totals.dischargeKwh, 150/3600)
  close(one.totals.regenKwh, 60/3600)
  close(one.totals.integratedNetKwh, 90/3600)
  close(one.totals.climateAndHeatingKwh, 3 * 20/3600)
  const climate = one.totals.climateCoverage as Row
  assert.equal(one.totals.calibrationSource, 'bucket')
  assert.deepEqual(climate.calibrationSeconds, { bucket: 20, car_history: 0, default_aux: 0 })
  assert.deepEqual(climate.hvac, { observedSeconds: 40, activeSeconds: 20, activeFraction: 0.5 })
  assert.deepEqual(climate.defrost, { observedSeconds: 40, activeSeconds: 10, activeFraction: 0.25 })
  assert.deepEqual(climate.heater, { observedSeconds: 40, activeSeconds: 5, activeFraction: 0.125 })
  assert.deepEqual(climate.combined, climate.hvac)
  assert.equal(climate.meanAbsoluteDeltaC, 12)
  close((one.totals.attribution as Row).propulsionResidualKwh, 0.4 - elevation - 60/3600)
  const custom = await report({ driveId: 32001, massKg: 1000, regenRecovery: 0 })
  close(custom.totals.elevationKwh, 1000 * 9.80665 * 50 / 3600000)
  assert.equal(custom.assumptions.defaultRecovery, false)
  const gaps = await drive(32002)
  assert.equal(gaps.totals.netKwh, null)
  assert.equal(gaps.coverage.rangeGainDrives, 1)
  assert.equal(gaps.coverage.segmentSeconds, 15)
  assert.equal(gaps.coverage.powerSeconds, 10)
  close(gaps.totals.integratedNetKwh, 65/3600)
  assert.equal(gaps.totals.regenKwh, 0)
  assert.equal(gaps.totals.climateAndHeatingKwh, null)
  assert.deepEqual((gaps.totals.climateCoverage as Row).hvac, { observedSeconds: 0, activeSeconds: null, activeFraction: null })
  assert.equal((gaps.totals.attribution as Row).propulsionResidualKwh, null)
  assert.equal((await drive(32003)).totals.dischargeKwh, null)
  const stale = await drive(32004)
  const sparse = stale.totals.climateCoverage as Row
  assert.deepEqual(sparse.heater, { observedSeconds: 60, activeSeconds: 60, activeFraction: 1 })
  assert.equal(sparse.meanAbsoluteDeltaC, null)
  assert.equal(sparse.uncalibratedActiveSeconds, 60)
  assert.equal(stale.totals.climateAndHeatingKwh, null)
  assert.equal(stale.totals.calibrationSource, null)
  const zeros = await drive(32005)
  assert.equal(zeros.totals.climateAndHeatingKwh, 0)
  assert.equal(zeros.totals.calibrationSource, null)
  assert.equal(zeros.totals.integratedNetKwh, 0)
  assert.equal((zeros.totals.attribution as Row).negativeResidualDrives, 1)
  const grouped = { ...range, bucket: 'day', timeZone: 'America/Halifax', limit: 1 }
  const first = await report(grouped)
  assert.equal(first.totals.drives, 3)
  assert.equal(first.totals.netKwh, 0.8)
  assert.equal(first.coverage.matchedDrives, 1)
  assert.equal(first.coverage.insufficientStateDrives, 2)
  assert.equal((first.totals.attribution as Row).netKwh, 0.4)
  assert.equal(first.rows[0].bucket, '2025-03-10T03:00:00Z')
  assert.ok(first.nextCursor)
  await assert.rejects(report({ ...grouped, massKg: 1500, cursor: first.nextCursor }), QueryError)
  await assert.rejects(report({ ...grouped, auxIdleKw: 0.1, cursor: first.nextCursor }), QueryError)
  const second = await report({ ...grouped, cursor: first.nextCursor })
  assert.equal(second.rows[0].bucket, '2025-03-09T04:00:00Z')
  assert.deepEqual(second.totals, first.totals)
  const empty = await report({ start: '2025-03-01T00:00:00Z', end: '2025-03-02T00:00:00Z' })
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.totals.netKwh, null)
  assert.equal(empty.coverage.powerSeconds, 0)

  admin("UPDATE positions SET outside_temp=-10 WHERE id=32000; UPDATE positions SET inside_temp=22,outside_temp=10 WHERE id=32002")
  const fallback = await drive(32001)
  assert.equal(fallback.assumptions.defaultAuxIdle, true)
  assert.equal(fallback.assumptions.auxIdleKw, 0.3)
  assert.equal(fallback.totals.calibrationSource, 'default_aux')
  close(fallback.totals.climateAndHeatingKwh, (4 - 0.3)*20/3600)
  assert.equal(fallback.coverage.uncalibratedDrives, 0)
  assert.equal((fallback.totals.climateCoverage as Row).uncalibratedActiveSeconds, 0)
  const override = await report({ driveId: 32001, auxIdleKw: 0 })
  assert.equal(override.assumptions.defaultAuxIdle, false)
  assert.equal(override.totals.calibrationSource, 'default_aux')
  close(override.totals.climateAndHeatingKwh, 4*20/3600)

  // A winter drive, three useful historical loads, and short, too-old, wrong-car and future decoys.
  admin(`UPDATE positions SET outside_temp=10 WHERE id=32000;
    INSERT INTO drives(id,car_id,start_date,end_date,distance,ascent,descent,start_rated_range_km,end_rated_range_km)
      SELECT id,car,t,t+seconds*interval '1 second',1,0,0,400,398 FROM (VALUES
        (32006,32,timestamp '2025-03-10 12:00',20), (32007,32,'2025-03-03',10),
        (32008,32,'2025-03-04',10), (32009,32,'2025-03-05',10), (32010,32,'2025-03-06',5),
        (32011,32,'2024-03-01',10), (32012,1,'2025-03-06',10), (32013,32,'2025-03-20',10)
      ) f(id,car,t,seconds);
    INSERT INTO positions(id,car_id,drive_id,date,speed,power,is_climate_on,is_front_defroster_on,is_rear_defroster_on,battery_heater,inside_temp,outside_temp)
      SELECT id*10+i,car_id,id,start_date+i*interval '5 seconds',0,
        CASE id WHEN 32006 THEN 4 WHEN 32007 THEN 1 WHEN 32008 THEN 2 ELSE 9 END,
        id=32006,false,false,false,22,10
      FROM drives CROSS JOIN generate_series(0,4) i WHERE id BETWEEN 32006 AND 32013
        AND start_date+i*interval '5 seconds' <= end_date`)
  const mixed = await report({ ...grouped, limit: 10, auxIdleKw: 5 })
  assert.equal(mixed.totals.calibrationSource, 'car_history')
  const combined = mixed.totals.climateCoverage as Row
  assert.deepEqual(combined.calibrationSeconds, { bucket: 20, car_history: 20, default_aux: 0 })
  assert.equal(combined.historyDrives, 3)
  assert.equal(combined.historyIdleKw, 2)
  assert.equal(mixed.rows[0].calibrationSource, 'car_history')
  assert.equal(mixed.rows.at(-1)?.calibrationSource, 'bucket')
  close(mixed.rows[0].climateAndHeatingKwh, (4-2)*20/3600)
  const winter = await drive(32006)
  const evidence = winter.totals.climateCoverage as Row
  assert.equal(evidence.stationaryOffSeconds, 0)
  assert.equal(evidence.historyDrives, 4)
  assert.equal(evidence.historyIdleKw, 1.5)
  close(winter.totals.climateAndHeatingKwh, (4-1.5)*20/3600)
  close((winter.totals.attribution as Row).propulsionResidualKwh, 0.4-(4-1.5)*20/3600)
  assert.equal(winter.coverage.matchedDrives, 1)

  admin('UPDATE positions SET power=5 WHERE id IN (32000,32001)')
  const noIncrease = await drive(32001)
  assert.equal(noIncrease.totals.climateAndHeatingKwh, null)
  assert.equal(noIncrease.coverage.uncalibratedDrives, 1)
  assert.equal((noIncrease.totals.climateCoverage as Row).historyDrives, 0)
  admin(`INSERT INTO drives(id, car_id, start_date, end_date)
    SELECT id,32,t,t+interval '15 seconds' FROM
      (SELECT 32200+i AS id,timestamp '2025-03-07'+i*interval '1 minute' AS t FROM generate_series(1,32) i) d`)
  const allOn = (await report(grouped)).rows[0]
  assert.equal(allOn.calibrationSource, 'default_aux')
  assert.equal((allOn.climateCoverage as Row).stationaryOffSeconds, 0)
  assert.equal(((allOn.climateCoverage as Row).hvac as Row).activeFraction, 1)
  close(allOn.climateAndHeatingKwh, (4-0.3)*20/3600)
  close((allOn.attribution as Row).propulsionResidualKwh, 0.4-(4-0.3)*20/3600)
  admin(`INSERT INTO positions(id,car_id,drive_id,date,speed,power,is_climate_on,is_front_defroster_on,is_rear_defroster_on,battery_heater)
    SELECT 322010+i,32,32201,timestamp '2025-03-07 00:01'+i*interval '5 seconds',0,1,false,false,false,false
    FROM generate_series(0,2) i`)
  const oldest = (await report(grouped)).rows[0]
  assert.equal(oldest.calibrationSource,'car_history')
  assert.equal((oldest.climateCoverage as Row).historyDrives,1)
  admin(`INSERT INTO drives(id,car_id,start_date,end_date) VALUES (32233,32,'2025-03-07 01:00','2025-03-07 01:05')`)
  assert.equal((await report(grouped)).rows[0].calibrationSource,'default_aux')
  const timeZone = 'America/Halifax'
  const total = await report(range)
  assert.deepEqual(await report({ ...range, timeZone }), total)
  assert.deepEqual(await report({ ...range, timeZone, bucket: 'total' }), total)
  assert.deepEqual(await report({ driveId: 32006, timeZone }), await drive(32006))

  // Exactly 10 s per state and 80% coverage at 3 Hz, then equal power at different sampling rates.
  admin(`INSERT INTO drives(id,car_id,start_date,end_date,distance,ascent,descent,start_rated_range_km,end_rated_range_km)
      VALUES(32300,32,'2025-08-01','2025-08-01 00:00:25',1,0,0,300,298);
    INSERT INTO positions(id,car_id,drive_id,date,speed,power,is_climate_on,is_front_defroster_on,is_rear_defroster_on,battery_heater,inside_temp,outside_temp)
      SELECT 323000+i,32,32300,timestamp '2025-08-01'+i*interval '1 second'/3,0,
        CASE WHEN i < 30 THEN 3 ELSE 4 END,i>=30,false,false,false,22,7 FROM generate_series(0,60) i`)
  const precise = await drive(32300)
  assert.equal(precise.totals.calibrationSource,'bucket')
  assert.equal(precise.coverage.insufficientStateDrives,0)
  assert.equal((precise.totals.climateCoverage as Row).stationaryOnSeconds,10)
  assert.equal((precise.totals.climateCoverage as Row).stationaryOffSeconds,10)
  close(precise.totals.climateAndHeatingKwh,12.5/3600)
  admin(`UPDATE drives SET end_date=end_date+interval '1 microsecond' WHERE id=32300`)
  assert.equal((await drive(32300)).coverage.insufficientStateDrives,1)
  admin(`UPDATE drives SET end_date='2025-08-01 00:00:20' WHERE id=32300;
    UPDATE positions SET power=3 WHERE drive_id=32300;
    DELETE FROM positions WHERE drive_id=32300 AND id<323030 AND id%3<>0`)
  assert.equal((await drive(32300)).totals.climateAndHeatingKwh,null)
}
