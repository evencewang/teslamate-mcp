import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import type { Database } from '../src/db.ts'
import { digestSchema, vehicleDigest } from '../src/digest.ts'
import { QueryError } from '../src/query.ts'

export async function testDigest(db: Database, admin: (sql: string) => string) {
  const client: Principal = { id: 'digest', scopes: ['history'], digest: '9'.repeat(64), expiresAt: 2e12 }
  const owner: Principal = { ...client, scopes: ['history', 'location'] }
  const query = { carId: 36, start: '2024-06-01T00:00:00Z', end: '2024-06-04T00:00:00Z', timeZone: 'America/Halifax' }
  const run = (args: typeof query & { includeLocation?: boolean } = query, user = client) => db.snapshot(read => vehicleDigest(q => {
    assert.doesNotMatch(q.text, /public\.settings|address_id/)
    if (!args.includeLocation || !user.scopes.includes('location')) assert.doesNotMatch(q.text, /latitude|longitude/)
    if (!user.scopes.includes('location')) assert.doesNotMatch(q.text, /geofence/i)
    return read(q)
  }, user, digestSchema.parse(args)))
  for (const patch of [{ carId: 0 }, { timeZone: 'Invalid' }, { sql: 'unknown' }, { start: '2024-01-01' }]) {
    assert(!digestSchema.safeParse({ ...query, ...patch }).success)
  }
  for (const scopes of [['summary'], ['reports'], ['live']] as const) {
    await assert.rejects(run(query, { ...client, scopes: [...scopes] }), /History access/)
  }
  await assert.rejects(run({ ...query, end: query.start }), QueryError)
  await assert.rejects(run({ ...query, end: '2025-06-02T00:00:00.000001Z' }), /366 days/)
  await assert.rejects(run(), /Vehicle unavailable/)

  admin(`INSERT INTO public.cars(id,efficiency,name) VALUES (36,0.2,'Private fixture'), (37,0.2,'Other');
    INSERT INTO drives(id,car_id,start_date,end_date,start_km,end_km,distance,start_rated_range_km,end_rated_range_km,outside_temp_avg)
      SELECT 36000+i,36,t,t+interval '1 hour',20*i,20*i+20,20,360-i*11,350-i*11,8
      FROM generate_series(0,4) i CROSS JOIN LATERAL (SELECT timestamp '2024-05-17'+i*interval '2 hours' AS t) s;
    INSERT INTO drives(id,car_id,start_date,end_date,start_km,end_km,distance,start_rated_range_km,end_rated_range_km,outside_temp_avg,start_geofence_id,end_geofence_id)
      VALUES (36010,36,'2024-06-01','2024-06-01 01:00',200,220,20,300,288,8,NULL,36),
        (36011,36,'2024-06-01 03:00','2024-06-01 04:00',220,240,20,278,266,8,36,NULL),
        (36012,36,'2024-06-01 06:00','2024-06-01 07:00',240,260,20,355,343,8,NULL,NULL),
        (37010,37,'2024-06-01','2024-06-01 01:00',11,33,22,333,111,8,NULL,NULL);
    INSERT INTO positions(id,car_id,date,odometer) VALUES (36001,36,'2024-06-01 04:30',240);
    INSERT INTO charging_processes(id,car_id,start_date,end_date,position_id,start_rated_range_km,end_rated_range_km,charge_energy_added,charge_energy_used,cost)
      VALUES (36000,36,'2024-06-01 04:30','2024-06-01 05:00',36001,265,305,8,10,5),
        (36001,36,'2024-06-01 05:00','2024-06-01 06:00',NULL,305,355,10,10,NULL),
        (37000,37,'2024-06-01 04:30','2024-06-01 05:00',NULL,50,200,30,100,999);
    INSERT INTO states(id,car_id,state,start_date,end_date) VALUES
      (36000,36,'asleep','2024-06-01','2024-06-01 01:30'),
      (36001,36,'online','2024-06-01 01:15','2024-06-01 02:00'),
      (36002,36,'online','2024-06-01 02:00','2024-06-01 02:45'),
      (36003,36,'offline','2024-06-01 02:55','2024-06-01 03:00'),
      (37000,37,'asleep','2024-06-01 01:20','2024-06-01 03:00');
    INSERT INTO positions(id,car_id,date,tpms_pressure_fl,tpms_pressure_fr,tpms_pressure_rl,tpms_pressure_rr)
      SELECT 36010+i,36,timestamp '2024-06-01 12:00'+i*interval '1 day',3,2.9,3,3 FROM generate_series(0,2) i
      UNION ALL SELECT 36020,36,'2024-06-01 13:00',3,1,3,NULL
      UNION ALL SELECT 36021,36,'2024-06-01 13:00',3,1,3,'NaN'::numeric
      UNION ALL SELECT 37000,37,'2024-06-01 13:00',3,1,3,3`)

  const r = await run()
  assert.deepEqual(r, await run())
  assert.doesNotMatch(JSON.stringify(r), /Private fixture|geofence|latitude|longitude|address|causeOfWake/)
  assert.deepEqual(r.totals, { drives: 3, distanceKm: 60, drivingSeconds: 10800, meanSpeedKmh: 20,
    charges: 2, addedKwh: 18, drawnKwh: 20, knownCost: '5.00' })
  assert.equal(r.coverage.cost, 'partial')
  assert.equal(r.coverage.wallToWheel, 'partial')
  assert.equal(r.coverage.pricedPairs, 1)
  assert.equal(r.coverage.chargePairs, 2)
  assert.equal(r.coverage.parkedSeconds, 9000)
  assert.equal(r.coverage.priorParkedIntervals, 4)
  assert.equal(r.wallToWheel.ratedDrivingKwh, 7.2)
  assert.equal(r.wallToWheel.parkedKwh, 2.2)
  assert.equal(r.wallToWheel.parkedBasis, 'whole_closed_gaps')
  assert.equal(r.wallToWheel.efficiencyPercent, 90)
  assert.ok(Math.abs(r.wallToWheel.estimatedWallKwh! - 9.4 / 0.9) < 1e-8)
  assert.ok(Math.abs(r.wallToWheel.estimatedLossKwh! - 9.4 / 9) < 1e-8)
  assert.equal(r.wallToWheel.pricePerGridKwh, 0.5)
  assert.equal(r.wallToWheel.estimatedCostPerKm, 0.08704)
  assert.deepEqual(r.sleep, { minParkedMinutes: 60, parkedSeconds: 7200, asleepPercent: 12.5, onlinePercent: 75,
    offlineSeconds: 300, unobservedSeconds: 600,
    longestOnline: { start: '2024-06-01T01:15:00Z', end: '2024-06-01T02:45:00Z', seconds: 5400 } })
  assert.deepEqual(r.findings.map(f => f.kind), ['parked_drain','efficiency','missing_cost','tire_pressure'])
  assert.equal(r.findings[0].priorMedianWhPerHour, 200)
  assert.equal(r.findings[0].whPerHour, 1000)
  assert.equal(r.findings[0].onlineSeconds, 5400)
  assert.equal(r.findings[0].observedStateSeconds, 6600)
  assert.equal(r.findings[1].changePercent, 20)
  assert.equal(r.findings[3].wheel, 'fr')
  assert.equal(r.findings[3].belowPeerMeanBar, 0.1)
  const permitted = await run(query, owner)
  assert.equal((permitted.sleep.longestOnline as { geofenceId: number }).geofenceId, 36)
  assert.equal(permitted.findings[0].geofenceId, 36)
  const located = { ...query, includeLocation:true }
  await assert.rejects(run(located), /Location access/)
  admin(`INSERT INTO positions(id,car_id,date,latitude,longitude)
    VALUES(36002,36,'2024-06-01 01:00',5.001234,-7.005678), (36003,37,'2024-06-01 01:00',8,9);
    UPDATE drives SET end_position_id=36002 WHERE id=36010`)
  assert.doesNotMatch(JSON.stringify(await run(query, owner)), /parkedAt|latitude|longitude/)
  const precise = await run(located, owner)
  const point = {latitude:'5.001234',longitude:'-7.005678'}
  assert.deepEqual(precise.findings[0].parkedAt, point)
  assert.deepEqual((precise.sleep.longestOnline as {parkedAt:object}).parkedAt, point)
  admin('UPDATE drives SET end_position_id=36003 WHERE id=36010')
  assert.equal((await run(located, owner)).findings[0].parkedAt, null)

  admin('UPDATE charging_processes SET cost=0 WHERE id=36001')
  const priced = await run()
  assert.equal(priced.coverage.cost, 'complete')
  assert.equal(priced.coverage.wallToWheel, 'supported')
  assert.equal(priced.wallToWheel.estimatedCostPerKm, 0.04352)
  assert.ok(!priced.findings.some(f => f.kind === 'missing_cost'))
  admin(`UPDATE drives SET distance=5, start_rated_range_km=288 WHERE id=36010;
    UPDATE drives SET distance=25 WHERE id=36011`)
  const threshold = await run()
  assert.equal(threshold.coverage.wallToWheel, 'partial')
  assert.equal(threshold.wallToWheel.estimatedCostPerKm, 0.04321)
  admin('UPDATE drives SET distance=5.000001 WHERE id=36010')
  assert.equal((await run()).wallToWheel.estimatedCostPerKm, null)
  admin(`UPDATE drives SET distance=20, start_rated_range_km=300 WHERE id=36010;
    UPDATE drives SET distance=20 WHERE id=36011;
    UPDATE drives SET end_km=NULL WHERE id=36010;
    UPDATE positions SET odometer=NULL WHERE id=36001`)
  const unknownMovement = await run()
  assert.equal(unknownMovement.wallToWheel.parkedKwh, null)
  assert.equal(unknownMovement.wallToWheel.estimatedCostPerKm, null)
  admin(`UPDATE drives SET end_km=220 WHERE id=36010;
    UPDATE positions SET odometer=240 WHERE id=36001;
    DELETE FROM states WHERE car_id=36`)
  const missingStates = await run()
  assert.equal(missingStates.findings[0].onlineSeconds, null)
  assert.equal(missingStates.findings[0].observedStateSeconds, 0)
  admin('UPDATE charging_processes SET cost=0 WHERE id=36000')
  assert.equal((await run()).wallToWheel.estimatedCostPerKm, 0)
  admin("UPDATE charging_processes SET cost='NaN' WHERE id=36000; UPDATE charging_processes SET charge_energy_added=15 WHERE id=36001")
  const badPrice = await run()
  assert.equal(badPrice.coverage.chargePairs, 1)
  assert.equal(badPrice.coverage.cost, 'invalid')
  assert.equal(badPrice.wallToWheel.efficiencyPercent, 80)
  assert.equal(badPrice.wallToWheel.pricePerGridKwh, null)
  assert.equal(badPrice.wallToWheel.estimatedCostPerKm, null)
  admin(`UPDATE charging_processes SET cost=1 WHERE id=36000;
    UPDATE drives SET distance=NULL WHERE id=36010;
    UPDATE drives SET end_km=NULL WHERE id=36000`)
  const sparse = await run({ ...query, end: '2024-06-03T00:00:00Z' })
  assert.equal(sparse.wallToWheel.estimatedCostPerKm, null)
  assert.equal(sparse.totals.meanSpeedKmh, null)
  assert.equal(sparse.sleep.asleepPercent, null)
  assert.equal(sparse.sleep.unobservedSeconds, 7200)
  assert.equal(sparse.sleep.longestOnline, null)
  assert.equal(sparse.coverage.priorParkedIntervals, 3)
  assert.equal(sparse.coverage.baselineKm, null)
  assert.deepEqual(sparse.findings, [])
  const empty = await run({ ...query, start: '2020-01-01T00:00:00Z', end: '2021-01-01T00:00:00Z' })
  assert.equal(empty.coverage.wallToWheel, 'insufficient')
  assert.equal(empty.wallToWheel.parkedKwh, null)
  assert.equal(empty.wallToWheel.estimatedWallKwh, null)
  assert.equal(empty.wallToWheel.estimatedCostPerKm, null)
  assert.deepEqual(empty.findings, [])
}
