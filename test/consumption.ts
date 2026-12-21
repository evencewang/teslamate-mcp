import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import { consumptionReport, consumptionSchema } from '../src/consumption.ts'
import type { Database } from '../src/db.ts'
import { QueryError } from '../src/query.ts'

export async function testConsumption(db: Database, admin: (sql: string) => string) {
  const client: Principal = { id: 'fixture', scopes: ['history'], digest: '1'.repeat(64), expiresAt: 2e12 }
  const owner: Principal = { ...client, scopes: ['history', 'operations'] }
  const reports: Principal = { ...client, scopes: ['reports'], reportCarId: 31 }
  const base = { carId: 31, frequency: 'month' as const, asOf: '2024-04-08T13:00:00Z', timeZone: 'America/Halifax' }
  const run = (patch: object = {}, user = client) => consumptionReport(async q => {
    if (!(user.scopes.includes('operations') || user.scopes.includes('reports')) || 'range' in patch) {
      assert.doesNotMatch(q.text, /public\.settings/)
    }
    return db.read(q)
  }, user, consumptionSchema.parse({ ...base, ...patch }))
  for (const bad of [{ frequency: 'day' }, { asOf: '2024-04-01' }, { timeZone: 'UTC+4' }, { range: 'estimated' },
    { start: base.asOf }, { carId: 0 }, { groupBy: 'address' }, { includeHealth: 'yes' }]) {
    assert.ok(!consumptionSchema.safeParse({ ...base, ...bad }).success)
  }
  await assert.rejects(run({}, { ...client, scopes: ['summary'] }), QueryError)
  await assert.rejects(run({ asOf: '9999-01-01T00:00:00Z' }), /asOf/)
  await assert.rejects(run(), /Vehicle unavailable/)
  admin(`INSERT INTO car_settings(id,enabled) VALUES(31000,true);
    INSERT INTO cars(id,efficiency,name,settings_id) VALUES(31,0.2,'synthetic private label',31000);
    INSERT INTO settings(id,preferred_range) VALUES(31000,'ideal');
    INSERT INTO drives(id,car_id,start_date,end_date,distance,start_rated_range_km,end_rated_range_km,start_ideal_range_km,end_ideal_range_km) VALUES
    (31000,31,'2024-01-01','2024-01-01 00:15',10,333,325,333,330),
    (31001,31,'2024-02-01 03:00','2024-02-01 04:00',50,340,290,340,280),
    (31002,31,'2024-03-01 03:55','2024-03-01 04:00',20,290,280,280,260),
    (31003,31,'2024-03-05 04:00','2024-03-05 06:00',60,280,230,260,200),
    (31004,31,'2024-04-01 02:00','2024-04-01 03:00',30,230,200,200,190),
    (31005,31,'2024-03-06',NULL,100,300,180,300,150),
    (31006,31,'2024-03-07','2024-03-06',100,300,180,300,150);
    INSERT INTO charging_processes(id,car_id,start_date,end_date,charge_energy_added,charge_energy_used,cost,end_battery_level,end_rated_range_km) VALUES
    (31001,31,'2024-02-24','2024-02-24 00:10',4,5,NULL,80,250),
    (31002,31,'2024-03-01 03:30','2024-03-01 04:00',20,30,7.50,75,210),
    (31003,31,'2024-03-08 01:00','2024-03-08 01:15',9,10,0,55,180),
    (31004,31,'2024-04-01 02:50','2024-04-01 02:59:59.999999',3,2,NULL,45,120),
    (31005,31,'2024-04-01 02:59','2024-04-01 03:00',8,9,26.00,80,230),
    (31006,31,'2024-03-15',NULL,6,7,6.25,80,220);`)
  const r = await run()
  assert.ok(!('health' in r))
  assert.equal(r.attribution, 'end_date')
  assert.equal(r.previous.start, '2024-02-01T04:00:00Z')
  assert.equal(r.current.start, '2024-03-01T04:00:00Z')
  assert.equal(r.previous.end, r.current.start)
  assert.equal(r.current.end, '2024-04-01T03:00:00Z')
  assert.equal(r.rangeSource, 'rated_default')
  assert.equal(r.current.trips, 2)
  assert.equal(r.current.measuredKm, 80)
  assert.equal(r.current.estimatedDrivingKWh, 12)
  assert.equal(r.current.consumptionWhKm, 150)
  assert.equal(r.comparableDriving, true)
  assert.equal(r.version,'consumption-v2')
  assert.equal(r.comparisonQuality,'complete')
  assert.equal(r.current.coverage.matchedDistancePercent,100)
  assert.equal(r.consumptionChangePercent, -25)
  assert.equal(r.energyChangeKWh, 2)
  assert.equal(r.distanceContributionKWh, 6)
  assert.equal(r.rateContributionKWh, -4)
  assert.equal(r.current.charges, 3)
  assert.equal(r.current.paired, 2)
  assert.equal(r.current.rangeCharges, 2)
  assert.equal(r.current.efficiencyPercent, 72.5)
  assert.equal(r.current.coverage.aboveInput, 1)
  assert.equal(r.current.knownCost, '7.50')
  assert.equal(r.current.coverage.cost, 'partial')
  assert.equal(r.previous.coverage.cost, 'missing')
  assert.equal(r.current.gridPricePerKWh, '0.1875')
  assert.doesNotMatch(JSON.stringify(r), /synthetic private label|carId|latitude|longitude|geofence|driveId|sessionId|address/)
  assert.equal((await run({ asOf: '2024-04-01T03:00:00Z' })).revision, r.revision)
  const ideal = await run({}, owner)
  assert.equal(ideal.rangeSource, 'settings.preferred_range')
  assert.equal(ideal.current.consumptionWhKm, 200)
  const mobile = await run({}, reports)
  assert.equal(mobile.version,'consumption-v1')
  assert.equal(mobile.comparableDriving,true)
  assert.equal(mobile.consumptionChangePercent,ideal.consumptionChangePercent)
  assert.ok(!('comparisonQuality' in mobile) && !('matchedDistancePercent' in mobile.current.coverage))
  assert.ok(!('health' in mobile))
  for (const input of [{ carId: 1 }, { timeZone: undefined }, { range: 'rated' }, {includeHealth:true}]) {
    await assert.rejects(run(input, reports), /Report unavailable/)
  }
  admin('UPDATE drives SET distance=0.2,end_ideal_range_km=start_ideal_range_km WHERE id=31002')
  const limited = await run({},reports)
  assert.equal(limited.comparableDriving,false)
  assert.equal(limited.consumptionChangePercent,null)
  assert.equal(limited.current.coverage.drivingEnergy,'partial')
  assert.notEqual(limited.revision,mobile.revision)
  assert.equal((await run({},owner)).comparisonQuality,'partial')
  admin('UPDATE drives SET distance=20,end_ideal_range_km=260 WHERE id=31002')
  assert.deepEqual(await run({},reports),mobile)
  admin('UPDATE car_settings SET enabled=false WHERE id=31000')
  await assert.rejects(run({}, reports), /Vehicle unavailable/)
  admin('UPDATE car_settings SET enabled=true WHERE id=31000')
  assert.equal((await run({ range: 'rated' }, owner)).current.consumptionWhKm, 150)
  assert.equal((await run({ range: 'ideal' })).current.consumptionWhKm, 200)
  admin('DELETE FROM settings WHERE id=31000')
  await assert.rejects(run({}, reports), /Vehicle unavailable/)
  assert.equal((await run({}, owner)).rangeSource, 'rated_default')
  const week = await run({ frequency: 'week', asOf: '2024-03-11T04:00:00Z' })
  assert.equal(week.current.start, '2024-03-04T04:00:00Z')
  assert.equal(week.current.end, '2024-03-11T03:00:00Z')
  assert.equal(week.comparableDriving, true)
  const annual = await run({ frequency: 'year', asOf: '2025-01-04T04:00:00Z' })
  assert.equal(annual.current.start, '2024-01-01T04:00:00Z')
  assert.equal(annual.current.end, '2025-01-01T04:00:00Z')
  assert.equal(annual.current.measuredKm, 160)
  assert.equal(annual.previous.partial, true)
  assert.equal(annual.energyChangeKWh, null)
  admin('UPDATE charging_processes SET cost=12 WHERE id=31005')
  assert.equal((await run()).revision, r.revision)
  admin('UPDATE charging_processes SET cost=0 WHERE id=31001')
  const priced = await run()
  assert.equal(priced.previous.knownCost, '0.00')
  assert.equal(priced.previous.coverage.cost, 'complete')
  assert.notEqual(priced.revision, r.revision)
  admin(`UPDATE drives SET end_date=NULL WHERE id=31000;
    UPDATE drives SET start_date='2024-02-01 04:05', end_date='2024-02-01 04:55' WHERE id=31001`)
  const startedLate = await run()
  assert.equal(startedLate.previous.partial, true)
  assert.equal(startedLate.previous.coverage.drivingEnergy, 'complete')
  assert.equal(startedLate.comparableDriving, false)
  assert.equal(startedLate.comparisonQuality,'insufficient')
  assert.equal(startedLate.energyChangeKWh, null)
  admin("UPDATE drives SET end_date='2024-01-01 00:15' WHERE id=31000")
  assert.equal((await run()).revision, priced.revision)
  admin("UPDATE drives SET end_rated_range_km=289.91 WHERE id=31002")
  const partial = await run()
  assert.notEqual(partial.revision, priced.revision)
  assert.equal(partial.current.coverage.drivingEnergy, 'partial')
  assert.equal(partial.current.measuredKm, 80)
  assert.equal(partial.current.energyTripKm, 60)
  assert.equal(partial.current.consumptionWhKm, 166.7)
  assert.equal(partial.current.coverage.matchedDistancePercent,75)
  assert.equal(partial.comparisonQuality,'insufficient')
  assert.equal(partial.rateContributionKWh, null)
  assert.equal(partial.consumptionChangePercent, null)
  admin("UPDATE drives SET distance=0.05 WHERE id=31002")
  const shortHop = await run()
  assert.equal(shortHop.current.coverage.matchedDistancePercent,99.9167)
  assert.equal(shortHop.comparisonQuality,'partial')
  assert.equal(shortHop.comparableDriving,true)
  assert.equal(shortHop.consumptionChangePercent,-16.7)
  assert.equal(shortHop.energyChangeKWh,0)
  admin("UPDATE drives SET distance=CASE id WHEN 31002 THEN 6 ELSE 54 END WHERE id IN (31002,31003)")
  const boundary = await run()
  assert.equal(boundary.current.coverage.matchedDistancePercent,90)
  assert.equal(boundary.comparisonQuality,'partial')
  assert.equal(boundary.distanceContributionKWh,0.8)
  assert.equal(boundary.rateContributionKWh,-0.8)
  assert.equal(boundary.energyChangeKWh,0)
  admin("UPDATE drives SET distance=6.00001 WHERE id=31002")
  const below = await run()
  assert.equal(below.current.measuredKm,60)
  assert.equal(below.comparisonQuality,'insufficient')
  assert.equal(below.energyChangeKWh,null)
  admin("UPDATE drives SET distance=NULL WHERE id=31002")
  const unknown = await run()
  assert.equal(unknown.current.coverage.matchedDistancePercent,null)
  assert.equal(unknown.comparableDriving,false)
  admin("UPDATE drives SET distance=CASE id WHEN 31002 THEN 20 ELSE 60 END WHERE id IN (31002,31003)")
  admin("UPDATE drives SET end_rated_range_km=289.90 WHERE id=31002; UPDATE charging_processes SET cost='NaN' WHERE id=31003")
  assert.equal((await run()).comparableDriving, true)
  assert.equal((await run()).current.coverage.cost, 'invalid')
  admin("UPDATE drives SET end_rated_range_km='NaN' WHERE id=31002")
  const invalid = await run()
  assert.equal(invalid.current.coverage.drivingEnergy, 'partial')
  assert.equal(invalid.current.estimatedDrivingKWh, 10)
  assert.equal(invalid.comparableDriving, false)
  admin("UPDATE cars SET efficiency='NaN' WHERE id=31")
  assert.equal((await run()).current.estimatedDrivingKWh, null)
  const empty = await run({ asOf: '1900-03-03T00:00:00Z' })
  assert.equal(empty.current.coverage.cost, 'none')
  assert.equal(empty.current.partial, true)
  assert.equal(empty.current.knownCost, null)
  assert.equal(empty.current.coverage.matchedDistancePercent,null)
  assert.equal(empty.comparisonQuality,'insufficient')
  assert.equal(empty.previous.consumptionWhKm, null)
}

export async function testHealth(db: Database, admin: (sql: string) => string) {
  const client: Principal = { id: 'health', scopes: ['history'], digest: 'b'.repeat(64), expiresAt: 2e12 }
  const request = { carId: 35, frequency: 'month' as const, asOf: '2024-04-08T13:00:00Z',
    timeZone: 'America/Halifax', includeHealth: true }
  const run = () => db.snapshot(read => consumptionReport(async query => {
    assert.doesNotMatch(query.text, /geofence_id|public\.settings|latitude|longitude/)
    return read(query)
  }, client, request))
  await assert.rejects(consumptionReport(db.read, { ...client, scopes:['summary'] }, request), QueryError)
  admin(`INSERT INTO cars(id,efficiency) VALUES(35,0.2);
    INSERT INTO drives(id,car_id,start_date,end_date,distance,start_km,end_km,start_rated_range_km,end_rated_range_km)
      SELECT 35000+i,35,t,t+interval '1 hour',10,i*10,i*10+10,r,r-10 FROM (
        SELECT n AS i,timestamp '2024-02-02 12:00'+n*interval '2 hours' AS t,400-n*11 AS r FROM generate_series(0,4) n
        UNION ALL SELECT n+5,timestamp '2024-03-02 12:00'+n*interval '2 hours',
          400-n*11-CASE WHEN n>=2 THEN 8 ELSE 0 END FROM generate_series(0,3) n
      ) data;
    INSERT INTO charging_processes(id,car_id,start_date,end_date,cost) VALUES
      (35000,35,'2024-01-20','2024-01-20 01:00',0),
      (35001,35,'2024-02-05','2024-02-05 01:00',NULL),
      (35002,35,'2024-03-11','2024-03-11 01:00',0),
      (35003,35,'2024-03-12','2024-03-12 01:00','NaN'),
      (35004,35,'2024-03-14',NULL,NULL);
    INSERT INTO positions(id,car_id,date,tpms_pressure_fl,tpms_pressure_fr,tpms_pressure_rl)
      SELECT 35000+n,35,timestamp '2024-02-12 04:00'+n*interval '1 day',3,3,'NaN'::numeric FROM generate_series(0,2) n
      UNION ALL SELECT 35010+n,35,timestamp '2024-03-11 03:00'+n*interval '1 day',2.8,CASE WHEN n<2 THEN 2.9 END,NULL
        FROM generate_series(0,2) n;
    INSERT INTO positions(id,car_id,date,tpms_pressure_fl)
      SELECT 35100+n,35,timestamp '2024-03-11 04:00'+n*interval '1 second',3.5 FROM generate_series(0,99) n;
    INSERT INTO positions(id,car_id,date,tpms_pressure_fl) VALUES
      (35200,35,'2024-04-01 03:00:00',9),(35201,1,'2024-03-09 17:00',9)`)
  const report = await run()
  const health = report.health!
  assert.deepEqual(health.unpricedCharges,{current:0,previous:1})
  assert.deepEqual(health.tpms.fl, { currentDays:3, previousDays:3, currentSamples:103, previousSamples:3,
    currentBar:2.8, previousBar:3, deltaBar:-0.2 })
  assert.equal(health.tpms.fr.deltaBar,null)
  assert.equal(health.tpms.rl.previousSamples,0)
  assert.equal(health.tpms.rr.currentBar,null)
  assert.equal(health.parkedDrain.previousMeasured,4)
  assert.equal(health.parkedDrain.currentMeasured,3)
  assert.equal(health.parkedDrain.peakWhPerHour,1800)
  assert.equal(health.parkedDrain.spikeAboveWhPerHour,200)
  assert.equal(health.parkedDrain.spikeCount,1)
  assert.doesNotMatch(JSON.stringify(health), /carId|driveId|sessionId|geofence|latitude|longitude/)
  assert.equal(report.revision,(await run()).revision)
  admin('UPDATE drives SET end_km=NULL WHERE id=35000')
  const sparse = await run()
  assert.notEqual(sparse.revision,report.revision)
  assert.equal(sparse.health!.parkedDrain.previousMeasured,3)
  assert.equal(sparse.health!.parkedDrain.spikeCount,null)
}
