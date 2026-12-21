import { existsSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { checkDirectory, clientId, createKey, readRecord } from './auth.ts'

function changeKey([action, directory, id, grants, file, days = '30', carId, ...extra]: string[]) {
  if (!['issue', 'rotate', 'revoke'].includes(action) || extra.length ||
      (carId !== undefined && !/^[1-9]\d{0,4}$/.test(carId))) throw new Error()
  checkDirectory(directory)
  const target = join(directory, clientId.parse(id) + '.json')
  const lock = join(directory, '.changing')
  mkdirSync(lock, { mode: 0o700 })
  try {
    if (action !== 'issue') readRecord(target)
    if (action === 'revoke') {
      if (grants !== undefined) throw new Error()
      return unlinkSync(target)
    }
    if (existsSync(target) !== (action === 'rotate') || !isAbsolute(file)) throw new Error()
    checkDirectory(dirname(file))
    if ((realpathSync.native(dirname(file)) + sep).startsWith(realpathSync.native(directory) + sep)) throw new Error()
    const { record, token } = createKey(id, grants.split(','), Number(days), carId === undefined ? undefined : Number(carId))
    const options = { mode: 0o600, flag: 'wx' }
    const temp = join(lock, 'new.json')
    writeFileSync(temp, JSON.stringify(record) + '\n', options)
    try {
      writeFileSync(file, token + '\n', options)
      renameSync(temp, target)
    } finally {
      if (existsSync(temp)) unlinkSync(temp)
    }
  } finally {
    rmdirSync(lock)
  }
}

try {
  changeKey(process.argv.slice(2))
  console.error('Client registry updated.')
} catch {
  console.error('Key change failed. Use private directories, an unused token path and valid scopes.')
  console.error('Usage: keys (issue|rotate) CLIENTS_DIR ID SCOPES TOKEN_FILE [DAYS [REPORT_CAR_ID]] | keys revoke CLIENTS_DIR ID')
  process.exitCode = 1
}
