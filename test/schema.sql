-- Empty test database only. Actual 4.5.0 names and types, minimal constraints for synthetic rows.
CREATE TYPE public.states_status AS ENUM ('online', 'offline', 'asleep');
CREATE TYPE public.unit_of_length AS ENUM ('km', 'mi');
CREATE TYPE public.unit_of_temperature AS ENUM ('C', 'F');
CREATE TYPE public.unit_of_pressure AS ENUM ('bar', 'psi');
CREATE TYPE public.preferred_range AS ENUM ('ideal', 'rated');
CREATE TYPE public.billing_type AS ENUM ('per_kwh', 'per_minute');

CREATE TABLE public."addresses" (
  "id" integer PRIMARY KEY,
  "display_name" character varying(512),
  "latitude" numeric(8,6),
  "longitude" numeric(9,6),
  "name" character varying(255),
  "house_number" character varying(255),
  "road" character varying(255),
  "neighbourhood" character varying(255),
  "city" character varying(255),
  "county" character varying(255),
  "postcode" character varying(255),
  "state" character varying(255),
  "state_district" character varying(255),
  "country" character varying(255),
  "raw" jsonb,
  "inserted_at" timestamp(0) without time zone NOT NULL DEFAULT '2000-01-01',
  "updated_at" timestamp(0) without time zone,
  "osm_id" bigint,
  "osm_type" text
);

CREATE TABLE public."car_settings" (
  "id" bigint PRIMARY KEY,
  "suspend_min" integer,
  "suspend_after_idle_min" integer,
  "req_not_unlocked" boolean,
  "free_supercharging" boolean,
  "use_streaming_api" boolean,
  "enabled" boolean,
  "lfp_battery" boolean
);

CREATE TABLE public."cars" (
  "id" smallint PRIMARY KEY,
  "eid" bigint,
  "vid" bigint,
  "model" character varying(255),
  "efficiency" double precision,
  "inserted_at" timestamp(0) without time zone NOT NULL DEFAULT '2000-01-01',
  "updated_at" timestamp(0) without time zone,
  "vin" text,
  "name" text,
  "trim_badging" text,
  "settings_id" bigint,
  "exterior_color" text,
  "spoiler_type" text,
  "wheel_type" text,
  "display_priority" smallint,
  "marketing_name" character varying(255)
);

CREATE TABLE public."charges" (
  "id" integer PRIMARY KEY,
  "date" timestamp without time zone NOT NULL,
  "battery_heater_on" boolean,
  "battery_level" smallint,
  "charge_energy_added" numeric(8,2),
  "charger_actual_current" smallint,
  "charger_phases" smallint,
  "charger_pilot_current" smallint,
  "charger_power" smallint,
  "charger_voltage" smallint,
  "fast_charger_present" boolean,
  "conn_charge_cable" character varying(255),
  "fast_charger_brand" character varying(255),
  "fast_charger_type" character varying(255),
  "ideal_battery_range_km" numeric(6,2),
  "not_enough_power_to_heat" boolean,
  "outside_temp" numeric(4,1),
  "charging_process_id" integer,
  "battery_heater" boolean,
  "battery_heater_no_power" boolean,
  "rated_battery_range_km" numeric(6,2),
  "usable_battery_level" smallint
);

CREATE TABLE public."charging_processes" (
  "id" integer PRIMARY KEY,
  "start_date" timestamp without time zone NOT NULL,
  "end_date" timestamp without time zone,
  "charge_energy_added" numeric(8,2),
  "start_ideal_range_km" numeric(6,2),
  "end_ideal_range_km" numeric(6,2),
  "start_battery_level" smallint,
  "end_battery_level" smallint,
  "duration_min" smallint,
  "outside_temp_avg" numeric(4,1),
  "car_id" smallint,
  "position_id" integer,
  "address_id" integer,
  "start_rated_range_km" numeric(6,2),
  "end_rated_range_km" numeric(6,2),
  "geofence_id" integer,
  "charge_energy_used" numeric(8,2),
  "cost" numeric(14,2)
);

CREATE TABLE public."drives" (
  "id" integer PRIMARY KEY,
  "start_date" timestamp without time zone NOT NULL,
  "end_date" timestamp without time zone,
  "outside_temp_avg" numeric(4,1),
  "speed_max" smallint,
  "power_max" smallint,
  "power_min" smallint,
  "start_ideal_range_km" numeric(6,2),
  "end_ideal_range_km" numeric(6,2),
  "start_km" double precision,
  "end_km" double precision,
  "distance" double precision,
  "duration_min" smallint,
  "car_id" smallint,
  "inside_temp_avg" numeric(4,1),
  "start_address_id" integer,
  "end_address_id" integer,
  "start_rated_range_km" numeric(6,2),
  "end_rated_range_km" numeric(6,2),
  "start_position_id" integer,
  "end_position_id" integer,
  "start_geofence_id" integer,
  "end_geofence_id" integer,
  "ascent" smallint,
  "descent" smallint
);

CREATE TABLE public."geofences" (
  "id" integer PRIMARY KEY,
  "name" character varying(255),
  "latitude" numeric(8,6),
  "longitude" numeric(9,6),
  "radius" smallint,
  "inserted_at" timestamp(0) without time zone NOT NULL DEFAULT '2000-01-01',
  "updated_at" timestamp(0) without time zone,
  "cost_per_unit" numeric(9,4),
  "session_fee" numeric(14,2),
  "billing_type" billing_type
);

CREATE TABLE public."import_file_checkpoints" (
  "id" bigint PRIMARY KEY,
  "run_id" bigint,
  "file_name" character varying(255),
  "file_fingerprint" character varying(255),
  "completed_at" timestamp without time zone NOT NULL,
  "inserted_at" timestamp without time zone NOT NULL DEFAULT '2000-01-01',
  "updated_at" timestamp without time zone
);

CREATE TABLE public."import_rejections" (
  "id" bigint PRIMARY KEY,
  "run_id" bigint,
  "file_name" character varying(255),
  "file_fingerprint" character varying(255),
  "row" integer,
  "reason" character varying(255),
  "fields" character varying(255)[],
  "inserted_at" timestamp without time zone NOT NULL DEFAULT '2000-01-01',
  "updated_at" timestamp without time zone
);

CREATE TABLE public."import_runs" (
  "id" bigint PRIMARY KEY,
  "source_key" character varying(255),
  "status" character varying(255),
  "timezone" character varying(255),
  "date_limit" timestamp without time zone,
  "date_limit_captured" boolean,
  "car_id" smallint,
  "inserted_at" timestamp without time zone NOT NULL DEFAULT '2000-01-01',
  "updated_at" timestamp without time zone
);

CREATE TABLE public."positions" (
  "id" integer PRIMARY KEY,
  "date" timestamp without time zone NOT NULL,
  "latitude" numeric(8,6),
  "longitude" numeric(9,6),
  "speed" smallint,
  "power" smallint,
  "odometer" double precision,
  "ideal_battery_range_km" numeric(6,2),
  "battery_level" smallint,
  "outside_temp" numeric(4,1),
  "elevation" smallint,
  "fan_status" integer,
  "driver_temp_setting" numeric(4,1),
  "passenger_temp_setting" numeric(4,1),
  "is_climate_on" boolean,
  "is_rear_defroster_on" boolean,
  "is_front_defroster_on" boolean,
  "car_id" smallint,
  "drive_id" integer,
  "inside_temp" numeric(4,1),
  "battery_heater" boolean,
  "battery_heater_on" boolean,
  "battery_heater_no_power" boolean,
  "est_battery_range_km" numeric(6,2),
  "rated_battery_range_km" numeric(6,2),
  "usable_battery_level" smallint,
  "tpms_pressure_fl" numeric(4,1),
  "tpms_pressure_fr" numeric(4,1),
  "tpms_pressure_rl" numeric(4,1),
  "tpms_pressure_rr" numeric(4,1)
);

CREATE TABLE public."schema_migrations" (
  "version" bigint PRIMARY KEY,
  "inserted_at" timestamp(0) without time zone
);

CREATE TABLE public."settings" (
  "id" bigint PRIMARY KEY,
  "inserted_at" timestamp(0) without time zone NOT NULL DEFAULT '2000-01-01',
  "updated_at" timestamp(0) without time zone,
  "unit_of_length" unit_of_length,
  "unit_of_temperature" unit_of_temperature,
  "preferred_range" preferred_range,
  "base_url" character varying(255),
  "grafana_url" character varying(255),
  "language" text,
  "unit_of_pressure" unit_of_pressure,
  "theme_mode" text
);

CREATE TABLE public."states" (
  "id" integer PRIMARY KEY,
  "state" states_status,
  "start_date" timestamp without time zone NOT NULL,
  "end_date" timestamp without time zone,
  "car_id" smallint
);

CREATE TABLE public."terrain_elevation_queue" (
  "drive_id" integer PRIMARY KEY,
  "attempted_at" timestamp without time zone
);

CREATE TABLE public."updates" (
  "id" integer PRIMARY KEY,
  "start_date" timestamp without time zone NOT NULL,
  "end_date" timestamp without time zone,
  "version" character varying(255),
  "car_id" smallint
);

-- The reader must never have access to this schema.
CREATE SCHEMA private;
CREATE TABLE private.tokens (
  id integer PRIMARY KEY,
  access bytea,
  refresh bytea,
  inserted_at timestamp(0) without time zone,
  updated_at timestamp(0) without time zone
);
