/// <reference types="node" />
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  createApp,
  defineConfig,
  defineServices,
  pangolExpress,
  route,
  startServer,
  t,
} from '../../src/index.js'
import { findProblems } from '../../src/runtime/app.js'
import { nodeHeader } from '../../src/runtime/node-http.js'

describe('defineConfig and basePath', () => {
  it('routes requests under basePath and rejects non-canonical basePath at startup', async () => {
    expect(findProblems({ basePath: '/api/', routes: {} }).length).toBeGreaterThan(0)
    expect(findProblems({ basePath: 'api', routes: {} }).length).toBeGreaterThan(0)

    const cfg = defineConfig({ runtime: 'node', basePath: '/api/v2', port: 4000 })
    const app = createApp({
      ...(cfg.basePath !== undefined && { basePath: cfg.basePath }),
      routes: {
        'GET /': route({ auth: 'public', response: t.string(), handler: () => 'root' }),
        'GET /health': route({ auth: 'public', response: t.object({ ok: t.bool() }), handler: () => ({ ok: true }) }),
      },
    })

    expect((await app.fetch(new Request('http://x/api/v2'))).status).toBe(200)
    expect(await (await app.fetch(new Request('http://x/api/v2/health'))).json()).toEqual({ ok: true })
    expect((await app.fetch(new Request('http://x/health'))).status).toBe(404)
    expect((await app.fetch(new Request('http://x/api/v20/health'))).status).toBe(404)
  })
})

describe('trustProxy security', () => {
  const routes = {
    'GET /ip': route({ auth: 'public', rateLimit: '1/min', response: t.object({ ip: t.string() }), handler: (c) => ({ ip: c.ip }) }),
  }

  it('ignores X-Forwarded-For by default so clients cannot spoof IP or bypass rate limit', async () => {
    const app = createApp({ routes })
    const r1 = await app.fetch(new Request('http://x/ip', { headers: { 'x-forwarded-for': '1.1.1.1' } }), { ip: '198.51.100.5' })
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ ip: '198.51.100.5' })

    const r2 = await app.fetch(new Request('http://x/ip', { headers: { 'x-forwarded-for': '2.2.2.2' } }), { ip: '198.51.100.5' })
    expect(r2.status).toBe(429)
  })

  it('trustProxy: true uses rightmost X-Forwarded-For entry (added by immediate proxy)', async () => {
    const app = createApp({ trustProxy: true, routes })
    const r = await app.fetch(
      new Request('http://x/ip', { headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.42' } }),
      { ip: '::ffff:127.0.0.1' },
    )
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ip: '203.0.113.42' })
  })

  it('trustProxy list walks right-to-left skipping trusted hops and refuses XFF from untrusted peers', async () => {
    const app = createApp({ trustProxy: ['10.0.0.1', '10.0.0.2'], routes })

    // Untrusted peer cannot spoof XFF
    const untrusted = await app.fetch(
      new Request('http://x/ip', { headers: { 'x-forwarded-for': '203.0.113.9' } }),
      { ip: '198.51.100.77' },
    )
    expect(untrusted.status).toBe(200)
    expect(await untrusted.json()).toEqual({ ip: '198.51.100.77' })

    // Trusted multi-hop proxy chain resolves first untrusted hop from the right
    const trusted = await app.fetch(
      new Request('http://x/ip', { headers: { 'x-forwarded-for': '8.8.8.8, 203.0.113.10, 10.0.0.2' } }),
      { ip: '::ffff:10.0.0.1' },
    )
    expect(trusted.status).toBe(200)
    expect(await trusted.json()).toEqual({ ip: '203.0.113.10' })
  })
})

describe('defineServices and startServer', () => {
  it('fails startup before serving when onStart throws, and runs onShutdown on graceful stop', async () => {
    const serveSpy = vi.fn(() => ({ close: (cb?: () => void) => cb?.() }))
    const badServices = defineServices({
      onStart: async () => { throw new Error('db unreachable') },
    })
    await expect(startServer({ serve: serveSpy, services: badServices, handleSignals: false })).rejects.toThrow('db unreachable')
    expect(serveSpy).not.toHaveBeenCalled()

    const events: string[] = []
    const services = defineServices({
      onStart: async () => { events.push('start') },
      onShutdown: async () => { events.push('shutdown') },
    })
    const running = await startServer({
      services,
      handleSignals: false,
      serve: () => {
        events.push('serve')
        return {
          close: (cb?: () => void) => { events.push('close'); cb?.() },
          closeIdleConnections: () => { events.push('closeIdle') },
        }
      },
    })
    expect(events).toEqual(['start', 'serve'])
    await running.shutdown()
    expect(events).toEqual(['start', 'serve', 'closeIdle', 'close', 'shutdown'])
  })
})

describe('pangolExpress adapter', () => {
  it('handles routes mounted on Express sub-path and rejects already-parsed bodies', async () => {
    const app = createApp({
      routes: {
        'GET /health': route({ auth: 'public', response: t.object({ ok: t.bool() }), handler: () => ({ ok: true }) }),
        'POST /echo': route({ auth: 'public', body: t.object({ name: t.string() }), response: t.object({ name: t.string() }), handler: (c) => ({ name: c.body.name }) }),
      },
    })
    const middleware = pangolExpress(app)

    // Simulate Express mounting at /api/v2 (Express strips mount path before passing req.url)
    const server = createHttpServer((req, res) => {
      if (req.url?.startsWith('/api/v2')) {
        req.url = req.url.slice('/api/v2'.length) || '/'
        middleware(req, res, (err) => {
          res.statusCode = 500
          res.end(err instanceof Error ? err.message : 'err')
        })
        return
      }
      res.statusCode = 404
      res.end('nope')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    try {
      const getRes = await fetch(`http://127.0.0.1:${port}/api/v2/health`)
      expect(getRes.status).toBe(200)
      expect(getRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await getRes.json()).toEqual({ ok: true })

      const postRes = await fetch(`http://127.0.0.1:${port}/api/v2/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"name":"Ada","extra":"dropped"}',
      })
      expect(postRes.status).toBe(200)
      expect(await postRes.json()).toEqual({ name: 'Ada' })

      // When express.json() ran before pangolExpress (`req._body = true`), middleware reports the setup error via next(err)
      const fakeReq = Object.assign(Readable.from([]), {
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/json', 'content-length': '12' },
        headersDistinct: {},
        rawHeaders: [],
        _body: true,
      }) as unknown as IncomingMessage
      let caught: unknown
      middleware(fakeReq, {} as ServerResponse, (e) => { caught = e })
      expect(caught).toBeInstanceOf(Error)
      expect((caught as Error).message).toContain('before express.json()')
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('nodeHeader falls back to rawHeaders when req.headersDistinct is undefined (Bun node:http)', () => {
    const fakeBunReq = {
      headers: { host: 'localhost' },
      rawHeaders: ['Host', 'localhost', 'Cookie', 'a=1', 'cookie', 'b=2', 'Authorization', 'Bearer one', 'Authorization', 'Bearer two'],
    } as unknown as IncomingMessage
    expect(nodeHeader(fakeBunReq, 'host')).toBe('localhost')
    expect(nodeHeader(fakeBunReq, 'cookie')).toBe('a=1; b=2')
    expect(nodeHeader(fakeBunReq, 'authorization')).toBe('Bearer one, Bearer two')
    expect(nodeHeader(fakeBunReq, 'x-missing')).toBeNull()
  })
})
