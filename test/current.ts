import assert from 'node:assert/strict'
import { createKey } from '../src/auth.ts'
import { currentDrive } from '../src/current.ts'
import { route, status } from '../src/data.ts'
import type { Database, Row } from '../src/db.ts'
import { QueryError } from '../src/query.ts'

export async function testCurrent(db: Database, admin: (sql:string)=>string) {
  const client = { id:'current', ...createKey('current',['history'],1).record }
  const location = { ...client, scopes:[...client.scopes,'location' as const] }
  const asOf = '2025-01-01T00:02:05Z'
  const read = (at = asOf, budget = false) => db.snapshot(async reader => {
    const recorded = { ...await status(reader,client,45), asOf:at }
    return currentDrive(q => {
      assert.doesNotMatch(q.text, /latitude|longitude|address|geofence|vin\b|private\.|settings_id/i)
      if (budget && q.text.includes('motion_dt')) throw Object.assign(new Error('redacted'),{code:'57014'})
      return reader(q)
    }, client,45,recorded)
  })
  admin(`INSERT INTO cars(id,efficiency) VALUES (45,0.2),(46,0.1);
    INSERT INTO drives(id,car_id,start_date) VALUES
      (45000,45,'2025-01-01 00:00:01'),(46000,46,'2025-01-01 00:00:01');`)
  assert.equal((await read())?.reason, 'no_position')
  const stored = await db.snapshot(r => status(r,client,45))
  await assert.rejects(currentDrive(async () => assert.fail(), {...client,scopes:['live']},45,stored), QueryError)
  admin(`INSERT INTO positions(id,car_id,drive_id,date,odometer,speed,power,battery_level,rated_battery_range_km)
    SELECT 450000+i,45,45000,timestamp '2025-01-01'+i*interval '1 second',9000+i/100.0,
       CASE WHEN i=120 THEN 0 ELSE 36 END, CASE WHEN i>=110 THEN -18 ELSE 36 END,
       CASE WHEN i=0 THEN 75 WHEN i=118 THEN 73 END,
       CASE WHEN i=0 THEN 300 WHEN i=118 THEN 298.5 END FROM generate_series(0,120) i;
    INSERT INTO positions(id,car_id,drive_id,date,speed,power,odometer,latitude,longitude)
      VALUES(460000,46,45000,'2025-01-01 00:02:01',128,480,80000,1,2);`)
  const active = await read()
  assert.ok(active && 'distanceKm' in active)
  assert.equal(active.status,'active')
  assert.equal(active.start,'2025-01-01T00:00:00Z')
  assert.equal(active.lastSampleAt,'2025-01-01T00:02:00Z')
  assert.equal(active.elapsedSeconds,120)
  assert.equal(active.ageSeconds,5)
  assert.equal(active.speedKmh,0)
  assert.equal(active.distanceKm,1.2)
  assert.equal(active.averageSpeedKmh,36)
  assert.equal(active.battery?.dropPercentagePoints,2)
  assert.equal(active.battery?.lastAt,'2025-01-01T00:01:58Z')
  assert.equal(active.estimatedNetKwh,0.3)
  assert.equal(active.whPerKm,254.2)
  assert.equal(active.coverage?.energySource,'rated_range')
  assert.equal(active.coverage?.samples,121)
  assert.equal(active.regen?.energyKwh,0.05)
  assert.equal(active.regen?.dischargeKwh,1.1)
  assert.equal(active.braking?.hardEvents,1)
  assert.equal(active.acceleration?.hardEvents,0)
  assert.doesNotMatch(JSON.stringify(active),/latitude|longitude|address|geofence|480|80000/)
  const gps = await db.snapshot(r => route(r,location,{driveId:45000,limit:200}))
  assert.equal(gps.rows.length,121)
  assert.ok(gps.rows.every(row=>row.car_id===45))
  assert.equal((await read('2025-01-01T00:02:59.999Z'))?.status,'active')
  const stale = await read('2025-01-01T00:03:00Z')
  assert.equal(stale?.status,'stale')
  assert.ok(stale && !('regen' in stale))
  assert.equal((await read('2025-01-01T00:01:59Z'))?.reason,'invalid_sample_time')
  const limited = await read(asOf,true)
  assert.ok(limited && 'distanceKm' in limited)
  assert.equal(limited.distanceKm,1.2)
  assert.equal(limited.coverage?.regen.reason,'query_budget')
  assert.equal(limited.acceleration,null)
  admin(`UPDATE positions SET odometer=9000+(id-450000)/60.0 WHERE car_id=45;
    UPDATE positions SET rated_battery_range_km=NULL WHERE id=450118;
    UPDATE positions SET rated_battery_range_km=298.5 WHERE id=450108`)
  assert.equal((await progress()).coverage.energySource,'rated_range')
  admin('UPDATE positions SET odometer=9001.799999 WHERE id=450108')
  assert.equal((await progress()).coverage.energySource,'observed_power')
  admin(`UPDATE positions SET rated_battery_range_km=NULL, odometer=9000+(id-450000)/100.0 WHERE car_id=45`)
  async function progress(at = asOf) {
    const result = await read(at)
    assert.ok(result && 'distanceKm' in result)
    return result
  }
  const power = await progress()
  assert.equal(power?.coverage?.energySource,'observed_power')
  assert.equal(power?.estimatedNetKwh,1.05)
  assert.equal(power?.whPerKm,875)
  admin('UPDATE positions SET power=NULL WHERE id=450010')
  const partial = await progress()
  assert.equal(partial?.coverage?.energySource,'observed_power')
  assert.equal(partial?.whPerKm,null)
  assert.ok(partial?.regen)
  admin('UPDATE positions SET speed=9999 WHERE id IN (450015,450120)')
  const badSpeed = await progress()
  assert.equal(badSpeed.speedKmh,null)
  assert.equal(badSpeed.acceleration?.hardEvents,0)
  assert.equal(badSpeed.braking?.hardEvents,0)
  admin('UPDATE positions SET odometer=150000 WHERE id=450120')
  const jump = await progress()
  assert.equal(jump.distanceKm,null)
  assert.equal(jump.coverage.distance,'inconsistent')
  assert.equal(jump.whPerKm,null)
  assert.equal(jump.acceleration,null)
  admin('UPDATE positions SET odometer=9001.2 WHERE id=450120')
  admin('UPDATE positions SET odometer=0 WHERE id=450050')
  const reset = await progress()
  assert.equal(reset?.distanceKm,null)
  assert.equal(reset?.coverage?.distance,'inconsistent')
  assert.equal(reset?.coverage?.regen.reason,'unverified_distance')
  admin(`UPDATE positions SET odometer=9000+(id-450000)/1000.0 WHERE car_id=45;
         INSERT INTO states(id,car_id,state,start_date) VALUES (45000,45,'offline','2025-01-01 00:02:03');`)
  assert.equal((await read())?.reason,'conflicting_state')
  admin('DELETE FROM states WHERE id=45000')
  assert.equal((await progress()).coverage.regen.reason,'short_distance')
  admin(`INSERT INTO drives(id,car_id,start_date) VALUES(45001,45,'2025-01-01 00:02:00')`)
  assert.equal((await read())?.reason,'multiple_open_drives')
  admin(`DELETE FROM drives WHERE id=45001;
    INSERT INTO charging_processes(id,car_id,start_date) VALUES(45000,45,'2025-01-01 00:02:02')`)
  assert.equal((await read())?.reason,'open_charge')
  admin(`DELETE FROM charging_processes WHERE id=45000;
    INSERT INTO positions(id,car_id,date) VALUES(450900,45,'2025-01-01 00:02:03')`)
  assert.equal((await read())?.reason,'unmatched_latest_position')
  admin(`DELETE FROM positions WHERE id=450900;
    DELETE FROM positions WHERE car_id=45 AND id>450059`)
  const early = await progress('2025-01-01T00:01:00Z')
  assert.equal(early?.coverage?.acceleration.reason,'short_duration')
  assert.equal(early?.battery?.dropPercentagePoints,null)
  admin("UPDATE drives SET end_date='2025-01-01 00:00:59' WHERE id=45000")
  assert.equal(await read(),null)
  admin(`INSERT INTO drives(id,car_id,start_date) VALUES(45002,45,'2025-01-02');
    INSERT INTO positions(id,car_id,drive_id,date,speed,power,odometer)
      SELECT 700000+i,45,45002,timestamp '2025-01-02'+i*interval '0.30 seconds',60,20,10000+i/200.0
      FROM generate_series(0,100000) i`)
  const oversized = await read('2025-01-02T08:20:03Z')
  assert.ok(oversized && oversized.status==='active' && 'coverage' in oversized)
  assert.equal((oversized.coverage as Row).reason,'sample_limit')
  assert.equal(oversized.regen,null)
  admin('DELETE FROM positions WHERE id BETWEEN 700000 AND 800000')
}
