// Rate limit (SPEC section 5 & v0.2 pluggable store): default in-memory sliding window from two
// fixed windows (bounded memory); custom RateLimitStore supports Redis/DB without core deps.

const WINDOWS = { s: 1_000, sec: 1_000, m: 60_000, min: 60_000, h: 3_600_000, hour: 3_600_000 } as const
const SPEC = /^([1-9][0-9]{0,8})\/(s|sec|m|min|h|hour)$/

export interface RateLimitStore {
  /** Record one request for `key` within `windowMs`; return false when over `limit`. */
  hit(key: string, limit: number, windowMs: number): boolean | Promise<boolean>
}

export interface Limiter {
  /** Count one request for this caller; false means over the limit. */
  hit(key: string): boolean | Promise<boolean>
  size(): number
}

export function createMemoryRateLimitStore({ maxKeys = 100_000, now = Date.now }: { maxKeys?: number; now?: () => number } = {}): RateLimitStore & { size(): number } {
  const buckets = new Map<string, { current: Map<string, number>; previous: Map<string, number>; start: number }>()
  return {
    hit(key, limit, windowMs) {
      const sep = key.indexOf(':')
      const scope = sep === -1 ? '' : key.slice(0, sep)
      let b = buckets.get(scope)
      const t = now()
      if (b === undefined) {
        b = { current: new Map(), previous: new Map(), start: t }
        buckets.set(scope, b)
      }
      if (t - b.start >= 2 * windowMs) { b.previous = new Map(); b.current = new Map(); b.start = t }
      else if (t - b.start >= windowMs) { b.previous = b.current; b.current = new Map(); b.start += windowMs }
      if (b.current.size >= maxKeys && !b.current.has(key)) { b.previous = b.current; b.current = new Map(); b.start = t }
      const count = (b.current.get(key) ?? 0) + 1
      b.current.set(key, count)
      return count + (b.previous.get(key) ?? 0) * (1 - (t - b.start) / windowMs) <= limit
    },
    size() {
      let total = 0
      for (const b of buckets.values()) total += b.current.size + b.previous.size
      return total
    },
  }
}

export function createLimiter(
  spec: string,
  { maxKeys = 100_000, now = Date.now, store, prefix = '' }: { maxKeys?: number; now?: () => number; store?: RateLimitStore; prefix?: string } = {},
): Limiter {
  const m = typeof spec === 'string' ? SPEC.exec(spec) : null
  if (m === null) throw new TypeError(`invalid rateLimit ${JSON.stringify(spec)}: use '<count>/<s|min|h>', e.g. '10/min'`)
  const max = Number(m[1])
  const window = WINDOWS[m[2] as keyof typeof WINDOWS]
  if (store !== undefined) {
    return {
      hit: (key) => store.hit(prefix === '' ? key : `${prefix}:${key}`, max, window),
      size: () => 0,
    }
  }
  let current = new Map<string, number>()
  let previous = new Map<string, number>()
  let start = now()
  return {
    hit(key) {
      const t = now()
      if (t - start >= 2 * window) { previous = new Map(); current = new Map(); start = t }
      else if (t - start >= window) { previous = current; current = new Map(); start += window }
      if (current.size >= maxKeys && !current.has(key)) { previous = current; current = new Map(); start = t }
      const count = (current.get(key) ?? 0) + 1
      current.set(key, count)
      return count + (previous.get(key) ?? 0) * (1 - (t - start) / window) <= max
    },
    size: () => current.size + previous.size,
  }
}
