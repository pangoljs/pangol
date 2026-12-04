/// <reference types="node" />
// Express adapter: `app.use('/api/v2', pangolExpress(pangolApp))` (SPEC section 12).
// Must be mounted BEFORE `express.json()` so pangol can enforce strict body limits and parsing.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handlerOf, Out, type App } from './runtime/app.js'
import { NodeIncoming, sendOut } from './runtime/node-http.js'

export interface ExpressRequest extends IncomingMessage {
  _body?: boolean
}

export type ExpressNext = (err?: unknown) => void
export type ExpressMiddleware = (req: ExpressRequest, res: ServerResponse, next: ExpressNext) => void

const INTERNAL = new Out(500, '{"error":"internal error"}')

export function pangolExpress(app: App): ExpressMiddleware {
  const handle = handlerOf(app)
  return (req, res, next) => {
    const hasDeclaredBody = req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0'
    if (req._body === true || (req.readableEnded && hasDeclaredBody)) {
      const error = new Error(
        'pangolExpress() must be mounted before express.json() or other body-parsing middleware so pangol can enforce strict body parsing and size limits.',
      )
      if (typeof next === 'function') { next(error); return }
      throw error
    }
    const header = (name: string): string | null => req.headersDistinct[name]?.join(name === 'cookie' ? '; ' : ', ') ?? null
    const incoming = (target: string, query: string) => new NodeIncoming(req, target, query, header)
    let out: Out | Promise<Out>
    try { out = handle(req.method ?? '', req.url ?? '/', header, incoming) } catch { out = INTERNAL }
    if (out instanceof Out) sendOut(req, res, out)
    else out.then((o) => sendOut(req, res, o), () => sendOut(req, res, INTERNAL))
  }
}
