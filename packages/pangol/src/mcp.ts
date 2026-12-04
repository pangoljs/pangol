// Opt-in MCP server for pangol routes and documentation (SPEC section 16 & 17, v0.3).
// Every tool call routes through `app.fetch()`, never bypassing auth, owner, scope, validation or response filtering.
import { jsonSchema } from './cli/openapi.js'
import { isSchemaLike } from './runtime/def.js'
import type { App } from './runtime/app.js'

export interface McpToolSpec {
  readonly name: string
  readonly description: string
  readonly routeKey: string
  readonly inputSchema: Record<string, unknown>
}

export interface CreateMcpServerOptions {
  readonly routes: Readonly<Record<string, object>>
  readonly app: App
  readonly name?: string
  readonly version?: string
  /** When set, exposes a read-only `pangol_docs` tool returning matching sections of your llms.txt/docs. */
  readonly docs?: string
  /** Synthetic origin used when building Requests for `app.fetch()` (default `http://pangol.mcp`). */
  readonly baseUrl?: string
}

export interface McpCallContext {
  readonly headers?: HeadersInit
}

export interface McpServer {
  readonly tools: readonly McpToolSpec[]
  listTools(): readonly McpToolSpec[]
  handleMessage(message: unknown, context?: McpCallContext): Promise<Record<string, unknown> | null>
  handleRequest(request: Request): Promise<Response>
}

function defaultToolName(key: string): string {
  const space = key.indexOf(' ')
  const method = key.slice(0, space).toLowerCase()
  const path = key.slice(space + 1)
  const parts = path
    .split('/')
    .filter(Boolean)
    .map((s) => (s.startsWith(':') ? `by_${s.slice(1)}` : s.replace(/[^A-Za-z0-9_]/g, '_')))
  return [method, ...(parts.length > 0 ? parts : ['root'])].join('_')
}

function buildToolInputSchema(def: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  if (isSchemaLike(def['params'])) {
    properties['params'] = jsonSchema(def['params'], 'input')
    required.push('params')
  }
  if (isSchemaLike(def['query'])) {
    const qSchema = jsonSchema(def['query'], 'input')
    properties['query'] = qSchema
    if (Array.isArray(qSchema['required']) && qSchema['required'].length > 0) required.push('query')
  }
  if (isSchemaLike(def['body'])) {
    properties['body'] = jsonSchema(def['body'], 'input')
    required.push('body')
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 && { required }),
    additionalProperties: false,
  }
}

function materializePath(pathTemplate: string, params: Record<string, unknown>): string {
  return pathTemplate.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, name: string) => {
    const raw = params[name]
    if (raw === undefined || raw === null) throw new TypeError(`missing route parameter "${name}"`)
    return encodeURIComponent(String(raw))
  })
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result })
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })

function searchDocs(docs: string, query?: string): string {
  if (query === undefined || query.trim() === '') return docs
  const needle = query.trim().toLowerCase()
  const sections = docs.split(/(?=^##\s)/m)
  const matches = sections.filter((s) => s.toLowerCase().includes(needle))
  return matches.length > 0 ? matches.join('\n') : docs
}

/**
 * Expose routes explicitly opted in via `mcp: true` (or `mcp: { name, description }`) as an MCP server.
 * Non-opt-in routes are hidden from `tools/list` and rejected by `tools/call`.
 */
export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  const serverName = options.name ?? 'pangol-mcp'
  const serverVersion = options.version ?? '0.3.0'
  const baseUrl = (options.baseUrl ?? 'http://pangol.mcp').replace(/\/+$/, '')

  interface RegisteredTool {
    readonly spec: McpToolSpec
    readonly method: string
    readonly path: string
    readonly def: Readonly<Record<string, unknown>>
  }

  const byName = new Map<string, RegisteredTool>()
  const tools: McpToolSpec[] = []

  for (const [key, rawDef] of Object.entries(options.routes)) {
    const def = rawDef as Readonly<Record<string, unknown>>
    const mcpOpt = def['mcp']
    if (mcpOpt !== true && (typeof mcpOpt !== 'object' || mcpOpt === null)) continue
    const space = key.indexOf(' ')
    if (space <= 0) continue
    const method = key.slice(0, space)
    const path = key.slice(space + 1)
    const cfg = typeof mcpOpt === 'object' ? (mcpOpt as { readonly name?: string; readonly description?: string }) : {}
    const name = typeof cfg.name === 'string' && cfg.name !== '' ? cfg.name : defaultToolName(key)
    if (byName.has(name)) throw new Error(`createMcpServer: duplicate MCP tool name "${name}" (${key})`)
    const description =
      typeof cfg.description === 'string' && cfg.description !== ''
        ? cfg.description
        : typeof def['description'] === 'string' && def['description'] !== ''
          ? def['description']
          : key
    const spec: McpToolSpec = { name, description, routeKey: key, inputSchema: buildToolInputSchema(def) }
    byName.set(name, { spec, method, path, def })
    tools.push(spec)
  }

  if (typeof options.docs === 'string' && options.docs.length > 0 && !byName.has('pangol_docs')) {
    tools.push({
      name: 'pangol_docs',
      description: 'Search or read the single-page framework/API documentation (llms.txt).',
      routeKey: 'DOCS',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Optional keyword or section filter' } },
        additionalProperties: false,
      },
    })
  }

  async function callTool(name: string, args: Record<string, unknown>, context?: McpCallContext) {
    if (name === 'pangol_docs' && typeof options.docs === 'string') {
      const q = typeof args['query'] === 'string' ? args['query'] : undefined
      return { content: [{ type: 'text', text: searchDocs(options.docs, q) }], isError: false }
    }
    const entry = byName.get(name)
    if (entry === undefined) return { error: { code: -32601, message: `Unknown or non-MCP tool "${name}"` } }

    const params = (typeof args['params'] === 'object' && args['params'] !== null ? args['params'] : {}) as Record<string, unknown>
    const query = (typeof args['query'] === 'object' && args['query'] !== null ? args['query'] : {}) as Record<string, unknown>
    const hasBodySchema = isSchemaLike(entry.def['body'])
    const rawBodyArg = args['body']
    const bodyValue =
      rawBodyArg !== undefined
        ? rawBodyArg
        : hasBodySchema && !isSchemaLike(entry.def['params']) && !isSchemaLike(entry.def['query']) && Object.keys(args).length > 0
          ? args
          : undefined

    let resolvedPath: string
    try {
      resolvedPath = materializePath(entry.path, params)
    } catch (e) {
      return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
    }

    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) qs.set(k, String(v))
    }
    const queryString = qs.toString()
    const url = `${baseUrl}${resolvedPath}${queryString === '' ? '' : `?${queryString}`}`

    const headers = new Headers(context?.headers)
    if (bodyValue !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json')

    const req = new Request(url, {
      method: entry.method,
      headers,
      ...(bodyValue !== undefined && entry.method !== 'GET' && entry.method !== 'DELETE' && { body: JSON.stringify(bodyValue) }),
    })

    const res = await options.app.fetch(req)
    const text = await res.text()
    const isError = res.status >= 400
    let structured: unknown = undefined
    if (text !== '' && (res.headers.get('content-type') ?? '').includes('application/json')) {
      try { structured = JSON.parse(text) } catch { /* leave undefined */ }
    }
    return {
      content: [{ type: 'text', text: text === '' ? `HTTP ${res.status}` : text }],
      ...(structured !== undefined && { structuredContent: structured }),
      isError,
    }
  }

  async function handleMessage(message: unknown, context?: McpCallContext): Promise<Record<string, unknown> | null> {
    if (typeof message !== 'object' || message === null) return rpcError(null, -32600, 'Invalid Request')
    const msg = message as Record<string, unknown>
    const id = msg['id'] ?? null
    const method = msg['method']
    if (typeof method !== 'string') return rpcError(id, -32600, 'Missing method')

    if (method === 'notifications/initialized') return null
    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: serverVersion },
      })
    }
    if (method === 'ping') return rpcResult(id, {})
    if (method === 'tools/list') {
      return rpcResult(id, {
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      })
    }
    if (method === 'tools/call') {
      const p = (typeof msg['params'] === 'object' && msg['params'] !== null ? msg['params'] : {}) as Record<string, unknown>
      const toolName = p['name']
      if (typeof toolName !== 'string' || toolName === '') return rpcError(id, -32602, 'tools/call requires params.name')
      const args = (typeof p['arguments'] === 'object' && p['arguments'] !== null ? p['arguments'] : {}) as Record<string, unknown>
      const out = await callTool(toolName, args, context)
      if ('error' in out && out.error !== undefined) return rpcError(id, out.error.code, out.error.message)
      return rpcResult(id, out)
    }
    return rpcError(id, -32601, `Method not found: ${method}`)
  }

  async function handleRequest(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: { 'content-type': 'application/json' } })
    let body: unknown
    try { body = await request.json() } catch { return new Response(JSON.stringify(rpcError(null, -32700, 'Parse error')), { status: 400, headers: { 'content-type': 'application/json' } }) }
    const forward = new Headers()
    const auth = request.headers.get('authorization')
    const cookie = request.headers.get('cookie')
    if (auth !== null) forward.set('authorization', auth)
    if (cookie !== null) forward.set('cookie', cookie)
    const reply = await handleMessage(body, { headers: forward })
    if (reply === null) return new Response(null, { status: 202 })
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  return { tools, listTools: () => tools, handleMessage, handleRequest }
}
