import type { Row } from './db.ts'

const analyses = new Set(['vehicle_digest', 'efficiency_analysis', 'charging_analysis', 'driving_behavior',
  'battery_health', 'vampire_drain', 'trip_groups', 'data_gaps', 'tag_summary'])

function precision(key: string, parent: string) {
  if (parent === 'assumptions' || key === 'minDistanceKm' || key === 'ratePerKwh' || key === 'matchedDistancePercent') return
  if (key === 'seconds' || key.endsWith('Seconds') || parent === 'stateSeconds' || parent === 'calibrationSeconds') return 0
  if (key === 'estimatedCostPerKm') return
  if (/(?:cost|price)Per.*(?:Km|Kwh)$|KwhPerKm$|PerDay$/i.test(key)) return 4
  if (/(?:Fraction|Per100Km)$/.test(key)) return 3
  if (/(?:Kw|TempC|DeltaC|Kmh)$/.test(key)) return 1
  if (/(?:Km|Mi|Kwh|Percent|Bar|Mps2|WhPerHour)$/i.test(key) || parent === 'timePercent' ||
      /^(?:capacityKwh|projectedRatedKm|projectedIdealKm)$/.test(parent)) return 2
}

function covers(outer: Row, inner: Row) {
  return Object.entries(inner).every(([k, v]) => Object.hasOwn(outer, k) && JSON.stringify(outer[k]) === JSON.stringify(v))
}

// Compact only at the MCP boundary. Calculations, report revisions and mobile highlights need full precision.
export function present(name: string, data: object, includeBasis: boolean): object {
  if (!analyses.has(name)) return data
  const report: Row = { ...data }
  const { rows, bucket, groupBy } = report
  const totals = report.totals as Row | undefined, coverage = report.coverage as Row | undefined
  const ungrouped = name === 'efficiency_analysis' && (groupBy == null || groupBy === 'total') ||
    name === 'charging_analysis' && groupBy === 'total' && !report.curveBy
  if (ungrouped && (bucket == null || bucket === 'total') && totals && !report.nextCursor &&
      Array.isArray(rows) && rows.length === 1) {
    const { dimension, bucket: stamp, coverage: quality, ...values } = rows[0]
    if (dimension == null && stamp == null && covers(totals, values) &&
        (!quality || coverage && covers(coverage, quality))) delete report.rows
  }
  if (totals?.coverage && coverage && covers(coverage, totals.coverage as Row)) {
    const { coverage: _, ...values } = totals
    report.totals = values
  }

  function format(value: unknown, key = '', parent = ''): unknown {
    if (Array.isArray(value)) return value.map(item => format(item, key, parent))
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value)
        .filter(([k, v]) => includeBasis || typeof v !== 'string' || !['basis', 'sampling', 'clustering'].includes(k))
        .map(([k, v]) => [k, format(v, k, key)]))
    }
    if (typeof value !== 'number' || Number.isInteger(value)) return value
    if (!Number.isFinite(value)) return null
    if (key === 'baselineKwh' && report.baselineSource === 'supplied') return value
    const digits = precision(key, parent)
    return digits == null ? value : Number(value.toFixed(digits)) || 0
  }
  return format(report) as object
}
