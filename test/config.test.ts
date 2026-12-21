import assert from 'node:assert/strict'
import test from 'node:test'
import { configSchema } from '../src/config.ts'

const database = { host: 'database.invalid', database: 'fixture', password: 'synthetic-test-value-only' }
const config = { clientsDir: '/tmp/mock-clients', database }

test('requires private paths and verified transport on every nonlocal database connection', () => {
  const parsed = configSchema.parse(config)
  assert.equal(parsed.database.tls, true)
  assert.equal(parsed.https, undefined)
  assert.equal(parsed.mqtt, undefined)
  for (const patch of [{ tls: false }, { tls: false, host: 'localhost' }, { ssl: false },
    { tls: false, host: '127.0.0.1', ca: 'ignored' }, { host: '/var/run/postgresql' }, { password: '' },
    { user: 'postgres' }, { connectionString: 'not permitted' }, { port: 0 }, { options: 'override' }]) {
    assert.throws(() => configSchema.parse({ ...config, database: { ...database, ...patch } }))
  }
  for (const host of ['127.0.0.1', '::1', '/tmp/test-socket']) {
    assert.doesNotThrow(() => configSchema.parse({ ...config, database: { ...database, host, tls: false } }))
  }
  assert.throws(() => configSchema.parse({ ...config, clientsDir: 'relative' }))
})

test('HTTPS authority is a canonical host with optional port and cannot configure a public bind', () => {
  const https = { authority: '127.0.0.1:8443', certificateFile: '/tmp/demo.crt', keyFile: '/tmp/demo.key' }
  assert.equal(configSchema.parse({ ...config, https }).https?.port, 8443)
  for (const authority of ['https://example.invalid', 'user@example.invalid', 'example.invalid/path', '*:8000',
    'example.invalid#secret', 'example.invalid?key', 'example.invalid:0', 'example.invalid:99999']) {
    assert.throws(() => configSchema.parse({ ...config, https: { ...https, authority } }))
  }
  for (const patch of [{ keyFile: 'key' }, { host: '0.0.0.0' }, { port: 0 }]) {
    assert.throws(() => configSchema.parse({ ...config, https: { ...https, ...patch } }))
  }
})
