import { randomUUID } from 'node:crypto'
import { connect, type MqttClient } from 'mqtt'
import { z } from 'zod'
import { sensitiveValue } from './auth.ts'

export const liveConfigSchema = z.strictObject({
  host: z.union([z.hostname(), z.ipv4(), z.ipv6(), z.string().regex(/^\/[^\0]+$/)]),
  port: z.int().min(1).max(65535).optional(),
  tls: z.boolean().optional(),
  ca: z.string().min(1).max(65536).optional(),
  username: z.string().min(1).max(128).regex(/^[^#+\p{Cc}\p{Cs}]+$/u),
  password: z.string().min(20).max(1024),
  namespace: z.string().min(1).max(64).regex(/^[^/#+\p{Cc}\p{Cs}]+$/u).optional(),
  carIds: z.array(z.int().min(1).max(32767)).min(1).max(32).refine(ids => new Set(ids).size === ids.length),
  staleAfterSeconds: z.int().min(1).max(86400).optional(),
}).refine(c => c.host.startsWith('/') ? c.tls === false && !c.ca && c.port === undefined :
  c.tls !== false || (!c.ca && ['127.0.0.1', '::1'].includes(c.host)))

export type LiveConfig = z.infer<typeof liveConfigSchema>

type Signal = {
  type: 'boolean' | 'number' | 'string' | 'timestamp' | 'object'
  unit?: string
  scope?: 'location' | 'identifiers' | 'operations'
  fields?: Record<string, string>
  description?: string
  deprecated?: boolean
}

const flag: Signal = { type: 'boolean' }
const label: Signal = { type: 'string' }
const percent: Signal = { type: 'number', unit: '%' }
const km: Signal = { type: 'number', unit: 'km' }
const amps: Signal = { type: 'number', unit: 'A' }
const pressure: Signal = { type: 'number', unit: 'bar' }
const coordinate: Signal = { type: 'number', unit: '°', scope: 'location', deprecated: true }

// TeslaMate v4.5.0 VehicleSubscriber publishes @simple_values plus eight computed topics.
const catalog: Record<string, Signal> = {
  display_name: { ...label, scope: 'identifiers' },
  vin: { ...label, scope: 'identifiers' },
  model: label,
  trim_badging: label,
  exterior_color: label,
  wheel_type: label,
  spoiler_type: label,
  state: label,
  since: { type: 'timestamp', unit: 'UTC', description: 'Start of the current state' },
  healthy: { ...flag, scope: 'operations', description: 'Logger health for this car' },
  version: label,
  update_available: flag,
  update_version: label,
  download_perc: percent,
  install_perc: percent,
  software_update: { type: 'object', fields: { installed_version: 'string', latest_version: 'string' } },
  latitude: coordinate,
  longitude: coordinate,
  location: { type: 'object', scope: 'location', fields: { latitude: '°', longitude: '°' } },
  geofence: { ...label, scope: 'location' },
  heading: { type: 'number', unit: '°', scope: 'location' },
  elevation: { type: 'number', unit: 'm', scope: 'location' },
  active_route_destination: { ...label, scope: 'location', deprecated: true },
  active_route_latitude: coordinate,
  active_route_longitude: coordinate,
  active_route: {
    type: 'object', scope: 'location',
    fields: {
      destination: 'string', energy_at_arrival: '%', miles_to_arrival: 'mi',
      minutes_to_arrival: 'min', traffic_minutes_delay: 'min',
      'location.latitude': '°', 'location.longitude': '°', error: 'string or null',
    },
  },
  shift_state: label,
  speed: { type: 'number', unit: 'km/h' },
  power: { type: 'number', unit: 'kW', description: 'Positive for discharge, negative for charge' },
  odometer: km,
  locked: flag,
  sentry_mode: flag,
  windows_open: flag,
  driver_front_window_open: flag,
  driver_rear_window_open: flag,
  passenger_front_window_open: flag,
  passenger_rear_window_open: flag,
  doors_open: flag,
  driver_front_door_open: flag,
  driver_rear_door_open: flag,
  passenger_front_door_open: flag,
  passenger_rear_door_open: flag,
  sun_roof_state: label,
  sun_roof_installed: flag,
  sun_roof_percent_open: percent,
  trunk_open: flag,
  frunk_open: flag,
  is_user_present: flag,
  is_climate_on: flag,
  is_preconditioning: flag,
  climate_keeper_mode: label,
  outside_temp: { type: 'number', unit: '°C' },
  inside_temp: { type: 'number', unit: '°C' },
  ideal_battery_range_km: km,
  est_battery_range_km: km,
  rated_battery_range_km: km,
  battery_level: percent,
  usable_battery_level: percent,
  plugged_in: flag,
  charging_state: label,
  charge_energy_added: { type: 'number', unit: 'kWh' },
  charge_limit_soc: percent,
  charge_port_door_open: flag,
  charger_actual_current: amps,
  charger_phases: { type: 'number', unit: 'phases' },
  charger_power: { type: 'number', unit: 'kW' },
  charger_voltage: { type: 'number', unit: 'V' },
  charge_current_request: amps,
  charge_current_request_max: amps,
  scheduled_charging_start_time: { type: 'timestamp', unit: 'UTC' },
  time_to_full_charge: { type: 'number', unit: 'h' },
  tpms_pressure_fl: pressure,
  tpms_pressure_fr: pressure,
  tpms_pressure_rl: pressure,
  tpms_pressure_rr: pressure,
  tpms_soft_warning_fl: flag,
  tpms_soft_warning_fr: flag,
  tpms_soft_warning_rl: flag,
  tpms_soft_warning_rr: flag,
  center_display_state: { type: 'number', description: 'Display state code' },
  service_mode: flag,
}

export function liveCatalog(scopes: readonly string[]) {
  if (!scopes.includes('live')) throw new Error('Live access required')
  return Object.fromEntries(Object.entries(catalog)
    .filter(([, signal]) => !signal.scope || scopes.includes(signal.scope))
    .map(([name, signal]) => [name, { ...structuredClone(signal), publishedRetained: name !== 'healthy' }] as const))
}

const text = z.string().max(512).regex(/^[^\p{Cc}\p{Cs}]*$/u)
  .refine(value => !sensitiveValue.test(value))
const latitude = z.number().min(-90).max(90)
const longitude = z.number().min(-180).max(180)
const objects: Record<string, z.ZodType> = {
  location: z.strictObject({ latitude, longitude }),
  software_update: z.strictObject({ installed_version: text, latest_version: text }),
  active_route: z.union([
    z.strictObject({ error: z.literal('No active route available') }),
    z.strictObject({
      destination: text,
      energy_at_arrival: z.number().nullable(),
      miles_to_arrival: z.number().nullable(),
      minutes_to_arrival: z.number().nullable(),
      traffic_minutes_delay: z.number().nullable(),
      location: z.strictObject({ latitude: latitude.nullable(), longitude: longitude.nullable() }),
      error: z.null(),
    }),
  ]),
}
const timestamp = z.iso.datetime({ offset: true })
const decoder = new TextDecoder('utf-8', { fatal: true })

function decode(name: string, payload: Buffer): unknown {
  if (payload.length > 4096) return undefined
  try {
    const raw = decoder.decode(payload)
    if (raw === '' || (raw === 'nil' && name.startsWith('active_route_'))) return null
    switch (catalog[name].type) {
      case 'object': return objects[name].parse(JSON.parse(raw))
      case 'boolean': return raw === 'true' ? true : raw === 'false' ? false : undefined
      case 'timestamp': return timestamp.parse(raw)
      case 'string': return text.parse(raw)
      case 'number': {
        if (!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw)) return undefined
        const value = Number(raw)
        if (name.endsWith('latitude')) return latitude.parse(value)
        if (name.endsWith('longitude')) return longitude.parse(value)
        return Number.isFinite(value) ? value : undefined
      }
    }
  } catch {
    return undefined
  }
}

type Sample = { value: unknown; retained: boolean; receivedAt: number }
type Car = {
  broker: 'disconnected' | 'subscribing' | 'subscribed' | 'subscription_failed'
  topics: string[]
  samples: Map<string, Sample>
}

function reading(sample: Sample | undefined, now: number, connected: boolean, staleAfter: number) {
  if (!sample) return { freshness: 'missing' }
  const { value, retained, receivedAt } = sample
  const ageSeconds = Math.floor((now - receivedAt) / 1000)
  const freshness = value === undefined ? 'invalid'
    : value === null ? 'cleared'
    : retained ? 'retained_age_unknown'
    : !connected || ageSeconds < 0 || ageSeconds >= staleAfter ? 'stale'
    : 'recent_delivery'
  return {
    value: structuredClone(value) ?? null, receivedAt: new Date(receivedAt).toISOString(),
    ageSeconds: ageSeconds < 0 ? null : ageSeconds, retained, freshness,
  }
}

export class Live {
  #config?: LiveConfig
  #client?: MqttClient
  #cars = new Map<number, Car>()
  #topics = new Map<string, { car: Car; name: string }>()

  constructor(config?: LiveConfig) {
    if (config === undefined) return
    const result = liveConfigSchema.safeParse(config)
    if (!result.success) throw new Error('Invalid MQTT configuration')
    this.#config = result.data
    for (const id of result.data.carIds) {
      const car: Car = { broker: 'disconnected', topics: [], samples: new Map() }
      const prefix = ['teslamate', result.data.namespace, 'cars', id].filter(Boolean).join('/')
      for (const name of Object.keys(catalog)) {
        const topic = `${prefix}/${name}`
        car.topics.push(topic)
        this.#topics.set(topic, { car, name })
      }
      this.#cars.set(id, car)
    }
  }

  start() {
    const c = this.#config
    if (!c || this.#client) return
    // MQTT.js would otherwise honor an ambient SOCKS proxy even for plaintext loopback.
    if (process.env.MQTTJS_SOCKS_PROXY !== undefined || process.env.DEBUG || process.env.NODE_DEBUG) {
      throw new Error('Unsafe MQTT environment')
    }
    const client = connect({
      host: c.host, port: c.port, username: c.username, password: c.password,
      ...(c.host.startsWith('/') ? { protocol: 'mqtt', unixSocket: true, path: c.host }
        : c.tls === false ? { protocol: 'mqtt' } : {
        protocol: 'mqtts', ca: c.ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      }),
      protocolVersion: 5, clientId: `tmcp-${randomUUID()}`, clean: true, resubscribe: false,
      keepalive: 30, reconnectPeriod: 5000, connectTimeout: 10000,
      properties: { maximumPacketSize: 8192 }, log: () => {},
    })
    this.#client = client
    client.on('connect', () => {
      if (client !== this.#client) return
      const stream = client.stream
      for (const car of this.#cars.values()) {
        car.samples.clear()
        car.broker = 'subscribing'
        // RAP=false preserves the distinction between subscription replay and a new delivery.
        client.subscribe(car.topics, { qos: 0, rap: false, rh: 0 }, (error, grants) => {
          if (client !== this.#client || client.stream !== stream || !client.connected) return
          if (error || grants?.length !== car.topics.length || grants.some(g => g.qos !== 0)) {
            car.samples.clear()
            car.broker = 'subscription_failed'
          } else {
            car.broker = 'subscribed'
          }
        })
      }
    })
    client.on('message', (topic, payload, packet) => {
      const entry = this.#topics.get(topic)
      if (!entry || client !== this.#client || packet.dup) return
      const { car, name } = entry
      if (car.broker !== 'subscribed' && car.broker !== 'subscribing') return
      if (packet.retain && car.samples.get(name)?.retained === false) return
      car.samples.set(name, { value: decode(name, payload), retained: packet.retain, receivedAt: Date.now() })
    })
    const disconnect = () => {
      if (client !== this.#client) return
      for (const car of this.#cars.values()) {
        if (car.broker === 'subscribing') car.samples.clear()
        car.broker = 'disconnected'
      }
    }
    client.on('error', disconnect)
    client.on('close', disconnect)
  }

  snapshot(carId: number, scopes: readonly string[], signals?: readonly string[]) {
    const visible = liveCatalog(scopes)
    const names = signals ?? Object.keys(visible)
    const car = this.#cars.get(carId)
    if ((!car && this.#config) || !Number.isSafeInteger(carId) || carId <= 0 || carId > 32767 ||
        !names.length || names.length > Object.keys(visible).length ||
        names.some(name => !Object.hasOwn(visible, name))) throw new Error('Invalid live selection')
    const now = Date.now()
    const staleAfterSeconds = this.#config?.staleAfterSeconds ?? 120
    const broker = car?.broker ?? 'disabled'
    return {
      carId, source: 'teslamate_mqtt', broker, asOf: new Date(now).toISOString(),
      timeBasis: 'MCP receipt time only. Vehicle observation time unknown.', staleAfterSeconds,
      signals: Object.fromEntries(names.map(name => {
        const sample = broker === 'subscribing' ? undefined : car?.samples.get(name)
        return [name, { unit: visible[name].unit, ...reading(sample, now, broker === 'subscribed', staleAfterSeconds) }]
      })),
    }
  }

  async close() {
    const client = this.#client
    this.#client = undefined
    for (const car of this.#cars.values()) {
      car.samples.clear()
      car.broker = 'disconnected'
    }
    if (client) await client.endAsync(true)
  }
}
