// Runs on Bun only (pnpm test:bun); on Node it checks the adapter refuses to start.
import { describe, expect, it } from 'vitest'
import { createApp, route, t } from '../src/index.js'
import { serve } from '../src/bun.js'
import { raw } from './helpers/http.js'

const onBun = 'Bun' in globalThis
const app = createApp({
  routes: {
    'GET /ip': route({ auth: 'public', response: t.object({ ip: t.string() }), handler: (c) => ({ ip: c.ip }) }),
    'GET /posts/search': route({ auth: 'public', response: t.string(), handler: () => 'search' }),
    'GET /posts/:id': route({ auth: 'public', params: t.object({ id: t.id() }), response: t.object({ id: t.id() }), handler: (c) => ({ id: c.params.id }) }),
    'POST /posts/:id': route({ auth: 'public', params: t.object({ id: t.id() }), body: t.object({ n: t.int() }), response: t.object({ id: t.id(), n: t.int() }), handler: (c) => ({ id: c.params.id, n: c.body.n }) }),
    'POST /echo': route({ auth: 'public', body: t.object({ n: t.int() }), response: t.int(), handler: (c) => c.body.n }),
  },
})

describe.runIf(onBun)('Bun.serve adapter', () => {
  it('serves the app over HTTP with native routes, client address, and strict param/method checks', async () => {
    const server = serve(app, { port: 0, hostname: '127.0.0.1' })
    try {
      const res = await fetch(new URL('/ip', server.url))
      expect(res.status).toBe(200)
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(((await res.json()) as { ip: string }).ip).toMatch(/127\.0\.0\.1/)

      const echo = await fetch(new URL('/echo', server.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"n":7}' })
      expect(await echo.json()).toBe(7)

      const big = await fetch(new URL('/echo', server.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(2 * 1024 * 1024) })
      expect(big.status).toBe(413)

      // Literal route must return 405 (never shadowed by POST /posts/:id)
      const wrongMethod = await raw(server.port, 'POST', '/posts/search', { 'content-type': 'application/json' }, '{"n":1}')
      expect(wrongMethod.status).toBe(405)
      expect(wrongMethod.headers['allow']).toBe('GET')

      // Valid percent-encoded spaces/UTF-8 decode once; %25, lowercase hex, unreserved encoding, and %2F are rejected (400)
      const space = await raw(server.port, 'GET', '/posts/a%20b')
      expect(space.status).toBe(200)
      expect(JSON.parse(space.body)).toEqual({ id: 'a b' })
      const utf8 = await raw(server.port, 'GET', '/posts/%E0%B8%81')
      expect(utf8.status).toBe(200)
      expect(JSON.parse(utf8.body)).toEqual({ id: 'ก' })
      expect((await raw(server.port, 'GET', '/posts/a%25b')).status).toBe(400)
      expect((await raw(server.port, 'GET', '/posts/%e0%b8%81')).status).toBe(400)
      expect((await raw(server.port, 'GET', '/posts/a%2Fb')).status).toBe(400)
      expect((await raw(server.port, 'GET', '/%69p')).status).toBe(400)
    } finally {
      await server.stop(true)
    }
  })
})

it.runIf(!onBun)('refuses to start outside Bun', () => {
  expect(() => serve(app)).toThrow(/needs the Bun runtime/)
})
