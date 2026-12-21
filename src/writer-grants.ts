import type pg from 'pg'
import { roleBoundary } from './db.ts'

const fields = 'name latitude longitude radius billing_type cost_per_unit session_fee updated_at'

export const writers = {
  cost: {
    role: 'teslamate_mcp_cost',
    grants: {
      charging_processes: {
        SELECT: 'id car_id start_date end_date cost charge_energy_added charge_energy_used geofence_id',
        UPDATE: 'cost',
      },
    },
  },
  geofence: {
    role: 'teslamate_mcp_geofence',
    grants: {
      geofences: { SELECT: 'id ' + fields, INSERT: fields + ' inserted_at', UPDATE: fields },
      positions: { SELECT: 'id car_id latitude longitude' },
      drives: {
        SELECT: 'id car_id start_position_id end_position_id start_geofence_id end_geofence_id',
        UPDATE: 'start_geofence_id end_geofence_id',
      },
      charging_processes: { SELECT: 'id car_id position_id geofence_id', UPDATE: 'geofence_id' },
    },
  },
} as const
export type WriterKind = keyof typeof writers

// Check the effective privileges on every correction, including privileges inherited through PUBLIC.
export async function verifyWriter(connection: pg.Client, kind: WriterKind) {
  const { role, grants } = writers[kind]
  const allowed = Object.entries(grants).flatMap(([table, permissions]) =>
    Object.entries(permissions).flatMap(([verb, names]) => (names as string).split(' ').map(field => [table, field, verb].join('.'))))
  const fence = kind === 'geofence'
  const { rows } = await connection.query(`SELECT current_user = $1 AND ${roleBoundary}
    AND NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','v','m','p','f','S') AND
        (c.relowner=r.oid OR CASE WHEN c.relkind='S' THEN
          has_sequence_privilege(c.oid, 'SELECT,UPDATE,USAGE WITH GRANT OPTION') OR
          (has_sequence_privilege(c.oid, 'USAGE') AND NOT ($2 AND c.relname='geofences_id_seq'))
        ELSE has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
          OR has_any_column_privilege(c.oid, 'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
        END))
    AND NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid CROSS JOIN unnest(ARRAY['SELECT','UPDATE','INSERT']) verb
      WHERE n.nspname='public' AND c.relkind IN ('r','v','m','p','f') AND a.attnum>0 AND NOT a.attisdropped
        AND has_column_privilege(c.oid, a.attnum, verb)
        AND (c.relkind <> 'r' OR concat_ws('.', c.relname, a.attname, verb) <> ALL($3::text[])))
    AS safe FROM pg_roles r WHERE rolname=current_user`, [role, fence, allowed])
  if (!rows[0]?.safe) throw new Error('Unsafe correction role')
}
