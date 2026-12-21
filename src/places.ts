import type { Reader, Row } from './db.ts'

export const validPosition = 'p.car_id = $1 AND p.latitude BETWEEN -90 AND 90 AND p.longitude BETWEEN -180 AND 180'
type Place = { latitude: string; longitude: string; addressId: number | null }
type Anchor = { xyz: number[]; index: number }

// Process exact points in frequency order. Chord distance works across the date line and poles.
export function clusterPlaces(points: Row[], radius: number) {
  const chord = 2 * Math.sin(radius / (2 * 6_371_008.8))
  const cells = new Map<string, Anchor[]>()
  const places: Place[] = []
  const indices = points.map(point => {
    if (point.latitude == null || point.longitude == null) return null
    const lat = Number(point.latitude) * Math.PI / 180, lon = Number(point.longitude) * Math.PI / 180
    const xyz = [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)]
    const [x, y, z] = xyz.map(v => Math.floor(v / chord))
    let anchor: Anchor | undefined, best = chord * chord
    for (const i of [x - 1, x, x + 1]) {
      for (const j of [y - 1, y, y + 1]) {
        for (const k of [z - 1, z, z + 1]) {
          for (const a of cells.get([i, j, k].join()) ?? []) {
            const d = xyz.reduce((sum, v, axis) => sum + (v - a.xyz[axis]) ** 2, 0)
            if (d <= best) { best = d; anchor = a }
          }
        }
      }
    }
    if (!anchor) {
      anchor = { xyz, index: places.length }
      places.push({ latitude: String(point.latitude), longitude: String(point.longitude), addressId: null })
      const key = [x, y, z].join()
      cells.set(key, [...(cells.get(key) ?? []), anchor])
    }
    places[anchor.index].addressId ??= point.addressId as number | null
    return anchor.index
  })
  return { places, indices }
}

// Fetch only the current page's cached labels. reportPage masks them before serialization.
export async function cachedAddresses(read: Reader, places: Place[]) {
  const ids = [...new Set(places.map(p => p.addressId).filter(id => id != null))]
  const rows = ids.length ? await read({ limit: ids.length, values: [ids, ids.length],
    text: 'SELECT id, display_name FROM public.addresses WHERE id = ANY($1::int[]) LIMIT $2' }) : []
  const names = new Map(rows.map(row => [row.id, row.display_name]))
  return <T extends Place>({ addressId, ...point }: T) => ({ ...point, address: names.get(addressId) ?? null })
}
