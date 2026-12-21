import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createKey } from '../src/auth.ts'
import { Confirmations } from '../src/changes.ts'
import { configSchema } from '../src/config.ts'
import { costSchema, fenceSchema, LocalWriter } from '../src/corrections.ts'
import { efficiencySchema } from '../src/drives.ts'
import { tagSchema, TagStore } from '../src/tags.ts'
import { tripsSchema } from '../src/trips.ts'
import { QueryError } from '../src/query.ts'

const database = { host: '127.0.0.1', port: 5432, tls: false, database: 'ignored', password: 'a'.repeat(32) }
const range = { carId: 1, start: '2024-01-01T00:00:00.000001Z', end: '2024-01-01T00:00:00.000002Z' }
const makeAccess = (id: string) => ({ client: { id, ...createKey(id, ['history','location','cost:write','geofence:write'], 1).record }, valid: () => true })

test('extra grants require history, explicit tag access and permission to see a fence', () => {
  for (const grants of [['summary','cost:write'], ['live','cost:write'], ['live','tags:read'], ['history','tags:write'],
    ['history','geofence:write'], ['location','geofence:write'], ['history','write'], ['history','tags:read','tags:read']]) {
    assert.throws(() => createKey('client', grants, 1))
  }
  for (const grants of [['history','cost:write'], ['history','tags:read'], ['history','tags:read','tags:write'],
    ['history','location','geofence:write']]) assert.doesNotThrow(() => createKey('client', grants, 1))
  const base = { clientsDir: '/tmp/fixture', database }
  const localWrites = { enabled: true, costPasswordFile: '/tmp/mock' }
  const https = { authority: 'fixture.invalid', certificateFile: '/tmp/mock.crt', keyFile: '/tmp/mock.key' }
  assert.ok(configSchema.safeParse({ ...base, localWrites }).success)
  assert.ok(!configSchema.safeParse({ ...base, localWrites, https }).success)
  for (const patch of [{ enabled: false }, { enabled: undefined }, { costPasswordFile: 'not-absolute' },
    { costPasswordFile: undefined }, { geofencePasswordFile: localWrites.costPasswordFile }, { user: 'postgres' }]) {
    assert.ok(!configSchema.safeParse({ ...base, localWrites: { ...localWrites, ...patch } }).success)
  }
  assert.equal(configSchema.parse({ ...base, tags: { directory: '/tmp/tags' } }).tags?.writable, false)
})

test('strict report and mutation schemas reject extra inputs, wrong modes, secrets and precision loss', () => {
  for (const patch of [{ groupBy: 'avg(temperature)' }, { bucket: 'year' }, { timeZone: 'Bad/Zone' },
    { minDistanceKm: -1 }, { minDistanceKm: NaN }, { limit: 101 }, { start: '2025-02-01' }, { sql: 'ignored' }]) {
    assert.ok(!efficiencySchema.safeParse({ ...range, ...patch }).success)
  }
  for (const maxGapMinutes of [-1, 0.2, 1441, '20']) assert.ok(!tripsSchema.safeParse({ ...range, maxGapMinutes }).success)
  const single = { carId: 1, sessionId: 2, cost: '1.25' }
  const many = { ...range, ratePerKwh: 0.125 }
  for (const input of [single, many, { ...single, cost: 0 }]) assert.ok(costSchema.safeParse(input).success)
  for (const input of [{ ...single, cost: '1.005' }, { ...single, cost: 0.005 }, { ...single, cost: -1 },
    { ...single, cost: '1e4' }, { ...many, ratePerKwh: '1.22222' }, { ...many, sessionId: 2 },
    { ...many, cost: 0 }, { ...single, confirmToken: 'yes' }, { ...single, geofenceId: 1 }, { ...single, overwrite: true }]) {
    assert.ok(!costSchema.safeParse(input).success)
  }
  const geo = { name: 'Test area', latitude: 1, longitude: 2, radiusMeters: 1 }
  for (const patch of [{ radiusMeters: 0 }, { radiusMeters: 5000 }, { latitude: 90.1 }, { longitude: 180.1 },
    { latitude: 1.1111111 }, { name: '   ' }, { name: 'token=hidden' }, { costPerUnit: '2.0000' },
    { billingType: 'per_minute' }, { sessionFee: '1.004' }, { id: 0 }]) assert.ok(!fenceSchema.safeParse({ ...geo, ...patch }).success)
  const tag = { carId: 1, driveIds: [1,2], tag: 'business' }
  for (const patch of [{ driveIds: [] }, { driveIds: [1,1] }, { tag: 'business,personal' }, { tag: null, note: 'ambiguous' },
    { note: '😀'.repeat(200) }, { note: 'password=example' }, { note: 'Bearer example' }, { clientId: 'other' }]) {
    assert.ok(!tagSchema.safeParse({ ...tag, ...patch }).success)
  }
})

test('one-use previews bind the precise key, scope, request, database state and five-minute lifetime', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const checks = new Confirmations()
  const a = makeAccess('writer'), b = makeAccess('other'), rotated = makeAccess('writer')
  const input = { confirmToken: undefined, carId: 1, sessionId: 2, cost: '1.25' }
  const pending = checks.check(a, 'cost:write', input, [1,2])
  assert.ok(pending)
  const use = { ...input, confirmToken: pending.confirmToken }
  for (const other of [b, rotated, { ...a, valid: () => false }]) {
    assert.throws(() => checks.check(other, 'cost:write', use, [1,2]), QueryError)
  }
  assert.throws(() => checks.check(a, 'geofence:write', use, [1,2]), QueryError)
  assert.throws(() => checks.check(a, 'cost:write', use, [1]), QueryError)
  assert.equal(checks.check(a, 'cost:write', use, [1,2]), undefined)
  assert.throws(() => checks.check(a, 'cost:write', use, [1,2]), QueryError)
  const next = checks.check(a, 'cost:write', input, [1,2])
  assert.ok(next)
  t.mock.timers.tick(300_000)
  assert.throws(() => checks.check(a, 'cost:write', { ...input, confirmToken: next.confirmToken }, [1,2]), QueryError)
})

test('tag storage rejects symlinks and loose permissions, writer files require separate secrets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tmcp-writers-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = join(root, 'cost'), b = join(root, 'geo')
  writeFileSync(a, 'b'.repeat(32), { mode: 0o600 })
  writeFileSync(b, 'b'.repeat(32), { mode: 0o600 })
  const writer = new LocalWriter(database, { enabled: true, costPasswordFile: a, geofencePasswordFile: b })
  const access = makeAccess('writer')
  await assert.rejects(writer.charge(access, { carId: 1, sessionId: 1, cost: 0 }), /independent/)
  await assert.rejects(writer.charge({ ...access, client: { ...access.client, scopes: ['history','cost:write'] } },
    { ...range, ratePerKwh: 1, geofenceId: 1 }), /Location/)
  symlinkSync(a, join(root, 'drive_tags.sqlite'))
  await assert.rejects(TagStore.open(root, true))
  chmodSync(root, 0o755)
  await assert.rejects(TagStore.open(root, false), /private directory/)
})
