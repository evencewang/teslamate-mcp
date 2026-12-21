import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { authenticate, createKey } from '../src/auth.ts'

test('operator sync installs only a verifier, rotates and revokes it without sending a bearer key', t => {
  const root = mkdtempSync('/tmp/tmcp-ops-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const local = join(root, 'local')
  const remote = join(root, 'private/server/clients')
  const helper = join(root, 'local-test.sh')
  mkdirSync(local, { mode: 0o700 })
  mkdirSync(remote, { recursive: true, mode: 0o700 })
  writeFileSync(helper, 'set -euo pipefail\ntee -a "$TMCP_DEPLOY_ROOT/commands" | bash\n', { mode: 0o600 })
  const first = createKey('demo', ['summary'], 1)
  const second = createKey('demo', ['reports'], 1, 32767)
  const run = (action: string, expected = 0, id = 'demo') => {
    const result = spawnSync(process.execPath, ['scripts/ec2-record.ts', action, local, id], {
      env: { PATH: process.env.PATH, TMCP_SSM_HELPER: helper, TMCP_DEPLOY_ROOT: root },
      timeout: 15000, encoding: 'utf8',
    })
    assert.equal(result.status, expected)
    assert.equal(result.stdout.length, 0)
    const history = readFileSync(join(root, 'commands'), 'utf8') + result.stderr
    for (const key of [first, second]) {
      assert.ok(!history.includes(key.token))
      assert.ok(!history.includes(key.record.digest))
    }
  }
  const file = join(local, 'demo.json')
  writeFileSync(file, JSON.stringify(first.record) + '\n', { mode: 0o600 })
  run('install')
  run('check')
  assert.ok(authenticate(remote, first.token))
  run('install', 1)
  run('revoke', 1, '../demo')
  writeFileSync(file, JSON.stringify(second.record))
  run('check', 1)
  run('rotate')
  assert.ok(!authenticate(remote, first.token))
  assert.equal(authenticate(remote, second.token)?.reportCarId, 32767)
  assert.deepEqual(readdirSync(remote), ['demo.json'])
  run('revoke')
  assert.ok(!authenticate(remote, second.token))
  assert.deepEqual(readdirSync(remote), [])
})
