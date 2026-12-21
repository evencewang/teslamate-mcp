import { events } from './behavior.ts'
import type { Reader } from './db.ts'

// The caller selects a single fresh, bounded open drive in the same read snapshot.
export async function currentMotion(read: Reader, carId: number, driveId: number, start: string, end: string) {
  const [r] = await read({ values: [carId, driveId, start, end], limit: 1, text: `
    WITH samples AS (
      SELECT e.*, round(elapsed*1000000)::bigint AS us, round(motion_dt*1000000)::bigint AS motion_us,
        elapsed > 0 AND speed >= 0 AND next_speed >= 0 AND greatest(speed,next_speed) >= 5 AS moving,
        speed_pair AND power IS NOT NULL AS powered,
        a IS NOT NULL AND greatest(speed,target_speed) >= 5 AS moving_anchor
      FROM (SELECT $2::int AS id, $3::timestamp AS start_date, $4::timestamp AS end_date) d
      CROSS JOIN LATERAL (${events(false, false, true)}) e
    ), marked AS (
      -- Count only raw moving time inside usable, moving acceleration windows.
      SELECT *, max(date + motion_dt * interval '1 second') FILTER (WHERE moving_anchor)
        OVER (ORDER BY date,id) AS covered_until
      FROM samples
    )
    SELECT extract(epoch FROM $4::timestamp - $3::timestamp)*1000000 AS span,
      count(*) FILTER (WHERE elapsed = 0)::int AS duplicates,
      count(*) FILTER (WHERE elapsed > 2)::int AS gaps,
      count(*) FILTER (WHERE elapsed > 0 AND speed >= 0 AND next_speed >= 0)::int AS speed_pairs,
      sum(us) FILTER (WHERE moving) AS moving_us,
      sum(us) FILTER (WHERE powered) AS power_us,
      sum(us) FILTER (WHERE powered AND moving) AS powered_moving_us,
      count(*) FILTER (WHERE powered AND moving)::int AS powered_intervals,
      sum(greatest(power,0)*us) FILTER (WHERE powered) AS drawn,
      sum(greatest(-power::int,0)*us) FILTER (WHERE powered) AS recovered,
      sum(motion_us) FILTER (WHERE a IS NOT NULL) AS accel_us,
      sum(us) FILTER (WHERE moving AND date < covered_until) AS accel_moving_us,
      count(*) FILTER (WHERE moving_anchor)::int AS accel_intervals,
      count(*) FILTER (WHERE moving_anchor AND a>0)::int AS positive,
      count(*) FILTER (WHERE moving_anchor AND a<0)::int AS negative,
      sum(a*motion_us) FILTER (WHERE moving_anchor AND a>0) / sum(motion_us) FILTER (WHERE moving_anchor AND a>0) AS avg_accel,
      sum(-a*motion_us) FILTER (WHERE moving_anchor AND a<0) / sum(motion_us) FILTER (WHERE moving_anchor AND a<0) AS avg_brake,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY a) FILTER (WHERE moving_anchor AND a>0) AS p95_accel,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY -a) FILTER (WHERE moving_anchor AND a<0) AS p95_brake,
      max(a) FILTER (WHERE moving_anchor AND a>0) AS peak_accel,
      max(-a) FILTER (WHERE moving_anchor AND a<0) AS peak_brake,
      count(*) FILTER (WHERE event=1 AND prior_event<>1)::int AS accelerations,
      count(*) FILTER (WHERE event=-1 AND prior_event<>-1)::int AS brakes
    FROM marked` })

  const span = Number(r.span), moving = Number(r.moving_us)
  // A near miss must not display as 90% or complete after rounding.
  const percent = (n: number, total: number) => total > 0 ? Math.floor(10000 * n / total) / 100 : null
  function gate(covered: number, movingUs: number, movingIntervals: number) {
    const reason = !r.speed_pairs ? 'no_speed_pairs' : !moving ? 'no_movement'
      : movingIntervals < 30 ? 'moving_intervals' : movingUs < 30000000 ? 'moving_seconds'
      : 10 * covered < 9 * span ? 'elapsed_coverage' : 10 * movingUs < 9 * moving ? 'moving_coverage' : null
    return { reason, complete: span > 0 && covered === span, movingIntervals, movingSeconds: movingUs / 1e6,
      elapsedPercent: percent(covered, span), movingPercent: percent(movingUs, moving) }
  }
  const regen = gate(Number(r.power_us), Number(r.powered_moving_us), Number(r.powered_intervals))
  const acceleration = gate(Number(r.accel_us), Number(r.accel_moving_us), Number(r.accel_intervals))
  const drawn = Number(r.drawn), recovered = Number(r.recovered)
  const shareReason = regen.reason ? 'insufficient_coverage' : drawn < 360000000 ? 'low_discharge' : null
  const kwh = (kwUs: number) => Number((kwUs / 3.6e9).toFixed(6))
  function direction(name: 'accel' | 'brake', count: number, hardEvents: number) {
    const value = (key: string) => Number(Number(r[key + '_' + name]).toFixed(2))
    return acceleration.reason ? null : { meanMps2: count >= 5 ? value('avg') : null,
      p95Mps2: count >= 20 ? value('p95') : null, peakMps2: count >= 5 ? value('peak') : null, hardEvents }
  }
  return {
    regen: regen.reason ? null : { energyKwh: kwh(recovered), dischargeKwh: kwh(drawn),
      shareOfDischargePercent: shareReason ? null : Number((100 * recovered / drawn).toFixed(2)) },
    acceleration: direction('accel', Number(r.positive), Number(r.accelerations)),
    braking: direction('brake', Number(r.negative), Number(r.brakes)),
    coverage: { observedMovingSeconds: moving / 1e6, duplicateTimes: Number(r.duplicates), longGaps: Number(r.gaps),
      regen: { ...regen, shareReason },
      acceleration: { ...acceleration, positiveIntervals: Number(r.positive), negativeIntervals: Number(r.negative) } },
  }
}
