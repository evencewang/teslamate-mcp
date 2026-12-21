import type { Principal } from './auth.ts'
import type { Reader, Row } from './db.ts'
import { drivingBehavior } from './behavior.ts'
import { chargingAnalysis } from './charging.ts'
import { batteryHealth } from './battery.ts'
import { QueryError } from './query.ts'

// The only inputs to these internal calculations are the pinned car and the
// calendar window returned by consumption_report. No raw tool result escapes.
export async function reportHighlights(read: Reader, client: Principal, carId: number,
    frequency: 'week' | 'month' | 'year', start: string, end: string) {
  if (!client.scopes.includes('history') && !(client.scopes.length === 1 &&
      client.scopes[0] === 'reports' && client.reportCarId === carId)) throw new QueryError('Report unavailable.')
  const period = { carId, start, end }
  // The report credential stays unchanged. Never pass an arbitrary tool name,
  // user-supplied filters, a session ID, a cursor or a location dimension.
  const internal: Principal = { id: client.id, digest: client.digest, expiresAt: client.expiresAt, scopes: ['history'] }
  try {
    switch (frequency) {
      case 'week': {
        const { rows } = await drivingBehavior(read, internal, { ...period, bucket: 'total', limit: 1 }, true)
        const row = rows[0]
        if (!row) return null
        const coverage = row.coverage as Row, regen = row.regen as Row
        return { week: {
          drives: row.drives, observedDrives: coverage.drivesWithSamples,
          motionDrives: coverage.motionDrives, powerDrives: coverage.powerDrives,
          motionCoverage: coverage.accelerationTimePercent, powerCoverage: coverage.powerTimePercent,
          hardAccelerations: (row.acceleration as Row).hardEventsPer100Km,
          hardBraking: (row.braking as Row).hardEventsPer100Km,
          recoveredKWh: regen.energyKwh, regenPercent: regen.shareOfDischargePercent,
        } }
      }
      case 'month': {
        const result = await chargingAnalysis(read, internal, { ...period, groupBy: 'type', limit: 3 })
        if (!('rows' in result) || !result.coverage.completed) return null
        const count = (type: string) => result.rows.find(r => (r.dimension as Row).type === type)?.sessions ?? 0
        const heat = (result.coverage as Row).preconditioning as Row
        return { month: {
          sessions: result.coverage.completed, fast: count('fast'), other: count('non_fast'), unknown: count('unknown'),
          heating: heat.detected, heatingKnown: Number(heat.detected) + Number(heat.not_detected),
        } }
      }
      case 'year': {
        const { rows } = await batteryHealth(read, internal, period)
        const row = rows[0]
        if (!row || !row.coverage.completed) return null
        const { samples, recentSamples, confidence } = row.coverage
        return { year: { samples, recentSamples, confidence,
          usableKWh: row.usableCapacityKwh,
          belowPeakPercent: confidence === 'supported' ? row.degradationPercent : null } }
      }
    }
  } catch {
    // Preserve the complete two-period totals if an optional telemetry query times out.
    return null
  }
}
