import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import { behaviorSchema, drivingBehavior } from '../src/behavior.ts'
import type { Database, Row } from '../src/db.ts'
import { QueryError } from '../src/query.ts'

export async function testBehavior(db: Database, admin: (sql: string) => string) {
  const client: Principal = { id: 'behavior', scopes: ['history'], digest: '5'.repeat(64), expiresAt: 2e12 }
  const window = { carId: 33, start: '2025-01-01T00:00:00Z', end: '2025-01-02T00:00:00Z' }
  const drive = {carId: 33, driveId: 33001}
  const run = (input: object) => db.snapshot(read => drivingBehavior(read, client, behaviorSchema.parse(input)))
  for (const invalid of [{ ...window, sampleMode: 'random' }, { ...window, start: '2025-01-01T00:00:00+00:00' },
    { ...drive, power: 'select' }, { ...window, maxDrives: 0 }, { ...window, topDrivesBy: 'id desc' },
    { ...window, timeZone: '+03:00' }, { ...window, carId: 99999 }]) assert.equal(behaviorSchema.safeParse(invalid).success, false)
  for (const invalid of [{ carId: 33 }, { ...drive, ...window }, { ...drive, sampleMode: 'deterministic' },
    { ...drive, topDrivesBy: 'hard_events' }, { ...drive, bucket: 'day' }, { ...window, end: window.start },
    { ...window, topDrivesBy: 'hard_events', bucket:'day' }]) await assert.rejects(run(invalid), QueryError)
  await assert.rejects(drivingBehavior(db.read, { ...client, scopes: ['live'] }, drive), QueryError)

  admin(`INSERT INTO cars(id,efficiency) VALUES(33,0.2);
    INSERT INTO drives(id,car_id,start_date,end_date,distance,speed_max,power_max,power_min) VALUES
      (33001,33,'2025-01-01','2025-01-01 00:00:20',0.4,130,100,-48),
      (33002,33,'2025-01-01 12:00','2025-01-01 12:01',1,null,null,null),
      (33003,33,'2025-01-01 14:00','2025-01-01 14:01',null,null,null,null),
      (33004,33,'2025-01-01 15:00',null,10,null,null,null),
      (33005,33,'2025-01-01 12:00:05','2025-01-01 12:00:15',5,400,900,-800),
      (33006,33,'2025-01-01 16:00','2025-01-01 15:00',1,null,null,null),
      (33007,33,'2025-01-02','2025-01-02 00:01',3,333,null,null);
    INSERT INTO positions(id,drive_id,car_id,date,speed,power)
      SELECT 33000+n,33001,33, timestamp '2025-01-01'+t*interval '1 second',s,p FROM (VALUES
        (1,0,0,36),(2,1,18,72),(3,2,36,0),(4,4,36,-18),(5,5,18,-36),(6,6,0,0),(7,12,110,18),
        (8,13,110,18),(9,13,110,-10),(10,14,null,30),(11,15,80,0),(12,20,80,null)
      ) data(n,t,s,p);
    INSERT INTO positions(id,drive_id,car_id,date,speed,power)
      SELECT 33020+n,33002,33, timestamp '2025-01-01 12:00'+t*interval '1 second',s,p FROM (VALUES
        (1,0,0,45),(2,5,54,225),(3,10,0,-60),(4,11,50,40),(5,12,10,-40),(6,13,50,-15),(7,14,5,-30),(8,20,200,null)
      ) data(n,t,s,p);
    INSERT INTO positions(id,drive_id,car_id,date,speed,power) VALUES
      (33040,33001,1,'2025-01-01 00:00:03',501,700),(33041,33001,33,'2025-01-01 00:00:21',510,720);
    INSERT INTO drives(id, car_id, start_date, end_date, distance, speed_max)
      SELECT 33100+i,33,t,t+interval '60 seconds',1,10+i FROM
      (SELECT i, timestamp '2025-04-01'+i*interval '1 day' AS t FROM generate_series(1,8) i) series;`)

  const single = await run(drive)
  assert.equal(single.rows.length, 1)
  const first = single.rows[0]
  assert.deepEqual(first.acceleration, { meanMps2: 5, p95Mps2: 5, peakMps2: 5, hardEvents: 1, hardEventsPer100Km: 250 })
  assert.deepEqual(first.braking, first.acceleration)
  const speed = first.speed as Row
  assert.equal(speed.maxKmh,130)
  assert.equal(speed.distanceWeightedAvgKmh,72)
  assert.deepEqual(speed.timePercent,{ under50: 50, from50To80: 0, from80To110: 41.667, atLeast110: 8.333 })
  assert.deepEqual(first.discharge, {avgKw:39, p95Kw:64.8, peakKw:100, energyKwh:0.043333})
  assert.deepEqual(first.regen, {avgKw:21.333,peakKw:48,energyKwh:0.017778,shareOfDischargePercent:41.026})
  const quality = first.coverage as Row
  assert.ok(!('motionDrives' in quality) && !('powerDrives' in quality))
  assert.equal(quality.speedSeconds,12)
  assert.equal(quality.powerSeconds,14)
  assert.equal(quality.longGaps,1)
  assert.equal(quality.duplicateTimes,1)
  assert.equal(quality.samples,12)
  const missing = (await run({...drive,driveId:33003})).rows[0]
  assert.equal((missing.acceleration as Row).hardEvents, null)
  assert.equal((missing.discharge as Row).energyKwh, null)
  for (const wrong of [{...drive,carId:1},{...drive,driveId:33004}]) await assert.rejects(run(wrong), QueryError)

  const all = await run(window)
  assert.deepEqual(await run({ ...window, timeZone:'America/Halifax' }), all)
  assert.deepEqual(await run({ ...window, bucket:'total', timeZone:'America/Halifax' }), all)
  assert.deepEqual(await run({ ...drive, timeZone:'America/Halifax' }), single)
  assert.equal(all.coverage.totalDrives,6)
  assert.equal(all.coverage.drivesAnalyzed,3)
  assert.equal(all.coverage.overlappingDrives,1)
  assert.equal((all.rows[0].speed as Row).distanceWeightedAvgKmh,63.429)
  assert.equal((all.rows[0].speed as Row).elapsedAvgKmh,63)
  assert.equal((all.rows[0].acceleration as Row).hardEvents,3)
  assert.equal((all.rows[0].braking as Row).hardEvents,3)
  assert.equal((all.rows[0].acceleration as Row).hardEventsPer100Km,214.286)
  const bucket = await run({...window, bucket:'day', timeZone:'America/Halifax'})
  assert.deepEqual(bucket.rows.map(row => row.bucket), ['2025-01-01T04:00:00Z','2024-12-31T04:00:00Z'])
  for (const topDrivesBy of ['hard_events','peak_power','max_speed']) {
    const request = { ...window, topDrivesBy, limit:1 }
    const top = await run(request)
    assert.equal(top.rows[0].driveId,33002)
    assert.ok(top.nextCursor)
    const second = await run({ ...request,cursor:top.nextCursor })
    assert.deepEqual(second.rows[0],first)
    assert.equal(second.nextCursor,null)
    await assert.rejects(run({...request,limit:2,cursor:top.nextCursor}),QueryError)
  }
  const large = { ...window, start:'2025-04-01T00:00:00Z', end:'2025-05-01T00:00:00Z', maxDrives:2, topDrivesBy:'max_speed' }
  await assert.rejects(run(large),/Too many drives/)
  const sample = await run({ ...large,sampleMode:'deterministic' })
  assert.deepEqual(sample,await run({ ...large,sampleMode:'deterministic' }))
  assert.equal(sample.coverage.totalDrives,8)
  assert.equal(sample.coverage.drivesAnalyzed,2)
  assert.equal(sample.coverage.sampled,true)
  assert.deepEqual(sample.rows.map(row=>row.driveId),[33106,33102])
  assert.doesNotMatch(JSON.stringify(sample), /geofence|latitude|longitude|VIN/)
  admin(`INSERT INTO positions(id,car_id,drive_id,date,speed,power) VALUES
    (33100,33,33101,'2025-04-02',5,18),(33101,33,33101,'2025-04-02 00:00:00.001',6,24),
    (33102,33,33101,'2025-04-02 00:00:00.501',12,6)`)
  const close = (await run({carId:33,driveId:33101})).rows[0]
  assert.equal((close.acceleration as Row).peakMps2,3.333)
  assert.equal((close.coverage as Row).accelerationSeconds,0.5)
  assert.equal((close.coverage as Row).tooShortForAcceleration,1)
  assert.equal((close.coverage as Row).powerSeconds,0.501)
  assert.equal((close.coverage as Row).speedSeconds,0.501)

  // A lone sample and an isolated sub-millisecond pair do not support a motion rate.
  admin(`INSERT INTO positions(id,car_id,drive_id,date,speed,power) VALUES
    (33103,33,33102,'2025-04-03',5,22),
    (33104,33,33103,'2025-04-04',0,6),
    (33105,33,33103,'2025-04-04 00:00:00.000001',6,8)`)
  const measured = await db.snapshot(read => drivingBehavior(read, client, {
    carId: 33, start: '2025-04-02T00:00:00Z', end: '2025-04-05T00:00:00Z',
  }, true))
  const coverage = measured.rows[0].coverage as Row
  assert.equal(coverage.drivesWithSamples, 3)
  assert.equal(coverage.motionDrives, 1)
  assert.equal(coverage.powerDrives, 2)

  // Three readings per second, offset from the UTC second. One sustained run in each direction.
  admin(`INSERT INTO drives(id,car_id,start_date,end_date,distance) VALUES
      (33200,33,'2025-05-01 00:00:00.84','2025-05-01 00:00:30.84',0.2),
      (33201,33,'2025-05-02','2025-05-02 00:00:10',1),
      (33202,33,'2025-05-03','2025-05-03 00:00:07',1);
    INSERT INTO positions(id,car_id,drive_id,date,speed,power)
      SELECT 33200+n,33,33200,timestamp '2025-05-01 00:00:00.84'+n*interval '1 second'/3,
        greatest(0,least(n-9,45-n))*6,18 FROM generate_series(0,90) n;
    INSERT INTO positions(id,car_id,drive_id,date,speed)
      SELECT 33300+i,33,33201,timestamp '2025-05-02'+t*interval '1 second',s FROM (VALUES
        (1,0,0),(2,1,0),(3,1.2,0),(4,1.4,null),(5,1.8,36),(6,2.1,36),(7,2.2,36),(8,2.2,72),
        (9,3,72),(10,9,0),(11,10,0)) vals(i,t,s);
    INSERT INTO positions(id,car_id,drive_id,date,speed)
      SELECT 33400+i,33,33202,timestamp '2025-05-03'+t*interval '1 second',CASE WHEN t < 1 THEN 0 ELSE 72 END
      FROM unnest(ARRAY[0,0.3,0.6,5.6,5.9,6.2,6.5,7]) WITH ORDINALITY AS values(t,i)`)
  const streamed = (await run({carId:33,driveId:33200})).rows[0]
  const cadence = streamed.coverage as Row
  assert.equal(cadence.samples,91)
  assert.equal(cadence.validSpeedIntervals,90)
  assert.equal(cadence.rawShortIntervals,90)
  assert.equal(cadence.tooShortForAcceleration,0)
  assert.equal(cadence.validAccelerationIntervals,30)
  assert.equal(cadence.accelerationSeconds,30)
  assert.equal(cadence.accelerationTimePercent,100)
  assert.equal(cadence.powerSeconds,30)
  assert.equal((streamed.discharge as Row).energyKwh,0.15)
  assert.deepEqual(streamed.acceleration,{meanMps2:5,p95Mps2:5,peakMps2:5,hardEvents:1,hardEventsPer100Km:500})
  assert.deepEqual(streamed.braking,streamed.acceleration)
  const may = {carId:33,start:'2025-05-01T00:00:00Z',end:'2025-05-02T00:00:00Z'}
  assert.deepEqual((await run({...may,topDrivesBy:'hard_events'})).rows[0],streamed)
  assert.deepEqual((await run({...may,bucket:'day'})).rows[0].coverage,cadence)
  const broken = (await run({carId:33,driveId:33201})).rows[0]
  assert.equal((broken.coverage as Row).duplicateTimes,1)
  assert.equal((broken.coverage as Row).longGaps,1)
  assert.ok(Number((broken.coverage as Row).accelerationSeconds)<=3.6)
  assert.equal((broken.acceleration as Row).hardEvents,0)
  assert.equal((broken.braking as Row).hardEvents,0)
  const edge = (await run({carId:33,driveId:33202})).rows[0]
  assert.equal((edge.acceleration as Row).peakMps2,4)
  assert.equal((edge.acceleration as Row).hardEvents,1)
  assert.equal((edge.coverage as Row).accelerationSeconds,6.7)

  // A 0.3 s interval across a bin boundary must not split a continuous ramp.
  admin(`INSERT INTO drives(id,car_id,start_date,end_date,distance) VALUES
      (33203,33,'2025-05-04','2025-05-04 00:00:14.4',1);
    INSERT INTO positions(id,car_id,drive_id,date,speed)
      SELECT 33500+n,33,33203,timestamp '2025-05-04'+t*interval '1 second',round(least(100,greatest(0,t-5)*18))
      FROM (SELECT n,n*0.30+(n/7)*0.48 AS t FROM generate_series(0,40) n) cadence`)
  const ramp = async () => (await run({carId:33,driveId:33203})).rows[0]
  assert.equal(((await ramp()).acceleration as Row).hardEvents,1)
  admin('UPDATE positions SET speed=100-speed WHERE drive_id=33203')
  assert.equal(((await ramp()).braking as Row).hardEvents,1)
  admin('UPDATE positions SET speed=NULL WHERE id=33522')
  assert.equal(((await ramp()).braking as Row).hardEvents,2)
}
