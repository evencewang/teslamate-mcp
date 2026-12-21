import { createServer, connect } from 'node:net'
import { z } from 'zod'
import { readPrivate } from './auth.ts'
import { liveCatalog } from './live.ts'
import { listenPrivate } from './socket.ts'
import { subscription } from './subscription.ts'

async function main() {
  if (process.env.NODE_DEBUG || process.env.DEBUG) throw new Error()
  if (process.argv[2] === 'database') {
    const pg = createServer(client => {
      const upstream = connect({ host: 'database', port: 5432 })
      const close = () => { client.destroy(); upstream.destroy() }
      for (const socket of [client, upstream]) {
        socket.on('error', close).once('close', close).setTimeout(60_000, close)
      }
      client.pipe(upstream).pipe(client)
    })
    pg.maxConnections = 6
    return listenPrivate(pg, '/run/reader/.s.PGSQL.5432')
  }
  if (process.argv[2] !== 'mqtt') throw new Error()
  const config = z.strictObject({
    password: z.string().min(32).max(128),
    carIds: z.array(z.int().positive().max(32767)).min(1).max(32),
  }).parse(JSON.parse(readPrivate('/run/credentials/relay.json')))
  const signals = Object.keys(liveCatalog(['live', 'location', 'identifiers', 'operations']))
  const topics = new Set(config.carIds.flatMap(id => signals.map(key => `teslamate/cars/${id}/${key}`)))
  const mqtt = createServer(socket => subscription(socket, topics, config.password,
    () => connect({ host: 'mosquitto', port: 1883 })))
  mqtt.maxConnections = 2
  return listenPrivate(mqtt, '/run/live/mqtt.sock')
}

function fail() {
  console.error('Private relay unavailable.')
  process.exit(1)
}
process.on('uncaughtException', fail)
main().catch(fail)
