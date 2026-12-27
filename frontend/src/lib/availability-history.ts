import { parseBackendUtcDateTime } from './datetime'

export type HistoryRange = '4h' | '1d'

const HISTORY_RANGE_MS: Record<HistoryRange, number> = {
  '4h': 4 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
}

export interface AvailabilitySample {
  requested_at: string | number
}

const requestedAtMs = (item: AvailabilitySample) =>
  parseBackendUtcDateTime(item.requested_at).getTime()

/**
 * Filter history by scrape time (requested_at), not JCDecaux last_update:
 * last_update stays constant while a station's state is unchanged.
 */
export function filterHistoryByRange<T extends AvailabilitySample>(
  items: T[],
  range: HistoryRange,
  now = Date.now()
): T[] {
  const windowMs = HISTORY_RANGE_MS[range]
  return items.filter(item => now - requestedAtMs(item) <= windowMs)
}

/** Sort history oldest -> newest by scrape time (requested_at). */
export function sortHistoryByRequestedAt<T extends AvailabilitySample>(
  items: T[]
): T[] {
  return [...items].sort((a, b) => requestedAtMs(a) - requestedAtMs(b))
}
