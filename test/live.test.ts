import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { generate, parser, type Packet } from 'mqtt-packet'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { createKey } from '../src/auth.ts'
import { Live, liveCatalog } from '../src/live.ts'
import { makeServer } from '../src/tools.ts'

const owner = ['live', 'location', 'identifiers', 'operations']
const config = {
  host: '127.0.0.1', tls: false, username: 'fixture', password: 'synthetic-broker-test-only',
  namespace: 'test', carIds: [1, 2, 3],
}

test('all 81 TeslaMate v4.5.0 signal names and three sensitive scopes', () => {
  const all = liveCatalog(owner)
  assert.equal(Object.keys(all).length, 81)
  assert.equal(createHash('sha256').update(Object.keys(all).sort().join('\n')).digest('hex'),
    'f5c21bd2a0291d841d95bff958966463b54b84ce0e278613cdbd54684e95ebdf')
  assert.deepEqual(Object.keys(all).filter(k => !all[k].publishedRetained), ['healthy'])
  assert.equal(all.power.unit, 'kW')
  assert.equal(all.active_route.fields?.miles_to_arrival, 'mi')
  const basic = liveCatalog(['live'])
  assert.equal(Object.keys(basic).length, 68)
  for (const key of ['vin', 'display_name', 'healthy', 'geofence', 'location', 'latitude',
    'longitude', 'elevation', 'heading', 'active_route', 'active_route_destination',
    'active_route_latitude', 'active_route_longitude']) {
    assert(!Object.hasOwn(basic, key))
    assert.throws(() => new Live(config).snapshot(1, ['live'], [key]))
    assert(Object.hasOwn(liveCatalog(['live', all[key].scope!]), key))
  }
  const live = new Live(config)
  assert.throws(() => liveCatalog(['history']))
  assert.throws(() => live.snapshot(1, ['location'], ['location']))
  assert.throws(() => live.snapshot(4, owner))
  for (const key of ['__proto__', 'constructor', 'auth', '+', '#', 'foo/vin', 'update_status']) {
    assert.throws(() => live.snapshot(1, owner, [key]))
  }
  assert.equal(new Live().snapshot(1, owner).broker, 'disabled')
  assert.equal(live.snapshot(1, owner).broker, 'disconnected')
  all.location.fields!.latitude = 'modified'
  assert.equal(liveCatalog(owner).location.fields?.latitude, '°')
})

if (process.env.TESLAMATE_SOURCE) {
  test('catalog matches the checked-out TeslaMate VehicleSubscriber', () => {
    const source = readFileSync(join(process.env.TESLAMATE_SOURCE!,
      'elixir/lib/teslamate/mqtt/pubsub/vehicle_subscriber.ex'), 'utf8')
    const simple = source.match(/@simple_values ~w\((.*?)\)a/s)![1].trim().split(/\s+/)
    const computed = [...source.matchAll(/Map\.put\(map, :(\w+),|^\s*(active_route\w*): /gm)]
      .map(match => match[1] ?? match[2])
    assert.deepEqual(new Set(Object.keys(liveCatalog(owner))), new Set([...simple, ...computed]))
    assert.match(source, /@do_not_retain ~w\(healthy\)a/)
  })
}

test('broker config rejects anonymous, unverified, wildcard and unbounded access', () => {
  for (const patch of [
    { username: '' }, { password: '' }, { password: 'weak' }, { carIds: [] }, { carIds: [1, 1] }, { carIds: [0] },
    { carIds: [32768] }, { carIds: Array.from({ length: 33 }, (_, i) => i + 1) }, { namespace: '#' }, { namespace: '+' },
    { namespace: 'test/cars' }, { namespace: 'name\n' }, { host: 'localhost' }, { host: 'broker.invalid' },
    { host: 'mqtt://127.0.0.1' }, { port: 0 }, { tls: false, ca: 'test' }, { rejectUnauthorized: false },
    { staleAfterSeconds: 0 }, { staleAfterSeconds: 86401 },
  ]) assert.throws(() => new Live({ ...config, ...patch }), /^Error: Invalid MQTT configuration$/)
  assert.doesNotThrow(() => new Live({ ...config, host: 'broker.invalid', tls: undefined }))
  assert.doesNotThrow(() => new Live({ ...config, host: '::1', namespace: undefined }))
})

test('synthetic MQTT 5 broker verifies exact subscriptions, scoping and freshness', { timeout: 10000 }, async t => {
  const packets: Packet[] = []
  const protocol = { protocolVersion: 5 }
  let socket: Socket
  const send = (packet: Packet) => socket.write(generate(packet, protocol))
  const message = (name: string, payload: string | Buffer, retain = false, car = 1) =>
    send({ cmd: 'publish', topic: `teslamate/test/cars/${car}/${name}`, payload, retain, dup: false, qos: 0 })
  const server = createServer(connection => {
    socket = connection
    connection.setNoDelay()
    const decoder = parser(protocol)
    connection.on('data', chunk => decoder.parse(chunk))
    decoder.on('packet', packet => {
      packets.push(packet)
      if (packet.cmd === 'connect') send({ cmd: 'connack', sessionPresent: false, reasonCode: 0 })
      if (packet.cmd === 'subscribe') {
        const denied = packet.subscriptions[0].topic.startsWith('teslamate/test/cars/3/')
        if (denied) message('battery_level', '66', true, 3)
        send({ cmd: 'suback', messageId: packet.messageId, granted: packet.subscriptions.map(() => denied ? 135 : 0) })
      }
    })
  })
  server.listen(0, config.host)
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const live = new Live({ ...config, port: address.port })
  t.after(async () => {
    await live.close()
    socket?.destroy()
    server.close()
  })
  const snapshot = (car = 1) => live.snapshot(car, owner)
  live.start()
  live.start()
  await t.waitFor(() => assert.equal(snapshot(3).broker, 'subscription_failed'))
  assert.equal(snapshot(3).signals.battery_level.freshness, 'missing')
  assert.equal(snapshot().broker, 'subscribed')
  const first = packets[0]
  assert(first.cmd === 'connect')
  assert.equal(first.username, config.username)
  assert(first.password?.equals(Buffer.from(config.password)))
  assert.equal(first.protocolVersion, 5)
  assert.equal(first.properties?.maximumPacketSize, 8192)
  assert.equal(first.clean, true)
  assert.equal(first.will, undefined)
  const expected = config.carIds.flatMap(id => Object.keys(liveCatalog(owner)).map(name => `teslamate/test/cars/${id}/${name}`))
  const subscriptions = packets.flatMap(p => p.cmd === 'subscribe' ? p.subscriptions : [])
  assert.deepEqual(subscriptions.map(s => s.topic).sort(), expected.sort())
  assert(subscriptions.every(s => s.qos === 0 && !s.rap && s.rh === 0))

  const route = {
    destination: 'Fixture', energy_at_arrival: 30, miles_to_arrival: 10, minutes_to_arrival: 20,
    traffic_minutes_delay: null, location: { latitude: 0, longitude: 0 }, error: null,
  }
  const scalar = { number: 1, boolean: true, string: 'example', timestamp: '2000-01-01T00:00:00Z' }
  const objects: Record<string, object> = {
    active_route: { error: 'No active route available' }, location: route.location,
    software_update: { installed_version: '1', latest_version: '2' },
  }
  const samples = Object.entries(liveCatalog(owner)).map(([name, definition]) => {
    const value = definition.type === 'object' ? objects[name] : scalar[definition.type]
    message(name, typeof value === 'string' ? value : JSON.stringify(value), definition.publishedRetained, 2)
    return [name, value] as const
  })
  message('active_route', JSON.stringify(route), true)
  message('battery_level', '64', true)
  message('display_name', 'Synthetic')
  message('healthy', 'false')
  message('active_route_latitude', 'nil')
  message('since', '2000-01-01T00:00:00Z')
  message('speed', '0')
  message('power', '-3.25')
  message('software_update', '{"installed_version":"1","latest_version":"2"}')
  message('state', 'charging')
  await t.waitFor(() => assert.equal(snapshot().signals.state.value, 'charging'))
  const signals = snapshot().signals
  assert.deepEqual(signals.active_route.value, route)
  assert.equal(signals.battery_level.freshness, 'retained_age_unknown')
  assert(signals.battery_level.retained)
  assert.equal(signals.battery_level.value, 64)
  const other = snapshot(2).signals
  for (const [name, value] of samples) assert.deepEqual(other[name].value, value, name)
  assert.equal(signals.active_route_latitude.freshness, 'cleared')
  assert.equal(signals.since.value, '2000-01-01T00:00:00Z')
  assert.equal(signals.healthy.value, false)
  assert.equal(signals.speed.value, 0)
  assert.equal(signals.power.value, -3.25)
  assert.equal(signals.power.freshness, 'recent_delivery')
  const [a, b] = InMemoryTransport.createLinkedPair()
  const mcp = makeServer({ live, liveCarIds: config.carIds, read: async () => assert.fail('Unexpected DB call') },
    { client: { id: 'mock', ...createKey('mock', ['live'], 1).record }, valid: () => true })
  const client = new Client({ name: 'synthetic-live', version: '1' })
  await mcp.connect(a)
  try {
    await client.connect(b)
    const result = await client.callTool({ name: 'vehicle_status', arguments: { carId: 1 } })
    assert.ok(!result.isError)
    const view = JSON.stringify(result.structuredContent)
    assert.match(view, /"recent_delivery"/)
    assert.match(view, /"retained_age_unknown"/)
    assert.match(view, /"value":64/)
    assert.doesNotMatch(view, /Synthetic|Fixture|latitude|destination|display_name|currentDrive/)
    assert.ok((await client.callTool({ name: 'vehicle_status', arguments: {} })).isError)
    assert.ok((await client.callTool({ name: 'vehicle_status', arguments: { carId: 1, source: 'database' } })).isError)
    const denied = await client.callTool({ name: 'vehicle_status', arguments: { carId: 1, signals: ['location'] } })
    assert.ok(denied.isError)
  } finally {
    await client.close()
    await mcp.close()
  }
  message('state', 'driving', true, 2)
  await t.waitFor(() => assert.equal(snapshot(2).signals.state.value, 'driving'))
  const [c, d] = InMemoryTransport.createLinkedPair()
  const combined = makeServer({ live, liveCarIds: config.carIds,
    read: async q => q.text.includes('"cars"') ? [{ id: q.values[0] }] : [] },
    { client: { id: 'combined', ...createKey('combined', ['history', 'live', 'location'], 1).record }, valid: () => true })
  const both = new Client({ name: 'synthetic-combined', version: '1' })
  await combined.connect(c)
  try {
    await both.connect(d)
    for (const [carId, signal, value] of [[2, 'state', 'driving'], [1, 'active_route', route]] as const) {
      const result = await both.callTool({ name: 'vehicle_status', arguments: { carId, signals: [signal] } })
      assert.ok(!result.isError)
      const text = (result.content[0] as { text: string }).text
      assert.equal(JSON.stringify(result.structuredContent), text)
      const data = JSON.parse(text)
      assert.equal(data.currentDrive, null)
      assert.equal(data.live.signals[signal].freshness, 'retained_age_unknown')
      assert.deepEqual(data.live.signals[signal].value, value)
    }
  } finally {
    await both.close()
    await combined.close()
  }
  assert.deepEqual(signals.software_update.value, { installed_version: '1', latest_version: '2' })
  assert.equal(signals.display_name.value, 'Synthetic')
  assert(!JSON.stringify(live.snapshot(1, ['live'])).includes('Synthetic'))
  signals.active_route.value.destination = 'modified'
  assert.deepEqual(snapshot().signals.active_route.value, route)
  const receivedAt = Date.parse(signals.power.receivedAt!)
  const clock = t.mock.method(Date, 'now', () => receivedAt + 120000)
  assert.equal(snapshot().signals.power.freshness, 'stale')
  assert.equal(snapshot().signals.power.ageSeconds, 120)
  clock.mock.restore()

  message('battery_level', '63')
  message('battery_level', '10', true)
  message('power', 'NaN')
  message('speed', '')
  message('active_route', JSON.stringify({ ...route, location: { latitude: 0, longitude: 0, extra: 'hidden' } }))
  message('software_update', '{"installed_version":"1","latest_version":"Bearer fixture"}')
  message('location', '{"latitude":91,"longitude":0}')
  message('longitude', '181')
  message('vin', Buffer.from([0xc3, 0x28]))
  message('geofence', 'x'.repeat(4097))
  message('display_name', 'token=fixture')
  message('healthy', '1')
  message('since', 'yesterday')
  message('access_token', 'outside')
  message('../1/sentry_mode', 'true')
  message('sentry_mode', 'true', false, 4)
  message('battery_level', '50', false, 3)
  message('state', 'online')
  await t.waitFor(() => assert.equal(snapshot().signals.state.value, 'online'))
  const next = snapshot().signals
  assert.equal(next.battery_level.value, 63)
  assert.equal(next.battery_level.freshness, 'recent_delivery')
  assert.equal(next.speed.freshness, 'cleared')
  assert.equal(next.sentry_mode.freshness, 'missing')
  assert.equal(snapshot(3).signals.battery_level.freshness, 'missing')
  assert(!Object.hasOwn(next, 'access_token'))
  for (const key of ['power', 'active_route', 'software_update', 'location', 'longitude', 'vin', 'geofence', 'display_name', 'healthy', 'since']) {
    assert.equal(next[key].freshness, 'invalid', key)
    assert.equal(next[key].value, null)
  }
  assert.deepEqual(packets.map(p => p.cmd), ['connect', 'subscribe', 'subscribe', 'subscribe'])
  socket!.destroy()
  await t.waitFor(() => assert.equal(snapshot().broker, 'disconnected'))
  assert.equal(snapshot().signals.battery_level.freshness, 'stale')
  await live.close()
  assert.equal(snapshot().signals.battery_level.freshness, 'missing')
})
