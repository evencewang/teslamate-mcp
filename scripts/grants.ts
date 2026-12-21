import { catalog } from '../src/catalog.ts'

// Emits a reviewable psql script. It never opens a database connection.
console.log(`\\set ON_ERROR_STOP on
BEGIN;
CREATE ROLE teslamate_mcp NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 6;
ALTER ROLE teslamate_mcp SET default_transaction_read_only TO on;
ALTER ROLE teslamate_mcp SET search_path TO pg_catalog;
ALTER ROLE teslamate_mcp SET statement_timeout TO '5s';
ALTER ROLE teslamate_mcp SET lock_timeout TO '1s';
ALTER ROLE teslamate_mcp SET temp_file_limit TO '64MB';
ALTER ROLE teslamate_mcp SET log_parameter_max_length TO 0;
ALTER ROLE teslamate_mcp SET log_parameter_max_length_on_error TO 0;
GRANT CONNECT ON DATABASE :"DBNAME" TO teslamate_mcp;
GRANT USAGE ON SCHEMA public TO teslamate_mcp;`)
for (const [table, { columns }] of Object.entries(catalog)) {
  const names = Object.keys(columns).map(name => `"${name}"`).join(', ')
  console.log(`GRANT SELECT (${names}) ON TABLE public."${table}" TO teslamate_mcp;`)
}
console.log('COMMIT;')
