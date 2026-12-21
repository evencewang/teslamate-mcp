import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { test, type TestContext } from 'node:test'
import { connectAsync } from 'mqtt'
import { generate, parser, type IConnectPacket, type ISubscription, type Packet } from 'mqtt-packet'
import { Live, liveCatalog } from '../src/live.ts'
import { subscription } from '../src/subscription.ts'

const v5 = { protocolVersion: 5 } as const
const username = 'tmcp_reader'
const password = 'synthetic-reader-test-only'
const connectPacket: IConnectPacket = {
  cmd: 'connect', ...v5, clean: true, clientId: 'provided-id', username, password: Buffer.from(password),
}
const names = Object.keys(liveCatalog(['live', 'identifiers', 'operations', 'location']))
const topics = (id: number) => names.map(name => 'teslamate/cars/' + id + '/' + name)
const topic = topics(1)[0]
const encode = (packet: Packet) => generate(packet, v5)

async function fixture(t: TestContext, carIds = [1, 2]) {
  const root = mkdtempSync('/tmp/tmcp-subscription-')
  const path = root + '/subscriber'
  const packets: Packet[] = []
  const sockets = new Set<Socket>()
  function track(socket: Socket) {
    sockets.add(socket)
    socket.on('error', () => {}).on('close', () => sockets.delete(socket))
  }
  let connections = 0
  const backend = createServer(socket => {
    track(socket)
    const decoder = parser(v5)
    decoder.on('packet', packet => {
      packets.push(packet)
      if (packet.cmd === 'connect') socket.write(encode({ cmd: 'connack', sessionPresent: false, reasonCode: 0 }))
      if (packet.cmd === 'pingreq') socket.write(encode({ cmd: 'pingresp' }))
      if (packet.cmd === 'subscribe') {
        socket.write(encode({ cmd: 'suback', messageId: packet.messageId, granted: packet.subscriptions.map(() => 0) }))
        for (const retain of [true, false]) {
          const name = retain ? 'battery_level' : 'state'
          const channel = packet.subscriptions.find(s => s.topic.endsWith('/' + name))!.topic
          socket.write(encode({ cmd: 'publish', topic: channel, qos: 0, dup: false, retain, payload: retain ? '45' : 'online' }))
        }
      }
      if (packet.cmd === 'disconnect') socket.end()
    })
    socket.on('data', data => decoder.parse(data))
  })
  const allowed = new Set([...carIds.flatMap(topics), 'teslamate/#', 'teslamate/+/speed'])
  const gate = createServer(socket => {
    track(socket)
    subscription(socket, allowed, password, () => {
      connections++
      return createConnection(root + '/broker')
    })
  })
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    gate.close()
    backend.close()
    rmSync(root, { recursive: true, force: true })
  })
  backend.listen(root + '/broker')
  await once(backend, 'listening')
  gate.listen(path)
  await once(gate, 'listening')
  return { path, packets, connections: () => connections, active: () => sockets.size }
}

test('MQTT.js receives original replay flags across two full subscription batches without exposing credentials', { timeout: 6000 }, async t => {
  const { path, packets } = await fixture(t)
  const client = await connectAsync({ ...v5, protocol: 'mqtt', unixSocket: true, path, username, password,
    clean: true, reconnectPeriod: 0, clientId: 'provided-id', keepalive: 30,
    properties: { maximumPacketSize: 8192, userProperties: { example: 'remove-me' } } })
  t.after(() => client.endAsync(true))
  const messages: [string, boolean][] = []
  client.on('message', (_, data, packet) => messages.push([data.toString(), packet.retain]))
  for (const id of [1, 2]) {
    const grants = await client.subscribeAsync(topics(id), { qos: 0, rap: false, rh: 0,
      properties: { userProperties: { example: 'remove-me' } } })
    assert.equal(grants.length, 81)
  }
  await t.waitFor(() => assert.equal(messages.length, 4))
  assert.deepEqual(messages.slice(0, 2), [['45', true], ['online', false]])
  await client.endAsync()
  await t.waitFor(() => assert.equal(packets.at(-1)?.cmd, 'disconnect'))
  assert.deepEqual(packets.map(p => p.cmd), ['connect', 'subscribe', 'subscribe', 'disconnect'])
  const first = packets[0]
  assert(first.cmd === 'connect' && first.clean && first.protocolVersion === 5 && first.clientId !== 'provided-id')
  assert(!first.username && !first.password && !first.will)
  assert.deepEqual(first.properties, { maximumPacketSize: 8192 })
  assert(!JSON.stringify(packets).includes('remove-me'))
  const subscriptions = packets.flatMap(p => p.cmd === 'subscribe' ? p.subscriptions : [])
  assert.deepEqual(subscriptions.map(s => s.topic), [...topics(1), ...topics(2)])
  assert(subscriptions.every(s => s.qos === 0 && !s.rap && s.rh === 0))
})

test('the real live reader handles 32 simultaneous cars over a private Unix socket', { timeout: 6000 }, async t => {
  const carIds = Array.from({ length: 32 }, (_, i) => i + 1)
  const { path, packets } = await fixture(t, carIds)
  const live = new Live({ host: path, tls: false, username, password, carIds })
  t.after(() => live.close())
  live.start()
  await t.waitFor(() => assert.equal(live.snapshot(32, ['live']).signals.state.value, 'online'))
  for (const id of carIds) {
    const { signals } = live.snapshot(id, ['live'])
    assert.equal(signals.battery_level.freshness, 'retained_age_unknown')
    assert.equal(signals.state.freshness, 'recent_delivery')
  }
  assert.equal(packets.filter(p => p.cmd === 'subscribe').length, 32)
})

test('invalid credentials, wills, dirty sessions and malformed or oversized frames never open the broker', { timeout: 6000 }, async t => {
  const { path, connections } = await fixture(t)
  for (const buf of [
    encode({ ...connectPacket, password: Buffer.from('incorrect') }), encode({ ...connectPacket, username: 'other' }),
    encode({ ...connectPacket, password: undefined }), encode({ ...connectPacket, clean: false }),
    encode({ ...connectPacket, protocolVersion: 4 }),
    encode({ ...connectPacket, will: { topic, payload: 'disallowed' } }), encode({ cmd: 'pingreq' }),
    Buffer.from([0x10, 0x80, 0x80, 0x80, 0x80]), Buffer.concat([Buffer.from([0x10, 0x80, 0x80, 0x04]), Buffer.alloc(32769)]),
  ]) {
    const socket = createConnection(path)
    const closed = once(socket, 'close')
    socket.write(buf)
    await closed
    assert.equal(connections(), 0)
  }
})

test('reject writes and disallowed controls as a whole, including pipelined follow-ups', { timeout: 6000 }, async t => {
  const { path, packets, active } = await fixture(t)
  const sub = (...subscriptions: ISubscription[]): Packet => ({ cmd: 'subscribe', messageId: 1, subscriptions })
  const ok = { topic, qos: 0 } as const
  const cases: Packet[] = [
    { cmd: 'publish', qos: 0, retain: false, dup: false, topic, payload: 'disallowed' },
    { cmd: 'unsubscribe', messageId: 1, unsubscriptions: [topic] }, connectPacket,
    sub(ok, { topic: 'unknown', qos: 0 }), sub({ topic: 'teslamate/#', qos: 0 }), sub({ topic: 'teslamate/+/speed', qos: 0 }),
    sub({ ...ok, qos: 1 }), sub({ ...ok, rap: true }), sub({ ...ok, rh: 1 }), sub(ok, ok),
    sub(...[...topics(1), topics(2)[0]].map(topic => ({ topic, qos: 0 as const }))),
  ]
  for (const packet of cases) {
    packets.length = 0
    const socket = createConnection(path)
    const ack = once(socket, 'data')
    const opening = encode(connectPacket)
    socket.write(opening.subarray(0, 1))
    socket.write(opening.subarray(1))
    await ack
    const pong = once(socket, 'data')
    socket.write(encode({ cmd: 'pingreq' }))
    assert.deepEqual((await pong)[0], encode({ cmd: 'pingresp' }))
    const closed = once(socket, 'close')
    socket.write(Buffer.concat([encode(packet), encode(sub(ok))]))
    await closed
    await t.waitFor(() => assert.equal(active(), 0))
    assert.deepEqual(packets.map(p => p.cmd), ['connect', 'pingreq'])
  }
})
