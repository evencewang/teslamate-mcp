import { writers } from '../src/writer-grants.ts'

// This script prints an optional, reviewable psql migration. It never connects or creates credentials.
const kind = process.argv[2]
if (process.argv.length !== 3 || (kind !== 'cost' && kind !== 'geofence')) {
  console.error('Usage: node scripts/writer-grants.ts cost|geofence')
  process.exit(1)
}
const { role, grants } = writers[kind]
console.log(`\\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE ${role} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;
ALTER ROLE ${role} SET default_transaction_read_only TO on;
ALTER ROLE ${role} SET search_path TO pg_catalog;
ALTER ROLE ${role} SET statement_timeout TO '5s';
ALTER ROLE ${role} SET lock_timeout TO '1s';
ALTER ROLE ${role} SET temp_file_limit TO '64MB';
ALTER ROLE ${role} SET log_parameter_max_length TO 0;
ALTER ROLE ${role} SET log_parameter_max_length_on_error TO 0;
GRANT CONNECT ON DATABASE :"DBNAME" TO ${role};
GRANT USAGE ON SCHEMA public TO ${role};`)
for (const [table, permissions] of Object.entries(grants)) {
  for (const [verb, names] of Object.entries(permissions)) {
    console.log(`GRANT ${verb} (${(names as string).split(' ').join(', ')}) ON TABLE public.${table} TO ${role};`)
  }
}
if (kind === 'geofence') console.log(`GRANT USAGE ON SEQUENCE public.geofences_id_seq TO ${role};`)
console.log('COMMIT;')
