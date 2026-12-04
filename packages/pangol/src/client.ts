// Typed API client (`pangol/client`, SPEC section 11).
// Zero server or Node imports: runs in browsers, Node, Bun and edge runtimes.

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface Endpoint {
  readonly params?: unknown
  readonly query?: unknown
  readonly body?: unknown
  readonly response: unknown
}

export type ApiShape = Record<string, Endpoint>

type IsNever<T> = [T] extends [never] ? true : false
type HasRequiredKey<T> = [T] extends [never] ? false : {} extends T ? false : true

type ParamsOption<T> = IsNever<T> extends true ? {} : { readonly params: T }
type BodyOption<T> = IsNever<T> extends true ? {} : { readonly body: T }
type QueryOption<T> = IsNever<T> extends true ? {}
  : HasRequiredKey<T> extends true ? { readonly query: T } : { readonly query?: T }

type CallInput<E extends Endpoint> =
  & ParamsOption<E['params']>
  & QueryOption<E['query']>
  & BodyOption<E['body']>
  & { readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal }

type NeedsOptions<E extends Endpoint> =
  | (IsNever<E['params']> extends true ? false : true)
  | (IsNever<E['body']> extends true ? false : true)
  | HasRequiredKey<E['query']>

type CallArgs<E extends Endpoint> = true extends NeedsOptions<E>
  ? [options: CallInput<E>]
  : [options?: CallInput<E>]

type MethodPaths<Api, M extends Method> =
  Extract<keyof Api, `${M} ${string}`> extends `${M} ${infer P}` ? P : never

type Entry<Api, M extends Method, P extends string> =
  `${M} ${P}` extends keyof Api ? (Api[`${M} ${P}`] extends Endpoint ? Api[`${M} ${P}`] : never) : never

export interface ClientResponse {
  readonly ok: boolean
  readonly status: number
  readonly headers: { get(name: string): string | null }
  json(): Promise<unknown>
  text(): Promise<string>
}

export interface ClientRequestInit {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: string | FormData
  readonly signal?: AbortSignal
}

export type FetchLike = (input: string, init?: ClientRequestInit) => Promise<ClientResponse>

export interface ClientOptions {
  /** Base URL (for example '/api/v2' or 'https://api.example.com'). */
  readonly baseUrl: string
  /** Static headers or a sync/async function returning headers for every request. */
  readonly headers?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>)
  /** Custom fetch implementation (useful for tests, SSR or app.fetch). Default: globalThis.fetch. */
  readonly fetch?: FetchLike
}

export class ApiError extends Error {
  readonly status: number
  readonly body: unknown
  constructor(status: number, body: unknown, message?: string) {
    const detail = typeof body === 'object' && body !== null && 'error' in body && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error : undefined
    super(message ?? (detail === undefined ? `API ${status}` : `API ${status}: ${detail}`))
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

export interface Client<Api> {
  get<P extends MethodPaths<Api, 'GET'>>(path: P, ...args: CallArgs<Entry<Api, 'GET', P>>): Promise<Entry<Api, 'GET', P>['response']>
  post<P extends MethodPaths<Api, 'POST'>>(path: P, ...args: CallArgs<Entry<Api, 'POST', P>>): Promise<Entry<Api, 'POST', P>['response']>
  put<P extends MethodPaths<Api, 'PUT'>>(path: P, ...args: CallArgs<Entry<Api, 'PUT', P>>): Promise<Entry<Api, 'PUT', P>['response']>
  patch<P extends MethodPaths<Api, 'PATCH'>>(path: P, ...args: CallArgs<Entry<Api, 'PATCH', P>>): Promise<Entry<Api, 'PATCH', P>['response']>
  delete<P extends MethodPaths<Api, 'DELETE'>>(path: P, ...args: CallArgs<Entry<Api, 'DELETE', P>>): Promise<Entry<Api, 'DELETE', P>['response']>
}

function interpolate(path: string, params: Readonly<Record<string, unknown>> | undefined): string {
  return path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, name: string) => {
    const value = params?.[name]
    if (value === undefined || value === null) throw new TypeError(`pangol/client: missing path param "${name}" for ${path}`)
    return encodeURIComponent(String(value))
  })
}

function buildQuery(query: Readonly<Record<string, unknown>> | undefined): string {
  if (query === undefined) return ''
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue
    sp.append(k, String(v))
  }
  const qs = sp.toString()
  return qs === '' ? '' : `?${qs}`
}

function isFileLike(v: unknown): boolean {
  if (typeof Blob !== 'undefined' && v instanceof Blob) return true
  return typeof v === 'object' && v !== null && 'data' in v && (v as { data?: unknown }).data instanceof Uint8Array
}

function appendFormValue(form: FormData, key: string, value: unknown): void {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    const maybeName = (value as Blob & { readonly name?: unknown }).name
    const name = typeof maybeName === 'string' ? maybeName : 'upload'
    form.append(key, value, name)
  } else if (typeof value === 'object' && value !== null && 'data' in value && (value as { data?: unknown }).data instanceof Uint8Array) {
    const part = value as { data: Uint8Array; filename?: string; type?: string }
    const bytes = new Uint8Array(part.data.byteLength)
    bytes.set(part.data)
    form.append(key, new Blob([bytes], { type: part.type ?? 'application/octet-stream' }), part.filename ?? 'upload')
  } else if (value !== undefined && value !== null) {
    form.append(key, String(value))
  }
}

function serializeBody(body: unknown): { payload: string | FormData; json: boolean } {
  if (typeof FormData !== 'undefined' && body instanceof FormData) return { payload: body, json: false }
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const entries = Object.entries(body)
    const hasFile = entries.some(([, v]) => isFileLike(v) || (Array.isArray(v) && v.some(isFileLike)))
    if (hasFile) {
      const form = new FormData()
      for (const [k, v] of entries) {
        if (v === undefined) continue
        if (Array.isArray(v)) for (const item of v) appendFormValue(form, k, item)
        else appendFormValue(form, k, v)
      }
      return { payload: form, json: false }
    }
  }
  return { payload: JSON.stringify(body), json: true }
}

async function readResponse(res: ClientResponse): Promise<unknown> {
  if (res.status === 204) return undefined
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('application/json')) {
    const text = await res.text()
    return text === '' ? undefined : JSON.parse(text)
  }
  const text = await res.text()
  return text === '' ? undefined : text
}

export function createClient<Api = ApiShape>(options: ClientOptions): Client<Api> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '')
  const fetcher: FetchLike = options.fetch ?? (globalThis.fetch as unknown as FetchLike)
  if (typeof fetcher !== 'function') throw new TypeError('pangol/client: no fetch implementation available')

  async function request(method: Method, path: string, call: {
    params?: Readonly<Record<string, unknown>>
    query?: Readonly<Record<string, unknown>>
    body?: unknown
    headers?: Readonly<Record<string, string>>
    signal?: AbortSignal
  } = {}): Promise<unknown> {
    const baseHeaders = typeof options.headers === 'function' ? await options.headers() : options.headers
    const headers: Record<string, string> = {}
    if (baseHeaders !== undefined) for (const [k, v] of Object.entries(baseHeaders)) headers[k.toLowerCase()] = v
    if (call.headers !== undefined) for (const [k, v] of Object.entries(call.headers)) headers[k.toLowerCase()] = v

    let payload: string | FormData | undefined
    if (call.body !== undefined) {
      const serialized = serializeBody(call.body)
      payload = serialized.payload
      if (serialized.json && !('content-type' in headers)) headers['content-type'] = 'application/json'
      else if (!serialized.json) delete headers['content-type']
    }

    const url = `${baseUrl}${interpolate(path, call.params)}${buildQuery(call.query)}`
    const init: ClientRequestInit = {
      method,
      headers,
      ...(payload !== undefined && { body: payload }),
      ...(call.signal !== undefined && { signal: call.signal }),
    }
    const res = await fetcher(url, init)
    const data = await readResponse(res)
    if (!res.ok) throw new ApiError(res.status, data)
    return data
  }

  return {
    get: (path, ...args) => request('GET', path, args[0] as never) as never,
    post: (path, ...args) => request('POST', path, args[0] as never) as never,
    put: (path, ...args) => request('PUT', path, args[0] as never) as never,
    patch: (path, ...args) => request('PATCH', path, args[0] as never) as never,
    delete: (path, ...args) => request('DELETE', path, args[0] as never) as never,
  }
}
