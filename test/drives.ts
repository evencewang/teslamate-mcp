import assert from 'node:assert/strict'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createKey } from '../src/auth.ts'
import type { Database, Row } from '../src/db.ts'
import { efficiencyAnalysis, efficiencySchema } from '../src/drives.ts'
import { QueryError } from '../src/query.ts'
import { TagStore, tagSchema } from '../src/tags.ts'
import { tripGroups } from '../src/trips.ts'

export async function testDrives(db: Database, admin: (sql: string) => string, root: string) {
  const basic = { id: 'basic', ...createKey('basic', ['history'], 1).record }
  const client = { id: 'owner', ...createKey('owner', ['history', 'location', 'tags:read', 'tags:write'], 1).record }
  const access = { client, valid: () => true }
  const window = { carId: 24, start: '2025-01-01T00:00:00.100001Z', end: '2025-01-01T04:00:00Z' }
  admin(`INSERT INTO cars(id,efficiency) VALUES(24,0.2);
    INSERT INTO addresses(id,display_name) VALUES(24001,'Demo road'), (24002,'secret=omit');
    INSERT INTO geofences(id,name,latitude,longitude,radius) VALUES(24001,'Demo depot',0,0,100);
    INSERT INTO drives (id,car_id,start_date,end_date,distance,outside_temp_avg,ascent,start_rated_range_km,end_rated_range_km,start_ideal_range_km,end_ideal_range_km,start_address_id,end_geofence_id) VALUES
    (24001,24,'2025-01-01 00:00:00.100001','2025-01-01 00:10:00.100001',10,-1,15,400,390,410,397.5,24001,24001),
    (24002,24,'2025-01-01 00:30:00.100001','2025-01-01 01:00:00.100001',20,0,100,390,380,null,null,24002,24001),
    (24003,24,'2025-01-01 01:20:00.100002','2025-01-01 01:25:00',0.5,10,10,380,379.9,385,384,null,null),
    (24004,24,'2025-01-01 02:00','2025-01-01 02:10',2,21,null,379,381,384,383,null,null),
    (24005,24,'2025-01-01 03:00',null,null,null,null,null,null,null,null,null,null),
    (24006,24,'2025-01-01 04:00','2025-01-01 05:00',75,25,127,300,230,320,240,null,null);
    INSERT INTO charging_processes(id,car_id,start_date,end_date,cost,charge_energy_added) VALUES
      (24001,24,'2025-01-01 03:00','2025-01-01 03:30',5,20),
      (24002,24,'2025-01-01 03:30','2025-01-01 03:40',null,70);
    INSERT INTO drives(id,car_id,start_date,end_date,distance,start_rated_range_km,end_rated_range_km)
      SELECT 24100+i, 24, t, t + interval '1 minute', 0.5, 220, 219.5
      FROM (SELECT i, TIMESTAMP '2025-01-03' + i * interval '16 minutes' AS t FROM generate_series(0,29) i) hops;`)
  const report = (patch: object = {}) => efficiencyAnalysis(db.read, client, efficiencySchema.parse({ ...window, ...patch }))
  const result = await report()
  assert.equal(result.coverage.drives, 5)
  assert.equal(result.coverage.ratedMatched, 2)
  assert.equal(result.coverage.idealMatched, 2)
  assert.deepEqual(result.rows[0].rated, { matchedDrives: 2, distanceKm: 30, totalKwh: 4,
    whPerKm: 133.33, negativeDelta: 1, missingRange: 1, zeroDelta: 0 })
  assert.equal((result.rows[0].ideal as { whPerKm: number }).whPerKm, 225)
  assert.equal((await report({ minDistanceKm: 0 })).coverage.ratedMatched, 3)
  for (const groupBy of ['elevation','speed','drive','temperature','geofence','route']) {
    const r = await report({ groupBy, bucket: 'day', timeZone: 'America/Halifax' })
    assert.equal(r.rows[0].bucket, '2024-12-31T04:00:00Z')
    assert.equal(r.rows.reduce((sum, row) => sum + Number(row.drives), 0), 5)
    assert.doesNotMatch(JSON.stringify(r), /secret=omit/)
    if (groupBy === 'route') {
      assert.match(JSON.stringify(r), /Demo depot/)
      assert.equal(r.totals.coverage && (r.totals.coverage as { unknownGroup: number }).unknownGroup, 3)
    }
  }
  for (const groupBy of ['geofence','route','route_cluster'] as const) {
    await assert.rejects(efficiencyAnalysis(async () => assert.fail('Unauthorized place query'), basic, { ...window, groupBy }), QueryError)
  }
  for (const patch of [{ radiusMeters: 5 }, { groupBy: 'route', splitByTemperature: true },
    { groupBy: 'route_cluster', radiusMeters: 5000 }, { groupBy: 'route_cluster', radiusMeters: 0 },
    { groupBy: 'route_cluster', splitByTemperature: 1 }]) {
    assert.equal(efficiencySchema.safeParse({ ...window, ...patch }).success, false)
  }
  await assert.rejects(report({ timeZone: 'UTC' }), QueryError)
  const first = await report({ groupBy: 'drive', limit: 1 })
  assert.ok(first.nextCursor)
  assert.equal((await report({ groupBy: 'drive', limit: 1, cursor: first.nextCursor })).rows.length, 1)
  await assert.rejects(report({ groupBy: 'speed', limit: 1, cursor: first.nextCursor }), QueryError)

  const single = { carId: 24, driveId: 24001, compareBaseline: true }
  for (const bad of [{ ...single, ...window }, { ...single, bucket: 'day' }, { ...single, timeZone: 'UTC' },
    { carId: 24 }, { carId: 24, start: window.start }, { ...single, driveId: -1 }, { ...single, compareBaseline: 'yes' }]) {
    assert.equal(efficiencySchema.safeParse(bad).success, false)
  }
  for (const denied of [{ ...single, carId: 1 }, { ...single, driveId: 24005 }, { ...single, groupBy: 'route' }]) {
    await assert.rejects(efficiencyAnalysis(db.read, basic, efficiencySchema.parse(denied)), QueryError)
  }
  await assert.rejects(efficiencyAnalysis(db.read, { ...basic, scopes: ['summary'] }, single), QueryError)
  assert.deepEqual(await report({ compareBaseline: false }), result)
  assert.equal('baseline' in result.totals, false)

  // Three cold, fast drives give 150 Wh/km by distance. The warmer, slower band starts with two.
  admin(`INSERT INTO drives(id,car_id,start_date,end_date,distance,outside_temp_avg,start_rated_range_km,end_rated_range_km)
    SELECT id, car, t::timestamp, t::timestamp + km * interval '1 minute', km, temp, 300, 300-loss FROM (VALUES
      (24010,24,'2024-01-02 00:00:00.100001',10,-5,10),
      (24011,24,'2024-02-01',10,-4,10),
      (24012,24,'2024-03-01',20,-3,10),
      (24013,24,'2024-01-02 00:00:00.100000',10,-2,50),
      (24014,24,'2024-02-01 00:01',5,-2,50),
      (24015,24,'2024-04-01',10,-2,-5),
      (24016,24,'2024-05-01',0.5,-2,50),
      (24017,24,'2024-06-01',10,0,50),
      (24018,1,'2024-07-01',10,-2,50),
      (24019,24,'2024-12-31 23:55',10,-2,50),
      (24020,24,'2025-02-01',10,-2,50)) d(id,car,t,km,temp,loss);
    INSERT INTO drives(id,car_id,start_date,end_date,distance,outside_temp_avg,start_rated_range_km,end_rated_range_km) VALUES
      (24021,24,'2024-08-01','2024-08-01 00:15',10,1,300,295),
      (24022,24,'2024-08-02','2024-08-02 00:15',10,9.9,300,295),
      (24023,24,'2024-08-03','2024-08-03 00:15',10,-1,300,200);`)
  const one = await efficiencyAnalysis(db.read, basic, efficiencySchema.parse(single))
  assert.equal(one.groupBy, 'drive')
  assert.equal(one.rows.length, 1)
  assert.deepEqual(one.totals.baseline, { matchedDrives: 1, distanceKm: 10, observedWhPerKm: 200,
    expectedWhPerKm: 150, changePercent: 33.33, minHistoryDrives: 3, unknownBand: 0, insufficientHistory: 0 })
  assert.doesNotMatch(JSON.stringify(one), /Demo|geofence|address/i)
  const partial = await report({ compareBaseline: true, groupBy: 'temperature' })
  assert.equal(partial.coverage.drives, 5)
  assert.equal(partial.coverage.baselineMatched, 1)
  assert.deepEqual(partial.rows.find(r => r.dimension === '<0')?.baseline, one.totals.baseline)
  assert.deepEqual(partial.rows.find(r => r.dimension === '0–<10')?.baseline,
    { matchedDrives: 0, distanceKm: null, observedWhPerKm: null, expectedWhPerKm: null,
      changePercent: null, minHistoryDrives: 2, unknownBand: 0, insufficientHistory: 1 })
  assert.deepEqual(partial.totals.baseline, { ...one.totals.baseline as object, minHistoryDrives: 2, insufficientHistory: 1 })
  admin(`INSERT INTO drives(id,car_id,start_date,end_date,distance,outside_temp_avg,start_rated_range_km,end_rated_range_km)
    VALUES (24024,24,'2024-08-04','2024-08-04 00:15',10,4,300,280)`)
  const weighted = await report({ compareBaseline: true, bucket: 'week', timeZone: 'America/Halifax' })
  assert.deepEqual(weighted.totals.baseline, { matchedDrives: 2, distanceKm: 30, observedWhPerKm: 133.33,
    expectedWhPerKm: 183.33, changePercent: -27.27, minHistoryDrives: 3, unknownBand: 0, insufficientHistory: 0 })
  assert.deepEqual(weighted.rows[0].baseline, weighted.totals.baseline)
  const withBaseline = { groupBy: 'drive', limit: 1, compareBaseline: true }
  const page = await report(withBaseline)
  assert.ok(page.nextCursor)
  assert.deepEqual((await report({ ...withBaseline, cursor: page.nextCursor })).totals, page.totals)
  await assert.rejects(report({ ...withBaseline, cursor: page.nextCursor, compareBaseline: false }), QueryError)
  const unclassified = await efficiencyAnalysis(db.read, basic, { ...single, driveId: 24100, minDistanceKm: 0 })
  assert.equal((unclassified.totals.baseline as { unknownBand: number }).unknownBand, 1)
  admin('UPDATE drives SET end_rated_range_km=start_rated_range_km WHERE id IN (24010,24011,24012)')
  const zeroRate = await efficiencyAnalysis(db.read, basic, single)
  assert.equal(zeroRate.coverage.baselineMatched, 0)
  assert.equal((zeroRate.totals.baseline as { changePercent: number | null }).changePercent, null)

  // Two nearby outbound pairs across the date line, the opposite direction, then invalid endpoints.
  admin(`INSERT INTO cars(id,efficiency) VALUES(38,0.2);
    INSERT INTO positions(id,car_id,date,latitude,longitude) VALUES
      (38000,38,'2025-01-01',20,179.9997),(38001,38,'2025-01-01',-20,100),
      (38002,38,'2025-02-01',20,-179.9997),(38003,38,'2025-02-01',-20,100.0005),
      (38004,1,'2025-02-03',33,44),(38005,38,'2025-02-03','NaN',99);
    INSERT INTO drives(id,car_id,start_date,end_date,distance,outside_temp_avg,start_rated_range_km,end_rated_range_km,
      start_position_id,end_position_id,start_address_id,end_address_id) VALUES
      (38000,38,'2025-01-01','2025-01-01 00:10',10,-1,300,290,38000,38001,null,24002),
      (38001,38,'2025-02-01','2025-02-01 00:10',10,15,290,285,38002,38003,24001,null),
      (38002,38,'2025-02-02','2025-02-02 00:15',15,21,285,270,38001,38000,null,null),
      (38003,38,'2025-02-03','2025-02-03 00:07',7,null,270,263,38004,38005,null,null);`)
  const requestRoutes = { carId: 38, groupBy: 'route_cluster' as const, start: '2025-01-01T00:00:00Z', end: '2025-03-01T00:00:00Z' }
  const routes = (options: object = {}) => db.snapshot(read =>
    efficiencyAnalysis(read, client, efficiencySchema.parse({ ...requestRoutes, ...options })))
  const clustered = await routes()
  assert.equal(clustered.radiusMeters, 150)
  assert.equal(clustered.rows.length, 3)
  assert.equal(clustered.rows[0].drives, 2)
  assert.equal((clustered.rows[0].rated as Row).whPerKm, 150)
  const a = { latitude: '20.000000', longitude: '179.999700', address: 'Demo road' }
  const b = { latitude: '-20.000000', longitude: '100.000000', address: '[redacted]' }
  assert.deepEqual(clustered.rows.map(r => r.dimension), [{ from: a, to: b }, { from: b, to: a }, null])
  assert.doesNotMatch(JSON.stringify(clustered), /secret=omit|33\.000000|NaN/)
  const quality = clustered.coverage as Row
  assert.deepEqual([quality.missingStart, quality.missingEnd, quality.missingEndpoints, quality.clusteredDrives], [1,1,1,3])
  assert.equal((await routes({ radiusMeters: 10 })).rows.length, 4)
  const seasons = await routes({ splitByTemperature: true, compareBaseline: true, bucket: 'month', timeZone: 'UTC' })
  assert.equal(seasons.rows.length, 4)
  assert.equal((seasons.coverage as Row).missingTemperature, 1)
  assert.deepEqual(seasons.rows.at(-1)?.dimension, { from: a, to: b, temperature: '<0' })
  const warm = seasons.rows.find(r => (r.dimension as Row | null)?.temperature === '10–20')
  assert.deepEqual(warm?.dimension, { from: a, to: b, temperature: '10–20' })
  assert.equal((warm?.rated as Row).whPerKm, 100)
  const oneRoute = await routes({ driveId: 38001, start: undefined, end: undefined })
  assert.equal(oneRoute.rows.length, 1)
  assert.deepEqual((oneRoute.rows[0].dimension as Row).from, { ...a, longitude: '-179.999700' })
  assert.equal((await routes({ carId: 32767 })).rows.length, 0)
  const firstRoute = await routes({ limit: 1 })
  const nextRoute = await routes({ limit: 1, cursor: firstRoute.nextCursor })
  const lastRoute = await routes({ limit: 1, cursor: nextRoute.nextCursor })
  assert.equal(lastRoute.nextCursor, null)
  assert.deepEqual([...firstRoute.rows, ...nextRoute.rows, ...lastRoute.rows], clustered.rows)
  await assert.rejects(routes({ limit: 1, cursor: firstRoute.nextCursor, radiusMeters: 5 }), QueryError)
  await assert.rejects(efficiencyAnalysis(async () => [{ origin: Array.from({ length: 8193 }, (_, i) => i) }],
    client, requestRoutes), /8192 drives/)

  const trips = await tripGroups(db.read, client, window)
  assert.equal(trips.rows.length, 3)
  assert.deepEqual(trips.totals, { trips:3, driveCount:4, stopCount:1, distanceKm:32.5,
    totalKwh:4.02, drivingSeconds:3299.899998, stopSeconds:1200 })
  const longest = await tripGroups(db.read, client, { ...window, topOutliers:2 })
  assert.deepEqual(longest.outliers!.map(r => r.distanceKm), [30,2])
  assert.deepEqual(longest.totals, trips.totals)
  assert.deepEqual((await tripGroups(db.read, client, { ...window, includeRows:false })).totals, trips.totals)
  const delivery = trips.rows[2]
  assert.deepEqual(delivery.driveIds, [24001, 24002])
  assert.equal(delivery.stopCount, 1)
  assert.equal(delivery.drivingSeconds, 2400)
  assert.equal(delivery.stopSeconds, 1200)
  assert.equal(delivery.totalKwh, 4)
  assert.equal(delivery.distanceKm, 30)
  assert.deepEqual(delivery.startPlace, { addressId: 24001, address: 'Demo road' })
  assert.deepEqual(delivery.endPlace, { geofenceId: 24001, name: 'Demo depot' })
  const split = await tripGroups(db.read, basic, { ...window, maxGapMinutes: 19 })
  assert.equal(split.rows.length, 4)
  assert.doesNotMatch(JSON.stringify(split), /Place|Demo|geofenceId/)
  const hops = await tripGroups(db.read, basic, { carId: 24, start: '2025-01-03T00:00:00Z', end: '2025-01-04T00:00:00Z', maxGapMinutes: 15 })
  assert.equal(hops.rows.length, 1)
  assert.equal(hops.rows[0].stopCount, 29)
  assert.equal(hops.rows[0].totalKwh, 3)
  admin(`INSERT INTO drives(id,car_id,start_date,end_date,distance)
    SELECT 100000+i,24,t,t+interval '30 seconds',0.5
    FROM (SELECT i, TIMESTAMP '2025-01-05' + i*interval '1 minute' +
      (i/1100)*interval '30 minutes' AS t FROM generate_series(0,2199) i) batch`)
  const many = { carId: 24, start: '2025-01-05T00:00:00Z', end: '2025-01-07T00:00:00Z' }
  const newest = await tripGroups(db.read, basic, many)
  assert.equal(newest.totals.driveCount, 2200)
  assert.equal((await tripGroups(db.read, basic, { ...many, maxGapMinutes:40, includeRows:false })).totals.driveCount, 2200)
  await assert.rejects(tripGroups(db.read, basic, { ...many, topOutliers:2 }), /result budget/)
  assert.equal(newest.rows.length, 1)
  assert.equal(newest.rows[0].driveCount, 1100)
  assert.ok(newest.nextCursor)
  const oldest = await tripGroups(db.read, basic, { ...many, cursor: newest.nextCursor })
  assert.equal(oldest.nextCursor, null)
  assert.equal(new Set([...newest.rows[0].driveIds as number[], ...oldest.rows[0].driveIds as number[]]).size, 2200)
  await assert.rejects(tripGroups(db.read, basic, { ...many, maxGapMinutes: 40 }), /2,000 drives/)
  const p1 = await tripGroups(db.read, client, { ...window, limit: 2 })
  assert.ok(p1.nextCursor)
  const p2 = await tripGroups(db.read, client, { ...window, limit: 2, cursor: p1.nextCursor })
  assert.deepEqual(p2.rows, [delivery])
  assert.equal(p2.nextCursor, null)

  const dir = join(root, 'tags')
  mkdirSync(dir, { mode: 0o700 })
  const store = await TagStore.open(dir, true)
  assert.equal(statSync(join(dir, 'drive_tags.sqlite')).mode & 0o777, 0o600)
  const request = tagSchema.parse({ carId: 24, driveIds: delivery.driveIds, tag: 'delivery', note: 'Demo jobs' })
  const change = (patch: object = {}) => store.change(db.read, access, tagSchema.parse({ ...request, ...patch }))
  try {
    await assert.rejects(change({ driveIds: [24005] }), QueryError)
    await assert.rejects(change({ driveIds: [24001, 1] }), QueryError)
    await assert.rejects(store.change(db.read, { client: basic, valid: () => true }, request), QueryError)
    const preview = await change()
    assert.ok('confirmToken' in preview)
    assert.equal((await store.summary(db.read, client, window)).rows[0].tag, null)
    const confirmToken = preview.confirmToken
    await assert.rejects(change({ confirmToken, note: 'Different' }), QueryError)
    assert.deepEqual(await change({ confirmToken }), { applied: true, carId: 24, driveIds: [24001,24002], tag: 'delivery', changed: 2 })
    await assert.rejects(change({ confirmToken }), QueryError)
    const tagged = await tripGroups(db.read, client, { ...window, maxGapMinutes: 5 }, store)
    assert.equal(tagged.rows.filter(r => JSON.stringify(r.tags).includes('Demo jobs')).length, 2)
    const totals = await store.summary(db.read, client, window)
    assert.equal(totals.rateSource, 'paired_charges')
    assert.equal(totals.rows[0].tag, 'delivery')
    assert.equal(totals.rows[0].estimatedCost, '1.00')
    assert.equal(totals.rows[0].drivingSeconds, 2400)
    assert.equal(totals.rows[0].distanceMi, 18.641136)
    assert.equal(totals.rows[1].tag, null)
    const other = await store.summary(db.read, { ...client, id: 'other' }, window)
    assert.equal(other.rows.length, 1)
    assert.equal(other.rows[0].tag, null)
    assert.equal((await store.summary(db.read, client, { ...window, ratePerKwh: '0.1250' })).rows[0].estimatedCost, '0.50')
    const stale = await change()
    const clear = await change({ tag: null, note: undefined })
    assert.ok('confirmToken' in stale && 'confirmToken' in clear)
    await change({ tag: null, note: undefined, confirmToken: clear.confirmToken })
    await assert.rejects(change({ confirmToken: stale.confirmToken }), QueryError)
    assert.equal((await store.summary(db.read, client, window)).rows.length, 1)
    admin(`INSERT INTO drives(id,car_id,start_date,end_date,distance,start_rated_range_km,end_rated_range_km)
      VALUES (24997,24,'2025-01-01 00:02','2025-01-01 00:06',200,500,100),
        (24998,24,'2025-01-01 00:07','infinity',30,150,140);
      INSERT INTO charging_processes(id,car_id,start_date,end_date,charge_energy_added,cost) VALUES
        (24998,24,'2025-01-01 03:50','infinity',20,100);`)
    await assert.rejects(change({ driveIds: [24998] }), QueryError)
    const overlap = await report()
    assert.equal(overlap.coverage.ratedMatched, 2)
    assert.equal((await tripGroups(db.read, client, window)).coverage.overlapping, 1)
    const audit = await store.summary(db.read, client, window)
    assert.equal(audit.coverage.overlapping, 1)
    assert.equal(audit.coverage.openOrInvalidDrives, 2)
    assert.equal(audit.rows[0].distanceKm, 32.5)
    assert.equal(Number(audit.ratePerKwh), 0.25)
  } finally { store.close() }
  const locked = await TagStore.open(dir, false)
  try { await assert.rejects(locked.change(db.read, access, request), QueryError) } finally { locked.close() }
}
