/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { check } from '../../src/cli/check.js'
import { createApp, route, t } from '../../src/index.js'
import { createMemoryTracer, withOtel } from '../../src/otel.js'
import { createWorkersHandler } from '../../src/workers.js'

const pkg = fileURLToPath(new URL('../..', import.meta.url))

describe('v0.3 Cloudflare Workers adapter and C15 check', () => {
  it('createWorkersHandler forwards CF-Connecting-IP and handles requests cleanly', async () => {
    const app = createApp({
      routes: {
        'GET /ip': route({ auth: 'public', response: t.object({ ip: t.string() }), handler: (c) => ({ ip: c.ip }) }),
      },
    })
    const handler = createWorkersHandler(app)
    const res = await handler.fetch(new Request('https://api.example.com/ip', { headers: { 'cf-connecting-ip': '203.0.113.5' } }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ip: '203.0.113.5' })
  })

  it('C15 warns when runtime is workers and src imports node:fs or defines onShutdown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pangol-c15-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'pangol.config.ts'), "export default { runtime: 'workers' }\n")
      writeFileSync(join(dir, 'src/services.ts'), 'export default { onShutdown: () => {} }\n')
      writeFileSync(join(dir, 'src/routes/health.get.ts'), `import { readFileSync } from 'node:fs'
void readFileSync
export default { auth: 'public', response: { kind: 'empty' }, handler: (c: { noContent(): unknown }) => c.noContent() }
`)
      // Use a valid route object via compiled pangol
      const installed = join(dir, 'node_modules/pangol')
      mkdirSync(installed, { recursive: true })
      cpSync(join(pkg, 'package.json'), join(installed, 'package.json'))
      execFileSync(process.execPath, [join(pkg, 'node_modules/typescript/bin/tsc'), '-p', join(pkg, 'tsconfig.build.json'), '--outDir', join(installed, 'dist')])
      writeFileSync(join(dir, 'src/routes/health.get.ts'), `import { readFileSync } from 'node:fs'
import { route, t } from 'pangol'
void readFileSync
export default route({ auth: 'public', response: t.empty(), handler: (c) => c.noContent() })
`)
      const res = await check({ root: dir, ts, runtime: 'workers' })
      expect(res.findings).toEqual([]) // warnings, not errors
      expect(res.warnings?.filter((w) => w.rule === 'C15').length).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('v0.3 OpenTelemetry (pangol/otel)', () => {
  it('creates W3C traceparent spans, preserves incoming traceId, and records status', async () => {
    const tracer = createMemoryTracer()
    const app = withOtel(createApp({
      routes: {
        'GET /ping': route({ auth: 'public', response: t.object({ ok: t.bool() }), handler: () => ({ ok: true }) }),
      },
    }), { tracer, serviceName: 'billing-api' })

    const traceId = '0123456789abcdef0123456789abcdef'
    const parentId = '0123456789abcdef'
    const res = await app.fetch(new Request('http://x/ping', { headers: { traceparent: `00-${traceId}-${parentId}-01` } }))
    expect(res.status).toBe(200)
    expect(res.headers.get('traceparent')).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`))
    expect(tracer.spans[0]).toMatchObject({
      name: 'GET /ping',
      traceId,
      parentSpanId: parentId,
      ended: true,
      attributes: { 'service.name': 'billing-api', 'http.response.status_code': 200 },
    })
  })
})

describe('v0.3 pangol eject --to hono', () => {
  it('generates standalone Hono project with copied strict/filter helpers and explicit warning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pangol-eject-'))
    try {
      const installed = join(dir, 'node_modules/pangol')
      mkdirSync(installed, { recursive: true })
      cpSync(join(pkg, 'package.json'), join(installed, 'package.json'))
      execFileSync(process.execPath, [join(pkg, 'node_modules/typescript/bin/tsc'), '-p', join(pkg, 'tsconfig.build.json'), '--outDir', join(installed, 'dist')])
      symlinkSync(join(pkg, 'node_modules/typescript'), join(dir, 'node_modules/typescript'), 'dir')
      mkdirSync(dirname(join(dir, 'src/routes/health.get.ts')), { recursive: true })
      writeFileSync(join(dir, 'package.json'), '{ "name": "my-api", "type": "module" }')
      writeFileSync(join(dir, 'src/routes/health.get.ts'), `import { route, t } from 'pangol'
export default route({ auth: 'public', response: t.object({ ok: t.bool() }), handler: () => ({ ok: true }) })
`)
      const out = execFileSync(process.execPath, [join(installed, 'dist/cli/main.js'), 'eject', '--to', 'hono'], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' },
      })
      expect(out).toContain('Ejected 1 route(s)')
      const ejectedDir = join(dir, '.pangol/ejected-hono')
      expect(existsSync(join(ejectedDir, 'lib/strict.ts'))).toBe(true)
      expect(existsSync(join(ejectedDir, 'lib/filter.ts'))).toBe(true)
      expect(readFileSync(join(ejectedDir, 'routes.ts'), 'utf8')).toContain("app.get(\"/health\"")
      expect(readFileSync(join(ejectedDir, 'README.md'), 'utf8')).toContain('no longer be checked by `pangol check`')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
