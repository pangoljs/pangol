/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { apiTypesModule } from '../src/cli/build.js'
import { check } from '../src/cli/check.js'
import { ApiError, createClient } from '../src/client.js'
import { createApp, defineAuth, route, t } from '../src/index.js'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
const exact = <A, B>(_proof: Equal<A, B>) => {}

const fixture = fileURLToPath(new URL('./cli/fixtures/good', import.meta.url))

describe('pangol/client', () => {
  it('calls app.fetch with typed params, query, body, dynamic headers and ApiError', async () => {
    const posts = new Map([['p1', { id: 'p1', title: 'Hello', price: 250n, authorId: 'ada' }]])
    const app = createApp({
      auth: defineAuth({ from: 'bearer', resolve: (r) => (r.credential === 'secret' ? { id: 'ada', permissions: [] } : null) }),
      routes: {
        'GET /health': route({ auth: 'public', response: t.object({ ok: t.bool() }), handler: () => ({ ok: true }) }),
        'GET /posts': route({
          auth: 'user',
          query: t.object({ q: t.string().optional(), limit: t.int().default(10) }),
          response: t.array(t.object({ id: t.id(), title: t.string(), price: t.money() })),
          handler: (c) => [...posts.values()].filter((p) => c.query.q === undefined || p.title.includes(c.query.q)).slice(0, c.query.limit),
        }),
        'GET /posts/:id': route({
          auth: 'user',
          params: t.object({ id: t.id() }),
          load: (c) => posts.get(c.params.id) ?? null,
          owner: (c, p) => p.authorId === c.user.id,
          response: t.object({ id: t.id(), title: t.string(), price: t.money() }),
          handler: (c) => c.resource,
        }),
        'POST /posts': route({
          auth: 'user',
          body: t.object({ title: t.string({ min: 1 }), price: t.money({ currency: 'THB' }) }),
          response: t.object({ id: t.id(), title: t.string(), price: t.money() }),
          handler: (c) => c.created({ id: 'p2', title: c.body.title, price: c.body.price }),
        }),
        'DELETE /posts/:id': route({
          auth: 'user',
          params: t.object({ id: t.id() }),
          load: (c) => posts.get(c.params.id) ?? null,
          owner: (c, p) => p.authorId === c.user.id,
          response: t.empty(),
          handler: (c) => { posts.delete(c.resource.id); return c.noContent() },
        }),
      },
    })

    interface TestApi {
      'GET /health': { readonly params: never; readonly query: never; readonly body: never; readonly response: { readonly ok: boolean } }
      'GET /posts': { readonly params: never; readonly query: { readonly q?: string; readonly limit?: number }; readonly body: never; readonly response: readonly { readonly id: string; readonly title: string; readonly price: string }[] }
      'GET /posts/:id': { readonly params: { readonly id: string }; readonly query: never; readonly body: never; readonly response: { readonly id: string; readonly title: string; readonly price: string } }
      'POST /posts': { readonly params: never; readonly query: never; readonly body: { readonly title: string; readonly price: string }; readonly response: { readonly id: string; readonly title: string; readonly price: string } }
      'DELETE /posts/:id': { readonly params: { readonly id: string }; readonly query: never; readonly body: never; readonly response: undefined }
    }

    let token = 'secret'
    const api = createClient<TestApi>({
      baseUrl: 'http://local.test/',
      headers: async () => ({ authorization: `Bearer ${token}` }),
      fetch: (input, init) => app.fetch(new Request(input, init)),
    })

    const health = await api.get('/health')
    exact<typeof health, { readonly ok: boolean }>(true)
    expect(health).toEqual({ ok: true })

    const list = await api.get('/posts', { query: { q: 'Hel' } })
    expect(list).toEqual([{ id: 'p1', title: 'Hello', price: '2.50' }])
    expect(await api.get('/posts')).toEqual([{ id: 'p1', title: 'Hello', price: '2.50' }])

    const one = await api.get('/posts/:id', { params: { id: 'p1' } })
    expect(one).toEqual({ id: 'p1', title: 'Hello', price: '2.50' })

    const created = await api.post('/posts', { body: { title: 'World', price: '12.50' } })
    expect(created).toEqual({ id: 'p2', title: 'World', price: '12.50' })

    const del = await api.delete('/posts/:id', { params: { id: 'p1' } })
    exact<typeof del, undefined>(true)
    expect(del).toBeUndefined()

    await expect(api.get('/posts/:id', { params: { id: 'p1' } })).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      body: { error: 'not found' },
    })

    token = 'wrong'
    await expect(api.get('/posts/:id', { params: { id: 'p1' } })).rejects.toBeInstanceOf(ApiError)
  })

  it('apiTypesModule emits flat Api interface for fixtures/good and compiles with createClient', async () => {
    const result = await check({ root: fixture, ts })
    expect(result.findings).toEqual([])
    const code = apiTypesModule(result)
    expect(code).toContain('"PATCH /posts/:id":')
    expect(code).toContain('readonly price: string') // wire format for t.money
    const postEntry = code.slice(code.indexOf('"POST /posts":'))
    const responseLine = postEntry.slice(postEntry.indexOf('readonly response:'))
    expect(responseLine).not.toContain('notes') // .private() field excluded from response type

    const dir = mkdtempSync(join(tmpdir(), 'pangol-api-types-'))
    try {
      const clientPath = fileURLToPath(new URL('../src/client.js', import.meta.url))
      writeFileSync(join(dir, 'api.d.ts'), code)
      writeFileSync(join(dir, 'use.ts'), `import { createClient } from ${JSON.stringify(clientPath)}
import type { Api } from './api.js'
const api = createClient<Api>({ baseUrl: 'https://example.com' })
async function run() {
  const health = await api.get('/health')
  const list = await api.get('/posts', { query: { limit: 5 } })
  const updated = await api.patch('/posts/:id', { params: { id: '1' }, body: { title: 'x' } })
  const created = await api.post('/posts', { body: { title: 'a', price: '1.00', notes: 'secret' } })
  // @ts-expect-error missing params
  api.patch('/posts/:id', { body: { title: 'x' } })
  // @ts-expect-error unknown path
  api.get('/nope')
  // @ts-expect-error money is decimal string on client, not number
  api.post('/posts', { body: { title: 'a', price: 100 } })
  return { health, list, updated, created }
}
void run
`)
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, exactOptionalPropertyTypes: true, noEmit: true, skipLibCheck: true, types: [] },
        files: ['api.d.ts', 'use.ts'],
      }))
      const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url))
      execFileSync(process.execPath, [tsc, '-p', join(dir, 'tsconfig.json')], { encoding: 'utf8' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('type-checks a 2,000-route generated client under 2s (SPEC section 14)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pangol-client-perf-'))
    try {
      const clientPath = fileURLToPath(new URL('../src/client.js', import.meta.url))
      const entries = Array.from({ length: 2_000 }, (_, i) => `  'GET /r${i}/:id': { readonly params: { readonly id: string }; readonly query: { readonly q?: string }; readonly body: never; readonly response: { readonly id: string; readonly name: string } }`).join('\n')
      writeFileSync(join(dir, 'api.d.ts'), `export interface Api {\n${entries}\n}\n`)
      writeFileSync(join(dir, 'use.ts'), `import { createClient } from ${JSON.stringify(clientPath)}
import type { Api } from './api.js'
const api = createClient<Api>({ baseUrl: 'https://example.com' })
export const call = () => api.get('/r1999/:id', { params: { id: '1' }, query: { q: 'hi' } })
`)
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, exactOptionalPropertyTypes: true, noEmit: true, skipLibCheck: true, types: [] },
        files: ['api.d.ts', 'use.ts'],
      }))
      const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url))
      const out = execFileSync(process.execPath, [tsc, '-p', join(dir, 'tsconfig.json'), '--extendedDiagnostics'], { encoding: 'utf8' })
      const match = /Check time:\s+([0-9.]+)s/.exec(out)
      expect(match).not.toBeNull()
      const checkMs = Number(match![1]) * 1_000
      expect(checkMs).toBeLessThan(2_000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
