import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createKey } from '../src/auth.ts'
import { costSchema, fenceSchema, LocalWriter } from '../src/corrections.ts'
import type { DatabaseConfig } from '../src/db.ts'
import { QueryError } from '../src/query.ts'

export function setupWriters(database: DatabaseConfig, admin: (sql: string) => string, root: string) {
  admin(`CREATE EXTENSION cube;
    CREATE EXTENSION earthdistance;
    CREATE SEQUENCE public.geofences_id_seq START 50000 OWNED BY public.geofences.id;
    ALTER TABLE public.geofences ALTER COLUMN id SET DEFAULT nextval('public.geofences_id_seq');
    INSERT INTO cars(id,efficiency) VALUES (25,0.15),(26,0.16);
    INSERT INTO positions(id,car_id,date,latitude,longitude) VALUES
      (25000,25,'2025-02-01',0.02,0.02),(25001,25,'2025-02-01',0.02,0.020100),
      (26000,26,'2025-02-01',0.02,0.020200),(26001,26,'2025-02-01',0.1,0.2);
    INSERT INTO geofences(id,name,latitude,longitude,radius) VALUES (25000,'Backup',0.02,0.020500,100);
    INSERT INTO drives(id,car_id,start_date,end_date,start_position_id,end_position_id,start_geofence_id,end_geofence_id)
    VALUES(25000,25,'2025-02-01','2025-02-01 01:00',25000,25001,25000,25000),
      (26000,26,'2025-02-01','2025-02-01 01:00',26000,26001,25000,null);
    INSERT INTO charging_processes(id,car_id,start_date,end_date,charge_energy_added,charge_energy_used,cost,position_id,geofence_id) VALUES
      (25000,25,'2025-02-01 01:00','2025-02-01 02:00',9,10,null,25001,25000),
      (25001,25,'2025-02-01 02:00','2025-02-01 03:00',12.50,10,null,null,25000),
      (25002,25,'2025-02-01 03:00','2025-02-01 04:00',3,null,null,null,25000),
      (25003,25,'2025-02-01 04:00',null,4,6,null,null,25000),
      (25004,25,'2025-02-01 05:00','2025-02-01 06:00',4,6,0.00,null,25000),
      (25005,25,'2025-02-01 06:00','2025-02-01 07:00',null,null,null,null,25000),
      (25006,25,'2025-02-01 07:00','2025-02-01 08:00',null,99,null,null,null),
      (25007,25,'2025-02-02','2025-02-02 01:00',12,18,null,null,25000),
      (26000,26,'2025-02-01 02:00','2025-02-01 03:00',9,10,null,null,25000);`)
  const password = (kind: 'cost' | 'geofence') => {
    admin(execFileSync(process.execPath, ['scripts/writer-grants.ts', kind], { encoding: 'utf8' }))
    const role = 'teslamate_mcp_' + kind
    assert.equal(admin(`SELECT rolcanlogin FROM pg_roles WHERE rolname='${role}'`), 'f')
    admin('ALTER ROLE ' + role + ' LOGIN')
    const file = join(root, kind + '.secret')
    writeFileSync(file, randomBytes(24).toString('hex'), { mode: 0o600 })
    return file
  }
  const files = { enabled: true as const, costPasswordFile: password('cost'), geofencePasswordFile: password('geofence') }
  const writer = new LocalWriter(database, files)
  return { writer, files }
}

export async function testCorrections(writer: LocalWriter, admin: (sql: string) => string) {
  const access = { client: { id: 'writer', ...createKey('writer', ['history','location','cost:write','geofence:write'], 1).record },
    valid: () => true }
  const single = { sessionId: 25000, carId: 25, cost: '4.38' }
  const charge = (patch: object = {}) => writer.charge(access, costSchema.parse({ ...single, ...patch }))
  const lookup = (id: number) => admin('SELECT coalesce(cost::text, \'missing\') FROM charging_processes WHERE id=' + id)
  const noGrants = { ...access, client: { ...access.client, scopes: ['history'] as ['history'] } }
  await assert.rejects(writer.charge(noGrants, single), QueryError)
  for (const sessionId of [25003,25004,26000]) await assert.rejects(charge({ sessionId }), QueryError)
  const preview = await charge()
  assert.ok('confirmToken' in preview)
  assert.equal(lookup(25000), 'missing')
  const confirmToken = preview.confirmToken
  await assert.rejects(charge({ confirmToken, cost: '4.39' }), QueryError)
  await assert.rejects(writer.charge({ ...access, valid: () => false }, { ...single, confirmToken }), QueryError)
  const applied = await charge({ confirmToken })
  assert.ok(applied.applied)
  assert.equal(lookup(25000), '4.38')
  await assert.rejects(charge({ confirmToken }), QueryError)
  const pending = await charge({ sessionId: 25006 })
  assert.ok('confirmToken' in pending)
  let checks = 0
  await assert.rejects(writer.charge({ ...access, valid: () => ++checks < 3 },
    { ...single, sessionId: 25006, confirmToken: pending.confirmToken }), QueryError)
  assert.equal(lookup(25006), 'missing')
  const bulk = { carId: 25, start: '2025-02-01T00:00:00Z', end: '2025-02-02T00:00:00Z', geofenceId: 25000, ratePerKwh: '0.1234' }
  const costs = (confirmToken?: string) => writer.charge(access, costSchema.parse({ ...bulk, confirmToken }))
  const original = await costs()
  assert.ok('confirmToken' in original)
  assert.deepEqual(original.coverage, { missing: 3, eligible: 2, missingOrInvalidEnergy: 1 })
  admin('UPDATE charging_processes SET charge_energy_used=4 WHERE id=25002')
  await assert.rejects(costs(original.confirmToken), QueryError)
  assert.equal(lookup(25001), 'missing')
  const review = await costs()
  assert.ok('confirmToken' in review)
  assert.equal((await costs(review.confirmToken)).applied, true)
  assert.equal(lookup(25001), '1.54')
  assert.equal(lookup(25002), '0.49')
  assert.equal(lookup(25004), '0.00')
  for (const id of [25003,25005,25006,25007,26000]) assert.equal(lookup(id), 'missing')
  admin('GRANT UPDATE (charge_energy_used) ON public.charging_processes TO teslamate_mcp_cost')
  await assert.rejects(charge({ sessionId: 25006 }), /Unsafe correction role/)
  admin('REVOKE UPDATE (charge_energy_used) ON public.charging_processes FROM teslamate_mcp_cost')

  const fence = { name: 'Example depot', latitude: 0.02, longitude: 0.02, radiusMeters: 100,
    billingType: 'per_kwh', costPerUnit: '0.1444', sessionFee: '1.00' }
  const save = (patch: object = {}) => writer.geofence(access, fenceSchema.parse({ ...fence, ...patch }))
  await assert.rejects(writer.geofence(noGrants, fenceSchema.parse(fence)), QueryError)
  await assert.rejects(save({ id: 999999 }), QueryError)
  admin('CREATE ROLE unrelated_fixture; GRANT CREATE ON SCHEMA public TO unrelated_fixture')
  await assert.rejects(save(), /protected public schema/)
  admin('REVOKE CREATE ON SCHEMA public FROM unrelated_fixture')
  const proposal = await save()
  assert.ok('confirmToken' in proposal)
  assert.equal(admin("SELECT count(*) FROM geofences WHERE name='Example depot'"), '0')
  assert.deepEqual(proposal.impact, { affectedCars: 2, driveStarts: 2, driveEnds: 1, charges: 1 })
  admin('UPDATE drives SET end_geofence_id=NULL WHERE id=25000')
  await assert.rejects(save({ confirmToken: proposal.confirmToken }), QueryError)
  assert.equal(admin("SELECT count(*) FROM geofences WHERE name='Example depot'"), '0')
  const approved = await save()
  assert.ok('confirmToken' in approved)
  const saved = await save({ confirmToken: approved.confirmToken })
  assert.equal(saved.applied, true)
  assert.equal(saved.id, 50000)
  assert.equal(admin('SELECT start_geofence_id FROM drives WHERE id=26000'), '50000')
  assert.equal(admin('SELECT end_geofence_id FROM drives WHERE id=25000'), '50000')
  assert.equal(admin('SELECT geofence_id FROM charging_processes WHERE id=25000'), '50000')
  assert.equal(lookup(25000), '4.38')
  await assert.rejects(save({ confirmToken: approved.confirmToken }), QueryError)
  const moved = { id: saved.id, latitude: 0.1, longitude: 0.2, billingType: 'per_minute', costPerUnit: 0.5 }
  admin('UPDATE drives SET start_position_id=NULL WHERE id=26000')
  await assert.rejects(save(moved), /unresolved historical positions/)
  admin('UPDATE drives SET start_position_id=26000 WHERE id=26000')
  const move = await save(moved)
  assert.ok('confirmToken' in move)
  assert.equal(move.impact.affectedCars, 2)
  admin('REVOKE UPDATE (geofence_id) ON public.charging_processes FROM teslamate_mcp_geofence')
  await assert.rejects(save({ ...moved, confirmToken: move.confirmToken }), /permission denied|Unsafe correction role/)
  assert.equal(admin('SELECT start_geofence_id FROM drives WHERE id=26000'), '50000')
  assert.equal(admin('SELECT billing_type FROM geofences WHERE id=50000'), 'per_kwh')
  admin('GRANT UPDATE (geofence_id) ON public.charging_processes TO teslamate_mcp_geofence')
  const fresh = await save(moved)
  assert.ok('confirmToken' in fresh)
  assert.equal((await save({ ...moved, confirmToken: fresh.confirmToken })).applied, true)
  assert.equal(admin('SELECT start_geofence_id FROM drives WHERE id=26000'), '25000')
  assert.equal(admin('SELECT end_geofence_id FROM drives WHERE id=26000'), '50000')
  assert.equal(admin('SELECT geofence_id FROM charging_processes WHERE id=25000'), '25000')
  assert.equal(admin('SELECT billing_type, cost_per_unit, session_fee FROM geofences WHERE id=50000'), 'per_minute|0.5000|1.00')
  assert.equal(lookup(25000), '4.38')
}
