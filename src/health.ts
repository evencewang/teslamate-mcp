import { request } from 'node:https'
import { readPrivate } from './auth.ts'
import { loadConfig } from './config.ts'

// Docker retains health output even when container logging is disabled.
try {
  const config = loadConfig().https
  if (!config?.socketPath) throw new Error()
  const { socketPath, authority, certificateFile } = config
  const probe = request({
    socketPath, servername: authority, ca: readPrivate(certificateFile),
    headers: { host: authority, 'x-forwarded-proto': 'https' }, method: 'POST', path: '/mcp', timeout: 4000,
  }, response => {
    response.resume()
    process.exitCode = response.statusCode === 401 && response.headers['www-authenticate'] === 'Bearer realm="teslamate-mcp"' ? 0 : 1
  })
  probe.on('error', () => { process.exitCode = 1 })
  probe.on('timeout', () => probe.destroy())
  probe.end()
} catch {
  process.exitCode = 1
}
