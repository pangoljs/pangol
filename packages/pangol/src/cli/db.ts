/// <reference types="node" />
// `pangol db pull` & `pangol db diff` (SPEC sections 6, 13, 17).
// Reads Postgres/MySQL/SQLite (SQL DDL or live SQLite via node:sqlite / pg if installed),
// Prisma schemas, or Drizzle TypeScript schemas, and generates `src/models.gen.ts`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type TS from 'typescript'
import { Model } from '../schema.js'
import { toDef, type SchemaDef } from '../runtime/def.js'

export type DbSource = 'postgres' | 'mysql' | 'sqlite' | 'prisma' | 'drizzle'

export interface DbColumn {
  readonly name: string
  readonly field: string
  readonly kind: 'id' | 'uuid' | 'string' | 'int' | 'number' | 'bool' | 'money'
  readonly scale?: number
  readonly nullable: boolean
  readonly primaryKey: boolean
  readonly unique: boolean
  readonly private: boolean
  readonly defaultSql?: string
  readonly references?: { readonly table: string; readonly column: string }
}

export interface DbTable {
  readonly table: string
  readonly modelName: string
  readonly columns: readonly DbColumn[]
}

const SECRET_COL = /(?:^password|token|secret|hash)/i
const isSecretColumn = (name: string) => SECRET_COL.test(name)

function toCamel(name: string): string {
  return name.replace(/[_-]+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase())
}

function toPascal(name: string): string {
  const camel = toCamel(name)
  const singular = camel.endsWith('ies') ? camel.slice(0, -3) + 'y'
    : camel.endsWith('ses') ? camel.slice(0, -2)
      : camel.endsWith('s') && !camel.endsWith('ss') ? camel.slice(0, -1)
        : camel
  return singular.charAt(0).toUpperCase() + singular.slice(1)
}

function mapSqlType(raw: string, isPk: boolean, name: string): { kind: DbColumn['kind']; scale?: number } {
  const lower = raw.toLowerCase().trim()
  if (lower.includes('numeric') || lower.includes('decimal')) {
    const m = /\(\s*\d+\s*,\s*(\d+)\s*\)/.exec(lower)
    return { kind: 'money', scale: m ? Number(m[1]) : 2 }
  }
  if (lower.includes('uuid')) return { kind: 'uuid' }
  if (lower.includes('bigint') || lower === 'int8') return { kind: 'string' } // SPEC §6: bigint -> string
  if (lower.includes('bool')) return { kind: 'bool' }
  if (lower.includes('int') || lower === 'serial' || lower === 'smallserial') return isPk && (name === 'id' || name.endsWith('_id')) ? { kind: 'id' } : { kind: 'int' }
  if (lower.includes('real') || lower.includes('float') || lower.includes('double')) return { kind: 'number' }
  if (isPk && (name === 'id' || name.endsWith('_id'))) return { kind: 'id' }
  return { kind: 'string' }
}

// ---------------------------------------------------------------- parsers

export function parseSqlDdl(sql: string): DbTable[] {
  const tables: DbTable[] = []
  const cleaned = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  const tableRe = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:["`\[]?\w+["`\]]?\.)?["`\[]?(\w+)["`\]]?\s*\(([\s\S]*?)\)\s*;/gi
  for (const match of cleaned.matchAll(tableRe)) {
    const table = match[1] as string
    const body = match[2] as string
    const items = splitTopLevelComma(body)
    const columns: DbColumn[] = []
    const pkCols = new Set<string>()
    const fkMap = new Map<string, { table: string; column: string }>()

    for (const item of items) {
      const trimmed = item.trim()
      const pkMatch = /^(?:constraint\s+\S+\s+)?primary\s+key\s*\(([^)]+)\)/i.exec(trimmed)
      if (pkMatch) {
        for (const c of (pkMatch[1] as string).split(',')) pkCols.add(c.trim().replace(/["`\[]|["`\]]/g, ''))
        continue
      }
      const fkMatch = /^(?:constraint\s+\S+\s+)?foreign\s+key\s*\(\s*["`\[]?(\w+)["`\]]?\s*\)\s+references\s+["`\[]?(\w+)["`\]]?\s*\(\s*["`\[]?(\w+)["`\]]?\s*\)/i.exec(trimmed)
      if (fkMatch) {
        fkMap.set(fkMatch[1] as string, { table: fkMatch[2] as string, column: fkMatch[3] as string })
        continue
      }
      if (/^(?:constraint|unique|check|index|key)\b/i.test(trimmed)) continue
      const colMatch = /^["`\[]?(\w+)["`\]]?\s+((?:double\s+precision|character\s+varying|[a-zA-Z0-9_]+)(?:\s*\([^)]*\))?)(.*)$/i.exec(trimmed)
      if (!colMatch) continue
      const name = colMatch[1] as string
      const rawType = colMatch[2] as string
      const rest = colMatch[3] ?? ''
      const primaryKey = /\bprimary\s+key\b/i.test(rest) || pkCols.has(name)
      const nullable = !primaryKey && !/\bnot\s+null\b/i.test(rest)
      const unique = /\bunique\b/i.test(rest)
      const defMatch = /\bdefault\s+([^\s,]+(?:\([^)]*\))?)/i.exec(rest)
      const refMatch = /\breferences\s+["`\[]?(\w+)["`\]]?\s*\(\s*["`\[]?(\w+)["`\]]?\s*\)/i.exec(rest)
      const mapped = mapSqlType(rawType, primaryKey, name)
      columns.push({
        name,
        field: toCamel(name),
        kind: mapped.kind,
        ...(mapped.scale !== undefined && { scale: mapped.scale }),
        nullable,
        primaryKey,
        unique,
        private: isSecretColumn(name),
        ...(defMatch && { defaultSql: defMatch[1] as string }),
        ...(refMatch ? { references: { table: refMatch[1] as string, column: refMatch[2] as string } } : fkMap.has(name) ? { references: fkMap.get(name)! } : {}),
      })
    }
    tables.push({
      table,
      modelName: toPascal(table),
      columns: columns.map((c) => (pkCols.has(c.name) ? { ...c, primaryKey: true, nullable: false } : c)),
    })
  }
  return tables
}

function splitTopLevelComma(text: string): string[] {
  const out: string[] = []
  let depth = 0, start = 0, quote = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (quote !== '') {
      if (ch === quote && text[i - 1] !== '\\') quote = ''
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) { out.push(text.slice(start, i)); start = i + 1 }
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

export function parsePrismaSchema(prisma: string): DbTable[] {
  const tables: DbTable[] = []
  const modelRe = /model\s+(\w+)\s*\{([\s\S]*?)\}/g
  for (const match of prisma.matchAll(modelRe)) {
    const modelName = match[1] as string
    const body = match[2] as string
    let table = modelName
    const mapMatch = /@@map\(\s*"([^"]+)"\s*\)/.exec(body)
    if (mapMatch) table = mapMatch[1] as string
    const columns: DbColumn[] = []
    for (const line of body.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('@@')) continue
      const f = /^(\w+)\s+(\w+)(\?)?(\[\])?(.*)$/.exec(trimmed)
      if (!f) continue
      const field = f[1] as string, rawType = f[2] as string, opt = f[3] === '?', isArray = f[4] === '[]', attrs = f[5] ?? ''
      if (isArray || !['String', 'Int', 'Float', 'Boolean', 'Decimal', 'BigInt', 'DateTime', 'Json'].includes(rawType)) continue
      const colMap = /@map\(\s*"([^"]+)"\s*\)/.exec(attrs)
      const colName = colMap ? colMap[1] as string : field
      const primaryKey = /@id\b/.test(attrs)
      const unique = /@unique\b/.test(attrs)
      const defMatch = /@default\(([^)]+)\)/.exec(attrs)
      const isUuid = /@db\.Uuid\b/i.test(attrs) || (defMatch?.[1]?.includes('uuid') ?? false)
      const kind: DbColumn['kind'] = rawType === 'Decimal' ? 'money'
        : isUuid ? 'uuid'
          : rawType === 'Int' ? 'int'
            : rawType === 'Float' ? 'number'
              : rawType === 'Boolean' ? 'bool'
                : primaryKey && (field === 'id' || field.endsWith('Id')) ? 'id'
                  : 'string'
      columns.push({
        name: colName,
        field,
        kind,
        ...(kind === 'money' && { scale: 2 }),
        nullable: opt && !primaryKey,
        primaryKey,
        unique,
        private: isSecretColumn(colName) || isSecretColumn(field),
        ...(defMatch && { defaultSql: defMatch[1] as string }),
      })
    }
    tables.push({ table, modelName, columns })
  }
  return tables
}

export function parseDrizzleSchema(ts: typeof TS, source: string): DbTable[] {
  const sf = ts.createSourceFile('schema.ts', source, ts.ScriptTarget.Latest, true)
  const tables: DbTable[] = []
  const TABLE_FNS = new Set(['pgTable', 'sqliteTable', 'mysqlTable'])
  const visit = (node: TS.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer)) {
      const call = node.initializer
      const fnName = ts.isIdentifier(call.expression) ? call.expression.text : ''
      if (TABLE_FNS.has(fnName) && call.arguments.length >= 2) {
        const tableArg = call.arguments[0]
        const colsArg = call.arguments[1]
        if (tableArg && ts.isStringLiteral(tableArg) && colsArg && ts.isObjectLiteralExpression(colsArg)) {
          const table = tableArg.text
          const columns: DbColumn[] = []
          for (const prop of colsArg.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const field = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : ''
            if (field === '') continue
            const exprText = prop.initializer.getText(sf)
            const typeMatch = /^(?:pg|sqlite|mysql|\w+\.)?(uuid|serial|integer|int|bigint|boolean|numeric|decimal|real|doublePrecision|text|varchar|char|timestamp)\s*\(([^)]*)\)/i.exec(exprText)
            const baseCall = typeMatch ? typeMatch[1] as string : 'text'
            const colNameMatch = /['"]([^'"]+)['"]/.exec(typeMatch?.[2] ?? '')
            const colName = colNameMatch ? colNameMatch[1] as string : field
            const primaryKey = /\.primaryKey\s*\(/.test(exprText) || baseCall.toLowerCase() === 'serial'
            const nullable = !primaryKey && !/\.notNull\s*\(/.test(exprText)
            const unique = /\.unique\s*\(/.test(exprText)
            const mapped = mapSqlType(baseCall, primaryKey, colName)
            columns.push({
              name: colName,
              field,
              kind: mapped.kind,
              ...(mapped.scale !== undefined && { scale: mapped.scale }),
              nullable,
              primaryKey,
              unique,
              private: isSecretColumn(colName) || isSecretColumn(field),
            })
          }
          tables.push({ table, modelName: toPascal(node.name.text), columns })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return tables
}

async function openSqliteReadOnly(file: string): Promise<{ prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] }; close(): void }> {
  if ('Bun' in globalThis) {
    const mod = await import('bun:sqlite' as string) as {
      Database: new (path: string, opts?: { readonly?: boolean }) => {
        prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] }
        close(): void
      }
    }
    return new mod.Database(file, { readonly: true })
  }
  const mod = await import('node:sqlite' as string) as {
    DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => {
      prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] }
      close(): void
    }
  }
  return new mod.DatabaseSync(file, { readOnly: true })
}

async function introspectSqlite(file: string): Promise<DbTable[]> {
  const db = await openSqliteReadOnly(file)
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    const tables: DbTable[] = []
    for (const r of rows) {
      const table = String(r['name'])
      const cols = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all()
      const fks = db.prepare(`PRAGMA foreign_key_list(${JSON.stringify(table)})`).all()
      const fkMap = new Map(fks.map((fk) => [String(fk['from']), { table: String(fk['table']), column: String(fk['to']) }]))
      const columns: DbColumn[] = cols.map((c) => {
        const name = String(c['name'])
        const primaryKey = Number(c['pk']) > 0
        const nullable = !primaryKey && Number(c['notnull']) === 0
        const mapped = mapSqlType(String(c['type'] ?? 'text'), primaryKey, name)
        const dflt = c['dflt_value']
        const ref = fkMap.get(name)
        return {
          name,
          field: toCamel(name),
          kind: mapped.kind,
          ...(mapped.scale !== undefined && { scale: mapped.scale }),
          nullable,
          primaryKey,
          unique: false,
          private: isSecretColumn(name),
          ...(dflt !== null && dflt !== undefined && { defaultSql: String(dflt) }),
          ...(ref !== undefined && { references: ref }),
        }
      })
      tables.push({ table, modelName: toPascal(table), columns })
    }
    return tables
  } finally {
    db.close()
  }
}

async function introspectPostgres(root: string, url: string): Promise<DbTable[]> {
  let pgMod: { Client: new (opts: { connectionString: string }) => { connect(): Promise<void>; query(sql: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } }
  try {
    const resolved = createRequire(join(root, 'package.json')).resolve('pg')
    pgMod = (await import(pathToFileURL(resolved).href)) as typeof pgMod
  } catch {
    throw new Error('live Postgres introspection needs `pg` installed in your project (or pass --schema path/to/schema.sql)')
  }
  const client = new pgMod.Client({ connectionString: url })
  await client.connect()
  try {
    const res = await client.query(`
      SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default, numeric_scale
      FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position
    `)
    const grouped = new Map<string, DbColumn[]>()
    for (const row of res.rows) {
      const table = String(row['table_name'])
      const name = String(row['column_name'])
      const sqlType = String(row['udt_name'] === 'numeric' ? `numeric(10,${String(row['numeric_scale'] ?? 2)})` : row['data_type'])
      const mapped = mapSqlType(sqlType, name === 'id', name)
      const list = grouped.get(table) ?? []
      list.push({
        name,
        field: toCamel(name),
        kind: mapped.kind,
        ...(mapped.scale !== undefined && { scale: mapped.scale }),
        nullable: row['is_nullable'] === 'YES',
        primaryKey: name === 'id',
        unique: false,
        private: isSecretColumn(name),
        ...(row['column_default'] !== null && { defaultSql: String(row['column_default']) }),
      })
      grouped.set(table, list)
    }
    return [...grouped].map(([table, columns]) => ({ table, modelName: toPascal(table), columns }))
  } finally {
    await client.end()
  }
}

export async function loadDbTables(options: { root: string; from: DbSource; schema?: string; url?: string; ts: typeof TS }): Promise<DbTable[]> {
  const { root, from, schema, url, ts } = options
  if (from === 'prisma') {
    const file = join(root, schema ?? 'prisma/schema.prisma')
    if (!existsSync(file)) throw new Error(`Prisma schema not found: ${file}`)
    return parsePrismaSchema(readFileSync(file, 'utf8'))
  }
  if (from === 'drizzle') {
    const file = schema !== undefined ? join(root, schema)
      : ['src/db/schema.ts', 'drizzle/schema.ts', 'src/schema.ts'].map((p) => join(root, p)).find((p) => existsSync(p))
    if (file === undefined || !existsSync(file)) throw new Error('Drizzle schema file not found; pass --schema <path>')
    return parseDrizzleSchema(ts, readFileSync(file, 'utf8'))
  }
  if (schema !== undefined) {
    const file = join(root, schema)
    if (!existsSync(file)) throw new Error(`SQL schema file not found: ${file}`)
    return parseSqlDdl(readFileSync(file, 'utf8'))
  }
  if (from === 'sqlite' && url !== undefined) return introspectSqlite(url.startsWith('file:') ? url.slice(5) : url)
  if (from === 'postgres' && url !== undefined) return introspectPostgres(root, url)
  throw new Error(`pangol db pull --from ${from} requires --schema <file.sql> or --url <connection>`)
}

// ---------------------------------------------------------------- codegen & diff

function renderFieldSchema(c: DbColumn): string {
  let expr = c.kind === 'money' ? `t.money({ scale: ${c.scale ?? 2} })`
    : c.kind === 'id' ? 't.id()'
      : c.kind === 'uuid' ? 't.uuid()'
        : c.kind === 'int' ? 't.int()'
          : c.kind === 'number' ? 't.number()'
            : c.kind === 'bool' ? 't.bool()'
              : 't.string()'
  if (c.private) expr += '.private()'
  if (c.nullable) expr += '.optional()'
  return expr
}

export function renderModelsGen(tables: readonly DbTable[]): string {
  const lines = [
    '// Generated by `pangol db pull`. Do not edit this file directly.',
    "import { t } from 'pangol'",
    '',
  ]
  for (const tbl of tables) {
    lines.push(`export const ${tbl.modelName} = t.model({`)
    for (const col of tbl.columns) {
      lines.push(`  ${col.field}: ${renderFieldSchema(col)},`)
    }
    lines.push('}, {')
    lines.push(`  table: ${JSON.stringify(tbl.table)},`)
    lines.push('  columns: {')
    for (const col of tbl.columns) {
      const meta: Record<string, unknown> = { column: col.name }
      if (col.primaryKey) meta['primaryKey'] = true
      if (col.unique) meta['unique'] = true
      if (col.defaultSql !== undefined) meta['defaultSql'] = col.defaultSql
      if (col.references !== undefined) meta['references'] = col.references
      lines.push(`    ${col.field}: ${JSON.stringify(meta)},`)
    }
    lines.push('  },')
    lines.push('})', '')
  }
  return lines.join('\n')
}

export function writeModelsGen(root: string, tables: readonly DbTable[], outRel = 'src/models.gen.ts'): string {
  const file = join(root, outRel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, renderModelsGen(tables))
  return file
}

let dbImportSeq = 0

export async function diffModelsGen(root: string, tables: readonly DbTable[], modelsRel = 'src/models.gen.ts'): Promise<string[]> {
  const file = join(root, modelsRel)
  if (!existsSync(file)) return [`missing ${modelsRel} (run pangol db pull)`]
  const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}-${++dbImportSeq}`) as Record<string, unknown>
  const actualByTable = new Map<string, { name: string; def: SchemaDef }>()
  for (const [exportName, val] of Object.entries(mod)) {
    if (!(val instanceof Model)) continue
    const tableName = val.meta?.table ?? exportName
    actualByTable.set(tableName, { name: exportName, def: toDef(val, 'input') })
  }

  const diffs: string[] = []
  const expectedNames = new Set(tables.map((t) => t.table))
  for (const tbl of tables) {
    const found = actualByTable.get(tbl.table)
    if (found === undefined) { diffs.push(`+ missing table/model for "${tbl.table}" (${tbl.modelName})`); continue }
    const fieldMap = new Map(found.def.kind === 'object' ? found.def.fields : [])
    const expectedFields = new Set(tbl.columns.map((c) => c.field))
    for (const col of tbl.columns) {
      const cur = fieldMap.get(col.field)
      if (cur === undefined) { diffs.push(`+ ${tbl.table}.${col.field}: new column (${col.kind})`); continue }
      if (cur.kind !== col.kind) diffs.push(`~ ${tbl.table}.${col.field}: type changed (${cur.kind} -> ${col.kind})`)
      if (cur.optional !== col.nullable) diffs.push(`~ ${tbl.table}.${col.field}: nullable changed (${cur.optional} -> ${col.nullable})`)
      if (cur.private !== col.private) diffs.push(`~ ${tbl.table}.${col.field}: private changed (${cur.private} -> ${col.private})`)
    }
    for (const [field] of fieldMap) {
      if (!expectedFields.has(field)) diffs.push(`- ${tbl.table}.${field}: column removed in source`)
    }
  }
  for (const [table] of actualByTable) {
    if (!expectedNames.has(table)) diffs.push(`- ${table}: table removed in source`)
  }
  return diffs
}
