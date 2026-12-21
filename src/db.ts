import pg from 'pg'
import { z } from 'zod'
import { catalog } from './catalog.ts'
import type { Query } from './query.ts'

export const databaseSchema = z.strictObject({
  host: z.union([z.hostname(), z.ipv4(), z.ipv6(), z.string().regex(/^\/[^\0]+$/)]),
  port: z.int().min(1).max(65535).default(5432),
  database: z.string().regex(/^[a-zA-Z0-9_-]{1,63}$/),
  password: z.string().min(20).max(1024),
  tls: z.boolean().default(true),
  ca: z.string().min(1).max(65536).optional(),
}).refine(c => c.tls ? !c.host.startsWith('/') :
  !c.ca && (c.host.startsWith('/') || ['127.0.0.1', '::1'].includes(c.host)))

export type DatabaseConfig = z.infer<typeof databaseSchema>
export type Row = Record<string, unknown>
export type Reader = (query: Query) => Promise<Row[]>

// pg's default timestamp parser assumes local time and truncates microseconds.
const types: pg.CustomTypesConfig = {
  getTypeParser(oid, format) {
    if (oid === 1114 && format !== 'binary') return (value: string) => value.replace(' ', 'T') + 'Z'
    return pg.types.getTypeParser(oid, format)
  },
}

const expected = new Map(Object.entries(catalog).flatMap(([table, definition]) =>
  Object.entries(definition.columns).map(([field, col]) => [table + '.' + field, col.type] as const)))

export const roleBoundary = `session_user = current_user
    AND current_setting('default_transaction_read_only') = 'on'
    AND current_setting('log_parameter_max_length') = '0'
    AND current_setting('log_parameter_max_length_on_error') = '0'
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit)
    AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
    AND NOT has_database_privilege(current_database(), 'CREATE,CONNECT WITH GRANT OPTION')
    AND has_schema_privilege('public', 'USAGE')
    AND NOT has_schema_privilege('public', 'USAGE WITH GRANT OPTION')
    AND NOT EXISTS (
      SELECT FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      AND has_schema_privilege(n.oid, CASE WHEN n.nspname = 'public' THEN 'CREATE' ELSE 'USAGE,CREATE' END))
    AND NOT EXISTS (
      SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef AND has_function_privilege(p.oid, 'EXECUTE'))`

const permissions = `
  SELECT current_user = 'teslamate_mcp' AND ${roleBoundary}
    AND current_setting('transaction_read_only') = 'on'
    AND NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','v','m','p','f','S') AND
        (c.relowner = r.oid OR CASE WHEN c.relkind = 'S'
        THEN has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE')
        ELSE has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
          OR has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION') END))
    AS safe
  FROM pg_roles r WHERE rolname = current_user`

const fields = `
  SELECT c.relname AS relation, a.attname AS field, c.relkind AS kind,
         format_type(a.atttypid, a.atttypmod) AS type, has_column_privilege(c.oid, a.attnum, 'SELECT') AS readable,
         a.attnotnull AS required, EXISTS (
           SELECT FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary
           AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum) AS pk,
         ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = a.atttypid) AS choices
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
  WHERE n.nspname = 'public' AND c.relkind IN ('r','v','m','p','f')
    AND a.attnum > 0 AND NOT a.attisdropped LIMIT 2048`

export function connectionOptions(config: DatabaseConfig): pg.ClientConfig {
  const c = databaseSchema.parse(config)
  return {
    host: c.host, port: c.port, database: c.database, password: c.password,
    ssl: c.tls ? { ca: c.ca, rejectUnauthorized: true, minVersion: 'TLSv1.2' } : false,
    options: '-c search_path=pg_catalog -c timezone=UTC -c datestyle=ISO,YMD -c work_mem=4MB -c max_parallel_workers_per_gather=0',
    application_name: 'teslamate-mcp', types, connectionTimeoutMillis: 3000,
    statement_timeout: 5000, lock_timeout: 1000, idle_in_transaction_session_timeout: 7000, query_timeout: 6500,
  }
}

export class Database {
  #pool: pg.Pool

  constructor(config: DatabaseConfig) {
    this.#pool = new pg.Pool({
      ...connectionOptions(config), user: 'teslamate_mcp', max: 4, idleTimeoutMillis: 15000,
    })
    this.#pool.on('error', () => console.error('Database connection unavailable.'))
  }

  async #transaction<T>(run: (connection: pg.PoolClient) => Promise<T>) {
    const connection = await this.#pool.connect()
    try {
      await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      if (!(await connection.query(permissions)).rows[0]?.safe) throw new Error('Unsafe database permissions')
      const result = await run(connection)
      await connection.query('ROLLBACK')
      connection.release()
      return result
    } catch (error) {
      connection.release(true)
      throw error
    }
  }

  async coverage() {
    return this.#transaction(async connection => {
      const { rows } = await connection.query(fields)
      const missing = new Map(expected)
      let extra = 0, changed = 0, unauthorized = 0
      for (const { relation, field, kind, type, readable, required, pk, choices } of rows) {
        const key = relation + '.' + field
        if (!expected.has(key)) extra++
        else {
          const table = catalog[relation]
          const values = table.columns[field].values ?? []
          if (kind !== 'r' || type.replace(/^public\./, '') !== expected.get(key) ||
              pk !== table.key.includes(field) || table.time === field && !required ||
              choices.length !== values.length || !values.every(value => choices.includes(value))) changed++
        }
        if (readable !== expected.has(key)) unauthorized++
        missing.delete(key)
      }
      const ok = !extra && !changed && !unauthorized && !missing.size
      return { ok, tables: Object.keys(catalog).length, expected: expected.size, found: rows.length,
        missing: missing.size, extra, changed, unauthorized }
    })
  }

  snapshot = <T>(run: (read: Reader) => Promise<T>) => this.#transaction(async connection => {
    let active = true
    try {
      return await run(async ({ text, values }) => {
        if (!active) throw new Error('Snapshot ended')
        return (await connection.query({ text, values })).rows
      })
    } finally {
      active = false
    }
  })

  read: Reader = query => this.snapshot(read => read(query))

  // Availability affects query cost, not the storage contract or the reader's column grants.
  async analysisIndexes() {
    return this.read({ values: [], limit: 2, text: `
      WITH wanted(relation, key) AS (VALUES ('positions','drive_id'), ('charges','charging_process_id')),
      candidates AS (
        SELECT t.relname AS relation, am.amname, a.attname AS first_key, b.attname AS second_key
        FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
          JOIN pg_class idx ON idx.oid=i.indexrelid JOIN pg_am am ON am.oid=idx.relam
          JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=i.indkey[0]
          LEFT JOIN pg_attribute b ON b.attrelid=t.oid AND b.attnum=i.indkey[1] AND i.indnkeyatts>=2
        WHERE t.relnamespace='public'::regnamespace AND t.relname IN ('positions','charges')
          AND i.indisvalid AND i.indisready AND i.indpred IS NULL
      )
      SELECT w.relation, w.key,
        coalesce(bool_or(amname='btree'),false) AS "leadingBtree",
        coalesce(bool_or(amname='btree' AND second_key='date'),false) AS "orderedByDate",
        coalesce(bool_or(amname='brin' AND second_key='date'),false) AS "brinWithDate"
      FROM wanted w LEFT JOIN candidates c ON c.relation=w.relation AND c.first_key=w.key
      GROUP BY w.relation, w.key ORDER BY w.relation LIMIT 2` })
  }

  close() {
    return this.#pool.end()
  }
}
