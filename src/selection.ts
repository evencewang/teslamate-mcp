import { z } from 'zod'
import { periodSchema, statusSchema } from './data.ts'
import type { Reader, Row } from './db.ts'
import { aggregateSchema, midnight, QueryError } from './query.ts'

export const optionalCar = statusSchema.shape.carId.optional().describe('Omit only when exactly one car is available.')
export const dates = {
  preset: z.enum(['today', 'yesterday', 'last_7d', 'last_30d', 'this_month']).optional()
    .describe('Local dates through today, except yesterday. Replaces start/end.'),
  timeZone: aggregateSchema.shape.timeZone.describe('IANA zone for presets and calendar buckets. Default UTC.'),
}
export const reportOptions = {
  ...dates, carId: optionalCar, start: periodSchema.shape.start.optional(), end: periodSchema.shape.end.optional(),
  includeBasis: z.boolean().optional().describe('Include methodology. Default false.'),
}

export async function singleCar(read: Reader) {
  const cars = await read({ text: 'SELECT id FROM public.cars ORDER BY id LIMIT 2', values: [], limit: 2 })
  if (cars.length !== 1) throw new QueryError('Supply carId unless exactly one car is available.')
  return statusSchema.shape.carId.parse(cars[0].id)
}

type Preset = z.infer<typeof dates.preset>
type Selection = { preset?: Preset; timeZone?: string; start?: string; end?: string; driveId?: number; sessionId?: number }
export type ReportInput = Selection & Row & { carId?: number; includeBasis?: boolean; bucket?: string }

export function requireInput<T extends z.ZodType>(schema: T, args: unknown): z.infer<T> {
  const result = schema.safeParse(args)
  if (!result.success) throw new QueryError('Invalid options for this mode. Check the dates, grouping and paging options.')
  return result.data
}

// Revalidate against the chosen calculator, including its cross-field constraints.
export async function runReport<T extends z.ZodObject>(read: Reader, input: ReportInput, schema: T,
  run: (reader: Reader, args: z.infer<T>) => Promise<object>) {
  const { preset, timeZone, includeBasis, ...args } = input
  if (Object.keys(args).some(k => !Object.hasOwn(schema.shape, k)) || (preset && !schema.shape.start)) {
    throw new QueryError('Do not mix options from different report modes.')
  }
  if (schema.shape.start && !preset && !input.driveId && !input.sessionId && (!input.start || !input.end)) {
    throw new QueryError('Supply start and end in UTC or a local date preset.')
  }
  const dates = await resolveDates(read, input)
  const carId = input.carId ?? await singleCar(read)
  const zoned = schema.shape.timeZone && (args.bucket || !schema.shape.bucket)
  const data: Row = { ...await run(read, requireInput(schema, { ...args, ...dates, carId, ...(zoned ? { timeZone } : {}) })) }
  if (args.includeRows === false || args.topOutliers) {
    delete data.rows
    delete data.nextCursor
  }
  return preset ? { ...data, preset, timeZone: timeZone ?? 'UTC' } : data
}

// Use whole local dates so retries and subsequent pages resolve the same UTC boundaries.
export async function resolveDates(read: Reader, input: Selection, now = new Date().toISOString()) {
  const { preset, timeZone = 'UTC' } = input
  if (!preset) return {}
  if (input.start || input.end || input.driveId || input.sessionId) {
    throw new QueryError('Use a preset without UTC dates, driveId or sessionId.')
  }
  const days = preset === 'last_7d' ? 6 : preset === 'last_30d' ? 29 : preset === 'yesterday' ? 1 : 0
  const [window] = await read({ limit: 1, values: [now, timeZone, days, preset], text: `
    WITH anchor AS (
      SELECT date_trunc('day', $1::timestamp AT TIME ZONE 'UTC' AT TIME ZONE $2::text) AS today
    ), boundaries AS (
      SELECT CASE WHEN $4='this_month' THEN date_trunc('month', today)
          ELSE today - $3::int * interval '1 day' END AS lo,
        CASE WHEN $4='yesterday' THEN today ELSE today + interval '1 day' END AS hi FROM anchor
    )
    SELECT ${midnight('lo', '$2::text')} AS start, ${midnight('hi', '$2::text')} AS "end" FROM boundaries` })
  return { start: periodSchema.shape.start.parse(window.start), end: periodSchema.shape.end.parse(window.end) }
}
