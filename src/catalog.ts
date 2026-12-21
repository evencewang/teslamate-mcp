// Reviewed TeslaMate 4.5.0 storage contract. Never expand this list from a live database.
export type Scope = 'location' | 'identifiers' | 'operations'
export type Column = {
  type: string
  values?: string[]
  description?: string
  unit?: string
  scope?: Scope
}
export type Table = {
  description: string
  columns: Record<string, Column>
  key: string[]
  time?: string
  relations?: Record<string, string>
  scope?: Scope
}

const varchar = 'character varying(255)'
const timestamp = 'timestamp without time zone'
const seconds = 'timestamp(0) without time zone'
const id = { type: 'integer', description: 'Local row ID' }
const bigId = { type: 'bigint', description: 'Local row ID' }
const carId = { type: 'smallint', description: 'Local vehicle ID' }
const timestamps = {
  inserted_at: { type: seconds, unit: 'UTC', description: 'Row creation time' },
  updated_at: { type: seconds, unit: 'UTC', description: 'Row modification time' },
}
const interval = {
  start_date: { type: timestamp, unit: 'UTC', description: 'Start time' },
  end_date: { type: timestamp, unit: 'UTC', description: 'End time, null if still open' },
}
const coordinates = {
  latitude: { type: 'numeric(8,6)', unit: '°', description: 'Latitude, positive north', scope: 'location' },
  longitude: { type: 'numeric(9,6)', unit: '°', description: 'Longitude, positive east', scope: 'location' },
} satisfies Record<string, Column>
const sample = {
  date: { type: timestamp, unit: 'UTC', description: 'Sample time' },
  battery_level: { type: 'smallint', unit: '%', description: 'Battery state of charge' },
  usable_battery_level: { type: 'smallint', unit: '%', description: 'Usable state of charge' },
  ideal_battery_range_km: { type: 'numeric(6,2)', unit: 'km', description: 'Ideal range remaining' },
  rated_battery_range_km: { type: 'numeric(6,2)', unit: 'km', description: 'Rated range remaining' },
  outside_temp: { type: 'numeric(4,1)', unit: '°C', description: 'Outside temperature' },
  battery_heater: { type: 'boolean', description: 'Battery heater flag from climate state' },
  battery_heater_on: { type: 'boolean', description: 'Battery heating reported by charge state' },
  battery_heater_no_power: { type: 'boolean', description: 'Battery heater lacks power' },
}
const session = {
  id,
  car_id: carId,
  ...interval,
  duration_min: { type: 'smallint', unit: 'min', description: 'Recorded duration' },
  start_ideal_range_km: { type: 'numeric(6,2)', unit: 'km', description: 'Initial ideal range' },
  end_ideal_range_km: { type: 'numeric(6,2)', unit: 'km', description: 'Final ideal range' },
  start_rated_range_km: { type: 'numeric(6,2)', unit: 'km', description: 'Initial rated range' },
  end_rated_range_km: { type: 'numeric(6,2)', unit: 'km', description: 'Final rated range' },
  outside_temp_avg: { type: 'numeric(4,1)', unit: '°C', description: 'Mean outside temperature' },
}
const importTimes = {
  inserted_at: { type: timestamp, unit: 'UTC', description: 'Row creation time' },
  updated_at: { type: timestamp, unit: 'UTC', description: 'Row modification time' },
}
const importFile = {
  id: bigId,
  run_id: { type: 'bigint', description: 'Parent import run' },
  file_name: { type: varchar, scope: 'identifiers', description: 'Source file basename' },
  file_fingerprint: { type: varchar, scope: 'identifiers', description: 'SHA-256 of file contents' },
  ...importTimes,
} satisfies Record<string, Column>

export const catalog: Record<string, Table> = {
  cars: {
    description: 'Vehicles, configuration and TeslaMate’s calculated efficiency factor.',
    key: ['id'], time: 'inserted_at', relations: { settings_id: 'car_settings' },
    columns: {
      id: carId,
      eid: { type: 'bigint', scope: 'identifiers', description: 'Tesla API vehicle object ID' },
      vid: { type: 'bigint', scope: 'identifiers', description: 'Tesla vehicle_id used for streaming' },
      vin: { type: 'text', scope: 'identifiers', description: 'Vehicle identification number' },
      name: { type: 'text', scope: 'identifiers', description: 'Owner-assigned name' },
      model: { type: varchar, description: 'Model designation' },
      trim_badging: { type: 'text', description: 'Trim badge' },
      marketing_name: { type: varchar, description: 'Marketed model and variant' },
      exterior_color: { type: 'text', description: 'Paint code' },
      wheel_type: { type: 'text', description: 'Wheel configuration' },
      spoiler_type: { type: 'text', description: 'Spoiler configuration' },
      efficiency: { type: 'double precision', unit: 'kWh/km', description: 'Estimated energy per km of preferred range' },
      display_priority: { type: 'smallint', description: 'Display ordering' },
      settings_id: { type: 'bigint', scope: 'operations', description: 'Linked vehicle settings' },
      ...timestamps,
    },
  },
  drives: {
    description: 'Drive summaries. Join positions by drive_id for ordered route samples.',
    key: ['id'], time: 'start_date',
    relations: {
      car_id: 'cars', start_position_id: 'positions', end_position_id: 'positions',
      start_address_id: 'addresses', end_address_id: 'addresses',
      start_geofence_id: 'geofences', end_geofence_id: 'geofences',
    },
    columns: {
      ...session,
      distance: { type: 'double precision', unit: 'km', description: 'Distance driven' },
      start_km: { type: 'double precision', unit: 'km', description: 'Initial odometer' },
      end_km: { type: 'double precision', unit: 'km', description: 'Final odometer' },
      speed_max: { type: 'smallint', unit: 'km/h', description: 'Maximum speed' },
      power_max: { type: 'smallint', unit: 'kW', description: 'Highest power draw' },
      power_min: { type: 'smallint', unit: 'kW', description: 'Minimum power, negative during regeneration' },
      inside_temp_avg: { type: 'numeric(4,1)', unit: '°C', description: 'Mean cabin temperature' },
      ascent: { type: 'smallint', unit: 'm', description: 'Cumulative elevation gain' },
      descent: { type: 'smallint', unit: 'm', description: 'Cumulative elevation loss' },
      start_position_id: { type: 'integer', scope: 'location', description: 'Starting position' },
      end_position_id: { type: 'integer', scope: 'location', description: 'Ending position' },
      start_address_id: { type: 'integer', scope: 'location', description: 'Starting address' },
      end_address_id: { type: 'integer', scope: 'location', description: 'Ending address' },
      start_geofence_id: { type: 'integer', scope: 'location', description: 'Starting geofence' },
      end_geofence_id: { type: 'integer', scope: 'location', description: 'Ending geofence' },
    },
  },
  positions: {
    description: 'Vehicle samples during and between drives. Streamed samples can lack battery and climate data.',
    key: ['id'], time: 'date', relations: { car_id: 'cars', drive_id: 'drives' },
    columns: {
      id,
      car_id: carId,
      drive_id: { type: 'integer', description: 'Associated drive, null outside a drive' },
      ...sample,
      ...coordinates,
      elevation: { type: 'smallint', unit: 'm', scope: 'location', description: 'Vehicle or terrain elevation' },
      speed: { type: 'smallint', unit: 'km/h', description: 'Vehicle speed' },
      power: { type: 'smallint', unit: 'kW', description: 'Power draw, negative during regeneration' },
      odometer: { type: 'double precision', unit: 'km', description: 'Odometer reading' },
      est_battery_range_km: { type: 'numeric(6,2)', unit: 'km', description: 'Estimated range remaining' },
      inside_temp: { type: 'numeric(4,1)', unit: '°C', description: 'Cabin temperature' },
      fan_status: { type: 'integer', description: 'Climate fan setting' },
      driver_temp_setting: { type: 'numeric(4,1)', unit: '°C', description: 'Driver temperature setpoint' },
      passenger_temp_setting: { type: 'numeric(4,1)', unit: '°C', description: 'Passenger temperature setpoint' },
      is_climate_on: { type: 'boolean', description: 'Cabin climate active' },
      is_rear_defroster_on: { type: 'boolean', description: 'Rear defroster active' },
      is_front_defroster_on: { type: 'boolean', description: 'Front defroster active' },
      tpms_pressure_fl: { type: 'numeric(4,1)', unit: 'bar', description: 'Front left tire pressure' },
      tpms_pressure_fr: { type: 'numeric(4,1)', unit: 'bar', description: 'Front right tire pressure' },
      tpms_pressure_rl: { type: 'numeric(4,1)', unit: 'bar', description: 'Rear left tire pressure' },
      tpms_pressure_rr: { type: 'numeric(4,1)', unit: 'bar', description: 'Rear right tire pressure' },
    },
  },
  charging_processes: {
    description: 'Charging sessions. Use these totals for energy and cost, not sums of individual charge samples.',
    key: ['id'], time: 'start_date',
    relations: { car_id: 'cars', position_id: 'positions', address_id: 'addresses', geofence_id: 'geofences' },
    columns: {
      ...session,
      charge_energy_added: { type: 'numeric(8,2)', unit: 'kWh', description: 'Energy added to battery' },
      charge_energy_used: { type: 'numeric(8,2)', unit: 'kWh', description: 'Estimated energy drawn from charger' },
      start_battery_level: { type: 'smallint', unit: '%', description: 'Initial state of charge' },
      end_battery_level: { type: 'smallint', unit: '%', description: 'Final state of charge' },
      cost: { type: 'numeric(14,2)', unit: 'currency', description: 'Session cost in owner-defined currency' },
      position_id: { type: 'integer', scope: 'location', description: 'Charging position' },
      address_id: { type: 'integer', scope: 'location', description: 'Charging address' },
      geofence_id: { type: 'integer', scope: 'location', description: 'Charging geofence' },
    },
  },
  charges: {
    description: 'Individual samples within a charging session. Energy added is a cumulative reading.',
    key: ['id'], time: 'date', relations: { charging_process_id: 'charging_processes' },
    columns: {
      id,
      charging_process_id: { type: 'integer', description: 'Parent charging session' },
      ...sample,
      charge_energy_added: { type: 'numeric(8,2)', unit: 'kWh', description: 'Cumulative battery energy added' },
      charger_actual_current: { type: 'smallint', unit: 'A', description: 'Actual charger current' },
      charger_pilot_current: { type: 'smallint', unit: 'A', description: 'Pilot current limit' },
      charger_phases: { type: 'smallint', unit: 'phases', description: 'Reported phase count' },
      charger_power: { type: 'smallint', unit: 'kW', description: 'Charging power' },
      charger_voltage: { type: 'smallint', unit: 'V', description: 'Charging voltage' },
      conn_charge_cable: { type: varchar, description: 'Connected cable type' },
      fast_charger_present: { type: 'boolean', description: 'Fast charger detected' },
      fast_charger_brand: { type: varchar, description: 'Fast charger brand' },
      fast_charger_type: { type: varchar, description: 'Fast charger type' },
      not_enough_power_to_heat: { type: 'boolean', description: 'Insufficient charging power to heat' },
    },
  },
  states: {
    description: 'Recorded connectivity and sleep intervals. An open interval is the last logged state.',
    key: ['id'], time: 'start_date', relations: { car_id: 'cars' },
    columns: {
      id, car_id: carId, ...interval,
      state: { type: 'states_status', values: ['online', 'offline', 'asleep'], description: 'Connectivity state' },
    },
  },
  updates: {
    description: 'Vehicle software installation history.',
    key: ['id'], time: 'start_date', relations: { car_id: 'cars' },
    columns: {
      id, car_id: carId, ...interval,
      version: { type: varchar, description: 'Vehicle software version' },
    },
  },
  addresses: {
    description: 'Shared reverse geocoding results. The geocoded feature can differ from the vehicle position.',
    scope: 'location', key: ['id'], time: 'inserted_at',
    columns: {
      id, ...coordinates,
      display_name: { type: 'character varying(512)', description: 'Formatted address' },
      name: { type: varchar, description: 'Place or feature name' },
      house_number: { type: varchar, description: 'Building number' },
      road: { type: varchar, description: 'Street or path' },
      neighbourhood: { type: varchar, description: 'Neighbourhood or suburb' },
      city: { type: varchar, description: 'Municipality' },
      county: { type: varchar, description: 'County or equivalent' },
      state_district: { type: varchar, description: 'State district' },
      state: { type: varchar, description: 'State or province' },
      postcode: { type: varchar, description: 'Postal code' },
      country: { type: varchar, description: 'Country' },
      osm_id: { type: 'bigint', description: 'OpenStreetMap object ID, paired with osm_type' },
      osm_type: { type: 'text', description: 'OpenStreetMap object type' },
      raw: { type: 'jsonb', description: 'Geocoder response with sensitive data removed' },
      ...timestamps,
    },
  },
  geofences: {
    description: 'Owner-defined circular places and charging tariffs.',
    scope: 'location', key: ['id'], time: 'inserted_at',
    columns: {
      id, ...coordinates,
      name: { type: varchar, description: 'Geofence label' },
      radius: { type: 'smallint', unit: 'm', description: 'Distance from centre' },
      billing_type: { type: 'billing_type', values: ['per_kwh', 'per_minute'], description: 'How charging is billed' },
      cost_per_unit: { type: 'numeric(9,4)', unit: 'currency/unit', description: 'Rate per kWh or minute according to billing_type' },
      session_fee: { type: 'numeric(14,2)', unit: 'currency', description: 'Fixed fee per session' },
      ...timestamps,
    },
  },
  car_settings: {
    description: 'Per-vehicle logging and charging preferences linked from cars.settings_id.',
    scope: 'operations', key: ['id'],
    columns: {
      id: bigId,
      suspend_min: { type: 'integer', unit: 'min', description: 'Logging suspension duration' },
      suspend_after_idle_min: { type: 'integer', unit: 'min', description: 'Idle time before suspension' },
      req_not_unlocked: { type: 'boolean', description: 'Prevent suspension while unlocked' },
      free_supercharging: { type: 'boolean', description: 'Apply free Supercharging when calculating costs' },
      use_streaming_api: { type: 'boolean', description: 'Streaming enabled in TeslaMate' },
      enabled: { type: 'boolean', description: 'Vehicle logging enabled' },
      lfp_battery: { type: 'boolean', description: 'Lithium iron phosphate battery setting' },
    },
  },
  settings: {
    description: 'Global display preferences. These units do not change the database units.',
    scope: 'operations', key: ['id'], time: 'inserted_at',
    columns: {
      id: bigId,
      unit_of_length: { type: 'unit_of_length', values: ['km', 'mi'], description: 'Display distance unit' },
      unit_of_temperature: { type: 'unit_of_temperature', values: ['C', 'F'], description: 'Display temperature unit' },
      unit_of_pressure: { type: 'unit_of_pressure', values: ['bar', 'psi'], description: 'Display pressure unit' },
      preferred_range: { type: 'preferred_range', values: ['ideal', 'rated'], description: 'Preferred range estimate' },
      language: { type: 'text', description: 'Display language code' },
      theme_mode: { type: 'text', description: 'light, system or dark' },
      base_url: { type: varchar, scope: 'identifiers', description: 'TeslaMate URL, safe origin only' },
      grafana_url: { type: varchar, scope: 'identifiers', description: 'Grafana URL, safe origin only' },
      ...timestamps,
    },
  },
  import_runs: {
    description: 'CSV import state and time boundary, including runs with no vehicle selected.',
    scope: 'operations', key: ['id'], time: 'inserted_at', relations: { car_id: 'cars' },
    columns: {
      id: bigId,
      car_id: carId,
      source_key: { type: varchar, scope: 'identifiers', description: 'SHA-256 of expanded source path' },
      status: { type: varchar, description: 'running, complete or abandoned' },
      timezone: { type: varchar, scope: 'location', description: 'Time zone used to interpret source data' },
      date_limit: { type: timestamp, unit: 'UTC', description: 'Import cutoff' },
      date_limit_captured: { type: 'boolean', description: 'Import cutoff evaluated' },
      ...importTimes,
    },
  },
  import_file_checkpoints: {
    description: 'Files completed within an import run.',
    scope: 'operations', key: ['id'], time: 'completed_at', relations: { run_id: 'import_runs' },
    columns: {
      ...importFile,
      completed_at: { type: timestamp, unit: 'UTC', description: 'File completion time' },
    },
  },
  import_rejections: {
    description: 'Rejected import rows and reasons. TeslaMate records field names and omits source values.',
    scope: 'operations', key: ['id'], time: 'inserted_at', relations: { run_id: 'import_runs' },
    columns: {
      ...importFile,
      row: { type: 'integer', description: 'Source row number' },
      reason: { type: varchar, description: 'Rejection category' },
      fields: { type: 'character varying(255)[]', description: 'Up to eight affected field names' },
    },
  },
  terrain_elevation_queue: {
    description: 'Closed drives awaiting terrain elevation enrichment.',
    scope: 'operations', key: ['drive_id'], relations: { drive_id: 'drives' },
    columns: {
      drive_id: { type: 'integer', description: 'Queued drive' },
      attempted_at: { type: timestamp, unit: 'UTC', description: 'Last failed attempt, null until tried' },
    },
  },
  schema_migrations: {
    description: 'Ecto database migration history.',
    scope: 'operations', key: ['version'],
    columns: {
      version: { type: 'bigint', description: 'Migration version number' },
      inserted_at: { type: seconds, unit: 'UTC', description: 'Migration application time' },
    },
  },
}
