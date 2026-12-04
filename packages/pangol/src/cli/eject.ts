/// <reference types="node" />
// `pangol eject --to hono` (SPEC sections 12, 13, 17, v0.3):
// Converts checked pangol routes into a standalone Hono project with self-contained strict parser,
// magic-byte checker, and response serializer/filter helpers.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { toDef, type SchemaDef } from '../runtime/def.js'
import { isSchemaLike } from '../runtime/def.js'
import type { CheckResult } from './check.js'

const STRICT_HELPER = `// Copied from pangol core during \`pangol eject --to hono\`.
export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
} as const

export function safeSegment(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 200 || v === '.' || v === '..') return false
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i)
    if (c < 0x20 || c === 0x7f || c === 47 || c === 92) return false
  }
  return true
}

export function detectMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-') return 'application/pdf'
  return null
}

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
export function parseStrictJson(text: string): unknown {
  const parsed = JSON.parse(text) as unknown
  const check = (v: unknown, depth: number): void => {
    if (depth > 32) throw new Error('json too deep')
    if (Array.isArray(v)) { for (const item of v) check(item, depth + 1); return }
    if (typeof v === 'object' && v !== null) {
      for (const k of Object.keys(v)) {
        if (FORBIDDEN.has(k)) throw new Error('forbidden key')
        check((v as Record<string, unknown>)[k], depth + 1)
      }
    }
  }
  check(parsed, 0)
  return parsed
}
`

const FILTER_HELPER = `// Compiled response filtering copied from pangol during \`pangol eject --to hono\`.
export function pickFields(value: unknown, keys: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => pickFields(item, keys))
  if (typeof value !== 'object' || value === null) return value
  const src = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of keys) if (k in src && src[k] !== undefined) out[k] = src[k]
  return out
}
`

function responseKeys(def: SchemaDef | undefined): string[] | null {
  if (def === undefined) return null
  if (def.kind === 'object') return def.fields.filter(([, f]) => !f.private).map(([name]) => name)
  if (def.kind === 'array' && def.item.kind === 'object') return def.item.fields.filter(([, f]) => !f.private).map(([name]) => name)
  return null
}

export function renderEjectedHono(result: CheckResult, title = 'ejected-api'): Record<string, string> {
  const routeLines: string[] = [
    '// Ejected from pangol via `pangol eject --to hono`.',
    '// WARNING: Future changes here are NOT guarded by `pangol check`, `owner` enforcement, or `pangol diff`.',
    "import { Hono } from 'hono'",
    "import { SECURITY_HEADERS, parseStrictJson, safeSegment } from './lib/strict.js'",
    "import { pickFields } from './lib/filter.js'",
    '',
    'export const app = new Hono()',
    'app.use("*", async (c, next) => {',
    '  await next()',
    '  for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v)',
    '})',
    '',
  ]

  for (const { key, file, definition: d } of result.routes) {
    const space = key.indexOf(' ')
    const method = key.slice(0, space).toLowerCase()
    const path = key.slice(space + 1)
    const keys = isSchemaLike(d['response']) ? responseKeys(toDef(d['response'], 'output')) : null
    const isEmpty = isSchemaLike(d['response']) && toDef(d['response'], 'output').kind === 'empty'
    routeLines.push(`// Source route: ${file} (auth: ${JSON.stringify(d['auth'])})`)
    routeLines.push(`app.${method}(${JSON.stringify(path)}, async (c) => {`)
    if (d['auth'] !== 'public') {
      routeLines.push('  const authHeader = c.req.header("authorization")')
      routeLines.push('  if (!authHeader) return c.json({ error: "unauthorized" }, 401)')
    }
    if (path.includes('/:')) {
      routeLines.push('  for (const v of Object.values(c.req.param())) if (!safeSegment(v)) return c.json({ error: "invalid param" }, 400)')
    }
    if (d['body'] !== undefined) {
      routeLines.push('  let body: unknown')
      routeLines.push('  try { body = parseStrictJson(await c.req.text()) } catch { return c.json({ error: "invalid json" }, 400) }')
      routeLines.push('  void body')
    }
    routeLines.push(`  // TODO: migrate handler logic from ${file}`)
    if (isEmpty) routeLines.push('  return c.body(null, 204)')
    else if (keys !== null) routeLines.push(`  return c.json(pickFields({}, ${JSON.stringify(keys)}))`)
    else routeLines.push('  return c.json({})')
    routeLines.push('})', '')
  }

  const readme = `# ${title} (Ejected to Hono)

> **Warning:** This code was generated by \`pangol eject --to hono\`.
> Copied helpers in \`lib/strict.ts\` and \`lib/filter.ts\` preserve strict parsing and response
> field filtering for existing routes, **but future edits will no longer be checked by \`pangol check\`,
> \`owner\` build rules, or \`pangol diff\`.**
`

  const pkg = JSON.stringify({
    name: title,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { start: 'node --import tsx server.ts' },
    dependencies: { hono: '^4.0.0', '@hono/node-server': '^1.0.0' },
  }, null, 2) + '\n'

  const server = `import { serve } from '@hono/node-server'
import { app } from './routes.js'

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) })
`

  return {
    'README.md': readme,
    'package.json': pkg,
    'lib/strict.ts': STRICT_HELPER,
    'lib/filter.ts': FILTER_HELPER,
    'routes.ts': routeLines.join('\n'),
    'server.ts': server,
  }
}

export function writeEjectedHono(root: string, result: CheckResult, outDir = '.pangol/ejected-hono', title?: string): string {
  const target = join(root, outDir)
  const files = renderEjectedHono(result, title)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(target, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return target
}
