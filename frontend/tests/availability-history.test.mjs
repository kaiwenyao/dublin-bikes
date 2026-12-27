import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import path from 'node:path'

const rootDir = path.resolve(import.meta.dirname, '..')
const { filterHistoryByRange, sortHistoryByRequestedAt } = await build({
  entryPoints: [path.join(rootDir, 'src/lib/availability-history.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
}).then((result) => {
  const code = result.outputFiles[0].text
  const moduleUrl = `data:text/javascript,${encodeURIComponent(code)}`
  return import(moduleUrl)
})

const now = Date.parse('2026-12-27T06:00:00Z')
const staleLastUpdate = Date.parse('2026-12-27T03:04:35Z')

const sample = (requestedAt, bikes) => ({
  available_bikes: bikes,
  last_update: staleLastUpdate,
  requested_at: requestedAt,
})

test('4h history uses requested_at even when last_update is frozen', () => {
  const items = [
    sample('2026-12-26T20:00:00', 1),
    sample('2026-12-27T03:04:35', 2),
  ]

  const filtered = filterHistoryByRange(items, '4h', now)

  assert.deepEqual(filtered.map((item) => item.available_bikes), [2])
})

test('24h history filters to the last 24 hours using requested_at', () => {
  const items = [
    sample('2026-12-25T00:00:00', 1),
    sample('2026-12-26T20:00:00', 2),
    sample('2026-12-27T03:04:35', 3),
  ]

  const filtered = filterHistoryByRange(items, '1d', now)

  assert.deepEqual(filtered.map((item) => item.available_bikes), [2, 3])
})

test('history sorts by requested_at when last_update is identical', () => {
  const items = [
    sample('2026-12-27T03:04:35', 2),
    sample('2026-12-27T02:00:00', 1),
  ]

  const sorted = sortHistoryByRequestedAt(items)

  assert.deepEqual(sorted.map((item) => item.available_bikes), [1, 2])
  assert.deepEqual(items.map((item) => item.available_bikes), [2, 1])
})
