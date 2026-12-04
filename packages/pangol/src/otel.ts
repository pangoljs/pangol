// OpenTelemetry tracing adapter (`pangol/otel`, SPEC section 17, v0.3).
// Zero runtime dependencies: structural interfaces work with `@opentelemetry/api` Tracer
// directly, and `createMemoryTracer()` provides built-in W3C traceparent spans with zero setup.
import type { App, RequestInfo } from './runtime/app.js'

export interface OtelSpan {
  setAttribute(key: string, value: string | number | boolean): unknown
  setStatus?(status: { readonly code: number; readonly message?: string }): unknown
  recordException?(error: unknown): unknown
  end(): void
}

export interface OtelTracer {
  startSpan(name: string, options?: { readonly attributes?: Readonly<Record<string, string | number | boolean>> }): OtelSpan
}

export interface RecordedSpan {
  readonly name: string
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly attributes: Record<string, string | number | boolean>
  readonly status?: { readonly code: number; readonly message?: string }
  readonly ended: boolean
}

export interface OtelOptions {
  readonly tracer?: OtelTracer
  readonly serviceName?: string
  /** Add `traceparent` header to outgoing responses. Default true. */
  readonly exposeTraceParent?: boolean
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  let out = ''
  for (const b of buf) out += b.toString(16).padStart(2, '0')
  return out
}

export function parseTraceParent(header: string | null): { readonly traceId: string; readonly parentSpanId: string; readonly flags: string } | null {
  if (header === null) return null
  const m = TRACEPARENT.exec(header.trim())
  if (m === null) return null
  const traceId = m[1] as string, parentSpanId = m[2] as string, flags = m[3] as string
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null
  return { traceId, parentSpanId, flags }
}

export function createMemoryTracer(): OtelTracer & { readonly spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = []
  return {
    spans,
    startSpan(name, options) {
      const attrs: Record<string, string | number | boolean> = { ...(options?.attributes ?? {}) }
      const entry: {
        name: string
        traceId: string
        spanId: string
        parentSpanId?: string
        attributes: Record<string, string | number | boolean>
        status?: { readonly code: number; readonly message?: string }
        ended: boolean
      } = {
        name,
        traceId: typeof attrs['trace.id'] === 'string' ? attrs['trace.id'] : randomHex(16),
        spanId: typeof attrs['span.id'] === 'string' ? attrs['span.id'] : randomHex(8),
        ...(typeof attrs['parent.span.id'] === 'string' && { parentSpanId: attrs['parent.span.id'] }),
        attributes: attrs,
        ended: false,
      }
      spans.push(entry)
      return {
        setAttribute(k, v) { entry.attributes[k] = v },
        setStatus(s) { entry.status = s },
        recordException(err) { entry.attributes['exception.message'] = err instanceof Error ? err.message : String(err) },
        end() { entry.ended = true },
      }
    },
  }
}

export function withOtel(app: App, options: OtelOptions = {}): App {
  const tracer = options.tracer ?? createMemoryTracer()
  const serviceName = options.serviceName ?? 'pangol-api'
  const expose = options.exposeTraceParent ?? true

  return {
    limits: app.limits,
    async fetch(request: Request, info?: RequestInfo): Promise<Response> {
      const url = new URL(request.url)
      const incoming = parseTraceParent(request.headers.get('traceparent'))
      const traceId = incoming?.traceId ?? randomHex(16)
      const spanId = randomHex(8)
      const span = tracer.startSpan(`${request.method} ${url.pathname}`, {
        attributes: {
          'service.name': serviceName,
          'http.request.method': request.method,
          'url.path': url.pathname,
          'trace.id': traceId,
          'span.id': spanId,
          ...(incoming !== null && { 'parent.span.id': incoming.parentSpanId }),
        },
      })
      try {
        const res = await app.fetch(request, info)
        span.setAttribute('http.response.status_code', res.status)
        if (res.status >= 500) span.setStatus?.({ code: 2, message: `HTTP ${res.status}` })
        else span.setStatus?.({ code: 1 })
        if (!expose) return res
        const headers = new Headers(res.headers)
        headers.set('traceparent', `00-${traceId}-${spanId}-${incoming?.flags ?? '01'}`)
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
      } catch (err) {
        span.recordException?.(err)
        span.setStatus?.({ code: 2, message: err instanceof Error ? err.message : String(err) })
        throw err
      } finally {
        span.end()
      }
    },
  }
}
