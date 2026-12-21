import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { authenticate, createKey, readPrivate } from '../src/auth.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tmcp-keys-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'clients')
  mkdirSync(dir, { mode: 0o700 })
  const cli = (status: number, action: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../src/keys.ts', import.meta.url)),
      action, dir, ...args], { encoding: 'utf8', timeout: 10000 })
    assert.equal(result.status, status)
    assert.equal(result.stdout.length, 0)
    assert.ok(!result.stderr.includes(root) && !/tmcp_|[a-f0-9]{64}/.test(result.stderr))
  }
  return { root, dir, cli, entry: join(dir, 'alpha.json'), file: join(root, 'alpha.token') }
}

test('CLI issues private independent keys, rotates atomically and revokes without restart', t => {
  const { root, dir, cli, entry, file } = fixture(t)
  const newer = join(root, 'replacement.token')
  const other = join(root, 'other.token')
  cli(0, 'issue', 'alpha', 'history,location', file)
  cli(0, 'issue', 'beta', 'live', other)
  const first = readPrivate(file).trim()
  const second = readPrivate(other).trim()
  assert.ok(/^tmcp_alpha\.[\w-]{43}$/.test(first))
  for (const path of [entry, file]) assert.equal(statSync(path).mode & 0o777, 0o600)
  const saved = readPrivate(entry)
  assert.ok(!saved.includes(first) && saved.includes(createHash('sha256').update(first).digest('hex')))
  assert.deepEqual(authenticate(dir, first)?.scopes, ['history', 'location'])
  assert.ok(!authenticate(dir, first.replace('alpha', 'beta')))
  cli(1, 'issue', 'alpha', 'live', newer)
  assert.ok(!existsSync(newer))
  cli(1, 'rotate', 'alpha', 'live', other)
  assert.ok(authenticate(dir, first) && readPrivate(other).trim() === second)
  cli(0, 'rotate', 'alpha', 'live,operations', newer, '1')
  const next = readPrivate(newer).trim()
  assert.ok(next !== first && !authenticate(dir, first))
  assert.deepEqual(authenticate(dir, next)?.scopes, ['live', 'operations'])
  cli(0, 'revoke', 'alpha')
  assert.ok(!existsSync(entry) && !authenticate(dir, next))
  assert.deepEqual(authenticate(dir, second)?.scopes, ['live'])
})

test('reports requires one exclusive grant and a valid vehicle on issue and rotation', t => {
  const { dir, cli, entry, file, root } = fixture(t)
  const newer = join(root, 'next.token')
  for (const id of [undefined, 0, -1, 1.5, 32768, NaN]) {
    assert.throws(() => createKey('alpha', ['reports'], 1, id))
  }
  for (const grants of [['history'], ['reports', 'history'], ['reports', 'summary'], ['reports', 'live']]) {
    assert.throws(() => createKey('alpha', grants, 1, 1))
  }
  cli(1, 'issue', 'alpha', 'reports', file, '1')
  cli(1, 'issue', 'alpha', 'reports', file, '1', '0x1')
  cli(0, 'issue', 'alpha', 'reports', file, '1', '32767')
  const first = readPrivate(file).trim()
  assert.equal(authenticate(dir, first)?.reportCarId, 32767)
  cli(1, 'rotate', 'alpha', 'reports', newer, '1')
  cli(0, 'rotate', 'alpha', 'reports', newer, '1', '1')
  const next = readPrivate(newer).trim()
  assert.ok(!authenticate(dir, first))
  assert.equal(authenticate(dir, next)?.reportCarId, 1)
  const record = JSON.parse(readPrivate(entry))
  for (const change of [{ reportCarId: undefined }, { reportCarId: '1' }, { reportCarId: 0 },
    { scopes: ['reports','operations'] }, { scopes: ['history'] }]) {
    writeFileSync(entry, JSON.stringify({ ...record, ...change }))
    assert.ok(!authenticate(dir, next))
  }
})

test('reject malformed credentials, expired grants and inconsistent registry records', t => {
  const { dir, entry } = fixture(t)
  const { token, record } = createKey('alpha', ['history'], 30)
  writeFileSync(entry, JSON.stringify(record), { mode: 0o600 })
  assert.equal(authenticate(dir, token)?.id, 'alpha')
  for (const input of ['', 'Bearer ' + token, token + ' ', token.slice(1), token.toUpperCase(),
    token.replace('alpha', '../alpha'), token.replace('alpha', 'missing'), token + 'extra']) {
    assert.ok(!authenticate(dir, input))
  }
  for (const change of [{ expiresAt: Date.now() }, { digest: 'bad' }, { scopes: ['location'] },
    { scopes: ['history', 'admin'] }, { scopes: ['summary', 'history'] }, { scopes: ['live', 'live'] }, { id: 'beta' }]) {
    writeFileSync(entry, JSON.stringify({ ...record, ...change }))
    assert.ok(!authenticate(dir, token))
  }
  for (const malformed of ['{', JSON.stringify(record) + ' '.repeat(2048)]) {
    writeFileSync(entry, malformed)
    assert.ok(!authenticate(dir, token))
  }
})

test('fail closed on loose permissions and linked registry files', t => {
  const { dir, entry, file } = fixture(t)
  const { token, record } = createKey('alpha', ['live'], 1)
  writeFileSync(entry, JSON.stringify(record), { mode: 0o600 })
  chmodSync(dir, 0o750)
  assert.ok(!authenticate(dir, token))
  chmodSync(dir, 0o700)
  chmodSync(entry, 0o640)
  assert.ok(!authenticate(dir, token))
  chmodSync(entry, 0o600)
  linkSync(entry, file)
  assert.ok(!authenticate(dir, token))
  unlinkSync(entry)
  symlinkSync(file, entry)
  assert.ok(!authenticate(dir, token))
})

test('invalid grants, lifetimes, paths and occupied registries never issue a token', t => {
  const { root, dir, cli, entry, file } = fixture(t)
  for (const id of ['../outside', '', 'alpha beta', 'a'.repeat(41)]) {
    assert.throws(() => createKey(id, ['history'], 30))
  }
  for (const days of [0, -1, 0.5, 366, NaN]) assert.throws(() => createKey('alpha', ['live'], days))
  cli(1, 'issue', 'alpha', 'history,admin', file)
  cli(1, 'rotate', 'alpha', 'history', file)
  cli(1, 'issue', 'alpha', 'history', entry)
  const alias = join(root, 'CLIENTS')
  if (existsSync(alias)) cli(1, 'issue', 'alpha', 'history', join(alias, 'alpha.json'))
  mkdirSync(join(dir, '.changing'), { mode: 0o700 })
  cli(1, 'issue', 'alpha', 'history', file)
  assert.ok(!existsSync(entry) && !existsSync(file))
})

test('rotation and revocation protect unrelated files even when their names match', t => {
  const { cli, entry, file } = fixture(t)
  writeFileSync(entry, '{}', { mode: 0o600 })
  cli(1, 'rotate', 'alpha', 'history', file)
  cli(1, 'revoke', 'alpha')
  assert.ok(readPrivate(entry) === '{}' && !existsSync(file))
})
