// Idempotency key store (SPEC sections 17 & 18, v0.2).
// Pluggable interface for Redis/DB with a bounded zero-dependency in-memory default.

export interface IdempotencyRecord {
  readonly fingerprint: string
  readonly status: number
  readonly body: string | null
  readonly expiresAt: number
}

export interface IdempotencyStore {
  get(key: string): IdempotencyRecord | null | Promise<IdempotencyRecord | null>
  set(key: string, record: IdempotencyRecord): void | Promise<void>
}

export function createMemoryIdempotencyStore(maxEntries = 10_000, now = Date.now): IdempotencyStore & { size(): number } {
  const map = new Map<string, IdempotencyRecord>()
  return {
    get(key) {
      const rec = map.get(key)
      if (rec === undefined) return null
      if (rec.expiresAt <= now()) {
        map.delete(key)
        return null
      }
      return rec
    },
    set(key, record) {
      if (map.size >= maxEntries && !map.has(key)) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
      map.set(key, record)
    },
    size: () => map.size,
  }
}
