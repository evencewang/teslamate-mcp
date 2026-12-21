import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { sensitiveValue, type Principal } from './auth.ts'
import type { Reader, Row } from './db.ts'
import { catalog } from './catalog.ts'
import { accessibleColumns, aggregateSchema, compileAggregate, compileRows, QueryError, rowsSchema } from './query.ts'

export function databaseCatalog(scopes: readonly string[], table?: string) {
  if (!scopes.includes('history')) throw new QueryError('History access required.')
  if (table) {
    const fields = accessibleColumns(table, scopes)
    const { description, key, time, relations, columns, scope } = catalog[table]
    return { table, description, key, time, scope,
      columns: Object.fromEntries(fields.map(name => [name, columns[name]])),
      relations: Object.fromEntries(Object.entries(relations ?? {}).filter(([key]) => fields.includes(key))),
    }
  }
  return Object.fromEntries(Object.entries(catalog)
    .filter(([, t]) => !t.scope || scopes.includes(t.scope))
    .map(([name, t]) => [name, { description: t.description, fields: accessibleColumns(name, scopes).length, time: t.time }]))
}

const geoKeys = new Set(['place_id', 'licence', 'osm_type', 'osm_id', 'lat', 'lon', 'category', 'class',
  'type', 'place_rank', 'importance', 'addresstype', 'name', 'display_name', 'address', 'boundingbox',
  'namedetails', 'extratags', 'error'])
const sensitiveKey = /token|credential|auth|passw|secret|cookie|privatekey|apikey|encryptionkey|accesskey|clientkey|clientassertion|refresh|session|signature|bearer|jwt|(?:pwd|pass|otp)$|^(?:pin|sig|key|constructor|proto)$/i

// Only the credential-free column allowlist is queried. Also screen labels and third-party geocoder data.
function clean(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[omitted]'
  if (typeof value === 'string') return sensitiveValue.test(value) ? '[redacted]' : value
  if (Array.isArray(value)) return value.map(item => clean(item, depth + 1))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => (depth > 0 || geoKeys.has(key)) &&
      !sensitiveKey.test(key.replace(/[^a-z0-9]/gi, '')) && !sensitiveValue.test(key))
    .map(([key, nested]) => [key, clean(nested, depth + 1)]))
}

function sanitized(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([name]) => name !== '__cursor').map(([name, value]) => {
    if (/(?:^|\.)raw$/.test(name) && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
      return [name, '[redacted]']
    }
    const digest = /(?:^|[._])(?:file_fingerprint|source_key)$/.test(name) &&
      typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    return [name, digest ? value : clean(value)]
  }))
}

const cursorKey = randomBytes(32)
type Rows = z.infer<typeof rowsSchema>
export function pagination(input: { cursor?: string }, client: Principal) {
  const { cursor, ...params } = input
  const sign = (payload: string) => createHmac('sha256', cursorKey)
    .update(JSON.stringify([client.digest, client.scopes, params, payload])).digest()
  function next(keys: unknown) {
    const data = Buffer.from(JSON.stringify([Date.now() + 900_000, keys])).toString('base64url')
    return data + '.' + sign(data).toString('base64url')
  }
  if (!cursor) return { next }
  const [data, tag] = cursor.split('.')
  if (/^[\w-]+\.[\w-]{43}$/.test(cursor) && timingSafeEqual(Buffer.from(sign(data).toString('base64url')), Buffer.from(tag))) {
    const [expires, after] = JSON.parse(Buffer.from(data, 'base64url').toString())
    if (expires > Date.now()) return { next, after }
  }
  throw new QueryError('Page token expired or invalid. Restart the query or repeat the original parameters.')
}

export function page(raw: Row[], limit: number, prepare = sanitized) {
  const rows: Row[] = []
  let bytes = 0
  for (const record of raw.slice(0, limit)) {
    const row = prepare(record)
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1
    if (bytes > 128 * 1024) {
      if (!rows.length) throw new QueryError('Result too large. Narrow the period or request fewer fields.')
      break
    }
    rows.push(row)
  }
  return rows
}

export async function history(read: Reader, client: Principal, input: Rows) {
  const { next, after } = pagination(input, client)
  const query = compileRows(input, client.scopes, after)
  const raw = await read(query)
  const rows = page(raw, query.limit)
  const nextCursor = raw.length > rows.length ? next(raw[rows.length - 1].__cursor) : null
  return { table: input.table, rows, nextCursor }
}

export async function aggregate(read: Reader, scopes: string[], input: z.infer<typeof aggregateSchema>) {
  const query = compileAggregate(input, scopes)
  const raw = await read(query)
  const rows = page(raw, query.limit)
  return { table: input.table, rows, truncated: raw.length > rows.length }
}

const carId = z.int().min(1).max(32767).describe('TeslaMate local cars.id.')
export const statusSchema = z.strictObject({ carId })
export const periodSchema = z.strictObject({ carId,
  start: rowsSchema.shape.start.unwrap().describe('Inclusive UTC start, e.g. 2025-01-01T00:00:00Z.'),
  end: rowsSchema.shape.end.unwrap().describe('Exclusive UTC end.'),
})
export const routeSchema = z.strictObject({
  driveId: z.int().positive().max(2147483647),
  sampleSeconds: rowsSchema.shape.sampleSeconds, limit: rowsSchema.shape.limit, cursor: rowsSchema.shape.cursor,
})

export async function route(read: Reader, client: Principal, input: z.infer<typeof routeSchema>) {
  if (!client.scopes.includes('history') || !client.scopes.includes('location')) throw new QueryError('Route access required.')
  const { driveId, ...paging } = input
  const [owner] = await read({ text: 'SELECT car_id FROM public.drives WHERE id=$1 LIMIT 1', values:[driveId], limit:1 })
  if (!owner?.car_id) {
    if (input.cursor) throw new QueryError('Route unavailable. Restart the query.')
    return { table:'positions', rows:[], nextCursor:null }
  }
  return history(read, client, { ...paging, table: 'positions', order: 'asc',
    filters: [{ field: 'drive_id', op: 'eq', value: driveId }, { field: 'car_id', op:'eq', value:Number(owner.car_id) }],
    fields: ['id', 'car_id', 'date', 'latitude', 'longitude', 'elevation', 'speed', 'power', 'battery_level'],
  })
}

export async function status(read: Reader, client: Principal, id: number) {
  const last = async (table: string, field: string, value: number, batteryOnly = false) => {
    const filters: NonNullable<Rows['filters']> = [{ field, op: 'eq', value }]
    if (batteryOnly) filters.push({ field: 'battery_level', op: 'not_null' })
    const fields = batteryOnly ? ['date', 'battery_level'] : undefined
    const query = compileRows({ table, fields, filters, limit: 1 }, client.scopes)
    const [row] = await read(query)
    return row ? sanitized(row) : null
  }
  const vehicle = await last('cars', 'id', id)
  if (!vehicle) throw new QueryError('Vehicle unavailable.')
  const position = await last('positions', 'car_id', id)
  const state = await last('states', 'car_id', id)
  const session = await last('charging_processes', 'car_id', id)
  const charge = typeof session?.id === 'number' ? await last('charges', 'charging_process_id', session.id) : null
  const fromPosition = position && position.battery_level == null ? await last('positions', 'car_id', id, true) : position
  // Imported sessions can overlap. Order battery readings by sample time across this car's sessions.
  const fromCharge = session ? await last('charges', 'charging_process_id.car_id', id, true) : null
  // Comparing the UTC text without its trailing Z preserves PostgreSQL microseconds.
  const stamp = (row: Row | null) => String(row?.date ?? '').replace(/Z$/, '')
  const useCharge = stamp(fromCharge) > stamp(fromPosition)
  const battery = useCharge ? fromCharge : fromPosition
  const now = Date.now()
  function observed<T extends Row>(row: T | null) {
    if (!row) return null
    const age = Math.floor((now - Date.parse(String(row.date))) / 1000)
    const valid = Number.isFinite(age) && age >= 0
    return { ...row, ageSeconds: valid ? age : null, freshness: !valid ? 'unknown' : age < 300 ? 'recent_record' : 'stale' }
  }
  return { source: 'teslamate_database', asOf: new Date(now).toISOString(), vehicle,
    latestBattery: observed(battery && { source: useCharge ? 'charges' : 'positions',
      date: battery.date, battery_level: battery.battery_level, unit: '%' }),
    latestPosition: observed(position), lastStateInterval: state, lastChargingSession: session,
    lastSessionSample: observed(charge), staleAfterSeconds: 300,
    timeBasis: 'Last recorded values only. State start marks a transition. Check MQTT receipt freshness separately.' }
}

function coverage(row: Row, field: string) {
  const known = row['count_' + field]
  if (row.count === '0') return 'none'
  if (known === '0') return 'missing'
  if (row['sum_' + field] == null) return 'invalid'
  return row.count === known ? 'complete' : 'partial'
}

// PostgreSQL stores these kWh values at scale two. Round only the final ratio.
function hundredths(kwh: unknown) {
  const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(kwh))
  return parts && BigInt(parts[1] + (parts[2] ?? '').padEnd(2, '0'))
}

export async function summary(read: Reader, scopes: string[], input: z.infer<typeof periodSchema>) {
  if (!scopes.includes('history') && !scopes.includes('summary')) throw new QueryError('Summary access required.')
  const { carId, start, end } = input
  const totals = async (table: string, fields: string[], filters: NonNullable<Rows['filters']> = []) => {
    const query = compileAggregate({ table, start, end,
      filters: [{ field: 'car_id', op: 'eq', value: carId }, { field: 'end_date', op: 'not_null' }, ...filters],
      metrics: [{ op: 'count' }, ...fields.flatMap(field => [{ op: 'sum', field }, { op: 'count', field }])],
    }, ['history'])
    const row = { ...(await read(query))[0] }
    for (const field of fields) {
      const key = 'sum_' + field
      if (!Number.isFinite(Number(row[key]))) row[key] = null
    }
    return row
  }
  const drives = await totals('drives', ['distance', 'duration_min'])
  const energy = ['charge_energy_added', 'charge_energy_used']
  const charging = await totals('charging_processes', [...energy, 'cost'])
  const pairs = await totals('charging_processes', energy, [
    { field: 'charge_energy_added', op: 'gte', value: 0 },
    { field: 'charge_energy_used', op: 'gt', value: 0 },
    // PostgreSQL sorts NaN above finite numbers. Both energy columns are numeric(8,2).
    ...energy.map(field => ({ field, op: 'lte' as const, value: '999999.99' })),
  ])
  const added = hundredths(pairs.sum_charge_energy_added)
  const used = hundredths(pairs.sum_charge_energy_used)
  const comparable = added !== null && used !== null && used > 0n
  const km = drives.sum_distance, minutes = Number(drives.sum_duration_min)
  const distance = coverage(drives, 'distance'), duration = coverage(drives, 'duration_min')
  const speedTenths = distance === 'complete' && duration === 'complete' && typeof km === 'number' && km >= 0 &&
    Number.isSafeInteger(minutes) && minutes > 0 ? 600 * km / minutes : null
  return { carId, start, end, drives, charging,
    meanSpeedKmh: speedTenths !== null && Number.isFinite(speedTenths) ? Math.round(speedTenths) / 10 : null,
    coverage: { distance, duration_min: duration, cost: coverage(charging, 'cost'),
      charge_energy_added: coverage(charging, 'charge_energy_added'),
      charge_energy_used: coverage(charging, 'charge_energy_used') },
    matchedEnergy: { count: pairs.count, addedKwh: pairs.sum_charge_energy_added, usedKwh: pairs.sum_charge_energy_used,
      addedToUsedPercent: comparable ? Number((added * 1000n + used / 2n) / used) / 10 : null,
      aboveInput: comparable ? added > used : null },
    basis: 'Completed events starting in [start,end) UTC. Distance km, time minutes, energy kWh, cost in owner currency. Partial sums omit missing values. Invalid totals are null. Mean speed uses total distance and logged duration. Matched energy compares battery kWh added to estimated charger kWh used for the same sessions (added >= 0, used > 0). Above 100% indicates inconsistent estimates.' }
}
