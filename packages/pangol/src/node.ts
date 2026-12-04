/// <reference types="node" />
// Node adapter: `import { createServer, serve } from 'pangol/node'`. Straight on node:http: no fetch
// Request is built (SPEC section 3), and the raw request-target is checked, so every path form of
// SPEC section 8 is rejected, including dot-segments a fetch runtime would have normalized away.
import { createServer as createHttpServer, type Server } from 'node:http'
import { Out, handlerOf, type App } from './runtime/app.js'
import { NodeIncoming, sendOut } from './runtime/node-http.js'

export interface ServeOptions {
  /** 0 picks a free port. Default 3000. */
  readonly port?: number
  readonly hostname?: string
}

const INTERNAL = new Out(500, '{"error":"internal error"}')

export function createServer(app: App): Server {
  const handle = handlerOf(app)
  const server = createHttpServer((req, res) => {
    // node:http keeps only the first of some repeated headers (Authorization, Content-Type…);
    // join them like the fetch API does, so a repeated header is malformed rather than first-wins.
    const header = (name: string): string | null => req.headersDistinct[name]?.join(name === 'cookie' ? '; ' : ', ') ?? null
    const incoming = (target: string, query: string) => new NodeIncoming(req, target, query, header)
    let out: Out | Promise<Out>
    try { out = handle(req.method ?? '', req.url ?? '', header, incoming) } catch { out = INTERNAL }
    if (out instanceof Out) sendOut(req, res, out) // synchronous routes answer without a Promise
    else out.then((o) => sendOut(req, res, o), () => sendOut(req, res, INTERNAL))
  })
  server.requestTimeout = 10_000
  server.headersTimeout = 5_000
  return server
}

export function serve(app: App, options: ServeOptions = {}): Server {
  const server = createServer(app)
  server.listen(options.port ?? 3000, options.hostname)
  return server
}
