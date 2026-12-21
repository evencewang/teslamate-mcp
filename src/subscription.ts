import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Socket } from 'node:net'
import { generate, parser, type Packet } from 'mqtt-packet'

const mqtt5 = { protocolVersion: 5 }
const maxPacket = 32 * 1024
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest()

export function subscription(client: Socket, topics: ReadonlySet<string>, password: string, upstream: () => Socket): void {
  let broker: Socket | undefined
  function stop() {
    client.destroy()
    broker?.destroy()
  }
  client.on('error', stop).on('close', stop).setTimeout(10_000, stop)
  if (password.length < 20 || process.env.DEBUG || process.env.NODE_DEBUG) return stop()
  const remaining = new Set(topics)
  const decoder = parser(mqtt5)
  decoder.on('error', stop)

  // Only new, allowlisted control packets travel toward the broker. Never pipe the client to it.
  decoder.on('packet', packet => {
    if (client.destroyed || broker?.writableEnded || (packet.length ?? 0) > maxPacket) return stop()
    let outgoing: Packet
    if (!broker) {
      if (packet.cmd !== 'connect' || packet.protocolId !== 'MQTT' || packet.protocolVersion !== 5 ||
          'bridgeMode' in packet || !packet.clean || packet.will || packet.username !== 'tmcp_reader' ||
          !packet.password || !timingSafeEqual(digest(password), digest(packet.password))) return stop()
      broker = upstream()
      broker.on('error', stop).on('close', stop).setTimeout(90_000, stop)
      broker.on('drain', () => client.resume())
      broker.pipe(client)
      client.setTimeout(90_000)
      outgoing = { cmd: 'connect', protocolVersion: 5, clean: true, clientId: 'tmcp-' + randomUUID(),
        keepalive: 30, properties: { maximumPacketSize: 8192 } }
    } else if (packet.cmd === 'subscribe') {
      const { subscriptions, messageId } = packet
      if (!messageId || messageId < 1 || !subscriptions.length || subscriptions.length > 81 ||
          subscriptions.some(s => s.qos !== 0 || s.rap || s.rh !== 0 || s.nl ||
            /[+#\0]/.test(s.topic) || !remaining.delete(s.topic))) return stop()
      outgoing = { cmd: 'subscribe', messageId,
        subscriptions: subscriptions.map(({ topic }) => ({ topic, qos: 0, rap: false, rh: 0 })) }
    } else if (packet.cmd === 'pingreq' && !packet.length) {
      outgoing = { cmd: 'pingreq' }
    } else if (packet.cmd === 'disconnect') {
      broker.end(generate({ cmd: 'disconnect', reasonCode: 0 }, mqtt5))
      return
    } else return stop()
    if (!broker.write(generate(outgoing, mqtt5))) client.pause()
  })

  client.on('data', chunk => {
    try {
      if (decoder.parse(chunk) > maxPacket) stop()
    } catch {
      stop()
    }
  })
}
