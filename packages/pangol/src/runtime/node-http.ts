/// <reference types="node" />
// Shared node:http helpers for pangol/node and pangol/express.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { Reject } from '../core/strict.js'
import { headersOf, Out, type Incoming } from './app.js'

export function nodeHeader(req: IncomingMessage, name: string): string | null {
  const sep = name === 'cookie' ? '; ' : ', '
  // node:http keeps only the first of some repeated headers (Authorization, Content-Type…);
  // join them like the fetch API does, so a repeated header is malformed rather than first-wins.
  const distinct = req.headersDistinct as Record<string, readonly string[] | undefined> | undefined
  if (distinct !== undefined) return distinct[name]?.join(sep) ?? null
  // Bun's node:http IncomingMessage omits `headersDistinct`; scan `rawHeaders` instead.
  const raw = req.rawHeaders
  if (Array.isArray(raw)) {
    let out: string | undefined
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if ((raw[i] as string).toLowerCase() === name) {
        const val = raw[i + 1] as string
        out = out === undefined ? val : `${out}${sep}${val}`
      }
    }
    if (out !== undefined) return out
  }
  const v = req.headers[name]
  return Array.isArray(v) ? v.join(sep) : v ?? null
}

export function sendOut(req: IncomingMessage, res: ServerResponse, out: Out): void {
  if (res.headersSent || res.destroyed) return
  const unread = !req.complete && (req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0')
  if (out.stream !== undefined) {
    res.writeHead(out.status, {
      ...headersOf(out),
      ...(unread && { connection: 'close' }),
    })
    Readable.fromWeb(out.stream as unknown as WebReadableStream).pipe(res)
    return
  }
  const body = out.body
  res.writeHead(out.status, {
    ...headersOf(out),
    ...(body !== null && { 'content-length': String(Buffer.byteLength(body)) }),
    ...(unread && { connection: 'close' }),
  })
  res.end(body ?? undefined)
}

// A class, so the lazy `headers` getter lives on the prototype (see Context in runtime/app.ts).
export class NodeIncoming implements Incoming {
  readonly method: string
  readonly host: string
  readonly #req: IncomingMessage
  #headers: Headers | undefined
  constructor(req: IncomingMessage, readonly target: string, readonly query: string, readonly header: (name: string) => string | null) {
    this.#req = req
    this.method = req.method ?? ''
    this.host = req.headers.host ?? ''
  }

  get ip(): string { return this.#req.socket.remoteAddress ?? '' }
  get headers(): Headers { return this.#headers ??= toHeaders(this.#req) }
  readBody(limit: number): Promise<Uint8Array> { return readNodeBody(this.#req, limit) }
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  const raw = req.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try { headers.append(raw[i] as string, raw[i + 1] as string) } catch { /* a value fetch refuses: leave it out */ }
  }
  return headers
}

function readNodeBody(req: IncomingMessage, limit: number): Promise<Uint8Array> {
  const length = req.headers['content-length']
  if (length !== undefined) {
    if (!/^[0-9]{1,15}$/.test(length)) return Promise.reject(new Reject(400, 'bad_content_length'))
    if (Number(length) > limit) return Promise.reject(new Reject(413, 'body_too_large'))
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const done = (settle: () => void) => {
      req.off('data', onData); req.off('end', onEnd); req.off('error', onError); req.off('close', onClose)
      settle()
    }
    const onData = (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) { req.pause(); done(() => reject(new Reject(413, 'body_too_large'))); return }
      chunks.push(chunk)
    }
    const onEnd = () => done(() => resolve(chunks.length === 1 ? chunks[0] as Buffer : Buffer.concat(chunks, size)))
    const onError = (e: unknown) => done(() => reject(e))
    const onClose = () => done(() => reject(new Reject(400, 'incomplete_body')))
    req.on('data', onData).on('end', onEnd).on('error', onError).on('close', onClose)
  })
}
