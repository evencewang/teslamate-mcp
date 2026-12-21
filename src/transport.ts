import { createServer } from 'node:https'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { authenticate, readPrivate } from './auth.ts'
import type { HttpsConfig } from './config.ts'
import { makeServer, type Access, type Sources } from './tools.ts'
import type { LocalWriter } from './corrections.ts'

const maxBytes = 32 * 1024

export function authorize(directory: string, token: string): Access | undefined {
  const client = authenticate(directory, token)
  if (!client) return
  return { client, valid() {
    const current = authenticate(directory, token)
    return current?.digest === client.digest && current.scopes.join() === client.scopes.join() &&
      current.reportCarId === client.reportCarId
  } }
}

export function quota() {
  const usage = new Map<string, { until: number; requests: number; active: number }>()
  let active = 0
  return (id: string) => {
    const now = Date.now()
    for (const [key, stat] of usage) if (!stat.active && stat.until <= now) usage.delete(key)
    const stat = usage.get(id) ?? { until: now + 60_000, requests: 0, active: 0 }
    if (active >= 12 || stat.active >= 3 || stat.requests >= 120) return
    usage.set(id, stat)
    stat.requests++
    stat.active++
    active++
    return () => { stat.active--; active-- }
  }
}

export function stdio(sources: Sources, access: Access, writer?: LocalWriter) {
  const take = quota()
  return serveStdio(() => {
    const server = makeServer(sources, access, writer)
    server.server.use('tools/call', async (request, ctx, next) => {
      const release = take(access.client.id)
      if (!release) throw new Error('Rate limited.')
      try {
        return await next(request, ctx)
      } finally {
        release()
      }
    })
    return server
  }, {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: maxBytes }),
    maxSubscriptions: 0, onerror: () => {},
  })
}

export function httpsServer(config: HttpsConfig, clientsDir: string, sources: Sources) {
  const take = quota()
  const server = createServer({
    cert: readPrivate(config.certificateFile), key: readPrivate(config.keyFile), minVersion: 'TLSv1.2',
    requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192, handshakeTimeout: 10_000,
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const reject = (status: number) => {
      res.writeHead(status, { Connection: 'close' })
      res.end()
    }
    if (req.url !== '/mcp') return reject(404)
    if (config.socketPath && req.headers['x-forwarded-proto'] !== 'https') return reject(403)
    const { host, origin, authorization } = req.headersDistinct
    if (host?.length !== 1 || host[0] !== config.authority ||
        (origin && (origin.length !== 1 || origin[0] !== 'https://' + config.authority))) return reject(403)
    const token = authorization?.length === 1 ? /^Bearer ([^\s]+)$/i.exec(authorization[0])?.[1] : undefined
    const access = token && authorize(clientsDir, token)
    if (!access) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="teslamate-mcp"')
      return reject(401)
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST')
      return reject(405)
    }
    const release = take(access.client.id)
    if (!release) {
      res.setHeader('Retry-After', '60')
      return reject(429)
    }
    delete req.headers.authorization
    delete req.headers.cookie
    const handler = createMcpHandler(() => makeServer(sources, access), {
      maxRequestBodySize: maxBytes, maxSubscriptions: 0, logger: {}, responseMode: 'json',
    })
    try {
      await toNodeHandler({
        async fetch(request) {
          const body = await request.json().catch(() => undefined)
          if (!body || Array.isArray(body)) {
            const error = body === undefined ? { code: -32700, message: 'Parse error' } : { code: -32600, message: 'Expected one request' }
            return Response.json({ jsonrpc: '2.0', error, id: null }, { status: 400 })
          }
          const response = await handler.fetch(request, { parsedBody: body })
          response.headers.set('Cache-Control', 'private, no-store')
          return response
        },
      }, { maxRequestBodySize: maxBytes })(req, res)
    } catch {
      if (!res.headersSent) reject(500)
      else res.destroy()
    } finally {
      release()
      await handler.close()
    }
  })
  server.maxConnections = 64
  server.setTimeout(30_000)
  return server
}
