// createApp: checks every route when the app starts, then runs each request through the fixed
// pipeline of SPEC section 3. Steps that are synchronous stay synchronous: a Promise is only
// created when resolve, load, owner, the handler or the body read is async.
import type { AuthDefinition, AuthRequest, User } from '../auth.js'
import type { TrustProxy } from '../config.js'
import { redactErrorText } from '../core/redact.js'
import { MULTIPART_LIMITS, Reject, boundaryOf, checkPath, decodeUtf8, isJson, parseJson, parseMultipart, pathFromUrl, safeSegment } from '../core/strict.js'
import type { IdempotencyOption } from '../route.js'
import { isSchemaLike, toDef } from './def.js'
import { compileCors, type CorsOptions } from './cors.js'
import { bearerToken, cookieCredential, parseCookies, sameOriginOrAllowed } from './credentials.js'
import { createMemoryIdempotencyStore, type IdempotencyStore } from './idempotency.js'
import { createLimiter, type Limiter, type RateLimitStore } from './ratelimit.js'
import { Router, type Method } from './router.js'
import { ResponseError, compileSerializer } from './serialize.js'
import { ValidationError, compileValidator } from './validate.js'

export type RouteKey = `${Method} /${string}`

export interface AppOptions {
  readonly auth?: AuthDefinition<User>
  /** `'GET /posts/:id': route({...})`. File-based routing generates this table. */
  readonly routes: Readonly<Record<RouteKey, object>>
  /**
   * Browser apps on other origins that may call this API: they get CORS headers, and cookie auth
   * trusts them for writes (SPEC section 12). Off when left out.
   */
  readonly cors?: CorsOptions
  readonly basePath?: string
  readonly trustProxy?: TrustProxy
  readonly rateLimitStore?: RateLimitStore
  readonly idempotencyStore?: IdempotencyStore
  readonly limits?: { readonly body?: number }
  /** Server-side log for 500s; details never reach the client. Default: console.error. */
  readonly log?: (message: string) => void
}

export interface RequestInfo {
  /** Client address, used as the rate limit key. The adapter supplies it. */
  readonly ip?: string
}

export interface App {
  fetch(request: Request, info?: RequestInfo): Promise<Response>
  readonly limits: { readonly body: number }
}

// ---------------------------------------------------------------- responses

export class Out {
  constructor(
    readonly status: number,
    readonly body: string | null,
    readonly allow?: string,
    /** Replaces the default headers (CORS); built at startup, so sending never merges. */
    readonly headers?: Readonly<Record<string, string>>,
    readonly replayed?: boolean,
    readonly stream?: ReadableStream<Uint8Array>,
    readonly contentType?: string,
  ) {}
}
const error = (status: number, message: string, field?: string) =>
  new Out(status, JSON.stringify(field === undefined ? { error: message } : { error: message, field }))
const NOT_FOUND = error(404, 'not found')
const UNAUTHORIZED = error(401, 'unauthorized')
const FORBIDDEN = error(403, 'forbidden')
const INTERNAL = error(500, 'internal error')
const NO_CONTENT = new Out(204, null)

// Frozen header sets are the ones built at startup; fetch responses reuse a Headers made from each.
export const SECURITY_HEADERS = Object.freeze({ 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'cache-control': 'no-store' })
export const JSON_HEADERS = Object.freeze({ ...SECURITY_HEADERS, 'content-type': 'application/json' })
/** The headers to send with `out`, for every adapter. */
export function headersOf(out: Out): Readonly<Record<string, string>> {
  const base = out.headers ?? (out.contentType !== undefined ? { ...SECURITY_HEADERS, 'content-type': out.contentType } : out.body === null ? SECURITY_HEADERS : JSON_HEADERS)
  if (out.allow === undefined && !out.replayed) return base
  return {
    ...base,
    ...(out.allow !== undefined && { allow: out.allow }),
    ...(out.replayed && { 'idempotent-replayed': 'true' }),
  }
}
// Building a Response from a prepared Headers is about twice as fast on Bun as from a plain object.
// Safe to share: the Response constructor copies its init headers (tested: a host changing one
// response's headers never changes the next).
const prepared = new WeakMap<object, Headers>()
function fetchHeaders(headers: Readonly<Record<string, string>>): HeadersInit {
  if (!Object.isFrozen(headers)) return headers // per request (Allow, preflight): not worth keeping
  let h = prepared.get(headers)
  if (h === undefined) prepared.set(headers, h = new Headers(headers))
  return h
}
const toResponse = (out: Out) => new Response(out.stream ?? out.body, { status: out.status, headers: fetchHeaders(headersOf(out)) })

// What c.fail / c.created / c.noContent return. The symbol is private, so a handler cannot forge one.
const RESULT = Symbol('pangol.result')
type Result =
  | { readonly [RESULT]: 'failure'; readonly status: unknown; readonly message: unknown }
  | { readonly [RESULT]: 'created'; readonly value: unknown }
  | { readonly [RESULT]: 'noContent' }
  | { readonly [RESULT]: 'sse'; readonly source: unknown }
const NO_CONTENT_RESULT: Result = Object.freeze({ [RESULT]: 'noContent' as const })
const helpers = {
  fail: (status: unknown, message: unknown): Result => ({ [RESULT]: 'failure', status, message }),
  created: (value: unknown): Result => ({ [RESULT]: 'created', value }),
  noContent: (): Result => NO_CONTENT_RESULT,
  sse: (source: unknown): Result => ({ [RESULT]: 'sse', source }),
}
const isResult = (v: unknown): v is Result => typeof v === 'object' && v !== null && RESULT in v
// Must match FailStatus in route.ts.
const FAIL_STATUS = new Set([400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 421, 422, 423, 424, 425, 426, 428, 429, 431, 451])

// ---------------------------------------------------------------- maybe-async steps

type Step = Out | Promise<Out>
const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === 'object' || typeof v === 'function') && v !== null && typeof (v as { then?: unknown }).then === 'function'

// ---------------------------------------------------------------- startup checks

const OPTIONS = ['auth', 'params', 'query', 'body', 'rawBody', 'response', 'handler', 'load', 'owner', 'scope', 'rateLimit', 'idempotent', 'description', 'mcp']
const KEY = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*)$/
const PARAM = /^:[A-Za-z_][A-Za-z0-9_]*$/

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row[b.length] ?? 0
}
const suggest = (name: string) => OPTIONS.map((o) => [o, distance(name, o)] as const).sort((x, y) => x[1] - y[1]).find(([, d]) => d <= 3)?.[0]

type Definition = Readonly<Record<string, unknown>>
type AuthMode =
  | 'public'
  | 'optional'
  | 'user'
  | { readonly permission: string; readonly scope?: string }
  | { readonly scope: string; readonly permission?: string }
const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isAuthMode = (a: unknown): a is AuthMode => {
  if (a === 'public' || a === 'optional' || a === 'user') return true
  if (typeof a !== 'object' || a === null) return false
  const obj = a as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length === 0 || keys.some((k) => k !== 'permission' && k !== 'scope')) return false
  if ('permission' in obj && !nonEmptyStr(obj['permission'])) return false
  if ('scope' in obj && !nonEmptyStr(obj['scope'])) return false
  return true
}
const fn = (v: unknown): v is (...args: never[]) => unknown => typeof v === 'function'

interface Compiled {
  readonly key: string
  readonly auth: AuthMode
  readonly names: readonly string[]
  readonly params?: (v: unknown) => unknown
  readonly query?: (v: unknown) => unknown
  readonly body?: (v: unknown) => unknown
  readonly rawBody: boolean
  readonly isMultipart: boolean
  readonly isStream: boolean
  readonly empty: boolean
  readonly serialize: (v: unknown) => string
  readonly load?: (c: Context) => unknown
  readonly owner?: (c: Context, record: unknown) => unknown
  readonly scope?: (c: Context) => (row: unknown) => boolean
  readonly handler: (c: Context) => unknown
  readonly limiter?: Limiter
  readonly idempotent?: { readonly ttlMs: number; readonly required: boolean }
}

/** A startup check that failed. `key` is the route it belongs to, if any. */
export interface Problem { readonly key?: string; readonly what: string; readonly fix: string; readonly rule?: string }
const format = (p: Problem) => `✖ ${p.key === undefined ? '' : p.key + ': '}${p.what}\n    Fix: ${p.fix}`

function compileRoute(key: string, def: Definition, hasAuth: boolean, problems: Problem[], rateLimitStore?: RateLimitStore): { method: Method; path: string; route: Compiled } | null {
  const before = problems.length
  // `rule` is the check number of SPEC section 9
  const problem = (what: string, fix: string, rule?: string) => problems.push({ key, what, fix, ...(rule !== undefined && { rule }) })
  const m = KEY.exec(key)
  if (m === null) { problem('a route key is "<METHOD> <path>"', "use e.g. 'GET /posts/:id' with GET, POST, PUT, PATCH or DELETE", 'C14'); return null }
  const method = m[1] as Method, path = m[2] as string
  const segments = path.split('/').slice(1)
  if (checkPath(path) === null || segments.some((s) => s.startsWith(':') && !PARAM.test(s))) {
    problem('the path is not canonical', 'no trailing slash, no empty, "." or ".." segments; params look like :id', 'C14')
    return null
  }
  const names = segments.filter((s) => s.startsWith(':')).map((s) => s.slice(1))

  for (const option of Object.keys(def)) {
    if (!OPTIONS.includes(option)) { const s = suggest(option); problem(`unknown option \`${option}\``, s ? `did you mean \`${s}\`?` : `options are ${OPTIONS.join(', ')}`, 'C12') }
  }
  const { auth, params, query, body, rawBody, response, handler, load, owner, scope, rateLimit, idempotent, mcp } = def
  if (!isAuthMode(auth)) problem('`auth` is missing or invalid', "auth: 'public' | 'optional' | 'user' | { permission: 'name', scope?: 'scope' }", 'C1')
  else if (auth !== 'public' && !hasAuth) problem(`auth '${typeof auth === 'object' ? 'permission' : auth}' needs the app's auth`, 'pass auth: defineAuth({ from, resolve }) to createApp', 'C14')
  if (!fn(handler)) problem('`handler` must be a function', 'handler: (c) => value')
  if (!isSchemaLike(response)) problem('`response` is missing', 'response: t.object({ ...fields the client may see }) or t.empty()', 'C2')
  if ((method === 'GET' || method === 'DELETE') && body !== undefined) problem(`${method} routes cannot have a \`body\``, 'move the fields to `query`, or use POST/PUT/PATCH', 'C5')
  if ((method === 'GET' || method === 'DELETE') && rawBody === true) problem(`${method} routes cannot read \`rawBody\``, 'use POST, PUT or PATCH for webhooks', 'C5')
  if (isSchemaLike(params)) {
    const pDef = toDef(params)
    if (pDef.kind === 'object') {
      const declared = pDef.fields.map(([name]) => name)
      if (declared.length !== names.length || !names.every((n) => declared.includes(n))) {
        problem(`\`params\` (${declared.join(', ') || 'none'}) must match the path (${names.join(', ') || 'none'})`, `params: t.object({ ${names.map((n) => `${n}: t.id()`).join(', ')} })`, 'C4')
      }
    }
  }
  if (load !== undefined && !fn(load)) problem('`load` must be a function', 'load: (c) => db.things.get(c.params.id)')
  if (owner !== undefined && !fn(owner) && owner !== 'none' && owner !== 'query') problem('`owner` is invalid', "owner: (c, record) => boolean, 'none' or 'query'")
  if (fn(owner) && !fn(load)) problem('an owner function needs `load`', 'add load: (c) => db.things.get(c.params.id)', 'C6')
  if (fn(owner) && auth === 'public') problem('an owner rule on a public route has no user to check', "use auth: 'user' or 'optional'", 'C6')
  if (names.length > 0 && auth !== 'public' && owner === undefined) {
    problem(`acts on a specific record (${names.map((n) => ':' + n).join(', ')}) but has no \`owner\` rule`,
      "add load: (c) => db.things.get(c.params.id) and owner: (c, thing) => thing.ownerId === c.user.id; or owner: 'none' / 'query'", 'C6')
  }
  if (scope !== undefined && !fn(scope)) problem('`scope` must be a function returning a row predicate', 'scope: (c) => (row) => row.ownerId === c.user.id')
  if (fn(scope) && auth === 'public') problem('a scope rule on a public route has no user to filter by', "use auth: 'user' or 'optional'")
  if (idempotent !== undefined && method === 'GET') problem('GET routes are already safe and cannot set `idempotent`', 'remove `idempotent` from GET routes')
  if (mcp !== undefined && typeof mcp !== 'boolean' && (typeof mcp !== 'object' || mcp === null)) {
    problem('`mcp` must be a boolean or { name?, description? }', 'set mcp: true or mcp: { name, description }')
  }
  const compiled: { -readonly [K in keyof Compiled]?: Compiled[K] } = {}
  try {
    if (params !== undefined) compiled.params = compileValidator(params, 'params')
    if (query !== undefined) compiled.query = compileValidator(query, 'query')
    if (body !== undefined) compiled.body = compileValidator(body, 'body')
    if (rateLimit !== undefined) compiled.limiter = createLimiter(rateLimit as string, { ...(rateLimitStore !== undefined && { store: rateLimitStore, prefix: key }) })
    if (isSchemaLike(response)) compiled.serialize = compileSerializer(response)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    const rule = message.includes('.private()') ? 'C10' : message.includes('C11') ? 'C11' : undefined
    problem(message, 'see SPEC sections 5 and 6', rule)
  }
  if (fn(load)) compiled.load = load as NonNullable<Compiled['load']>
  if (fn(owner)) compiled.owner = owner as NonNullable<Compiled['owner']>
  if (fn(scope)) compiled.scope = scope as NonNullable<Compiled['scope']>
  if (idempotent === true) compiled.idempotent = { ttlMs: 86_400_000, required: false }
  else if (typeof idempotent === 'object' && idempotent !== null) {
    const opt = idempotent as IdempotencyOption
    compiled.idempotent = { ttlMs: opt.ttlMs ?? 86_400_000, required: opt.required === true }
  }
  if (problems.length > before) return null
  const isMultipart = isSchemaLike(body) && toDef(body).kind === 'multipart'
  const outDef = isSchemaLike(response) ? toDef(response, 'output') : undefined
  const isStream = outDef?.kind === 'stream'
  const empty = outDef?.kind === 'empty'
  const route = { ...compiled, key, auth: auth as AuthMode, names, handler: handler as Compiled['handler'], rawBody: rawBody === true, isMultipart, isStream, empty } as Compiled
  return { method, path, route }
}

// ---------------------------------------------------------------- the request

/** One request as an adapter describes it. `headers` may be built lazily (only when a handler reads c.headers). */
export interface Incoming {
  readonly method: string
  readonly target: string
  readonly query: string
  readonly host: string
  readonly ip: string
  readonly headers: Headers
  readonly header: (name: string) => string | null
  readonly readBody: (limit: number) => Promise<Uint8Array>
}

// The handler's `c`. A class, not an object literal: a getter written in a per-request literal is
// defined at run time with a new closure each time, which made V8 pretenure and then deopt the
// allocation in a loop (a full GC every ~100 ms under load, 3.6x the CPU per request).
const EMPTY_BYTES = new Uint8Array(0)

class Context {
  query: unknown = undefined
  body: unknown = undefined
  rawBody: Uint8Array = EMPTY_BYTES
  resource: unknown = undefined
  readonly #req: Incoming
  readonly #ipOf: (req: Incoming) => string
  #ip: string | undefined
  constructor(public params: unknown, readonly user: User | null, req: Incoming, ipOf: (req: Incoming) => string) {
    this.#req = req
    this.#ipOf = ipOf
  }

  /** The client address; adapters may look it up only when it is read. */
  get ip(): string { return this.#ip ??= this.#ipOf(this.#req) }
  /** Read only when the handler asks, so adapters can build Headers lazily. */
  get headers(): Headers { return this.#req.headers }
  // On the prototype; they do not use `this`, so `({ fail }) => fail(409, '…')` works.
  fail(status: unknown, message: unknown): Result { return helpers.fail(status, message) }
  created(value: unknown): Result { return helpers.created(value) }
  noContent(): Result { return NO_CONTENT_RESULT }
  sse(source: unknown): Result { return helpers.sse(source) }
}

function parseQuery(qs: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  if (qs === '') return out
  const pairs = qs.split('&')
  if (pairs.length > 100) throw new ValidationError('query', 'has too many parameters')
  const decode = (s: string) => {
    try { return decodeURIComponent(s.replaceAll('+', ' ')) } catch { throw new ValidationError('query', 'is not valid percent-encoded UTF-8') }
  }
  for (const pair of pairs) {
    if (pair === '') continue
    const eq = pair.indexOf('=')
    const name = decode(eq === -1 ? pair : pair.slice(0, eq))
    if (name in out) throw new ValidationError(`query.${name}`, 'is repeated')
    out[name] = eq === -1 ? '' : decode(pair.slice(eq + 1))
  }
  return out
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

const normalizeIp = (ip: string): string => {
  const trimmed = ip.trim()
  return trimmed.startsWith('::ffff:') || trimmed.startsWith('::FFFF:') ? trimmed.slice(7) : trimmed
}

function ipResolver(trustProxy: TrustProxy | undefined): (req: Incoming) => string {
  if (trustProxy === undefined || trustProxy === false) return (req) => req.ip
  if (trustProxy === true) {
    return (req) => {
      const xff = req.header('x-forwarded-for')
      if (xff === null || xff.trim() === '') return normalizeIp(req.ip)
      const parts = xff.split(',').map(normalizeIp).filter(Boolean)
      return parts.length > 0 ? (parts[parts.length - 1] as string) : normalizeIp(req.ip)
    }
  }
  const set = typeof trustProxy === 'function' ? undefined : new Set(trustProxy.map(normalizeIp))
  const isTrusted = typeof trustProxy === 'function' ? trustProxy : (ip: string) => set!.has(ip)
  return (req) => {
    const peer = normalizeIp(req.ip)
    if (peer === '' || !isTrusted(peer)) return peer
    const xff = req.header('x-forwarded-for')
    if (xff === null || xff.trim() === '') return peer
    const parts = xff.split(',').map(normalizeIp).filter(Boolean)
    for (let i = parts.length - 1; i >= 0; i--) {
      const hop = parts[i] as string
      if (!isTrusted(hop)) return hop
    }
    return parts[0] ?? peer
  }
}

// Every startup check, without starting anything: createApp throws on these, `pangol check` reports them.
function compileApp(options: AppOptions) {
  const { auth, routes } = options
  const router = new Router<Compiled>()
  const problems: Problem[] = []
  let prefix = ''
  if (options.basePath !== undefined && options.basePath !== '' && options.basePath !== '/') {
    if (checkPath(options.basePath) !== options.basePath || options.basePath.endsWith('/')) {
      problems.push({ what: `basePath "${options.basePath}" must be a canonical path without a trailing slash`, fix: 'use e.g. basePath: "/api/v2"' })
    } else {
      prefix = options.basePath
    }
  }
  const cors = options.cors === undefined ? undefined
    : compileCors(options.cors, auth !== undefined && auth.from !== 'bearer', { json: JSON_HEADERS, empty: SECURITY_HEADERS }, problems)
  const byPath = new Map<string, Map<Method, Compiled>>()
  for (const [key, def] of Object.entries(routes)) {
    const r = compileRoute(key, def as Definition, auth !== undefined, problems, options.rateLimitStore)
    if (r !== null) {
      if (!router.add(r.method, r.path, r.route)) {
        problems.push({ key, what: 'the same method and path is defined twice', fix: 'remove or rename one of them', rule: 'C14' })
      } else {
        const fullPath = prefix === '' ? r.path : (r.path === '/' ? prefix : prefix + r.path)
        let methods = byPath.get(fullPath)
        if (methods === undefined) byPath.set(fullPath, methods = new Map())
        methods.set(r.method, r.route)
      }
    }
  }
  return { router, problems, cors, prefix, byPath }
}

/** The problems that would stop createApp(options), as data. */
export const findProblems = (options: AppOptions): readonly Problem[] => compileApp(options).problems

export function createApp(options: AppOptions): App {
  const { auth, limits = {}, log = (m: string) => console.error(m) } = options
  const bodyLimit = limits.body ?? 1024 * 1024
  const multipartLimits = { ...MULTIPART_LIMITS, maxFileBytes: bodyLimit }
  const { router, problems, cors, prefix, byPath } = compileApp(options)
  if (problems.length > 0) throw new Error(`pangol: ${problems.length} problem(s), the app was not started.\n${problems.map(format).join('\n')}`)
  const trusted = cors?.origins ?? new Set<string>()
  const resolveIp = ipResolver(options.trustProxy)
  const idempotencyStore = options.idempotencyStore ?? createMemoryIdempotencyStore()

  const fail = (route: Compiled, e: unknown): Out => {
    if (e instanceof ValidationError) return error(400, `${e.field} ${e.message}`, e.field)
    if (e instanceof Reject) return error(e.status, e.code)
    if (e instanceof ResponseError) log(`[pangol] ${route.key}: the handler returned a value that does not match \`response\`: ${e.path} ${e.message}`)
    else log(redactErrorText(`[pangol] ${route.key}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`))
    return INTERNAL
  }

  function authenticate(route: Compiled, req: Incoming): User | null | Out | Promise<User | null | Out> {
    if (route.auth === 'public' || auth === undefined) return null
    let cookies: Map<string, string | null> | undefined // parsed only when used
    const jar = () => (cookies ??= parseCookies(req.header('cookie')))
    const from = auth.from
    const credential = from === 'bearer' ? bearerToken(req.header('authorization')) : cookieCredential(jar(), from.cookie)
    if (credential === null) return UNAUTHORIZED
    if (credential === undefined) return route.auth === 'optional' ? null : UNAUTHORIZED
    if (from !== 'bearer' && UNSAFE.has(req.method) && !sameOriginOrAllowed(req.header, req.host, trusted)) return error(403, 'cross-origin request blocked')
    const request: AuthRequest = {
      method: req.method, url: req.target, credential,
      headers: { get: (name) => req.header(name) },
      cookies: { get: (name) => jar().get(name) ?? undefined },
    }
    const user = auth.resolve(request) // awaited when it is a Promise: a pending Promise is not a user (audit C3)
    return isThenable(user) ? Promise.resolve(user).then((u) => checkUser(route, u)) : checkUser(route, user)
  }
  function checkUser(route: Compiled, u: unknown): User | Out {
    if (u === null || u === undefined) return UNAUTHORIZED
    if (typeof u !== 'object' || typeof (u as User).id !== 'string' || !Array.isArray((u as User).permissions)) {
      log(`[pangol] ${route.key}: auth.resolve must return { id: string, permissions: string[] } or null`)
      return INTERNAL
    }
    const user = u as User
    if (user.scopes !== undefined && (!Array.isArray(user.scopes) || !user.scopes.every((s) => typeof s === 'string'))) {
      log(`[pangol] ${route.key}: user.scopes must be an array of strings`)
      return INTERNAL
    }
    const required = route.auth
    if (typeof required === 'object') {
      if (required.permission !== undefined && !user.permissions.includes(required.permission)) return FORBIDDEN
      if (required.scope !== undefined && (!Array.isArray(user.scopes) || !user.scopes.includes(required.scope))) return FORBIDDEN
    }
    return user
  }

  const applyScope = (route: Compiled, c: Context, value: unknown): unknown => {
    if (route.scope === undefined || !Array.isArray(value)) return value
    const pred = route.scope(c)
    return value.filter(pred)
  }

  const ENCODER = new TextEncoder()
  const buildStream = (route: Compiled, source: unknown, sse: boolean): ReadableStream<Uint8Array> => {
    const iter: AsyncIterator<unknown> = typeof source === 'object' && source !== null && Symbol.asyncIterator in source
      ? (source as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      : (async function* () { yield* source as Iterable<unknown> })()
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const step = await iter.next()
          if (step.done) { controller.close(); return }
          const v = step.value
          if (sse) {
            const ev = (typeof v === 'object' && v !== null && 'data' in v) ? v as { event?: unknown; id?: unknown; data: unknown } : { data: v }
            const json = route.serialize(ev.data)
            let frame = ''
            if (typeof ev.id === 'string') frame += `id: ${ev.id.replace(/[\r\n]/g, '')}\n`
            if (typeof ev.event === 'string') frame += `event: ${ev.event.replace(/[\r\n]/g, '')}\n`
            frame += `data: ${json}\n\n`
            controller.enqueue(ENCODER.encode(frame))
          } else {
            controller.enqueue(ENCODER.encode(route.serialize(v) + '\n'))
          }
        } catch (e) {
          if (e instanceof ResponseError) log(`[pangol] ${route.key}: stream item failed \`response\`: ${e.path} ${e.message}`)
          else log(redactErrorText(`[pangol] ${route.key}: stream error: ${e instanceof Error ? e.message : String(e)}`))
          await iter.return?.().catch(() => {})
          controller.close()
        }
      },
      async cancel() { await iter.return?.().catch(() => {}) },
    })
  }

  function finish(route: Compiled, c: Context, out: unknown): Out {
    if (isResult(out)) {
      if (out[RESULT] === 'failure') {
        if (typeof out.status === 'number' && FAIL_STATUS.has(out.status)) return error(out.status, String(out.message))
        log(`[pangol] ${route.key}: c.fail(${String(out.status)}) is not a 4xx status; throw for server errors`)
        return INTERNAL
      }
      if (out[RESULT] === 'noContent') {
        if (route.empty) return NO_CONTENT
        log(`[pangol] ${route.key}: c.noContent() needs response: t.empty()`)
        return INTERNAL
      }
      if (out[RESULT] === 'sse') {
        if (!route.isStream) { log(`[pangol] ${route.key}: c.sse() requires response: t.stream(...)`); return INTERNAL }
        return new Out(200, null, undefined, undefined, false, buildStream(route, out.source, true), 'text/event-stream; charset=utf-8')
      }
      if (!route.empty) return new Out(201, route.serialize(applyScope(route, c, out.value)))
    }
    if (route.isStream) {
      if (typeof out === 'object' && out !== null && (Symbol.asyncIterator in out || Symbol.iterator in out)) {
        return new Out(200, null, undefined, undefined, false, buildStream(route, out, false), 'application/x-ndjson; charset=utf-8')
      }
      log(`[pangol] ${route.key}: response is t.stream(), so the handler must return c.sse(...) or an iterable`)
      return INTERNAL
    }
    if (route.empty) { log(`[pangol] ${route.key}: response is t.empty(), so the handler must return c.noContent()`); return INTERNAL }
    return new Out(200, route.serialize(applyScope(route, c, out)))
  }

  // load -> owner -> handler. Written without per-request closures on the synchronous path.
  function afterInput(route: Compiled, c: Context): Step {
    if (route.idempotent === undefined) return runLoadAndHandler(route, c)
    return runIdempotent(route, c)
  }
  function runLoadAndHandler(route: Compiled, c: Context): Step {
    if (route.load === undefined) return runHandler(route, c)
    const record = route.load(c)
    return isThenable(record) ? Promise.resolve(record).then((r) => withRecord(route, c, r)) : withRecord(route, c, record)
  }
  async function runIdempotent(route: Compiled, c: Context): Promise<Out> {
    const cfg = route.idempotent!
    const rawKey = c.headers.get('idempotency-key')
    if (rawKey === null) {
      if (cfg.required) return error(400, 'idempotency-key header is required', 'idempotency-key')
      return await runLoadAndHandler(route, c)
    }
    if (!/^[\x21-\x7e]{1,128}$/.test(rawKey)) return error(400, 'idempotency-key is invalid', 'idempotency-key')
    const storeKey = `${c.user?.id ?? c.ip}|${route.key}|${rawKey}`
    const fingerprint = JSON.stringify([c.params, c.query, c.body], (_, v) =>
      typeof v === 'bigint' ? v.toString() + 'n' : v instanceof Uint8Array ? `u8:${v.byteLength}` : v)
    const existing = await idempotencyStore.get(storeKey)
    if (existing !== null) {
      if (existing.fingerprint !== fingerprint) return error(409, 'idempotency-key reused with different payload')
      return new Out(existing.status, existing.body, undefined, undefined, true)
    }
    const out = await runLoadAndHandler(route, c)
    if (out.status >= 200 && out.status < 300) {
      await idempotencyStore.set(storeKey, { fingerprint, status: out.status, body: out.body, expiresAt: Date.now() + cfg.ttlMs })
    }
    return out
  }
  function withRecord(route: Compiled, c: Context, record: unknown): Step {
    if (record === null || record === undefined) return NOT_FOUND
    if (route.owner === undefined) return accept(route, c, record, true)
    const allowed = route.owner(c, record)
    return isThenable(allowed) ? Promise.resolve(allowed).then((a) => accept(route, c, record, a)) : accept(route, c, record, allowed)
  }
  function accept(route: Compiled, c: Context, record: unknown, allowed: unknown): Step {
    if (allowed !== true) return NOT_FOUND // not the owner -> 404 like a missing record, so callers cannot learn which ids exist
    c.resource = record
    return runHandler(route, c)
  }
  function runHandler(route: Compiled, c: Context): Step {
    const out = route.handler(c)
    return isThenable(out) ? Promise.resolve(out).then((o) => finish(route, c, o)) : finish(route, c, out)
  }

  function afterAuth(route: Compiled, req: Incoming, values: readonly string[], user: User | null, decoded: boolean): Step {
    if (route.limiter !== undefined) {
      const allowed = route.limiter.hit(`${resolveIp(req)}|${user?.id ?? ''}`)
      if (isThenable(allowed)) {
        return Promise.resolve(allowed).then((ok) => (ok ? afterLimit(route, req, values, user, decoded) : error(429, 'too many requests')))
      }
      if (!allowed) return error(429, 'too many requests')
    }
    return afterLimit(route, req, values, user, decoded)
  }
  function afterLimit(route: Compiled, req: Incoming, values: readonly string[], user: User | null, decoded: boolean): Step {
    const raw: Record<string, string> = {}
    const names = route.names
    for (let i = 0; i < names.length; i++) {
      const name = names[i] as string
      let v = values[i] ?? ''
      if (!decoded) {
        try { v = decodeURIComponent(v) } catch { throw new ValidationError(`params.${name}`, 'is invalid') }
      }
      if (!safeSegment(v) || v.length > 200) throw new ValidationError(`params.${name}`, 'is invalid')
      raw[name] = v
    }
    const c = new Context(route.params ? route.params(raw) : raw, user, req, resolveIp)
    if (route.query) c.query = route.query(parseQuery(req.query))
    if (route.body === undefined) {
      if (!route.rawBody) return afterInput(route, c)
      return req.readBody(bodyLimit).then((bytes) => {
        c.rawBody = bytes
        return afterInput(route, c)
      })
    }
    const validate = route.body
    if (route.isMultipart) {
      const boundary = boundaryOf(req.header('content-type'))
      if (boundary === null) return error(415, 'expected multipart/form-data')
      return req.readBody(bodyLimit).then((bytes) => {
        if (route.rawBody) c.rawBody = bytes
        c.body = validate(parseMultipart(bytes, boundary, multipartLimits))
        return afterInput(route, c)
      })
    }
    if (!isJson(req.header('content-type'))) return error(415, 'expected application/json')
    return req.readBody(bodyLimit).then((bytes) => {
      if (route.rawBody) c.rawBody = bytes
      c.body = validate(parseJson(decodeUtf8(bytes)))
      return afterInput(route, c)
    })
  }

  const afterUser = (route: Compiled, req: Incoming, values: readonly string[], u: User | null | Out, decoded: boolean): Step =>
    (u instanceof Out ? u : afterAuth(route, req, values, u, decoded))
  function run(route: Compiled, req: Incoming, values: readonly string[], decoded = false): Step {
    try {
      const user = authenticate(route, req)
      const out = isThenable(user) ? Promise.resolve(user).then((u) => afterUser(route, req, values, u, decoded)) : afterUser(route, req, values, user, decoded)
      return isThenable(out) ? out.then(undefined, (e: unknown) => fail(route, e)) : out
    } catch (e) {
      return fail(route, e)
    }
  }

  // Steps 1-2 (strict path, routing), then the route's pipeline. `url` is the request-target as the
  // adapter received it: origin-form ("/a?b") from node:http, absolute-form from fetch runtimes.
  const dispatch: Handle = (method, url, header, incoming) => {
    const path = pathFromUrl(url)
    if (path === null) return BAD_PATH
    let routePath = path
    if (prefix !== '') {
      if (path !== prefix && !path.startsWith(prefix + '/')) return NOT_FOUND
      routePath = path.length === prefix.length ? '/' : path.slice(prefix.length)
    }
    const found = router.find(method, routePath)
    if (found === null) return NOT_FOUND
    if ('allow' in found) {
      if (cors !== undefined && method === 'OPTIONS' && header('access-control-request-method') !== null) {
        const headers = cors.preflight(header('origin'), found.allow)
        return headers === null ? CORS_BLOCKED : new Out(204, null, undefined, headers)
      }
      return new Out(405, METHOD_NOT_ALLOWED, found.allow)
    }
    const q = url.indexOf('?')
    const query = q === -1 ? '' : url.slice(q + 1)
    return run(found.route, incoming(query === '' ? path : `${path}?${query}`, query), found.values)
  }

  const withCors = (origin: string | null) => (out: Out) =>
    out.headers !== undefined || cors === undefined ? out : new Out(out.status, out.body, out.allow, cors.response(origin, out.body === null))
  const handle: Handle = cors === undefined ? dispatch : (method, url, header, incoming) => {
    const out = dispatch(method, url, header, incoming)
    const decorate = withCors(header('origin'))
    return isThenable(out) ? out.then(decorate) : decorate(out)
  }

  // A Response when every step was synchronous, so a server that accepts one skips a Promise.
  const respond: Respond = (request, ip) => {
    const header = (name: string) => request.headers.get(name)
    const out = handle(request.method, request.url, header, (target, query) => new FetchIncoming(request, target, query, header, ip))
    return isThenable(out) ? out.then(toResponse) : toResponse(out)
  }

  // Native Bun.serve routes (SPEC section 3, HANDOFF section 3.6): skips router.find() and skips
  // reading request.url on static routes with no query/auth, while keeping strict checks intact.
  const bunRoutes: Record<string, Respond> = {}
  const EMPTY: readonly string[] = Object.freeze([])
  for (const [fullPath, methods] of byPath) {
    const allow = [...methods.keys()].join(', ')
    const g = methods.get('GET'), po = methods.get('POST'), pu = methods.get('PUT'), pa = methods.get('PATCH'), d = methods.get('DELETE')
    bunRoutes[fullPath] = (request, ip) => {
      const method = request.method
      const route = method === 'GET' ? g : method === 'POST' ? po : method === 'PUT' ? pu : method === 'PATCH' ? pa : method === 'DELETE' ? d : undefined
      const header = (name: string) => request.headers.get(name)
      let out: Step
      if (route === undefined) {
        if (cors !== undefined && method === 'OPTIONS' && header('access-control-request-method') !== null) {
          const headers = cors.preflight(header('origin'), allow)
          out = headers === null ? CORS_BLOCKED : new Out(204, null, undefined, headers)
        } else {
          out = new Out(405, METHOD_NOT_ALLOWED, allow)
        }
      } else if (route.names.length === 0) {
        let query = ''
        let target = fullPath
        if (route.query !== undefined || route.auth !== 'public') {
          const url = request.url
          const q = url.indexOf('?')
          if (q !== -1) { query = url.slice(q + 1); target = `${fullPath}?${query}` }
        }
        out = run(route, new FetchIncoming(request, target, query, header, ip), EMPTY, true)
      } else {
        const url = request.url
        const path = pathFromUrl(url)
        if (path === null) {
          out = BAD_PATH
        } else {
          const reqParams = (request as Request & { readonly params?: Readonly<Record<string, string>> }).params
          if (reqParams === undefined) {
            return respond(request, ip)
          }
          const q = url.indexOf('?')
          const query = q === -1 ? '' : url.slice(q + 1)
          const values = route.names.length === 1
            ? [reqParams[route.names[0] as string] ?? '']
            : route.names.map((n) => reqParams[n] ?? '')
          out = run(route, new FetchIncoming(request, query === '' ? path : `${path}?${query}`, query, header, ip), values, true)
        }
      }
      if (cors !== undefined) {
        const decorate = withCors(header('origin'))
        out = isThenable(out) ? out.then(decorate) : decorate(out)
      }
      return isThenable(out) ? out.then(toResponse) : toResponse(out)
    }
  }

  const app: App = {
    limits: Object.freeze({ body: bodyLimit }),
    fetch(request, info = {}) {
      const ip = info.ip ?? ''
      return Promise.resolve(respond(request, () => ip))
    },
  }
  handlers.set(app, { handle, respond, bun: { routes: bunRoutes, fallback: respond } })
  return app
}

export type Handle = (method: string, url: string, header: (name: string) => string | null, incoming: (target: string, query: string) => Incoming) => Out | Promise<Out>
/** Answer a fetch Request; `ip` is called only if the route needs the client address. */
export type Respond = (request: Request, ip: () => string) => Response | Promise<Response>
export interface BunDispatch {
  readonly routes: Readonly<Record<string, Respond>>
  readonly fallback: Respond
}
const handlers = new WeakMap<App, { readonly handle: Handle; readonly respond: Respond; readonly bun: BunDispatch }>()
const BAD_PATH = error(400, 'invalid path')
const CORS_BLOCKED = error(403, 'origin not allowed')
const METHOD_NOT_ALLOWED = JSON.stringify({ error: 'method not allowed' })

/** For adapters in this package: the app's request handler without the fetch Request/Response wrapping. */
export function handlerOf(app: App): Handle {
  return internals(app).handle
}

/** For fetch-style adapters in this package (Bun): app.fetch without the Promise when not needed. */
export function responderOf(app: App): Respond {
  return internals(app).respond
}

/** For pangol/bun: native Bun.serve routes table + fetch fallback. */
export function bunDispatchOf(app: App): BunDispatch {
  return internals(app).bun
}

function internals(app: App) {
  const found = handlers.get(app)
  if (found === undefined) throw new TypeError('expected an app from createApp()')
  return found
}

// A fetch Request as the pipeline sees it. Getters on a class prototype, not in a literal (see Context).
class FetchIncoming implements Incoming {
  readonly method: string
  readonly #request: Request
  readonly #ipOf: () => string
  #ip: string | undefined
  constructor(request: Request, readonly target: string, readonly query: string, readonly header: (name: string) => string | null, ip: () => string) {
    this.#request = request
    this.#ipOf = ip
    this.method = request.method
  }

  get headers(): Headers { return this.#request.headers }
  get host(): string { return this.#request.headers.get('host') ?? new URL(this.#request.url).host }
  get ip(): string { return this.#ip ??= this.#ipOf() }
  readBody(limit: number): Promise<Uint8Array> { return readBody(this.#request, limit) }
}

async function readBody(request: Request, limit: number): Promise<Uint8Array> {
  const length = request.headers.get('content-length')
  if (length !== null) {
    if (!/^[0-9]{1,15}$/.test(length)) throw new Reject(400, 'bad_content_length')
    if (Number(length) > limit) throw new Reject(413, 'body_too_large')
    // A declared length within the limit: the server framed the body by it, so read it in one call.
    // Never touching request.body matters on Bun, where creating the stream and reading it chunk by
    // chunk was 5x slower. The size is checked again for in-process callers whose header may be wrong.
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength > limit) throw new Reject(413, 'body_too_large')
    return bytes
  }
  // No length (chunked or a stream): read chunk by chunk and stop as soon as the limit is passed.
  if (request.body === null) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) { await reader.cancel(); throw new Reject(413, 'body_too_large') } // stop reading at once
    chunks.push(value)
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength }
  return out
}
