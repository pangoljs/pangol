import type { CorsOptions } from './runtime/cors.js'

export type Runtime = 'node' | 'bun' | 'fetch' | 'workers'
/**
 * Trusted reverse proxy configuration for resolving client IP (`c.ip` and rate limiting).
 * - `false` (default): ignore `X-Forwarded-For`; use socket/runtime peer address only.
 * - `true`: trust one immediate reverse proxy hop (uses rightmost `X-Forwarded-For` entry).
 * - `string[]` / `(ip) => boolean`: walk `X-Forwarded-For` right-to-left skipping trusted hops.
 */
export type TrustProxy = boolean | readonly string[] | ((ip: string) => boolean)

export type ModelSource = 'database' | 'framework'

export interface PangolConfig {
  readonly runtime?: Runtime
  readonly port?: number
  readonly hostname?: string
  readonly basePath?: string
  readonly cors?: CorsOptions
  readonly limits?: { readonly body?: number }
  readonly trustProxy?: TrustProxy
  readonly models?: { readonly source?: ModelSource | Readonly<Record<string, ModelSource>> }
}

/** Declare project configuration in `pangol.config.ts` (SPEC section 4). */
export function defineConfig<const T extends PangolConfig>(config: T): Readonly<T> {
  return Object.freeze({ ...config })
}
