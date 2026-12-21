import { once } from 'node:events'
import { readPrivate } from './auth.ts'
import { loadConfig } from './config.ts'
import { Database } from './db.ts'
import { Live } from './live.ts'
import { authorize, httpsServer, stdio } from './transport.ts'
import { listenPrivate } from './socket.ts'
import { TagStore } from './tags.ts'
import { LocalWriter } from './corrections.ts'

function fail() {
  console.error('TeslaMate MCP stopped. Check private configuration, authorization, reader grants and schema coverage.')
  process.exit(1)
}

process.on('uncaughtException', fail)
process.on('unhandledRejection', fail)

async function main() {
  const config = loadConfig()
  const mode = process.argv[2] ?? 'stdio'
  if (process.argv.length > 3 || !['stdio', 'https'].includes(mode)) throw new Error()
  const access = mode === 'stdio' ? authorize(config.clientsDir, readPrivate(process.env.TMCP_TOKEN_FILE ?? '', 256).trim()) : undefined
  if (mode === 'stdio' ? !access : !config.https) throw new Error()

  const db = new Database(config.database)
  if (!(await db.coverage()).ok) throw new Error()
  const live = new Live(config.mqtt)
  const tags = config.tags && (!access || access.client.scopes.includes('tags:read'))
    ? await TagStore.open(config.tags.directory, config.tags.writable && (!access || access.client.scopes.includes('tags:write'))) : undefined
  const sources = { read: db.read, snapshot: db.snapshot, live, liveCarIds: config.mqtt?.carIds ?? [], tags }
  let close: () => Promise<void>
  if (access) {
    const writer = config.localWrites && new LocalWriter(config.database, config.localWrites)
    const handle = stdio(sources, access, writer)
    close = () => handle.close()
    process.stdin.once('end', stop)
  } else {
    const server = httpsServer(config.https!, config.clientsDir, sources)
    if (config.https!.socketPath) await listenPrivate(server, config.https!.socketPath)
    else {
      server.listen(config.https!.port, '127.0.0.1')
      await once(server, 'listening')
    }
    close = async () => { server.close(); server.closeAllConnections() }
    console.error('TeslaMate MCP ready on private HTTPS.')
  }
  if (!access || access.client.scopes.includes('live')) live.start()
  let closing = false
  async function stop() {
    if (closing) return
    closing = true
    await Promise.all([close(), live.close(), db.close()])
    tags?.close()
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

main().catch(fail)
