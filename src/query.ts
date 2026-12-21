import { z } from 'zod'
import { sensitiveValue } from './auth.ts'
import { catalog, type Table } from './catalog.ts'

const utc = z.iso.datetime().regex(/^(?!0000).+T\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/)
const timeZone = z.string().max(64).regex(/^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2})$/).refine(zone => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
})
const field = z.string().max(63).regex(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?$/)
const scalar = z.union([z.string().max(512).regex(/^[^\x00]*$/), z.number(), z.boolean()])
const common = {
  table: z.string().max(63).regex(/^[a-z][a-z0-9_]*$/),
  start: utc.optional().describe('Inclusive UTC timestamp, e.g. 2025-01-01T00:00:00Z, up to six fractional digits.'),
  end: utc.optional().describe('Exclusive UTC timestamp.'),
  filters: z.array(z.strictObject({
    field,
    op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in', 'is_null', 'not_null']),
    value: z.union([scalar, z.array(scalar).min(1).max(32)]).optional()
  })).max(12).optional().describe('All must match. Use arrays for in, omit value for null checks, use strings for exact decimals and large integers.'),
  limit: z.int().min(1).max(200).optional().describe('Maximum results, default 50.')
}
export const rowsSchema = z.strictObject({
  ...common,
  fields: z.array(field).min(1).max(64).optional().describe('Defaults to permitted base fields. Join with foreign_key.target_field.'),
  order: z.enum(['asc', 'desc']).optional().describe('By time then key, or key alone. Defaults to desc.'),
  sampleSeconds: z.int().min(1).max(31_536_000).optional().describe('First observation per interval aligned to the UTC epoch.'),
  sampleBy: z.array(field).min(1).max(4).optional().describe('Sample independently per group, e.g. ["car_id"].'),
  cursor: z.string().min(1).max(2048).optional().describe('Next page token. Repeat all other arguments unchanged.')
})
export const aggregateSchema = z.strictObject({
  ...common,
  metrics: z.array(z.strictObject({
    op: z.enum(['count', 'avg', 'min', 'max', 'sum', 'percentile']),
    percentile: z.int().min(1).max(99).optional().describe('Required only for percentile. Use 50 for median. Returns a linearly interpolated number as p50_field etc. Excludes bigint.'),
    field: field.optional().describe('Omit only for count of all rows. Use foreign_key.target_field for a join.')
  })).min(1).max(8),
  groupBy: z.array(field).min(1).max(4).optional(),
  bucket: z.enum(['hour', 'day', 'week', 'month', 'year']).optional().describe('Calendar groups, newest first. Weeks start Monday. The bucket timestamp is UTC.'),
  timeZone: timeZone.optional().describe('With bucket, group by local calendar boundaries in an IANA zone such as America/Halifax. Defaults to UTC. Start and end filters remain UTC.')
})

export class QueryError extends Error {}
export type Query = { text: string; values: unknown[]; limit: number }

export function period(input: { start: string; end: string; bucket?: string; timeZone?: string }) {
  const stamp = (s: string) => s.slice(0, 19) + s.slice(20, -1).padEnd(6, '0')
  check(stamp(input.start) < stamp(input.end), 'End must be after start.')
  check(!input.timeZone || input.bucket, 'timeZone requires a bucket.')
}

// If midnight repeats, pick the earlier instant when the previous offset still matches.
export function midnight(bucket: string, zone: string) {
  const first = `((${bucket} - INTERVAL '1 day') AT TIME ZONE ${zone} AT TIME ZONE 'UTC' + INTERVAL '1 day')`
  return `CASE WHEN (${first} AT TIME ZONE 'UTC' AT TIME ZONE ${zone}) = ${bucket} THEN ${first} ELSE ${bucket} AT TIME ZONE ${zone} AT TIME ZONE 'UTC' END`
}

export function calendar(timestamp: string, unit: string, zone: string) {
  return midnight(`pg_catalog.date_trunc(${unit}, ${timestamp} AT TIME ZONE 'UTC' AT TIME ZONE ${zone})`, zone)
}
type Scalar = z.infer<typeof scalar>
type Scopes = readonly string[]

function check(ok: unknown, message = 'Table or field unavailable.'): asserts ok {
  if (!ok) throw new QueryError(message)
}

function allowedTable(name: string, scopes: Scopes) {
  check(scopes.includes('history') && Object.hasOwn(catalog, name))
  const table = catalog[name]
  check(!table.scope || scopes.includes(table.scope))
  return table
}

export function accessibleColumns(name: string, scopes: Scopes): string[] {
  const table = allowedTable(name, scopes)
  return Object.keys(table.columns).filter(key => {
    const scope = table.columns[key].scope
    return !scope || scopes.includes(scope)
  })
}

const numeric = /^(?:smallint|integer|bigint|double precision|numeric\b)/
const comparisons = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

function valid(type: string, value: Scalar, choices?: string[]) {
  if (choices) return typeof value === 'string' && choices.includes(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type.startsWith('timestamp')) return utc.safeParse(value).success
  if (!numeric.test(type)) return typeof value === 'string'
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) return false
  if (type === 'integer' || type === 'bigint' || type === 'smallint') {
    if (!/^-?\d{1,19}$/.test(String(value))) return false
    const bits = type === 'smallint' ? 16 : type === 'integer' ? 32 : 64
    return BigInt.asIntN(bits, BigInt(value)) === BigInt(value)
  }
  return /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/.test(String(value)) && Number.isFinite(Number(value))
}

function build(input: z.infer<typeof rowsSchema> | z.infer<typeof aggregateSchema>, scopes: Scopes) {
  const table = allowedTable(input.table, scopes)
  const values: unknown[] = []
  const bind = (value: unknown) => `$${values.push(value)}`
  const joins = new Set<string>()
  const where: string[] = []
  function column(source: Table, key: string) {
    check(Object.hasOwn(source.columns, key))
    const col = source.columns[key]
    check(!col.scope || scopes.includes(col.scope))
    return col
  }

  function resolve(name: string, projection = false) {
    const [first, second] = name.split('.')
    let col = column(table, first)
    let sql = `b.${quote(first)}`
    if (second) {
      check(table.relations && Object.hasOwn(table.relations, first))
      const targetName = table.relations[first]
      const target = allowedTable(targetName, scopes)
      column(target, 'id')
      col = column(target, second)
      const alias = quote(first)
      joins.add(`LEFT JOIN "public".${quote(targetName)} AS ${alias} ON ${sql} = ${alias}."id"`)
      sql = `${alias}.${quote(second)}`
    }
    check(projection || (col.type !== 'jsonb' && !col.type.endsWith('[]')), 'Structured fields are projection-only.')
    // Apply the same safe origin to selection, comparisons, grouping and statistics.
    if (['base_url', 'grafana_url'].includes(second ?? first)) {
      sql = `pg_catalog.substring(${sql}::text, '^(https?://(?:[A-Za-z0-9.-]+|[[][A-Fa-f0-9:.]+[]])(?::[0-9]{1,5})?)(?:[/?#]|$)')`
    } else if (col.type === 'jsonb') {
      sql = `CASE WHEN pg_catalog.octet_length(${sql}::text) > 65536 THEN '{"error":"[omitted: over 64 KiB]"}'::jsonb ELSE ${sql} END`
    } else if (col.type === 'text' || col.type.endsWith('[]')) {
      const marker = col.type === 'text' ? "'[omitted: over 8 KiB]'" : "ARRAY['[omitted: over 8 KiB]']::varchar[]"
      sql = `CASE WHEN pg_catalog.octet_length(${sql}::text) > 8192 THEN ${marker} ELSE ${sql} END`
    }
    if (col.type === 'text' || col.type.startsWith('character varying(') && !col.type.endsWith('[]')) {
      // Keep predicates, extrema and grouping from exposing masked labels indirectly.
      const digest = ['source_key', 'file_fingerprint'].includes(second ?? first)
      const mask = digest ? `${sql} !~ '^[a-f0-9]{64}$' AND ` : ''
      sql = `CASE WHEN ${mask}${sql} ~* $tmcp$${sensitiveValue.source}$tmcp$ THEN '[redacted]' ELSE ${sql} END`
    }
    return { sql, type: col.type, choices: col.values }
  }

  function time() {
    check(table.time, 'This table has no primary time field.')
    return resolve(table.time).sql
  }
  if (input.start && input.end) period({ start: input.start, end: input.end })
  if (input.start) where.push(`${time()} >= ${bind(input.start)}`)
  if (input.end) where.push(`${time()} < ${bind(input.end)}`)
  for (const { field, op, value } of input.filters ?? []) {
    const { sql, type, choices } = resolve(field)
    if (op === 'is_null' || op === 'not_null') {
      check(value === undefined, 'Omit value for a null check.')
      where.push(`${sql} IS ${op === 'not_null' ? 'NOT ' : ''}NULL`)
    } else if (op === 'in') {
      check(Array.isArray(value) && value.every(v => valid(type, v, choices)), 'Expected a list of matching values.')
      where.push(`${sql} IN (${value.map(bind).join(', ')})`)
    } else {
      check(value !== undefined && !Array.isArray(value) && valid(type, value, choices), 'Expected a value matching the field type.')
      where.push(`${sql} ${comparisons[op]} ${bind(value)}`)
    }
  }
  const from = () => [`FROM "public".${quote(input.table)} AS b`, ...joins,
    ...(where.length ? ['WHERE ' + where.join(' AND ')] : [])].join(' ')
  // pg buffers a complete result before the stricter MCP response byte budget is applied.
  let width = 0
  function project(name: string, structured = false) {
    const col = resolve(name, structured)
    width += col.type === 'jsonb' ? 65536 : col.type === 'text' || col.type.endsWith('[]') ? 8192
      : col.type.startsWith('character varying') ? 2048 : 64
    return col
  }
  const pageSize = () => Math.min(input.limit ?? 50, Math.max(1, Math.floor(1048576 / width)))
  return { resolve, project, pageSize, from, where, table, values, time, bind }
}

export function compileRows(raw: unknown, scopes: Scopes, after?: readonly string[]): Query {
  const parsed = rowsSchema.safeParse(raw)
  check(parsed.success, 'Invalid row query arguments.')
  const input = parsed.data
  const { resolve, project, pageSize, from, where, table, values, time, bind } = build(input, scopes)
  const fields = input.fields ?? accessibleColumns(input.table, scopes)
  check(fields.length && new Set(fields).size === fields.length, 'Select distinct fields.')
  const columns = fields.map(name => `${project(name, true).sql} AS ${quote(name)}`)
  const limit = pageSize()
  const keys = [...(table.time ? [time()] : []), ...table.key.map(k => resolve(k).sql)]
  const sort = keys.map((_, i) => `__k${i}`)
  keys.forEach((sql, i) => columns.push(`${sql} AS ${sort[i]}`))
  const asc = input.order === 'asc'
  check(input.cursor === undefined || after, 'Invalid cursor.')
  if (after) {
    check(Array.isArray(after) && after.length === sort.length && after.every(v => typeof v === 'string' && v.length <= 128), 'Invalid cursor.')
  }
  const step = input.sampleSeconds && bind(input.sampleSeconds)
  const cursorValues = after?.map(bind)
  let distinct = '', sampleOrder = ''
  if (step) {
    const bin = (ts: string) => `pg_catalog.date_bin(${step}::integer * INTERVAL '1 second', ${ts}, TIMESTAMP '1970-01-01')`
    // Prune completed bins before sorting. Retain earlier samples in the cursor bin so the winner cannot change.
    if (cursorValues) where.push(asc ? `${time()} >= ${bin(cursorValues[0] + '::timestamp')}` : `${time()} <= ${cursorValues[0]}`)
    const groups = [bin(time()), ...(input.sampleBy ?? []).map(k => resolve(k).sql)]
    distinct = `DISTINCT ON (${groups.join(', ')}) `
    sampleOrder = ` ORDER BY ${[...groups, ...keys].join(', ')}`
  } else check(!input.sampleBy, 'sampleBy requires sampleSeconds.')
  // Apply pagination after sampling so a partial page cannot select a second row in a bin.
  const data = `SELECT ${distinct}${columns.join(', ')} ${from()}${sampleOrder}`
  const seek = cursorValues ? ` WHERE (${sort.join(', ')}) ${asc ? '>' : '<'} (${cursorValues.join(', ')})` : ''
  const cursor = `ARRAY[${sort.map(k => k + '::text').join(', ')}] AS __cursor`
  const order = sort.map(k => `${k} ${asc ? 'ASC' : 'DESC'}`).join(', ')
  const text = `SELECT ${fields.map(quote).join(', ')}, ${cursor} FROM (${data}) AS d${seek} ORDER BY ${order} LIMIT ${bind(limit + 1)}`
  return { text, values, limit }
}

export function compileAggregate(raw: unknown, scopes: Scopes): Query {
  const parsed = aggregateSchema.safeParse(raw)
  check(parsed.success, 'Invalid aggregate query arguments.')
  const input = parsed.data
  const { project, pageSize, from, values, time, bind } = build(input, scopes)
  const columns = new Map<string, string>()
  check(!input.timeZone || input.bucket, 'timeZone requires a bucket.')
  let zone: string | undefined
  if (input.bucket) {
    const unit = bind(input.bucket)
    if (input.timeZone && input.timeZone !== 'UTC') zone = bind(input.timeZone)
    const local = zone ? `${time()} AT TIME ZONE 'UTC' AT TIME ZONE ${zone}` : time()
    columns.set('bucket', `pg_catalog.date_trunc(${unit}, ${local})`)
  }
  for (const name of input.groupBy ?? []) {
    check(!columns.has(name), 'Duplicate group.')
    columns.set(name, project(name).sql)
  }
  const groups = Array.from(columns.keys(), (_, i) => String(i + 1))
  for (const { op, field, percentile } of input.metrics) {
    check((op === 'percentile') === (percentile !== undefined), 'Supply percentile only with op=percentile.')
    const name = field ? `${percentile ? 'p' + percentile : op}_${field}` : op
    check(!columns.has(name) && name.length <= 63, 'Duplicate or too long metric name.')
    const col = field ? project(field) : undefined
    check(col || op === 'count', 'Specify a field for this metric.')
    if (op === 'avg' || op === 'sum' || op === 'percentile') check(col && numeric.test(col.type), 'Metric requires a numeric field.')
    if (op === 'min' || op === 'max') check(col?.type !== 'boolean', 'Min and max do not accept booleans.')
    if (percentile) {
      check(col && col.type !== 'bigint', 'Percentiles cannot preserve bigint precision.')
      columns.set(name, `pg_catalog.percentile_cont(${bind(percentile / 100)}) WITHIN GROUP (ORDER BY ${col.sql}::double precision)`)
    } else columns.set(name, `pg_catalog.${op}(${col?.sql ?? '*'})`)
  }
  const limit = pageSize()
  const select = Array.from(columns, ([name, sql]) => `${sql} AS ${quote(name)}`).join(', ')
  const order = groups.map((g, i) => i === 0 && input.bucket ? g + ' DESC' : g).join(', ')
  const group = groups.length ? ` GROUP BY ${groups.join(', ')}` : ''
  let sql = `SELECT ${select} ${from()}${group}`
  if (zone) {
    const local = (ts: string) => `(${ts} AT TIME ZONE 'UTC' AT TIME ZONE ${zone})`
    const rest = Array.from(columns.keys()).slice(1).map(quote).join(', ')
    let boundary: string
    if (input.bucket === 'hour') {
      // Split repeated local hours by UTC offset. Only a partial-hour transition needs a second-level lookup.
      sql = `SELECT ${select}, ${local(time())} - ${time()} AS __offset ${from()}${group}, ${columns.size + 1}`
      const start = '(bucket - __offset)'
      boundary = `CASE WHEN ${local(start)} = bucket THEN ${start} ELSE (
        SELECT pg_catalog.min(ts) FROM pg_catalog.generate_series(${start}, ${start} + INTERVAL '3599 seconds', INTERVAL '1 second') AS s(ts)
        WHERE ${local('ts')} - ts = __offset
      ) END`
    } else {
      boundary = midnight('bucket', zone)
    }
    sql = `SELECT ${boundary} AS bucket, ${rest} FROM (${sql}) AS g`
  }
  return { text: `${sql}${order ? ' ORDER BY ' + order : ''} LIMIT ${bind(limit + 1)}`, values, limit }
}
