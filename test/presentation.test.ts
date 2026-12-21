import assert from 'node:assert/strict'
import test from 'node:test'
import { present } from '../src/presentation.ts'

test('compact redundant grand totals without mutating calculator inputs or losing any evidence', () => {
  const coverage = { matchedDrives: 2, drivingSeconds: 233.888 }
  const metrics = { drives: 2, distanceKm: 116.99514999999153, netKwh: 6.702053093292268,
    climateCoverage: { calibrationSeconds: { bucket: 201.6, car_history: 0.4, default_aux: 0 },
      meanAbsoluteDeltaC: 10.478, activeFraction: 0.456784, historyIdleKw: 0.328 },
    attribution: { propulsionResidualKwh: -0.000001 }, coverage }
  const assumptions = { massKg: 1950.123, regenRecovery: 0.65701, auxIdleKw: 0.3156 }
  const input = { bucket: 'total', rows: [{ ...metrics, bucket: null }], nextCursor: null, assumptions,
    totals: metrics, coverage: { ...coverage, sampled: false }, basis: 'Calibration explanation.' }
  const prior = structuredClone(input)
  const compact = present('efficiency_analysis', input, false)
  assert.deepEqual(compact, { bucket: 'total', nextCursor: null, assumptions,
    totals: { drives: 2, distanceKm: 117, netKwh: 6.7, attribution: { propulsionResidualKwh: 0 },
      climateCoverage: { calibrationSeconds: { bucket: 202, car_history: 0, default_aux: 0 },
        meanAbsoluteDeltaC: 10.5, activeFraction: 0.457, historyIdleKw: 0.3 } },
    coverage: { matchedDrives: 2, drivingSeconds: 234, sampled: false } })
  assert.deepEqual(present('efficiency_analysis', input, true), { ...compact, basis: input.basis })
  assert.deepEqual(input, prior)
})

test('preserve calendar and dimension rows, curves, ranked drives, cursors and unique coverage', () => {
  const totals = { sessions: 1, cost: '0.00', addedKwh: '17.50' }
  const input = { groupBy: 'total', bucket: 'total', totals, rows: [{ ...totals, coverage: { priced: 1 } }],
    coverage: { priced: 1, open: 0 } }
  for (const name of ['charging_analysis', 'efficiency_analysis']) {
    assert.ok(!('rows' in present(name, input, false)))
    for (const overrides of [{ bucket: 'day' }, { groupBy: 'type' }, { nextCursor: 'next' },
      { rows: [{ ...totals, dimension: 'fast' }] }, { coverage: { priced: 0 } },
      { rows: [{ ...totals, sessions: 2 }] }, { rows: [{ ...totals, unique: true }] }]) {
      const grouped = { ...input, ...overrides }
      assert.deepEqual(present(name, grouped, false), grouped)
    }
  }
  const curve = { ...input, curveBy: 'soc', sampling: 'Sampling explanation.' }
  assert.deepEqual(present('charging_analysis', curve, false), { ...input, curveBy: 'soc' })
  const ranked = { bucket: 'total', rows: [{ driveId: 5, acceleration: { peakMps2: 1.246 },
    speed: { timePercent: { under50: 19.3456 } } }] }
  assert.deepEqual(present('driving_behavior', ranked, false),
    { bucket: 'total', rows: [{ driveId: 5, acceleration: { peakMps2: 1.25 }, speed: { timePercent: { under50: 19.35 } } }] })
})

test('retain exact prices, thresholds, GPS, dates and nulls while rounding analytical readings', () => {
  const labels = { start: '2020-01-01T00:00:00.123456Z', latitude: 12.3456789, longitude: '-23.456789',
    address: 'Sample Street', carId: 27, driveIds: [1, 2], estimated: true, pricePerGridKwh: '0.1771923',
    knownCost: '12.34567', cost: null, minDistanceKm: 0.012345, coverage: { matchedDistancePercent: 89.9996 } }
  const input = { ...labels, estimatedCostPerKm: 0.05387, costPerAddedKwh: 0.198374,
    health: { deltaBar: -0.079931, basis: 'Sensor explanation.' }, basis: 'Report explanation.' }
  const compact = { ...labels, estimatedCostPerKm: 0.05387, costPerAddedKwh: 0.1984, health: { deltaBar: -0.08 } }
  assert.deepEqual(present('vehicle_digest', input, false), compact)
  assert.deepEqual(present('vehicle_digest', input, true), { ...compact, basis: input.basis,
    health: { ...compact.health, basis: input.health.basis } })
  const battery = { baselineSource: 'supplied', rows: [{ baselineKwh: 72.12345, efficiencyKwhPerKm: 0.15432,
    capacityKwh: { min: 66.98765, median: 68.0632, max: 69.871 } }] }
  assert.deepEqual(present('battery_health', battery, false),
    { baselineSource: 'supplied', rows: [{ baselineKwh: 72.12345, efficiencyKwhPerKm: 0.1543,
      capacityKwh: { min: 66.99, median: 68.06, max: 69.87 } }] })
  assert.deepEqual(present('vampire_drain', { stateSeconds: { unobserved: 9.31e-10, asleep: 5.9, suspended: null },
    percentPerDay: 0.0009283, kmPerDay: NaN }, false),
    { stateSeconds: { unobserved: 0, asleep: 6, suspended: null }, percentPerDay: 0.0009, kmPerDay: null })
  for (const name of ['read_history', 'aggregate_history', 'vehicle_status', 'period_summary', 'consumption_report',
    'save_geofence', 'set_charge_cost', 'tag_drives']) assert.equal(present(name, input, false), input)
})
