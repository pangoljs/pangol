/// <reference types="node" />
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { diff } from '../../src/cli/diff.js'
import { buildManifest } from '../../src/cli/manifest.js'
import {
  REDACTED,
  createApp,
  createMemoryIdempotencyStore,
  createMemoryRateLimitStore,
  defineAuth,
  redactErrorText,
  redactForLog,
  redactHeaders,
  route,
  t,
  type RateLimitStore,
} from '../../src/index.js'
import { findProblems } from '../../src/runtime/app.js'

describe('v0.2 scope for list endpoints', () => {
  it('filters list rows per caller via scope(c) and blocks scope on public routes', async () => {
    expect(findProblems({
      routes: {
        'GET /pub': route({ auth: 'public', scope: () => () => true, response: t.array(t.string()), handler: () => ['a'] }),
      },
    }).length).toBeGreaterThan(0)

    const rows = [
      { id: '1', ownerId: 'ada', title: 'Ada post' },
      { id: '2', ownerId: 'bob', title: 'Bob post' },
    ]
    const app = createApp({
      auth: defineAuth({ from: 'bearer', resolve: (r) => ({ id: r.credential, permissions: [] }) }),
      routes: {
        'GET /posts': route({
          auth: 'user',
          scope: (c) => (row) => row.ownerId === c.user.id,
          response: t.array(t.object({ id: t.id(), ownerId: t.id(), title: t.string() })),
          handler: () => rows,
        }),
      },
    })

    const adaRes = await app.fetch(new Request('http://x/posts', { headers: { authorization: 'Bearer ada' } }))
    expect(adaRes.status).toBe(200)
    expect(await adaRes.json()).toEqual([{ id: '1', ownerId: 'ada', title: 'Ada post' }])
  })

  it('manifest and diff flag removed or user-independent scope rules', () => {
    const mk = (scopeFn: unknown) => buildManifest(ts, process.cwd(), {
      findings: [],
      routes: [{
        key: 'GET /items',
        file: 'src/index.ts',
        definition: {
          auth: 'user',
          ...(scopeFn !== undefined && { scope: scopeFn }),
          response: t.array(t.string()),
          handler: () => [],
        },
      }],
    })
    const good = mk((c: { user: { id: string } }) => (row: { ownerId: string }) => row.ownerId === c.user.id)
    const noUser = mk(() => () => true)
    const removed = mk(undefined)

    expect(diff(good, noUser).some((c) => c.level === 'high' && c.what.includes('scope'))).toBe(true)
    expect(diff(good, removed).some((c) => c.level === 'high' && c.what.includes('scope'))).toBe(true)
  })
})

describe('v0.2 pluggable RateLimitStore and idempotency', () => {
  it('supports async custom RateLimitStore and built-in memory store', async () => {
    const mem = createMemoryRateLimitStore()
    const hits = new Map<string, number>()
    const custom: RateLimitStore = {
      async hit(key, limit) {
        const next = (hits.get(key) ?? 0) + 1
        hits.set(key, next)
        return next <= limit
      },
    }
    const app = createApp({
      rateLimitStore: custom,
      routes: {
        'GET /ping': route({ auth: 'public', rateLimit: '1/min', response: t.string(), handler: () => 'ok' }),
      },
    })
    expect((await app.fetch(new Request('http://x/ping'), { ip: '1.2.3.4' })).status).toBe(200)
    expect((await app.fetch(new Request('http://x/ping'), { ip: '1.2.3.4' })).status).toBe(429)
    expect(mem.hit('a', 1, 1000)).toBe(true)
    expect(mem.hit('a', 1, 1000)).toBe(false)
  })

  it('replays idempotent responses per user, rejects payload mismatch with 409, and rejects idempotent on GET', async () => {
    expect(findProblems({
      routes: { 'GET /x': route({ auth: 'public', idempotent: true, response: t.string(), handler: () => 'x' }) },
    }).length).toBeGreaterThan(0)

    const store = createMemoryIdempotencyStore()
    let counter = 0
    const handler = vi.fn((c: { body: { amount: bigint }; created: (v: unknown) => unknown }) => c.created({ seq: ++counter, amount: c.body.amount }))
    const app = createApp({
      auth: defineAuth({ from: 'bearer', resolve: (r) => ({ id: r.credential, permissions: [] }) }),
      idempotencyStore: store,
      routes: {
        'POST /pay': route({
          auth: 'user',
          idempotent: { required: true, ttlMs: 60_000 },
          body: t.object({ amount: t.money() }),
          response: t.object({ seq: t.int(), amount: t.money() }),
          handler: handler as never,
        }),
      },
    })

    // Missing required Idempotency-Key -> 400
    expect((await app.fetch(new Request('http://x/pay', {
      method: 'POST', headers: { authorization: 'Bearer ada', 'content-type': 'application/json' },
      body: '{"amount":"10.00"}',
    }))).status).toBe(400)

    const first = await app.fetch(new Request('http://x/pay', {
      method: 'POST', headers: { authorization: 'Bearer ada', 'content-type': 'application/json', 'idempotency-key': 'k1' },
      body: '{"amount":"10.00"}',
    }))
    expect(first.status).toBe(201)
    expect(await first.json()).toEqual({ seq: 1, amount: '10.00' })

    // Same user, key, and payload -> replayed without re-running handler
    const replay = await app.fetch(new Request('http://x/pay', {
      method: 'POST', headers: { authorization: 'Bearer ada', 'content-type': 'application/json', 'idempotency-key': 'k1' },
      body: '{"amount":"10.00"}',
    }))
    expect(replay.status).toBe(201)
    expect(replay.headers.get('idempotent-replayed')).toBe('true')
    expect(await replay.json()).toEqual({ seq: 1, amount: '10.00' })
    expect(handler).toHaveBeenCalledTimes(1)

    // Same user and key with different payload -> 409
    const mismatch = await app.fetch(new Request('http://x/pay', {
      method: 'POST', headers: { authorization: 'Bearer ada', 'content-type': 'application/json', 'idempotency-key': 'k1' },
      body: '{"amount":"99.00"}',
    }))
    expect(mismatch.status).toBe(409)

    // Different user with same Idempotency-Key -> isolated execution
    const otherUser = await app.fetch(new Request('http://x/pay', {
      method: 'POST', headers: { authorization: 'Bearer bob', 'content-type': 'application/json', 'idempotency-key': 'k1' },
      body: '{"amount":"10.00"}',
    }))
    expect(otherUser.status).toBe(201)
    expect(await otherUser.json()).toEqual({ seq: 2, amount: '10.00' })
  })
})

describe('v0.2 PII and credential redaction', () => {
  it('masks .private() schema fields, sensitive headers, and Bearer/JWT strings in logs', () => {
    const UserInput = t.object({ email: t.email(), password: t.string().private(), tags: t.array(t.string()) })
    expect(redactForLog(UserInput, { email: 'a@b.co', password: 'hunter2', tags: ['ok'] })).toEqual({
      email: 'a@b.co', password: REDACTED, tags: ['ok'],
    })
    expect(redactHeaders({ Authorization: 'Bearer secret-tok', Cookie: 'sid=123', 'Content-Type': 'application/json' })).toEqual({
      Authorization: REDACTED, Cookie: REDACTED, 'Content-Type': 'application/json',
    })
    expect(redactErrorText('failed with Bearer abc.def.ghi and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig1234')).toBe(
      `failed with Bearer ${REDACTED} and ${REDACTED}`,
    )
  })
})
