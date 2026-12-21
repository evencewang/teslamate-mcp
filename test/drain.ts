import assert from 'node:assert/strict'
import type { Principal } from '../src/auth.ts'
import type { Database } from '../src/db.ts'
import { drainSchema, unobservedSeconds, vampireDrain } from '../src/drain.ts'
import { QueryError } from '../src/query.ts'

export async function testDrain(db: Database, admin: (sql: string) => string) {
  const client: Principal = { id: 'drain', digest: '4'.repeat(64), expiresAt: Number.MAX_SAFE_INTEGER, scopes: ['history'] }
  const owner: Principal = { ...client, scopes: ['history', 'location'] }
  const at = (time: string) => '2020-04-11T' + time + ':00Z'
  const q = { carId: 22, start: at('00:00'), end: at('04:00') }
  for (const fields of [{ minParkedMinutes: -1 }, { range: 'x' }, { geofenceId: 0 }, { raw: true }, { limit: 101 },
    { topOutliers: 0 }, { topOutliers: 11 }, { topOutliers: 2.5 }, { topOutliers: 2, cursor: 'bad' },
    { topOutliers: 1, includeRows: true }, { topOutliers: 1, limit: 2 }, { includeRows: false, limit: 1 },
    { includeRows: false, cursor: 'bad' }, { includeRows: 'false' }]) {
    assert(!drainSchema.safeParse({ ...q, ...fields }).success)
  }
  assert.equal(unobservedSeconds({ seconds: 1, asleep: 0.7, online: 0.3, offline: 0 }), 0)
  assert.equal(unobservedSeconds({ seconds: 0.800001, asleep: 0.1, online: 0.2, offline: 0.5 }), 0.000001)
  await assert.rejects(vampireDrain(db.read, client, { ...q, geofenceId: 22001 }), QueryError)
  await assert.rejects(vampireDrain(db.read, client, { ...q, end: q.start }), QueryError)
  await assert.rejects(vampireDrain(db.read, { ...client, scopes: ['summary'] }, q), QueryError)

  admin(`INSERT INTO public.cars (id, efficiency) VALUES (22, 0.2), (22000, 0.2);
    INSERT INTO public.positions (id,car_id,date,drive_id,odometer,battery_level,usable_battery_level,is_climate_on) VALUES
      (22001,22,'2020-04-11 00:00',22001,100,80,80,false),
      (22002,22,'2020-04-11 02:00',NULL,100,79,79,true),
      (22003,22,'2020-04-11 04:00',22003,100,89,89,false),
      (22004,22,'2020-04-11 00:30',NULL,100,NULL,NULL,true),
      (22005,22,'2020-04-11 03:15',NULL,100,NULL,NULL,false),
      (22006,22000,'2020-04-11 03:20',NULL,100,NULL,NULL,true),
      (22007,22,'2020-04-11 09:00',22007,110,75,70,NULL),
      (22008,22,'2020-04-11 09:05',22007,120,70,70,NULL),
      (22009,22,'2020-04-11 10:05',22008,120,71,71,NULL);
    INSERT INTO public.drives (id,car_id,start_date,end_date,start_position_id,end_position_id,
        start_rated_range_km,end_rated_range_km,start_ideal_range_km,end_ideal_range_km,start_geofence_id,end_geofence_id,
        start_km,end_km) VALUES
      (22001,22,'2020-04-10 23:30','2020-04-11 00:00',NULL,22001,NULL,400,NULL,440,NULL,22001,NULL,100),
      (22003,22,'2020-04-11 04:00','2020-04-11 04:30',22003,NULL,449,440,498,NULL,22002,NULL,100,110),
      (22004,22,'2020-04-11 06:00','2020-04-11 06:30',NULL,NULL,NULL,100,NULL,NULL,NULL,NULL,NULL,NULL),
      (22007,22,'2020-04-11 09:00','2020-04-11 09:05',22007,22008,375,350,NULL,NULL,NULL,NULL,110,120),
      (22008,22,'2020-04-11 10:05','2020-04-11 10:15',22009,NULL,355,340,NULL,NULL,NULL,NULL,120,130),
      (22009,22,'2020-04-11 11:15','2020-04-11 11:30',NULL,NULL,310,300,NULL,NULL,NULL,NULL,131,140),
      (22010,22,'2020-04-11 13:30','2020-04-11 14:00',NULL,NULL,298,285,NULL,NULL,NULL,NULL,140,150),
      (22011,22,'2020-04-11 15:00','2020-04-11 15:05',NULL,NULL,280,275,NULL,NULL,NULL,NULL,150,160);
    INSERT INTO public.charging_processes (id,car_id,start_date,end_date,position_id,start_battery_level,
        end_battery_level,start_rated_range_km,end_rated_range_km,start_ideal_range_km,end_ideal_range_km) VALUES
      (22002,22,'2020-04-11 02:00','2020-04-11 03:00',22002,79,90,398,450,436,500),
      (22005,22,'2020-04-11 05:00','2020-04-11 08:00',NULL,85,NULL,430,NULL,NULL,NULL),
      (22006,22,'2020-04-11 12:30',NULL,NULL,59,NULL,295,NULL,NULL,NULL),
      (22012,22000,'2020-04-11 00:30',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
    INSERT INTO public.charges (id,charging_process_id,date,battery_level,usable_battery_level,rated_battery_range_km)
      VALUES (22001,22005,'2020-04-11 08:00',76,76,380);
    INSERT INTO public.states (id,car_id,state,start_date,end_date) VALUES
      (22001,22,'asleep','2020-04-10 23:00','2020-04-11 01:30'),
      (22002,22,'online','2020-04-11 01:00','2020-04-11 01:30'),
      (22003,22,'offline','2020-04-11 01:45',NULL),
      (22004,22000,'online','2020-04-11 01:30','2020-04-11 01:45')`)

  const first = await vampireDrain(db.read, client, { ...q, limit: 1 })
  assert.deepEqual(first.totals, {
    intervals: 2, parkedSeconds: 10800, percentLost: 2, rangeLostKm: 3, energyLostKwh: 0.6,
    percentPerDay: 16, kmPerDay: 24, whPerHour: 200,
    stateSeconds: { asleep: 3600, online: 1800, offline: 4500, unobserved: 900, suspended: null },
    climateSamples: 2, climateOnObserved: true, sentryMode: null, preconditioning: null,
  })
  assert(!JSON.stringify(first).includes('geofence'))
  assert.equal(first.rows[0].start, at('03:00'))
  assert.equal(first.rows[0].climateOnObserved, false)
  assert.ok(first.nextCursor)
  const second = await vampireDrain(db.read, client, { ...q, limit: 1, cursor: first.nextCursor })
  assert.deepEqual(second.totals, first.totals)
  assert.equal(second.rows[0].start, q.start)
  assert.equal(second.nextCursor, null)
  const totals = await vampireDrain(db.read, client, { ...q, includeRows: false })
  assert.deepEqual(totals.totals, first.totals)
  assert.deepEqual(totals.rows, [])
  assert.equal(totals.nextCursor, null)
  const ranked = await vampireDrain(db.read, client, drainSchema.parse({ ...q, topOutliers: 1, includeRows: false }))
  assert.equal(ranked.outliers!.length, 1)
  assert.equal(ranked.outliers![0].start, at('03:00'))
  assert.deepEqual(ranked.coverage, first.coverage)
  assert.equal(ranked.nextCursor, null)
  assert(!JSON.stringify(ranked).includes('geofence'))
  const top = await vampireDrain(db.read, owner, { ...q, topOutliers: 2 })
  assert.deepEqual(top.outliers!.map(r => r.geofenceId), [22002, 22001])
  admin('UPDATE public.charging_processes SET start_rated_range_km=395 WHERE id=22002')
  assert.equal((await vampireDrain(db.read, client, { ...q, topOutliers: 1 })).outliers![0].start, q.start)
  admin('UPDATE public.positions SET odometer=NULL WHERE id=22002')
  assert.deepEqual((await vampireDrain(db.read, client, { ...q, topOutliers: 2 })).outliers, [])
  admin(`UPDATE public.charging_processes SET start_rated_range_km=398 WHERE id=22002;
    UPDATE public.positions SET odometer=100 WHERE id=22002`)
  await assert.rejects(vampireDrain(db.read, owner, { ...q, limit: 1, cursor: first.nextCursor }), QueryError)
  const filtered = await vampireDrain(db.read, owner, { ...q, geofenceId: 22001, range: 'ideal' })
  assert.equal(filtered.rows[0].geofenceId, 22001)
  assert.equal(filtered.totals.intervals, 1)
  assert.equal(filtered.totals.rangeLostKm, 4)
  const clipped = await vampireDrain(db.read, client, { ...q, start: at('00:01'), end: at('03:59') })
  assert.equal(clipped.rows.length, 0)
  assert.equal(clipped.totals.energyLostKwh, null)
  const nested = await vampireDrain(db.read, client, { ...q, start: at('04:30'), end: at('09:00') })
  assert.equal(nested.coverage.tooShort, 1)
  assert.equal(nested.rows.length, 1)
  assert.equal(nested.rows[0].start, at('08:00'))
  assert.equal(nested.rows[0].reducedUsable, true)
  assert.equal(nested.totals.percentLost, 1)
  assert.equal(nested.totals.rangeLostKm, null)
  assert.equal(nested.totals.climateOnObserved, null)
  const mixed = await vampireDrain(db.read, client, { ...q, end: at('09:00') })
  assert.equal(mixed.totals.percentPerDay, 18)
  assert.equal(mixed.totals.kmPerDay, 24)
  assert.equal(mixed.totals.whPerHour, 200)
  const invalid = await vampireDrain(db.read, client, { ...q, start: at('09:05'), end: at('17:00') })
  assert.equal(invalid.rows.length, 1)
  assert.equal(invalid.rows[0].rangeGain, true)
  assert.equal(invalid.rows[0].percentGain, true)
  assert.equal(invalid.coverage.movement, 1)
  assert.equal(invalid.coverage.incomplete, 1)
  assert.equal(invalid.coverage.openEvents, 1)
  assert.equal(invalid.totals.percentPerDay, null)
  assert.equal(invalid.totals.whPerHour, null)

  admin(`UPDATE public.cars SET efficiency = 'NaN' WHERE id = 22;
    UPDATE public.drives SET end_rated_range_km = 'NaN' WHERE id = 22001;
    UPDATE public.states SET end_date = start_date WHERE car_id = 22;
    UPDATE public.charging_processes SET geofence_id = 22003, end_rated_range_km = 449 WHERE id = 22002`)
  const partial = await vampireDrain(db.read, owner, q)
  assert.equal(partial.totals.rangeLostKm, 0)
  assert.equal(partial.coverage.rangeSeconds, 3600)
  assert.equal(partial.totals.energyLostKwh, null)
  assert.equal(partial.coverage.missingOrInvalidEfficiency, 1)
  assert.equal(partial.coverage.missingOrInvalidRange, 1)
  assert.equal(partial.totals.stateSeconds.unobserved, 10800)
  assert(partial.rows.every(r => r.geofenceId === null))
}
