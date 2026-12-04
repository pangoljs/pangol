export interface User {
  id: string
  permissions: readonly string[]
  /** Narrow scopes granted to an agent or delegated token (e.g. `['orders:read']`). */
  scopes?: readonly string[]
}

/** Augment with `auth: typeof auth` to infer the application's resolved user. */
export interface Register {}

/**
 * Where the credential comes from. The framework reads it, so it knows when a request carries
 * credentials (for `auth: 'optional'`) and when cookie auth needs cross-site request protection.
 */
export type CredentialSource = 'bearer' | { readonly cookie: string }

/**
 * What `resolve` sees: a read-only view the adapter builds without allocating a `Request`
 * (the Node adapter never creates one). `credential` is the bearer token or the cookie value.
 */
export interface AuthRequest {
  readonly method: string
  /** The request-target as received: path and query, already checked by the strict parser. */
  readonly url: string
  readonly headers: { get(name: string): string | null }
  readonly cookies: { get(name: string): string | undefined }
  readonly credential: string
}

export interface AuthDefinition<U extends User> {
  readonly from: CredentialSource
  readonly resolve: (request: AuthRequest) => U | null | Promise<U | null>
}

export type RegisteredUser = Register extends { auth: AuthDefinition<infer U> } ? U : User

// RFC 6265 cookie-name is an RFC 9110 token.
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

export function defineAuth<U extends User>(definition: AuthDefinition<U>): AuthDefinition<U> {
  const { from, resolve } = definition
  if (typeof resolve !== 'function') throw new TypeError('defineAuth: resolve must be a function (request) => user | null')
  if (from !== 'bearer') {
    const cookie: unknown = typeof from === 'object' && from !== null ? from.cookie : undefined
    if (typeof cookie !== 'string' || !COOKIE_NAME.test(cookie)) {
      throw new TypeError(`defineAuth: from must be 'bearer' or { cookie: '<name>' } with a valid cookie name, got ${JSON.stringify(from)}`)
    }
  }
  return Object.freeze({ ...definition, from: from === 'bearer' ? from : Object.freeze({ cookie: from.cookie }) })
}

// ---------------------------------------------------------------- agent tokens (v0.3)

export interface IssueAgentTokenOptions {
  readonly secret: string
  readonly id: string
  readonly permissions?: readonly string[]
  readonly scopes: readonly string[]
  /** Token lifetime in seconds (default 3600 = 1 hour). */
  readonly ttlSeconds?: number
}

const TOKEN_PREFIX = 'pangol_at_'
const enc = new TextEncoder()
const dec = new TextDecoder()

function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i] as number)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(str: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return null
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4))
  try {
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

async function signBytes(secret: string, data: Uint8Array): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, copy)
  return new Uint8Array(sig)
}

/** Issue a short-lived HMAC-SHA256 agent token carrying explicit narrow scopes (works in Node, Bun, and Workers). */
export async function issueAgentToken(options: IssueAgentTokenOptions): Promise<string> {
  if (typeof options.secret !== 'string' || options.secret.length < 16) {
    throw new TypeError('issueAgentToken: secret must be at least 16 characters')
  }
  if (typeof options.id !== 'string' || options.id === '') {
    throw new TypeError('issueAgentToken: id must be a non-empty string')
  }
  const now = Math.floor(Date.now() / 1000)
  const ttl = options.ttlSeconds ?? 3600
  if (!Number.isFinite(ttl) || ttl <= 0) throw new TypeError('issueAgentToken: ttlSeconds must be positive')
  const payload = {
    sub: options.id,
    permissions: [...(options.permissions ?? [])],
    scopes: [...options.scopes],
    iat: now,
    exp: now + Math.floor(ttl),
    agent: true,
  }
  const bodyB64 = toBase64Url(enc.encode(JSON.stringify(payload)))
  const sigB64 = toBase64Url(await signBytes(options.secret, enc.encode(bodyB64)))
  return `${TOKEN_PREFIX}${bodyB64}.${sigB64}`
}

/** Verify an agent token issued by `issueAgentToken`. Returns `User & { agent: true }` or `null`. */
export async function verifyAgentToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<(User & { readonly agent: true }) | null> {
  if (!token.startsWith(TOKEN_PREFIX) || typeof secret !== 'string' || secret.length < 16) return null
  const rest = token.slice(TOKEN_PREFIX.length)
  const dot = rest.indexOf('.')
  if (dot <= 0 || dot === rest.length - 1 || rest.indexOf('.', dot + 1) !== -1) return null
  const bodyB64 = rest.slice(0, dot)
  const sigB64 = rest.slice(dot + 1)
  const providedSig = fromBase64Url(sigB64)
  if (providedSig === null || toBase64Url(providedSig) !== sigB64) return null
  const expectedSig = await signBytes(secret, enc.encode(bodyB64))
  if (providedSig.length !== expectedSig.length) return null
  let diff = 0
  for (let i = 0; i < expectedSig.length; i++) diff |= (providedSig[i] as number) ^ (expectedSig[i] as number)
  if (diff !== 0) return null
  const bodyBytes = fromBase64Url(bodyB64)
  if (bodyBytes === null || toBase64Url(bodyBytes) !== bodyB64) return null
  try {
    const parsed = JSON.parse(dec.decode(bodyBytes)) as Record<string, unknown>
    if (
      typeof parsed['sub'] !== 'string' ||
      parsed['sub'] === '' ||
      !Array.isArray(parsed['permissions']) ||
      !parsed['permissions'].every((p) => typeof p === 'string') ||
      !Array.isArray(parsed['scopes']) ||
      !parsed['scopes'].every((s) => typeof s === 'string') ||
      typeof parsed['exp'] !== 'number' ||
      parsed['exp'] <= nowSeconds
    ) {
      return null
    }
    return {
      id: parsed['sub'],
      permissions: parsed['permissions'] as string[],
      scopes: parsed['scopes'] as string[],
      agent: true,
    }
  } catch {
    return null
  }
}
