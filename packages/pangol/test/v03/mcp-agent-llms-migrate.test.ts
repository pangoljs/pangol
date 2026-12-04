import { describe, expect, test } from 'vitest'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import {
  createApp,
  defineAuth,
  issueAgentToken,
  route,
  t,
  verifyAgentToken,
} from '../../src/index.js'
import { createMcpServer } from '../../src/mcp.js'
import { check } from '../../src/cli/check.js'
import { extractDocCodeExamples, FRAMEWORK_LLMS_GUIDE, renderLlmsTxt } from '../../src/cli/docs.js'
import { diffTablesToMigrationSql, generateMigration, type MigrateTable } from '../../src/cli/migrate.js'
import { main } from '../../src/cli/main.js'

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

describe('v0.3 agent tokens, scopes, and opt-in MCP server', () => {
  test('issueAgentToken and verifyAgentToken validate HMAC signature, expiry, and reject tampering', async () => {
    const secret = 'super-secret-agent-signing-key-2026'
    const token = await issueAgentToken({
      secret,
      id: 'agent-1',
      permissions: ['orders:read', 'orders:write'],
      scopes: ['orders:read'],
      ttlSeconds: 300,
    })
    expect(token.startsWith('pangol_at_')).toBe(true)

    const valid = await verifyAgentToken(token, secret)
    expect(valid).toEqual({
      id: 'agent-1',
      permissions: ['orders:read', 'orders:write'],
      scopes: ['orders:read'],
      agent: true,
    })

    // Tampered token (both trailing padding bit and interior byte) or wrong secret is rejected
    const tamperedTail = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a')
    expect(await verifyAgentToken(tamperedTail, secret)).toBeNull()
    const mid = token.length - 10
    const tamperedMid = token.slice(0, mid) + (token[mid] === 'A' ? 'B' : 'A') + token.slice(mid + 1)
    expect(await verifyAgentToken(tamperedMid, secret)).toBeNull()
    expect(await verifyAgentToken(token, 'another-secret-that-differs')).toBeNull()
    // Expired token is rejected
    const farFuture = Math.floor(Date.now() / 1000) + 10_000
    expect(await verifyAgentToken(token, secret, farFuture)).toBeNull()
  })

  test('MCP exposes only opt-in routes and enforces auth, scope, owner 404, and response filtering via app.fetch', async () => {
    const secret = 'super-secret-agent-signing-key-2026'
    const Order = t.model({
      id: t.id(),
      ownerId: t.id(),
      item: t.string(),
      total: t.money({ scale: 2 }),
      internalNote: t.string().private(),
    })

    const store = new Map([
      ['ord_1', { id: 'ord_1', ownerId: 'agent-1', item: 'Book', total: 1250n, internalNote: 'vip' }],
      ['ord_2', { id: 'ord_2', ownerId: 'other-user', item: 'Pen', total: 250n, internalNote: 'secret' }],
    ])

    const routes = {
      'GET /orders/:id': route({
        auth: { permission: 'orders:read', scope: 'orders:read' },
        mcp: { name: 'get_order', description: 'Read an order owned by caller' },
        params: t.object({ id: t.id() }),
        response: Order.public(),
        load: (c) => store.get(c.params.id),
        owner: (c, row) => row.ownerId === c.user.id,
        handler: (c) => c.resource,
      }),
      'POST /orders': route({
        auth: { permission: 'orders:write', scope: 'orders:write' },
        mcp: true,
        body: t.object({ item: t.string({ min: 1 }), total: t.money({ scale: 2 }) }),
        response: t.object({ id: t.id(), item: t.string() }),
        handler: (c) => c.created({ id: 'ord_3', item: c.body.item }),
      }),
      'DELETE /orders/:id': route({
        auth: { permission: 'orders:write' },
        // NOT mcp opt-in! Must never appear in tools/list or be callable via MCP.
        params: t.object({ id: t.id() }),
        response: t.empty(),
        load: (c) => store.get(c.params.id),
        owner: (c, row) => row.ownerId === c.user.id,
        handler: (c) => c.noContent(),
      }),
    }

    const auth = defineAuth({
      from: 'bearer',
      resolve: (req) => verifyAgentToken(req.credential, secret),
    })

    const app = createApp({ auth, routes })
    const mcp = createMcpServer({ routes, app, docs: FRAMEWORK_LLMS_GUIDE })

    // 1. tools/list contains ONLY opt-in routes + pangol_docs, NOT delete_orders_by_id
    const listRes = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const listed = ((listRes as { result: { tools: { name: string }[] } }).result.tools).map((x) => x.name)
    expect(listed).toEqual(['get_order', 'post_orders', 'pangol_docs'])

    const readOnlyToken = await issueAgentToken({
      secret,
      id: 'agent-1',
      permissions: ['orders:read', 'orders:write'],
      scopes: ['orders:read'],
    })

    // 2. Owned record passes auth+scope+owner and drops .private() field
    const okCall = await mcp.handleMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_order', arguments: { params: { id: 'ord_1' } } } },
      { headers: { authorization: `Bearer ${readOnlyToken}` } },
    )
    const okResult = (okCall as { result: { isError: boolean; structuredContent: Record<string, unknown> } }).result
    expect(okResult.isError).toBe(false)
    expect(okResult.structuredContent).toEqual({ id: 'ord_1', ownerId: 'agent-1', item: 'Book', total: '12.50' })
    expect(okResult.structuredContent).not.toHaveProperty('internalNote')

    // 3. Non-owned record fails with 404 (not 403!) through app.fetch
    const notOwner = await mcp.handleMessage(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_order', arguments: { params: { id: 'ord_2' } } } },
      { headers: { authorization: `Bearer ${readOnlyToken}` } },
    )
    const notOwnerRes = (notOwner as { result: { isError: boolean; content: { text: string }[] } }).result
    expect(notOwnerRes.isError).toBe(true)
    expect(notOwnerRes.content[0]?.text).toContain('not found')

    // 4. Write route rejected when agent token lacks 'orders:write' scope even if permission matches
    const deniedHttp = await mcp.handleRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${readOnlyToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'post_orders', arguments: { body: { item: 'Desk', total: '99.00' } } } }),
      }),
    )
    const deniedBody = (await deniedHttp.json()) as { result: { isError: boolean; content: { text: string }[] } }
    expect(deniedBody.result.isError).toBe(true)
    expect(deniedBody.result.content[0]?.text).toContain('forbidden')

    // 5. Non-MCP route cannot be invoked through MCP
    const hiddenRes = await mcp.handleMessage(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'delete_orders_by_id', arguments: { params: { id: 'ord_1' } } } },
      { headers: { authorization: `Bearer ${readOnlyToken}` } },
    )
    expect((hiddenRes as { error: { code: number } }).error.code).toBe(-32601)

    // 6. pangol_docs tool searches single-page documentation
    const docsRes = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'pangol_docs', arguments: { query: 'Owner checks' } },
    })
    expect((docsRes as { result: { content: { text: string }[] } }).result.content[0]?.text).toContain('404')
  })
})

describe('v0.3 llms.txt documentation & runnable example verification', () => {
  test('every TypeScript route/auth example in llms.txt passes `pangol check`', async () => {
    const llms = renderLlmsTxt()
    const examples = extractDocCodeExamples(llms)
    expect(examples.auth).toBeDefined()
    expect(examples.routes.length).toBeGreaterThanOrEqual(2)

    const dir = mkdtempSync(join(tmpdir(), 'pangol-docs-check-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      const installed = join(dir, 'node_modules/pangol')
      mkdirSync(installed, { recursive: true })
      cpSync(join(pkg, 'package.json'), join(installed, 'package.json'))
      execFileSync(process.execPath, [
        join(pkg, 'node_modules/typescript/bin/tsc'),
        '-p',
        join(pkg, 'tsconfig.build.json'),
        '--outDir',
        join(installed, 'dist'),
      ])
      writeFileSync(join(dir, 'src/auth.ts'), examples.auth!)
      for (const r of examples.routes) {
        mkdirSync(dirname(join(dir, r.file)), { recursive: true })
        writeFileSync(join(dir, r.file), r.code)
      }
      const checked = await check({ root: dir, ts })
      expect(checked.findings).toEqual([])
      expect(checked.routes.length).toBe(examples.routes.length)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test('`pangol docs --out llms.txt` generates single-page doc including project routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pangol-docs-cli-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      const installed = join(dir, 'node_modules/pangol')
      mkdirSync(installed, { recursive: true })
      cpSync(join(pkg, 'package.json'), join(installed, 'package.json'))
      execFileSync(process.execPath, [
        join(pkg, 'node_modules/typescript/bin/tsc'),
        '-p',
        join(pkg, 'tsconfig.build.json'),
        '--outDir',
        join(installed, 'dist'),
      ])
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo-api', version: '1.2.3' }))
      writeFileSync(
        join(dir, 'src/routes/health.get.ts'),
        `import { route, t } from 'pangol'\nexport default route({ auth: 'public', response: t.object({ ok: t.bool() }), handler: () => ({ ok: true }) })\n`,
      )
      const out: string[] = []
      const err: string[] = []
      const code = await main(['docs', '--root', dir, '--out', 'llms.txt'], (s) => out.push(s), (s) => err.push(s))
      expect(err).toEqual([])
      expect(code).toBe(0)
      const text = readFileSync(join(dir, 'llms.txt'), 'utf8')
      expect(text).toContain('Project API Routes (demo-api v1.2.3)')
      expect(text).toContain('GET /health')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('v0.3 pangol migrate generate', () => {
  test('diffTablesToMigrationSql produces CREATE TABLE, marks destructive DROP, and flags ambiguous renames', () => {
    const v1: MigrateTable[] = [
      {
        table: 'orders',
        columns: [
          { name: 'id', field: 'id', sqlType: 'TEXT', nullable: false, primaryKey: true, unique: false },
          { name: 'amount_cents', field: 'amountCents', sqlType: 'NUMERIC(19, 2)', nullable: false, primaryKey: false, unique: false },
        ],
      },
    ]
    const v2: MigrateTable[] = [
      {
        table: 'orders',
        columns: [
          { name: 'id', field: 'id', sqlType: 'TEXT', nullable: false, primaryKey: true, unique: false },
          { name: 'total_cents', field: 'totalCents', sqlType: 'NUMERIC(19, 2)', nullable: false, primaryKey: false, unique: false },
        ],
      },
    ]
    const res = diffTablesToMigrationSql(v1, v2)
    expect(res.destructive).toContain('DROP COLUMN orders.amount_cents')
    expect(res.ambiguousRenames).toEqual([{ table: 'orders', dropped: ['amount_cents'], added: ['total_cents'] }])
    expect(res.upSql).toContain('REVIEW REQUIRED: ambiguous change on orders')
    expect(res.upSql).toContain('RENAME COLUMN "amount_cents" TO "total_cents"')
    expect(res.upSql).toContain('WARNING: DESTRUCTIVE change: dropping column orders.amount_cents')
    expect(res.downSql).toContain('DROP COLUMN "total_cents"')
    expect(res.downSql).toContain('ADD COLUMN "amount_cents"')
  })

  test('CLI `pangol migrate generate` writes up/down SQL files and blocks exit 0 on destructive change unless --allow-destructive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pangol-migrate-'))
    try {
      mkdirSync(join(dir, 'src'), { recursive: true })
      const installed = join(dir, 'node_modules/pangol')
      mkdirSync(installed, { recursive: true })
      cpSync(join(pkg, 'package.json'), join(installed, 'package.json'))
      execFileSync(process.execPath, [
        join(pkg, 'node_modules/typescript/bin/tsc'),
        '-p',
        join(pkg, 'tsconfig.build.json'),
        '--outDir',
        join(installed, 'dist'),
      ])

      writeFileSync(
        join(dir, 'src/models.ts'),
        `import { t } from 'pangol'\nexport const Invoice = t.model({ id: t.id(), total: t.money({ scale: 2 }), note: t.string().optional() }, { table: 'invoices', columns: { id: { primaryKey: true } } })\n`,
      )
      const m1 = await generateMigration({ root: dir, name: 'init', id: '20261204000001' })
      expect(m1).not.toBeNull()
      expect(existsSync(m1!.upFile)).toBe(true)
      expect(existsSync(m1!.downFile)).toBe(true)
      expect(m1!.upSql).toContain('CREATE TABLE "invoices"')
      expect(m1!.downSql).toContain('DROP TABLE IF EXISTS "invoices"')
      expect(m1!.destructive).toEqual([])

      // Now remove `note` and add `memo` (ambiguous + destructive)
      writeFileSync(
        join(dir, 'src/models.ts'),
        `import { t } from 'pangol'\nexport const Invoice = t.model({ id: t.id(), total: t.money({ scale: 2 }), memo: t.string().optional() }, { table: 'invoices', columns: { id: { primaryKey: true } } })\n`,
      )
      const out: string[] = []
      const err: string[] = []
      const code = await main(['migrate', 'generate', 'rename_note', '--root', dir], (s) => out.push(s), (s) => err.push(s))
      expect(code).toBe(1) // blocked without --allow-destructive
      expect(err.join('\n')).toContain('REVIEW REQUIRED')
      expect(err.join('\n')).toContain('Destructive migration detected')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
