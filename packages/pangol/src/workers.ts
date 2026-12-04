// Cloudflare Workers adapter (`pangol/workers`, SPEC sections 9 & 17, v0.3).
// Zero runtime dependencies; passes CF-Connecting-IP cleanly when executed in Workers.
import type { App } from './runtime/app.js'

export interface WorkersExecutionContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException?(): void
}

export interface WorkersHandler<Env = unknown> {
  fetch(request: Request, env?: Env, ctx?: WorkersExecutionContext): Promise<Response>
}

export function createWorkersHandler<Env = unknown>(app: App): WorkersHandler<Env> {
  return {
    fetch(request: Request, _env?: Env, _ctx?: WorkersExecutionContext): Promise<Response> {
      const ip = request.headers.get('cf-connecting-ip') ?? ''
      return app.fetch(request, { ip })
    },
  }
}
