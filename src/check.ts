import { loadConfig } from './config.ts'
import { Database } from './db.ts'

try {
  const db = new Database(loadConfig().database)
  try {
    const report = await db.coverage()
    console.log(JSON.stringify({ ...report, analysisIndexes: await db.analysisIndexes() }))
    if (!report.ok) process.exitCode = 1
  } finally {
    await db.close()
  }
} catch {
  console.error('Coverage check failed. Check private configuration, reader privileges and database connectivity.')
  process.exitCode = 1
}
