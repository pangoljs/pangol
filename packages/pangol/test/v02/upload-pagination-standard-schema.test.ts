/// <reference types="node" />
import { describe, expect, it } from 'vitest'
import { createApp, detectMime, peekStream, route, t } from '../../src/index.js'
import { findProblems as checkProblems } from '../../src/runtime/app.js'

const enc = new TextEncoder()
function mp(boundary: string, name: string, filename: string, contentType: string, data: Uint8Array): Uint8Array {
  const head = enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`)
  const tail = enc.encode(`\r\n--${boundary}--\r\n`)
  const out = new Uint8Array(head.byteLength + data.byteLength + tail.byteLength)
  out.set(head, 0); out.set(data, head.byteLength); out.set(tail, head.byteLength + data.byteLength)
  return out
}

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const PDF_HEADER = enc.encode('%PDF-1.7\n...')

describe('v0.2 magic-byte file verification & peekStream', () => {
  it('detects binary magic bytes and enforces t.file({ types }) against spoofed Content-Type', async () => {
    expect(detectMime(PNG_HEADER)).toBe('image/png')
    expect(detectMime(PDF_HEADER)).toBe('application/pdf')
    expect(detectMime(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()

    const app = createApp({
      routes: {
        'POST /img': route({
          auth: 'public',
          body: t.multipart({ avatar: t.file({ maxSize: 1024, types: ['image/png', 'image/jpeg'] }) }),
          response: t.object({ ok: t.bool(), size: t.int() }),
          handler: (c) => ({ ok: true, size: c.body.avatar.data.byteLength }),
        }),
        'POST /svg': route({
          auth: 'public',
          body: t.multipart({ icon: t.file({ types: ['image/svg+xml'] }) }),
          response: t.object({ ok: t.bool() }),
          handler: () => ({ ok: true }),
        }),
      },
    })

    // Valid PNG magic bytes -> 200
    const good = await app.fetch(new Request('http://x/img', {
      method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b' },
      body: mp('b', 'avatar', 'a.png', 'image/png', PNG_HEADER) as unknown as BodyInit,
    }))
    expect(good.status).toBe(200)

    // Spoofed Content-Type: image/png with PDF or SVG bytes -> 415!
    const spoofPdf = await app.fetch(new Request('http://x/img', {
      method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b' },
      body: mp('b', 'avatar', 'evil.png', 'image/png', PDF_HEADER) as unknown as BodyInit,
    }))
    expect(spoofPdf.status).toBe(415)

    const spoofSvg = await app.fetch(new Request('http://x/img', {
      method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b' },
      body: mp('b', 'avatar', 'evil.png', 'image/png', enc.encode('<svg onload=alert(1)></svg>')) as unknown as BodyInit,
    }))
    expect(spoofSvg.status).toBe(415)

    // Explicit opt-in for SVG works only on /svg
    const svgOk = await app.fetch(new Request('http://x/svg', {
      method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=b' },
      body: mp('b', 'icon', 'icon.svg', 'image/svg+xml', enc.encode('<svg></svg>')) as unknown as BodyInit,
    }))
    expect(svgOk.status).toBe(200)
  })

  it('peekStream reads leading N bytes without tee() and replays the complete stream', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(PNG_HEADER.subarray(0, 4))
        c.enqueue(PNG_HEADER.subarray(4))
        c.close()
      },
    })
    const { head, stream } = await peekStream(source, 8)
    expect(detectMime(head)).toBe('image/png')
    const out = new Uint8Array(await new Response(stream).arrayBuffer())
    expect(out).toEqual(PNG_HEADER)
  })
})

describe('v0.2 t.pagination()', () => {
  it('provides bounded page/limit defaults and rejects out-of-range values', async () => {
    const app = createApp({
      routes: {
        'GET /items': route({
          auth: 'public',
          query: t.pagination({ defaultLimit: 10, maxLimit: 50 }),
          response: t.object({ page: t.int(), limit: t.int() }),
          handler: (c) => c.query,
        }),
      },
    })
    expect(await (await app.fetch(new Request('http://x/items'))).json()).toEqual({ page: 1, limit: 10 })
    expect(await (await app.fetch(new Request('http://x/items?page=3&limit=25'))).json()).toEqual({ page: 3, limit: 25 })
    expect((await app.fetch(new Request('http://x/items?page=0'))).status).toBe(400)
    expect((await app.fetch(new Request('http://x/items?limit=51'))).status).toBe(400)
  })
})

describe('v0.2 Standard Schema compile-time conversion and C11', () => {
  const makeStd = <O>(schema: Record<string, unknown>, outSchema?: Record<string, unknown>) => ({
    '~standard': {
      version: 1 as const,
      vendor: 'mock-zod',
      validate: () => { throw new Error('runtime validate() must never be called') },
      jsonSchema: {
        input: () => schema,
        output: () => outSchema ?? schema,
      },
      types: undefined as unknown as { input: O; output: O },
    },
  })

  it('compiles Standard Schema into pangol validators/serializers without calling runtime validate()', async () => {
    const bodyStd = makeStd<{ name: string; count: number }>({
      type: 'object',
      properties: { name: { type: 'string', minLength: 2 }, count: { type: 'integer', minimum: 1 } },
      required: ['name', 'count'],
    })
    const resStd = makeStd<{ ok: boolean }>({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    })
    const app = createApp({
      routes: {
        'POST /std': route({
          auth: 'public',
          body: bodyStd,
          response: resStd,
          handler: (c) => ({ ok: c.body.name.length > 0 && c.body.count > 0, secret: 'leaked' } as { ok: boolean }),
        }),
      },
    })
    const ok = await app.fetch(new Request('http://x/std', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: '{"name":"Ada","count":2,"extra":"dropped"}',
    }))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true }) // extra output key stripped by compiled serializer!
    expect((await app.fetch(new Request('http://x/std', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: '{"name":"A","count":2}',
    }))).status).toBe(400)
  })

  it('rejects response Standard Schema with additionalProperties !== false (rule C11) and libraries without jsonSchema', () => {
    const loose = makeStd<{ id: string }>({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] })
    const problems = checkProblems({
      routes: {
        'GET /loose': route({ auth: 'public', response: loose, handler: () => ({ id: '1' }) }),
      },
    })
    expect(problems[0]?.rule).toBe('C11')

    const noJsonSchema = {
      '~standard': { version: 1 as const, vendor: 'legacy', validate: (v: unknown) => ({ value: v }) },
    }
    expect(checkProblems({
      routes: {
        'GET /bad': route({ auth: 'public', response: noJsonSchema, handler: () => ({}) }),
      },
    }).length).toBeGreaterThan(0)
  })
})
