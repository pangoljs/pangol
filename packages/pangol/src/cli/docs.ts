// Single-page documentation & `llms.txt` generator (SPEC section 16).
// Every framework code block uses valid `pangol` syntax and is verified by `pangol check`.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { toDef } from '../runtime/def.js'
import type { CheckResult, LoadedRoute } from './check.js'

export interface DocCodeExamples {
  readonly auth?: string
  readonly routes: readonly { readonly file: string; readonly code: string }[]
}

export const FRAMEWORK_LLMS_GUIDE = `# pangol — Single-Page Reference (llms.txt)

pangol is a TypeScript backend framework with zero core runtime dependencies where common security bugs fail build checks before startup.

## Core Rules (SPEC)
1. **1 file = 1 route**: place routes in \`src/routes/<path>.<method>.ts\` (e.g. \`src/routes/orders.post.ts\`, \`src/routes/orders._id.get.ts\`).
2. **Always use \`route({ ... })\`**: every route MUST declare \`auth\` and \`response\`.
3. **Owner checks**: any route with \`:param\` and non-public \`auth\` MUST define \`load\` + \`owner: (c, resource) => boolean\` (or explicitly \`owner: 'none'\` / \`owner: 'query'\`). Owner failures always return **404**, never 403.
4. **Private fields**: never expose \`.private()\` model/object fields in \`response\`.
5. **Money**: never use \`t.number()\` or \`t.int()\` for prices/amounts/balances; always use \`t.money({ scale: 2 })\`.
6. **Agent scopes & opt-in MCP**: set \`auth: { permission: '...', scope: '...' }\` for narrowed agent tokens (\`issueAgentToken\` / \`verifyAgentToken\`), and opt routes into MCP via \`mcp: true\` or \`mcp: { name, description }\` with \`createMcpServer\` from \`pangol/mcp\`.
7. **Always run check**: run \`pangol check\` and \`pangol diff\` before finishing changes.

## Verified Starter Auth (\`src/auth.ts\`)

\`\`\`ts file="src/auth.ts"
import { defineAuth, verifyAgentToken } from 'pangol'

export const auth = defineAuth({
  from: 'bearer',
  async resolve(req) {
    if (req.credential.startsWith('pangol_at_')) {
      return await verifyAgentToken(req.credential, process.env['AGENT_SECRET'] ?? 'dev-secret-at-least-16')
    }
    return req.credential === 'user-token'
      ? { id: 'user-1', permissions: ['orders:read', 'orders:write'] }
      : null
  },
})

export default auth
\`\`\`

## Verified Starter Routes

\`\`\`ts file="src/routes/orders.post.ts"
import { route, t } from 'pangol'

export default route({
  auth: { permission: 'orders:write', scope: 'orders:write' },
  idempotent: true,
  mcp: { name: 'create_order', description: 'Create an order' },
  body: t.object({
    item: t.string({ min: 1, max: 120 }),
    total: t.money({ scale: 2, min: '0.01' }),
  }),
  response: t.object({
    id: t.id(),
    item: t.string(),
    total: t.money({ scale: 2 }),
  }),
  handler(c) {
    return c.created({ id: 'ord_1', item: c.body.item, total: c.body.total })
  },
})
\`\`\`

\`\`\`ts file="src/routes/orders/[id].get.ts"
import { route, t } from 'pangol'

const STORE = new Map<string, { id: string; ownerId: string; total: string }>([
  ['ord_1', { id: 'ord_1', ownerId: 'user-1', total: '12.50' }],
])

export default route({
  auth: 'user',
  params: t.object({ id: t.id() }),
  response: t.object({ id: t.id(), total: t.money({ scale: 2 }) }),
  load: (c) => STORE.get(c.params.id),
  owner: (c, order) => order.ownerId === c.user.id,
  handler: (c) => ({ id: c.resource.id, total: c.resource.total }),
})
\`\`\`

## CLI Commands (v0.3)
- \`pangol check [--manifest .pangol/manifest.json]\`
- \`pangol build [--runtime node|bun|fetch|workers]\`
- \`pangol diff <base> [<head>] [--fail-on high|medium]\`
- \`pangol openapi\`
- \`pangol db pull --from postgres|mysql|sqlite|prisma|drizzle\`
- \`pangol db diff --from ...\`
- \`pangol migrate generate <name>\`
- \`pangol eject --to hono\`
- \`pangol docs [--out llms.txt]\`
`

function summarizeRoute(r: LoadedRoute): string {
  const d = r.definition
  const auth = typeof d['auth'] === 'object' && d['auth'] !== null ? JSON.stringify(d['auth']) : String(d['auth'])
  const parts: string[] = [`- \`${r.key}\` (\`${r.file}\`) — auth: \`${auth}\``]
  if (d['mcp'] === true || (typeof d['mcp'] === 'object' && d['mcp'] !== null)) {
    const mcpName = typeof d['mcp'] === 'object' && typeof (d['mcp'] as { name?: unknown }).name === 'string'
      ? (d['mcp'] as { name: string }).name
      : 'auto'
    parts.push(`  - mcp: \`${mcpName}\``)
  }
  if (typeof d['description'] === 'string') parts.push(`  - ${d['description']}`)
  for (const field of ['params', 'query', 'body', 'response'] as const) {
    if (d[field] === undefined) continue
    try {
      const def = toDef(d[field], field === 'response' ? 'output' : 'input')
      if (def.kind === 'object' || def.kind === 'multipart') {
        const names = def.fields.map(([k, f]) => `${k}:${f.kind}${f.optional ? '?' : ''}`).join(', ')
        parts.push(`  - ${field}: { ${names} }`)
      } else {
        parts.push(`  - ${field}: ${def.kind}`)
      }
    } catch {
      parts.push(`  - ${field}: schema`)
    }
  }
  return parts.join('\n')
}

export function renderLlmsTxt(options: {
  readonly title?: string
  readonly version?: string
  readonly result?: CheckResult
} = {}): string {
  const sections: string[] = [FRAMEWORK_LLMS_GUIDE.trimEnd()]
  if (options.result !== undefined && options.result.routes.length > 0) {
    const title = options.title ?? 'Project'
    const version = options.version ? ` v${options.version}` : ''
    sections.push(
      `## Project API Routes (${title}${version})\n\n${options.result.routes.map(summarizeRoute).join('\n')}`,
    )
  }
  return sections.join('\n\n') + '\n'
}

export function writeLlmsTxt(root: string, content: string, outRel = 'llms.txt'): string {
  const file = join(root, outRel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

export function hasProjectRoutes(root: string, routesRel = 'src/routes'): boolean {
  return existsSync(join(root, routesRel))
}

/** Extract `file="..."` fenced TypeScript blocks from `llms.txt` so tests/CI can verify them with `pangol check`. */
export function extractDocCodeExamples(markdown: string): DocCodeExamples {
  const blockRe = /```ts\s+file="([^"]+)"\r?\n([\s\S]*?)```/g
  let auth: string | undefined
  const routes: { file: string; code: string }[] = []
  for (const m of markdown.matchAll(blockRe)) {
    const file = m[1] as string
    const code = m[2] as string
    if (file === 'src/auth.ts' || file.endsWith('/auth.ts')) auth = code
    else if (file.startsWith('src/routes/')) routes.push({ file, code })
  }
  return { ...(auth !== undefined && { auth }), routes }
}
