/// <reference types="node" />
import { createHmac } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createClient } from '../../src/client.js'
import { createApp, route, t, verifyWebhookHmac } from '../../src/index.js'
import { createServer } from '../../src/node.js'
import { createQueryClient } from '../../src/query.js'
import { findProblems } from '../../src/runtime/app.js'

describe('v0.2 t.stream / SSE', () => {
  it('blocks .private() fields inside t.stream at startup (C10)', () => {
    const problems = findProblems({
      routes: {
        'GET /events': {
          auth: 'public',
          response: t.stream(t.object({ id: t.id(), secret: t.string().private() })),
          handler: () => (async function* () { yield { id: '1', secret: 'x' } })(),
        },
      },
    })
    expect(problems[0]?.rule).toBe('C10')
  })

  it('streams SSE events and NDJSON over fetch and node:http while filtering undeclared fields', async () => {
    const app = createApp({
      routes: {
        'GET /sse': route({
          auth: 'public',
          response: t.stream(t.object({ msg: t.string() })),
          handler: (c) => c.sse((async function* () {
            yield { event: 'chat', id: '1', data: { msg: 'hi', hidden: 'drop-me' } as { msg: string } }
            yield { msg: 'plain' }
          })()),
        }),
        'GET /ndjson': route({
          auth: 'public',
          response: t.stream(t.object({ n: t.int() })),
          handler: async function* () { yield { n: 1, extra: true } as { n: number }; yield { n: 2 } },
        }),
      },
    })

    const sseRes = await app.fetch(new Request('http://x/sse'))
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(sseRes.headers.get('x-content-type-options')).toBe('nosniff')
    const sseText = await sseRes.text()
    expect(sseText).toBe('id: 1\nevent: chat\ndata: {"msg":"hi"}\n\ndata: {"msg":"plain"}\n\n')
    expect(sseText).not.toContain('drop-me')

    const server = createServer(app)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    try {
      const ndRes = await fetch(`http://127.0.0.1:${port}/ndjson`)
      expect(ndRes.status).toBe(200)
      expect(ndRes.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8')
      expect(await ndRes.text()).toBe('{"n":1}\n{"n":2}\n')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})

describe('v0.2 webhook rawBody and HMAC verification', () => {
  it('exposes rawBody alongside JSON parsing or standalone, and verifies HMAC in constant time', async () => {
    expect(findProblems({
      routes: { 'GET /wh': route({ auth: 'public', rawBody: true, response: t.string(), handler: () => 'ok' }) },
    }).length).toBeGreaterThan(0)

    const secret = 'whsec_test_123'
    const app = createApp({
      routes: {
        'POST /stripe': route({
          auth: 'public',
          rawBody: true,
          body: t.object({ type: t.string() }),
          response: t.object({ verified: t.bool(), type: t.string() }),
          handler: async (c) => {
            const verified = await verifyWebhookHmac({
              secret,
              payload: c.rawBody,
              signature: c.headers.get('x-sig'),
              prefix: 'sha256=',
            })
            if (!verified) return c.fail(401, 'bad signature')
            return { verified, type: c.body.type }
          },
        }),
      },
    })

    const payload = '{\n  "type" : "invoice.paid"\n}'
    const sig = 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex')

    const ok = await app.fetch(new Request('http://x/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sig': sig },
      body: payload,
    }))
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ verified: true, type: 'invoice.paid' })

    const bad = await app.fetch(new Request('http://x/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sig': 'sha256=' + '0'.repeat(64) },
      body: payload,
    }))
    expect(bad.status).toBe(401)
  })
})

describe('v0.2 pangol/query (TanStack Query options)', () => {
  it('builds stable queryKey, queryOptions, and mutationOptions backed by createClient', async () => {
    const app = createApp({
      routes: {
        'GET /posts/:id': route({
          auth: 'public',
          params: t.object({ id: t.id() }),
          query: t.object({ full: t.bool().optional() }),
          response: t.object({ id: t.id(), full: t.bool() }),
          handler: (c) => ({ id: c.params.id, full: c.query.full ?? false }),
        }),
        'POST /posts': route({
          auth: 'public',
          body: t.object({ title: t.string() }),
          response: t.object({ id: t.id(), title: t.string() }),
          handler: (c) => c.created({ id: 'p1', title: c.body.title }),
        }),
      },
    })

    interface TestApi {
      'GET /posts/:id': { readonly params: { readonly id: string }; readonly query: { readonly full?: boolean }; readonly body: never; readonly response: { readonly id: string; readonly full: boolean } }
      'POST /posts': { readonly params: never; readonly query: never; readonly body: { readonly title: string }; readonly response: { readonly id: string; readonly title: string } }
    }

    const client = createClient<TestApi>({
      baseUrl: 'http://local.test',
      fetch: (input, init) => app.fetch(new Request(input, init)),
    })
    const q = createQueryClient(client)

    const opts = q.queryOptions('/posts/:id', { params: { id: 'p9' }, query: { full: true } })
    expect(opts.queryKey).toEqual(['/posts/:id', { params: { id: 'p9' } }, { query: { full: true } }])
    expect(await opts.queryFn()).toEqual({ id: 'p9', full: true })

    const mut = q.mutationOptions('POST', '/posts')
    expect(mut.mutationKey).toEqual(['POST', '/posts'])
    expect(await mut.mutationFn({ body: { title: 'Hello' } })).toEqual({ id: 'p1', title: 'Hello' })
  })
})
