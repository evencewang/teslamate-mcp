-- Invented events only. Every data table has at least one row.
INSERT INTO car_settings (id, enabled) VALUES (1, true);
INSERT INTO cars (id, model, name, vid, vin, settings_id) VALUES
  (1, 'Demo', 'Fixture car', 9007199254740993, 'SYNTHETIC', 1), (2, 'Spare', null, null, null, null);
INSERT INTO states (id, car_id, state, start_date) VALUES (1, 1, 'asleep', '2000-01-01');
INSERT INTO updates (id, car_id, start_date, version) VALUES (1, 1, '2000-01-01', 'mock-1');
INSERT INTO geofences (id, name, latitude, longitude, radius) VALUES (1, 'Mock fence', 0, 0, 10);
INSERT INTO addresses (id, city, latitude, longitude, raw) VALUES
  (1, 'Sampletown', 0, 0, '{"address":{"city":"Sampletown","password":"omitted-example"},"token":"omitted-example"}');
INSERT INTO drives (id, car_id, start_date, end_date, distance, duration_min, start_address_id, start_geofence_id, start_position_id) VALUES
  (1, 1, '2000-01-01 00:00:00.100001', '2000-01-01 00:30', 25, 30, 1, 1, 1),
  (2, 1, '2000-01-02 00:00:00.100001', '2000-01-02 00:30', 15, 30, 1, 1, 1),
  (3, 1, '2000-01-02 12:00', null, null, null, null, null, null),
  (4, 2, '2000-01-01 01:00', '2000-01-01 02:00', 90, 60, null, null, null);
INSERT INTO positions (id, car_id, drive_id, date, latitude, longitude, battery_level, speed) VALUES
  (1, 1, 1, '2000-01-01 00:00:00.100001', 0, 0, 80, 0),
  (2, 1, 1, '2000-01-01 00:00:00.100001', 0, 0, 80, 10),
  (3, 1, 1, '2000-01-01 00:00:00.100002', 0, 0, 79, 20),
  (4, 1, 1, '2000-01-01 00:02:10.100002', 0, 0, 78, 30);
INSERT INTO charging_processes (id, car_id, start_date, end_date, charge_energy_added, charge_energy_used, cost) VALUES
  (1, 1, '2000-01-01 00:35', '2000-01-01 01:00', 8, 10, 2.50),
  (2, 1, '2000-01-02 00:35', '2000-01-02 01:00', 5, null, null);
INSERT INTO charges (id, charging_process_id, date, charger_power) VALUES (1, 2, '2000-01-02 00:35', 11);
INSERT INTO settings (id, base_url, grafana_url) VALUES
  (1, 'https://placeholder@dummy.invalid/path', 'https://metrics.invalid/path?token=omitted-example');
INSERT INTO import_runs (id, car_id, source_key) VALUES (1, 1, repeat('a', 64));
INSERT INTO import_file_checkpoints (id, run_id, completed_at) VALUES (1, 1, '2000-01-02');
INSERT INTO import_rejections (id, run_id, fields) VALUES (1, 1, ARRAY['speed']);
INSERT INTO terrain_elevation_queue (drive_id) VALUES (1);
INSERT INTO schema_migrations (version) VALUES (1);
INSERT INTO private.tokens (id) VALUES (1);
CREATE SCHEMA command_fixture;
CREATE TABLE command_fixture.unrelated (id integer);
