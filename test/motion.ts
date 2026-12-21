import assert from 'node:assert/strict'
import type { Database } from '../src/db.ts'
import { currentMotion } from '../src/motion.ts'

export async function testMotion(db: Database, admin: (sql: string) => string) {
  const day = '2026-01-01'
  admin(`INSERT INTO cars(id) VALUES(60),(61);
    INSERT INTO drives(id,car_id,start_date) VALUES(60001,60,'${day} 00:00:01'), (60002,60,'${day}');
    INSERT INTO positions(id,car_id,drive_id,date,speed,power) VALUES
      (601001,61,60001,'${day} 00:00:10',360,1000),
      (601002,60,60002,'${day} 00:00:20',360,1000),
      (601003,60,60001,'${day} 00:01:41',360,1000)`)
  const read = (seconds = 60) => db.snapshot(reader =>
    currentMotion(reader, 60, 60001, day+'T00:00:00Z', new Date(Date.parse(day)+1000*seconds).toISOString()))
  const trace = (speed: string, power = '6', last = 60, time = 'n', filter = 'true') => {
    admin(`DELETE FROM positions WHERE id BETWEEN 600000 AND 601000;
      INSERT INTO positions(id,car_id,drive_id,date,speed,power)
      SELECT 600000+n,60,60001,timestamp '${day}' + (${time})*interval '1 second',${speed},${power}
      FROM generate_series(0,${last}) n WHERE ${filter}`)
  }
  // Three samples per second, ten distinct three-second runs in each direction.
  trace('18+6*(9-abs(n%18-9))','CASE WHEN n%18<9 THEN 18 ELSE -9 END',180,'n/3.0')
  const streamed = await read()
  assert.deepEqual(streamed.regen, { energyKwh:0.075, dischargeKwh:0.15, shareOfDischargePercent:50 })
  assert.deepEqual(streamed.acceleration, { meanMps2:5, p95Mps2:5, peakMps2:5, hardEvents:10 })
  assert.deepEqual(streamed.braking, streamed.acceleration)
  assert.equal(streamed.coverage.acceleration.movingIntervals,60)
  assert.equal(streamed.coverage.regen.movingIntervals,180)
  assert.equal(streamed.coverage.regen.complete,true)
  assert.equal(streamed.coverage.acceleration.complete,true)
  trace('CASE WHEN n<62 THEN 0 ELSE 6 END','0',180,'n/3.0')
  const crossing = await read()
  assert.equal(crossing.coverage.observedMovingSeconds,39.666667)
  assert.equal(crossing.coverage.acceleration.movingSeconds,crossing.coverage.observedMovingSeconds)
  assert.equal(crossing.coverage.acceleration.movingPercent,100)
  assert.deepEqual(crossing.regen, {energyKwh:0,dischargeKwh:0,shareOfDischargePercent:null})
  assert.equal(crossing.coverage.regen.shareReason,'low_discharge')

  trace('36')
  const steady = await read()
  assert.deepEqual(steady.regen, {energyKwh:0,dischargeKwh:0.1,shareOfDischargePercent:0})
  assert.deepEqual(steady.acceleration, {meanMps2:null,p95Mps2:null,peakMps2:null,hardEvents:0})
  assert.deepEqual(steady.braking,steady.acceleration)
  trace('20+least(n,20)-greatest(0,least(n-20,19))','NULL')
  const signs = await read()
  assert.equal(signs.acceleration?.p95Mps2,0.28)
  assert.equal(signs.braking?.p95Mps2,null)
  assert.equal(signs.braking?.meanMps2,0.28)
  assert.equal(signs.regen,null)
  trace('15+12*least(n,5)-14*greatest(0,least(n-5,4))')
  const launch = await read()
  assert.equal(launch.acceleration?.peakMps2,3.33)
  assert.equal(launch.braking?.peakMps2,null)
  assert.equal(launch.braking?.hardEvents,1)

  trace('4')
  const idle = await read()
  assert.equal(idle.acceleration,null)
  assert.equal(idle.regen,null)
  assert.equal(idle.coverage.acceleration.reason,'no_movement')
  trace('NULL')
  assert.equal((await read()).coverage.regen.reason,'no_speed_pairs')
  trace('5','6',30,'2*n')
  assert.equal((await read()).coverage.acceleration.reason,null)
  trace('CASE WHEN n<29 THEN 5 ELSE 0 END','6',30,'2*n')
  const few = await read()
  assert.equal(few.coverage.acceleration.movingSeconds,58)
  assert.equal(few.coverage.acceleration.reason,'moving_intervals')
  trace('5','6',120,'n/2.0')
  assert.equal((await read()).coverage.acceleration.movingIntervals,120)
  trace('35','6',12,'5*n')
  const sparse = await read()
  assert.equal(sparse.coverage.longGaps,12)
  assert.equal(sparse.regen,null)
  assert.equal(sparse.braking,null)
  trace('CASE WHEN n<30 THEN 10 ELSE 0 END')
  assert.equal((await read()).coverage.acceleration.reason,null)
  trace('CASE WHEN n<30 THEN 10 ELSE 0 END','6',60,'CASE WHEN n=30 THEN 29.999999 ELSE n END')
  assert.equal((await read()).coverage.acceleration.reason,'moving_seconds')
  trace('CASE WHEN n<29 THEN 10 ELSE 0 END')
  assert.equal((await read()).coverage.regen.reason,'moving_intervals')

  // Unrounded thresholds reject a trace one microsecond short of 90% elapsed coverage.
  trace('36','CASE WHEN n>=6 THEN 6 END')
  const boundary = await read()
  assert.ok(boundary.regen)
  assert.equal(boundary.coverage.regen.complete,false)
  assert.equal(boundary.coverage.regen.elapsedPercent,90)
  assert.equal(boundary.regen.shareOfDischargePercent,null)
  trace('36','CASE WHEN n>=6 THEN 6 END',60,'CASE WHEN n=6 THEN 6.000001 ELSE n END')
  const marginal = await read()
  assert.equal(marginal.coverage.regen.elapsedPercent,89.99)
  assert.equal(marginal.coverage.regen.reason,'elapsed_coverage')
  trace('CASE WHEN n<40 THEN 20 ELSE 0 END','CASE WHEN n>=5 THEN 6 END',100)
  const hidden = await read(100)
  assert.equal(hidden.coverage.regen.movingPercent,87.5)
  assert.equal(hidden.coverage.regen.elapsedPercent,95)
  assert.equal(hidden.coverage.regen.reason,'moving_coverage')
  assert.ok(hidden.acceleration)
  trace('CASE WHEN n<40 THEN 20 ELSE 0 END','6',100,'n','n NOT BETWEEN 10 AND 14')
  assert.equal((await read(100)).coverage.acceleration.reason,'moving_coverage')
  trace('18+12*greatest(0,least(n-10,5))','6',60,'CASE WHEN n=14 THEN 14.000001 ELSE n END','n<>13')
  const gap = await read()
  assert.equal(gap.coverage.longGaps,1)
  assert.equal(gap.acceleration?.hardEvents,2)
  admin(`INSERT INTO positions(id,car_id,drive_id,date,speed,power)
    VALUES (600500,60,60001,'${day} 00:00:11',30,6)`)
  const duplicate = await read()
  assert.equal(duplicate.coverage.duplicateTimes,1)
  assert.equal(duplicate.acceleration?.hardEvents,3)
}
