import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { checkDirectory, readPrivate } from './auth.ts'
import { databaseSchema } from './db.ts'
import { liveConfigSchema } from './live.ts'

const path = z.string().refine(isAbsolute)
const httpsSchema = z.strictObject({
  authority: z.string().max(260).refine(value => {
    try {
      const url = new URL('https://' + value)
      return url.host === value && url.port !== '0' && z.hostname().safeParse(url.hostname).success
    } catch {
      return false
    }
  }),
  port: z.int().min(1).max(65535).default(8443),
  socketPath: path.optional(),
  certificateFile: path,
  keyFile: path,
})

export type HttpsConfig = z.infer<typeof httpsSchema>
export const configSchema = z.strictObject({
  clientsDir: path,
  database: databaseSchema,
  mqtt: liveConfigSchema.optional(),
  https: httpsSchema.optional(),
  tags: z.strictObject({ directory: path, writable: z.boolean().default(false) }).optional(),
  localWrites: z.strictObject({
    enabled: z.literal(true),
    costPasswordFile: path.optional(),
    geofencePasswordFile: path.optional(),
  }).refine(w => (w.costPasswordFile || w.geofencePasswordFile) && w.costPasswordFile !== w.geofencePasswordFile).optional(),
}).refine(c => !(c.localWrites && c.https), 'Local writer configuration cannot serve HTTPS.')

export function loadConfig() {
  const env = process.env
  if (env.NODE_DEBUG || env.DEBUG || env.SSLKEYLOGFILE || env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
    env.PGOPTIONS || env.PGREPLICATION || env.PGPASSWORD || env.MQTTJS_SOCKS_PROXY !== undefined) {
    throw new Error('Unsafe environment')
  }
  const config = configSchema.parse(JSON.parse(readPrivate(env.TMCP_CONFIG ?? '')))
  checkDirectory(config.clientsDir)
  return config
}
