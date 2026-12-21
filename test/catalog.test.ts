import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { catalog } from '../src/catalog.ts'

test('catalog matches the independent 4.5.0 public metadata fingerprint', () => {
  const rows = Object.entries(catalog).flatMap(([name, table]) =>
    Object.entries(table.columns).map(([field, col]) => [name, 'r', field, col.type].join('|')))
  assert.equal(Object.keys(catalog).length, 16)
  assert.equal(rows.length, 198)
  // See docs/database.md for the sorted catalog-only query used to compute this digest.
  assert.equal(createHash('sha256').update(rows.sort().join('\n')).digest('hex'),
    'f6664873ed47b0e7083432297a309c0ac998bbc6b9e71d03b7fb1fc0cfa6c1ad')
})

test('all cursor keys, timestamps and joins resolve to documented fields', () => {
  for (const [name, table] of Object.entries(catalog)) {
    assert.ok(table.description, name)
    assert.equal(table.key.length, 1, name)
    assert.match(table.columns[table.key[0]].type, /^(?:smallint|integer|bigint)$/)
    if (table.time) assert.match(table.columns[table.time].type, /^timestamp/)
    for (const [field, col] of Object.entries(table.columns)) {
      assert.ok(col.description, name + '.' + field)
      if (col.type.startsWith('timestamp')) assert.equal(col.unit, 'UTC')
      if (field.endsWith('_id') && field !== 'osm_id') {
        assert.ok(table.relations?.[field], name + '.' + field)
      }
    }
    for (const [field, target] of Object.entries(table.relations ?? {})) {
      assert.deepEqual(catalog[target].key, ['id'])
      assert.equal(table.columns[field].type, catalog[target].columns.id.type)
      if (catalog[target].scope) {
        assert.equal(table.columns[field].scope ?? table.scope, catalog[target].scope)
      }
    }
  }
})

test('location, identifying and operational data retain their additional scopes', () => {
  for (const name of ['addresses', 'geofences']) assert.equal(catalog[name].scope, 'location')
  for (const name of ['settings', 'car_settings', 'import_runs', 'import_file_checkpoints',
    'import_rejections', 'terrain_elevation_queue', 'schema_migrations']) {
    assert.equal(catalog[name].scope, 'operations')
  }
  for (const field of ['latitude', 'longitude', 'elevation']) {
    assert.equal(catalog.positions.columns[field].scope, 'location')
  }
  for (const key of ['cars.eid', 'cars.vid', 'cars.vin', 'cars.name', 'settings.base_url',
    'settings.grafana_url', 'import_runs.source_key', 'import_rejections.file_name',
    'import_rejections.file_fingerprint', 'import_file_checkpoints.file_name',
    'import_file_checkpoints.file_fingerprint']) {
    const [table, field] = key.split('.')
    assert.equal(catalog[table].columns[field].scope, 'identifiers', key)
  }
  assert.equal(catalog.import_runs.columns.timezone.scope, 'location')
})
