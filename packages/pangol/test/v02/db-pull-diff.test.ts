/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseDrizzleSchema, parsePrismaSchema, parseSqlDdl, renderModelsGen } from '../../src/cli/db.js'

const pkg = fileURLToPath(new URL('../..', import.meta.url))
async function openSqliteRw(path: string): Promise<{ exec(sql: string): void; close(): void }> {
  if ('Bun' in globalThis) {
    const mod = await import('bun:sqlite' as string) as { Database: new (p: string) => { exec(sql: string): void; close(): void } }
    return new mod.Database(path)
  }
  const mod = await import('node:sqlite' as string) as { DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void } }
  return new mod.DatabaseSync(path)
}
let project = ''

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'pangol-db-'))
  const installed = join(project, 'node_modules/pangol')
  mkdirSync(installed, { recursive: true })
  cpSync(join(pkg, 'package.json'), join(installed, 'package.json'))
  execFileSync(process.execPath, [join(pkg, 'node_modules/typescript/bin/tsc'), '-p', join(pkg, 'tsconfig.build.json'), '--outDir', join(installed, 'dist')])
  symlinkSync(join(pkg, 'node_modules/typescript'), join(project, 'node_modules/typescript'), 'dir')
  writeFileSync(join(project, 'package.json'), '{ "name": "db-app", "type": "module" }')
}, 60_000)

afterAll(() => {
  if (project !== '') rmSync(project, { recursive: true, force: true })
})

describe('v0.2 db pull & db diff parsers', () => {
  it('parses SQL DDL: numeric->t.money, bigint->t.string, password/token/secret/hash->.private(), metadata preserved', () => {
    const tables = parseSqlDdl(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        api_token TEXT,
        balance NUMERIC(12, 2) NOT NULL DEFAULT '0.00',
        total_events BIGINT NOT NULL
      );
      CREATE TABLE orders (
        id UUID PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        amount DECIMAL(10, 3) NOT NULL
      );
    `)
    expect(tables.map((t) => t.modelName)).toEqual(['User', 'Order'])
    const gen = renderModelsGen(tables)
    expect(gen).toContain('passwordHash: t.string().private(),')
    expect(gen).toContain('apiToken: t.string().private().optional(),')
    expect(gen).toContain('balance: t.money({ scale: 2 }),')
    expect(gen).toContain('totalEvents: t.string(),')
    expect(gen).toContain('amount: t.money({ scale: 3 }),')
    expect(gen).toContain('"references":{"table":"users","column":"id"}')
  })

  it('parses Prisma and Drizzle schemas', () => {
    const prisma = parsePrismaSchema(`
      model Account {
        id           String  @id
        secretKey    String  @map("secret_key")
        balance      Decimal
        eventsCount  BigInt
        note         String?
        @@map("accounts")
      }
    `)
    expect(prisma[0]?.table).toBe('accounts')
    expect(prisma[0]?.columns.find((c) => c.field === 'secretKey')?.private).toBe(true)
    expect(prisma[0]?.columns.find((c) => c.field === 'balance')?.kind).toBe('money')
    expect(prisma[0]?.columns.find((c) => c.field === 'eventsCount')?.kind).toBe('string')

    const drizzle = parseDrizzleSchema(ts, `
      import { pgTable, text, numeric, bigint, uuid } from 'drizzle-orm/pg-core'
      export const invoices = pgTable('invoices', {
        id: uuid('id').primaryKey(),
        total: numeric('total').notNull(),
        seq: bigint('seq').notNull(),
        webhookSecret: text('webhook_secret').notNull(),
      })
    `)
    expect(drizzle[0]?.modelName).toBe('Invoice')
    expect(drizzle[0]?.columns.find((c) => c.field === 'total')?.kind).toBe('money')
    expect(drizzle[0]?.columns.find((c) => c.field === 'webhookSecret')?.private).toBe(true)
  })

  it('CLI db pull and db diff work on SQL DDL and live SQLite databases', async () => {
    const bin = join(project, 'node_modules/pangol/dist/cli/main.js')
    const run = (...args: string[]) => {
      try {
        const out = execFileSync(process.execPath, [bin, ...args], { cwd: project, encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } })
        return { code: 0, out }
      } catch (e: unknown) {
        const err = e as { status?: number; stdout?: string; stderr?: string }
        return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
      }
    }

    const dbPath = join(project, 'app.sqlite')
    const db = await openSqliteRw(dbPath)
    db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL, price NUMERIC(10, 2) NOT NULL, secret_note TEXT);')
    db.close()

    const pulled = run('db', 'pull', '--from', 'sqlite', '--url', dbPath)
    expect(pulled.code, pulled.out).toBe(0)
    const gen = readFileSync(join(project, 'src/models.gen.ts'), 'utf8')
    expect(gen).toContain('export const Item = t.model({')
    expect(gen).toContain('secretNote: t.string().private().optional()')

    expect(run('db', 'diff', '--from', 'sqlite', '--url', dbPath).code).toBe(0)

    // Modify DB -> db diff detects drift and exits 1!
    const db2 = await openSqliteRw(dbPath)
    db2.exec('ALTER TABLE items ADD COLUMN stock INTEGER;')
    db2.close()
    const drifted = run('db', 'diff', '--from', 'sqlite', '--url', dbPath)
    expect(drifted.code).toBe(1)
    expect(drifted.out).toContain('items.stock')
  })
})
