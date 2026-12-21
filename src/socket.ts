import { once } from 'node:events'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { connect, type Server } from 'node:net'
import { dirname } from 'node:path'
import { checkDirectory } from './auth.ts'

export async function listenPrivate(server: Server, path: string) {
  checkDirectory(dirname(path))
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error('Occupied socket path')
    const probe = connect(path)
    try {
      await once(probe, 'connect')
      throw new Error('Socket in use')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error
      unlinkSync(path)
    } finally {
      probe.destroy()
    }
  }
  server.listen(path)
  await once(server, 'listening')
  chmodSync(path, 0o600)
}
