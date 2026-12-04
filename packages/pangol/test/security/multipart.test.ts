/// <reference types="node" />
import type { AddressInfo } from 'node:net'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { apiTypesModule } from '../../src/cli/build.js'
import { buildManifest, fieldPaths } from '../../src/cli/manifest.js'
import { openApi } from '../../src/cli/openapi.js'
import { createClient } from '../../src/client.js'
import { createApp, route, t } from '../../src/index.js'
import { findProblems } from '../../src/runtime/app.js'
import { validateOpenApi31 } from '../helpers/openapi31.js'

const enc = new TextEncoder()

function multipartPayload(boundary: string, parts: readonly { name: string; filename?: string; type?: string; content: string | Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = []
  for (const p of parts) {
    const cd = p.filename === undefined
      ? `Content-Disposition: form-data; name="${p.name}"`
      : `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"`
    const ct = p.type === undefined ? '' : `\r\nContent-Type: ${p.type}`
    chunks.push(enc.encode(`--${boundary}\r\n${cd}${ct}\r\n\r\n`))
    chunks.push(typeof p.content === 'string' ? enc.encode(p.content) : p.content)
    chunks.push(enc.encode('\r\n'))
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`))
  const total = chunks.reduce((n, c) => n + c.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength }
  return out
}

function makeUploadApp() {
  return createApp({
    limits: { body: 4096 },
    routes: {
      'POST /upload': route({
        auth: 'public',
        body: t.multipart({
          title: t.string({ min: 1 }),
          count: t.int({ min: 1 }).default(1),
          avatar: t.file({ maxSize: 16 }),
          tags: t.array(t.string()).optional(),
        }),
        response: t.object({
          title: t.string(),
          count: t.int(),
          filename: t.string(),
          type: t.string(),
          size: t.int(),
          tags: t.array(t.string()).optional(),
        }),
        handler: (c) => ({
          title: c.body.title,
          count: c.body.count,
          filename: c.body.avatar.filename,
          type: c.body.avatar.type,
          size: c.body.avatar.data.byteLength,
          ...(c.body.tags !== undefined && { tags: c.body.tags }),
        }),
      }),
    },
  })
}

describe('t.multipart and t.file startup rules', () => {
  it('rejects t.multipart on GET/DELETE, query/params, and t.file inside t.object or response', () => {
    const bads = [
      { 'GET /a': route({ auth: 'public', body: t.multipart({ f: t.file() }) as never, response: t.string(), handler: () => 'x' }) },
      { 'POST /b': route({ auth: 'public', query: t.multipart({ f: t.string() }), response: t.string(), handler: () => 'x' }) },
      { 'GET /c/:id': route({ auth: 'public', params: t.multipart({ id: t.id() }), response: t.string(), handler: () => 'x' }) },
      { 'POST /d': route({ auth: 'public', body: t.object({ f: t.file() }), response: t.string(), handler: () => 'x' }) },
      { 'POST /e': route({ auth: 'public', response: t.file(), handler: () => ({ filename: 'a', type: 'text/plain', data: new Uint8Array(0) }) }) },
      { 'POST /f': route({ auth: 'public', response: t.multipart({ a: t.string() }), handler: () => ({ a: 'x' }) }) },
      { 'POST /g': route({ auth: 'public', body: t.multipart({ nested: t.object({ a: t.string() }) }), response: t.string(), handler: () => 'x' }) },
    ]
    for (const routes of bads) {
      expect(findProblems({ routes }).length).toBeGreaterThan(0)
    }
  })
})

describe('t.multipart and t.file runtime validation', () => {
  const app = makeUploadApp()

  it('accepts valid multipart upload, coerces text fields, drops undeclared fields, and keeps filename as data', async () => {
    const body = multipartPayload('b1', [
      { name: 'title', content: 'Profile' },
      { name: 'count', content: '3' },
      { name: 'extra', content: 'ignored' },
      { name: 'avatar', filename: '../../evil.png', type: 'image/png', content: new Uint8Array([1, 2, 3, 4]) },
      { name: 'tags', content: 'a' },
      { name: 'tags', content: 'b' },
    ])
    const res = await app.fetch(new Request('http://x/upload', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=b1' },
      body: body as unknown as BodyInit,
    }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      title: 'Profile', count: 3, filename: '../../evil.png', type: 'image/png', size: 4, tags: ['a', 'b'],
    })
  })

  it('returns 415 when Content-Type is not multipart/form-data', async () => {
    const res = await app.fetch(new Request('http://x/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"title":"x"}',
    }))
    expect(res.status).toBe(415)
  })

  it('rejects repeated non-array fields, type mismatches (text vs file), and files exceeding maxSize', async () => {
    const repeated = multipartPayload('b1', [
      { name: 'title', content: 'a' },
      { name: 'title', content: 'b' },
      { name: 'avatar', filename: 'a.png', content: 'hi' },
    ])
    expect((await app.fetch(new Request('http://x/upload', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b1' }, body: repeated as unknown as BodyInit }))).status).toBe(400)

    const textForFile = multipartPayload('b1', [
      { name: 'title', content: 'a' },
      { name: 'avatar', content: 'not-a-file' },
    ])
    expect((await app.fetch(new Request('http://x/upload', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b1' }, body: textForFile as unknown as BodyInit }))).status).toBe(400)

    const fileForText = multipartPayload('b1', [
      { name: 'title', filename: 't.txt', content: 'a' },
      { name: 'avatar', filename: 'a.png', content: 'hi' },
    ])
    expect((await app.fetch(new Request('http://x/upload', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b1' }, body: fileForText as unknown as BodyInit }))).status).toBe(400)

    const tooBig = multipartPayload('b1', [
      { name: 'title', content: 'a' },
      { name: 'avatar', filename: 'big.bin', content: new Uint8Array(17) },
    ])
    expect((await app.fetch(new Request('http://x/upload', { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b1' }, body: tooBig as unknown as BodyInit }))).status).toBe(413)
  })

  it('works over real HTTP adapter and pangol/client', async () => {
    let url = ''
    let stop: () => Promise<void> = async () => {}
    if ('Bun' in globalThis) {
      const { serve } = await import('../../src/bun.js')
      const server = serve(app, { port: 0, hostname: '127.0.0.1' })
      url = server.url.origin
      stop = async () => { await server.stop(true) }
    } else {
      const { createServer } = await import('../../src/node.js')
      const server = createServer(app)
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      stop = () => new Promise<void>((r) => server.close(() => r()))
    }
    try {
      const client = createClient<{
        'POST /upload': {
          readonly params: never
          readonly query: never
          readonly body: { readonly title: string; readonly avatar: { readonly data: Uint8Array; readonly filename?: string; readonly type?: string } }
          readonly response: { readonly title: string; readonly count: number; readonly filename: string; readonly type: string; readonly size: number }
        }
      }>({ baseUrl: url })
      const out = await client.post('/upload', {
        body: { title: 'Ada', avatar: { data: new Uint8Array([9, 8, 7]), filename: 'pic.png', type: 'image/png' } },
      })
      expect(out).toEqual({ title: 'Ada', count: 1, filename: 'pic.png', type: 'image/png', size: 3 })
    } finally {
      await stop()
    }
  })

  it('records file in manifest, OpenAPI 3.1 multipart/form-data, and api.d.ts', () => {
    const def = route({
      auth: 'public',
      body: t.multipart({ title: t.string(), avatar: t.file({ maxSize: 2_000_000 }) }),
      response: t.empty(),
      handler: (c) => c.noContent(),
    })
    const result = {
      findings: [],
      routes: [{ key: 'POST /upload' as const, file: 'src/routes/upload.post.ts', definition: def as unknown as Record<string, unknown> }],
    }
    expect(fieldPaths(def.body)).toEqual({ title: 'string', avatar: 'file' })
    void buildManifest

    const doc = openApi(result, ts, { title: 'up', version: '1.0.0' }) as any
    expect(() => validateOpenApi31(doc)).not.toThrow()
    expect(doc.paths['/upload'].post.requestBody.content['multipart/form-data'].schema.properties.avatar).toEqual({
      type: 'string', format: 'binary', 'x-pangol-max-size': 2_000_000,
    })

    const apiDts = apiTypesModule(result)
    expect(apiDts).toContain('readonly avatar: Blob |')
    expect(apiDts).toContain('| FormData')
  })
})
