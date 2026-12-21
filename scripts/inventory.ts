import { catalog } from '../src/catalog.ts'
import { liveCatalog } from '../src/live.ts'

const signals = liveCatalog(['live', 'identifiers', 'location', 'operations'])
const tables = Object.values(catalog)
console.log(JSON.stringify({
  teslamate: '4.5.0',
  counts: {
    tables: tables.length, views: 0,
    columns: tables.reduce((n, t) => n + Object.keys(t.columns).length, 0),
    relations: tables.reduce((n, t) => n + Object.keys(t.relations ?? {}).length, 0),
    signals: Object.keys(signals).length,
  },
  database: { scope: 'history', schema: 'public', timeZone: 'UTC', tables: catalog },
  mqtt: { scope: 'live', topic: 'teslamate/[namespace/]cars/{carId}/{signal}', signals },
  excluded: ['private.tokens', 'Authentication material', 'Unrelated application schemas', 'Broker configuration'],
}, null, 2))
