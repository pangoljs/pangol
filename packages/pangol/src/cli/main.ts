#!/usr/bin/env node
/// <reference types="node" />
// The `pangol` command (SPEC section 13). Exit codes: 0 passed, 1 problems found, 2 wrong usage.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type TS from 'typescript'
import type { Runtime } from '../config.js'
import { canImportTypeScript, enableTypeScriptImports } from './load.js'
import type { Manifest } from './manifest.js'

const USAGE = `Usage: pangol <command> [options]

Commands:
  check [--manifest <file>]   check every route in src/routes (SPEC section 9); write the manifest
  routes                      check, then list each route with its auth and owner
  build [--runtime <r>]       check, then write .pangol/routes.ts, api.d.ts and server.ts
  dev [port]                  check, build and watch src/ for changes
  serve [port]                check, build and run the compiled server
  openapi                     check, then print an OpenAPI 3.1 document of every route (SPEC section 11)
  diff <base> [<head>]        security changes between two manifests (SPEC section 10):
                                diff base.json head.json   two manifest files
                                diff main                  git revision vs the working tree
                                diff main..HEAD            two git revisions
  db pull --from <src>        introspect Postgres/MySQL/SQLite/Prisma/Drizzle -> src/models.gen.ts
  db diff --from <src>        check src/models.gen.ts against DB/schema (exit 1 on drift)
  migrate generate <name>     generate reviewable SQL up/down migrations from t.model() definitions
  eject --to hono             export routes into standalone Hono code with copied safety helpers
  docs [--out llms.txt]       generate single-page AI/human documentation (llms.txt)

Options:
  --root <dir>                project folder (default: current folder)
  --routes <dir>              routes folder, relative to the root (default: src/routes)
  --auth <file>               auth module, relative to the root (default: src/auth.ts if it exists)
  --runtime node|bun|fetch|workers  target runtime for build/dev/serve
  --from <source>             db source: postgres, mysql, sqlite, prisma, drizzle
  --schema <file>             schema SQL / Prisma / Drizzle file for db pull/diff
  --models <file>             models file for migrate generate (default: src/models.ts)
  --url <conn>                database connection string or sqlite file path
  --out <file>                output path for generated files
  --allow-destructive         exit 0 when migrate generate produces destructive SQL
  --format text|markdown      diff output (default: text)
  --json <file>               also write the diff as JSON
  --fail-on high|medium       exit 1 when the diff has changes at this level or above
  --help, --version`

class UsageError extends Error {}

interface Args {
  command: string
  subcommand?: string
  root: string
  positional: string[]
  routes?: string
  auth?: string
  runtime?: Runtime
  manifest?: string
  from?: string
  schema?: string
  models?: string
  url?: string
  out?: string
  to?: string
  allowDestructive?: boolean
  format: 'text' | 'markdown'
  json?: string
  failOn?: 'high' | 'medium'
}

const FLAGS: Readonly<Record<string, readonly string[]>> = {
  check: ['--root', '--routes', '--auth', '--manifest'],
  routes: ['--root', '--routes', '--auth'],
  build: ['--root', '--routes', '--auth', '--runtime'],
  dev: ['--root', '--routes', '--auth', '--runtime'],
  serve: ['--root', '--routes', '--auth', '--runtime'],
  openapi: ['--root', '--routes', '--auth'],
  diff: ['--root', '--routes', '--auth', '--format', '--json', '--fail-on'],
  'db pull': ['--root', '--from', '--schema', '--url', '--out'],
  'db diff': ['--root', '--from', '--schema', '--url', '--out'],
  'migrate generate': ['--root', '--models', '--out', '--allow-destructive'],
  eject: ['--root', '--routes', '--auth', '--to', '--out'],
  docs: ['--root', '--routes', '--auth', '--out'],
}

function parseArgs(argv: readonly string[]): Args | 'help' | 'version' {
  if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) return 'help'
  if (argv.includes('--version')) return 'version'
  let [command = '', ...rest] = argv
  let subcommand: string | undefined
  if (command === 'db') {
    subcommand = rest.shift()
    if (subcommand !== 'pull' && subcommand !== 'diff') throw new UsageError(`unknown db subcommand "${subcommand ?? ''}"`)
    command = `db ${subcommand}`
  } else if (command === 'migrate') {
    subcommand = rest.shift()
    if (subcommand !== 'generate') throw new UsageError(`unknown migrate subcommand "${subcommand ?? ''}"`)
    command = 'migrate generate'
  }
  const allowed = FLAGS[command]
  if (allowed === undefined) throw new UsageError(`unknown command "${command}"`)
  const args: Args = { command, ...(subcommand !== undefined && { subcommand }), root: process.cwd(), positional: [], format: 'text' }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] as string
    if (!flag.startsWith('--')) { args.positional.push(flag); continue }
    if (!allowed.includes(flag)) throw new UsageError(`unknown option "${flag}" for ${command}`)
    if (flag === '--allow-destructive') { args.allowDestructive = true; continue }
    const value = rest[++i]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`)
    if (flag === '--root') args.root = resolve(value)
    else if (flag === '--routes') args.routes = value
    else if (flag === '--auth') args.auth = value
    else if (flag === '--manifest') args.manifest = value
    else if (flag === '--from') args.from = value
    else if (flag === '--schema') args.schema = value
    else if (flag === '--models') args.models = value
    else if (flag === '--url') args.url = value
    else if (flag === '--out') args.out = value
    else if (flag === '--to') args.to = value
    else if (flag === '--json') args.json = value
    else if (flag === '--runtime') {
      if (value !== 'node' && value !== 'bun' && value !== 'fetch' && value !== 'workers') throw new UsageError('--runtime is node, bun, fetch or workers')
      args.runtime = value
    } else if (flag === '--format') {
      if (value !== 'text' && value !== 'markdown') throw new UsageError('--format is text or markdown')
      args.format = value
    } else {
      if (value !== 'high' && value !== 'medium') throw new UsageError('--fail-on is high or medium')
      args.failOn = value
    }
  }
  const expected = command === 'diff' ? [1, 2]
    : (command === 'dev' || command === 'serve') ? [0, 1]
      : command === 'migrate generate' ? [1]
        : [0]
  if (!expected.includes(args.positional.length)) {
    throw new UsageError(
      command === 'diff' ? 'diff needs a base: a manifest file, a git revision, or base..head'
        : command === 'migrate generate' ? 'migrate generate needs a <name> argument'
          : (command === 'dev' || command === 'serve') ? `${command} takes at most one [port] argument`
            : `${command} takes no arguments, got "${args.positional[0]}"`,
    )
  }
  return args
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  if (!/^[0-9]{1,5}$/.test(raw)) throw new UsageError(`invalid port "${raw}"`)
  const n = Number(raw)
  if (n > 65535) throw new UsageError(`invalid port "${raw}"`)
  return n
}

/** TypeScript from the project first (it is a peer dependency), else wherever pangol can find it. */
async function loadTypeScript(root: string): Promise<typeof TS> {
  try {
    const path = createRequire(join(root, 'package.json')).resolve('typescript')
    return ((await import(pathToFileURL(path).href)) as { default: typeof TS }).default
  } catch {
    try { return ((await import('typescript')) as { default: typeof TS }).default } catch {
      throw new UsageError('pangol check needs the typescript package: npm install -D typescript')
    }
  }
}

/** Title and version for the OpenAPI document, from the project's package.json. */
function projectInfo(root: string): { title: string; version: string } {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
    return { title: typeof pkg.name === 'string' ? pkg.name : 'API', version: typeof pkg.version === 'string' ? pkg.version : '0.0.0' }
  } catch { return { title: 'API', version: '0.0.0' } }
}

const authLabel = (a: unknown) => {
  if (typeof a !== 'object' || a === null) return String(a)
  const obj = a as { permission?: unknown; scope?: unknown }
  return [
    typeof obj.permission === 'string' ? `permission:${obj.permission}` : '',
    typeof obj.scope === 'string' ? `scope:${obj.scope}` : '',
  ].filter(Boolean).join(',')
}
const ownerLabel = (o: unknown) => (typeof o === 'function' ? 'function' : o === undefined ? '-' : String(o))

function table(rows: readonly (readonly string[])[]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length))) ?? []
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join('  ')).join('\n')
}

export async function main(argv: readonly string[], out = (s: string) => console.log(s), err = (s: string) => console.error(s)): Promise<number> {
  let args: ReturnType<typeof parseArgs>
  let port: number | undefined
  try {
    args = parseArgs(argv)
    if (typeof args === 'object' && (args.command === 'dev' || args.command === 'serve')) port = parsePort(args.positional[0])
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    err(`pangol: ${e.message}\n\n${USAGE}`)
    return 2
  }
  if (args === 'help') { out(USAGE); return 0 }
  if (args === 'version') {
    const { version } = await import('../index.js')
    out(version)
    return 0
  }
  let ts: typeof TS
  try { ts = await loadTypeScript(args.root) } catch (e) { err(`pangol: ${(e as Error).message}`); return 2 }
  if (!canImportTypeScript()) err(`pangol: Node ${process.version} cannot import .ts files; use Node 22.18+ or Bun`)
  enableTypeScriptImports()
  const { check, formatFindings } = await import('./check.js')
  const { buildManifest } = await import('./manifest.js')
  const checkAt = (root: string) => check({ root, ts, ...(args.routes !== undefined && { routes: args.routes }), ...(args.auth !== undefined && { auth: args.auth }) })

  if (args.command === 'db pull' || args.command === 'db diff') {
    const from = args.from
    if (from !== 'postgres' && from !== 'mysql' && from !== 'sqlite' && from !== 'prisma' && from !== 'drizzle') {
      err('pangol db: --from must be postgres, mysql, sqlite, prisma or drizzle')
      return 2
    }
    const { diffModelsGen, loadDbTables, writeModelsGen } = await import('./db.js')
    try {
      const tables = await loadDbTables({
        root: args.root,
        from,
        ts,
        ...(args.schema !== undefined && { schema: args.schema }),
        ...(args.url !== undefined && { url: args.url }),
      })
      if (args.command === 'db pull') {
        const written = writeModelsGen(args.root, tables, args.out)
        out(`✓ ${tables.length} model(s) written to ${written}`)
        return 0
      }
      const diffs = await diffModelsGen(args.root, tables, args.out)
      if (diffs.length === 0) {
        out('✓ Database schema matches generated models.')
        return 0
      }
      err(diffs.join('\n'))
      return 1
    } catch (e) {
      err(`pangol ${args.command}: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  if (args.command === 'migrate generate') {
    const { generateMigration } = await import('./migrate.js')
    try {
      const mig = await generateMigration({
        root: args.root,
        name: args.positional[0] as string,
        ...(args.models !== undefined && { models: args.models }),
        ...(args.out !== undefined && { outDir: args.out }),
      })
      if (mig === null) {
        out('✓ No model changes detected.')
        return 0
      }
      out(`✓ Generated migration ${mig.id}_${mig.name} (.up.sql / .down.sql)`)
      for (const amb of mig.ambiguousRenames) {
        err(`⚠ REVIEW REQUIRED on ${amb.table}: ambiguous dropped [${amb.dropped.join(', ')}] and added [${amb.added.join(', ')}] — rename or drop+add?`)
      }
      if (mig.destructive.length > 0 && args.allowDestructive !== true) {
        err(`✖ Destructive migration detected:\n  - ${mig.destructive.join('\n  - ')}\nReview the generated SQL files or pass --allow-destructive to exit 0.`)
        return 1
      }
      return 0
    } catch (e) {
      err(`pangol migrate generate: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
  }

  if (args.command === 'docs') {
    const { hasProjectRoutes, renderLlmsTxt, writeLlmsTxt } = await import('./docs.js')
    let result: Awaited<ReturnType<typeof checkAt>> | undefined
    if (hasProjectRoutes(args.root, args.routes)) {
      result = await checkAt(args.root)
      if (result.findings.length > 0) {
        err(formatFindings(result.findings))
        return 1
      }
    }
    const info = projectInfo(args.root)
    const content = renderLlmsTxt({ title: info.title, version: info.version, ...(result !== undefined && { result }) })
    if (args.out !== undefined) {
      const file = writeLlmsTxt(args.root, content, args.out)
      out(`✓ Wrote ${file}`)
    } else {
      out(content.trimEnd())
    }
    return 0
  }

  if (args.command === 'diff') {
    const { atRevision } = await import('./git.js')
    const { diff, failed, formatDiff } = await import('./diff.js')
    // A manifest of the project at `root`. Problems are reported, but the diff still shows what changed.
    const manifestAt = async (root: string, label: string) => {
      const result = await checkAt(root)
      if (result.findings.length > 0) err(`pangol: ${label} has ${result.findings.length} check problem(s); run pangol check there\n`)
      return buildManifest(ts, root, result)
    }
    const load = async (spec: string, label: string): Promise<Manifest> => {
      if (spec.endsWith('.json')) return JSON.parse(readFileSync(resolve(spec), 'utf8')) as Manifest
      return atRevision(args.root, spec, (root) => manifestAt(root, label))
    }
    const [first = '', second] = args.positional
    let base: Manifest, head: Manifest
    try {
      if (second !== undefined) [base, head] = [await load(first, first), await load(second, second)]
      else if (first.includes('..') && !first.endsWith('.json')) {
        const [from = '', to = ''] = first.split('..')
        ;[base, head] = [await load(from, from), await load(to || 'HEAD', to || 'HEAD')]
      } else [base, head] = [await load(first, first), await manifestAt(args.root, 'the working tree')]
    } catch (e) {
      err(`pangol: ${e instanceof Error ? e.message : String(e)}`)
      return 2
    }
    const changes = diff(base, head)
    out(formatDiff(changes, args.format))
    if (args.json !== undefined) writeFileSync(args.json, JSON.stringify(changes, null, 2) + '\n')
    return failed(changes, args.failOn) ? 1 : 0
  }

  const result = await checkAt(args.root)
  if (args.manifest !== undefined) writeFileSync(args.manifest, JSON.stringify(buildManifest(ts, args.root, result), null, 2) + '\n')
  if (result.findings.length > 0) {
    err(formatFindings(result.findings))
    err(`\n${result.findings.length} problem(s) in ${result.routes.length} route(s).`)
    return 1
  }
  if (result.warnings !== undefined && result.warnings.length > 0) {
    err(formatFindings(result.warnings))
  }
  if (args.command === 'eject') {
    if (args.to !== 'hono') { err('pangol eject: --to hono is the supported target'); return 2 }
    const { writeEjectedHono } = await import('./eject.js')
    const dir = writeEjectedHono(args.root, result, args.out, projectInfo(args.root).title)
    out(`✓ Ejected ${result.routes.length} route(s) to ${dir} (note: build-time check/diff no longer guard future edits)`)
  } else if (args.command === 'openapi') {
    const { openApi } = await import('./openapi.js')
    out(JSON.stringify(openApi(result, ts, projectInfo(args.root)), null, 2))
  } else if (args.command === 'routes') {
    out(table([['ROUTE', 'AUTH', 'OWNER', 'FILE'], ...result.routes.map((r) => [r.key, authLabel(r.definition['auth']), ownerLabel(r.definition['owner']), r.file])]))
  } else if (args.command === 'build' || args.command === 'dev' || args.command === 'serve') {
    const { findProjectFile, importExtension, loadProjectConfig, writeApiTypes, writeRoutes, writeServer } = await import('./build.js')
    const { file: configFile, config } = await loadProjectConfig(args.root)
    const runtime: Runtime = args.runtime ?? config.runtime ?? ('Bun' in globalThis ? 'bun' : 'node')
    const extension = importExtension(ts, args.root)
    const servicesFile = findProjectFile(args.root, 'src/services')
    const file = writeRoutes(args.root, result, extension)
    const apiTypes = writeApiTypes(args.root, result)
    const serverFile = writeServer(args.root, {
      extension,
      runtime,
      ...(result.authFile !== undefined && { authFile: result.authFile }),
      ...(servicesFile !== undefined && { servicesFile }),
      ...(configFile !== undefined && { configFile }),
    })
    if (args.command === 'build') {
      out(`✓ ${result.routes.length} route(s) checked; wrote ${file}, ${apiTypes} and ${serverFile}`)
    } else {
      if (runtime === 'fetch' || runtime === 'workers') {
        err(`pangol ${args.command}: runtime '${runtime}' has no standalone server; mount app.fetch in your host`)
        return 2
      }
      const { runDev, runServe } = await import('./runner.js')
      const cliEntry = fileURLToPath(import.meta.url)
      const runOpts = {
        root: args.root,
        runtime,
        ...(port !== undefined && { port }),
        ...(args.routes !== undefined && { routes: args.routes }),
        ...(args.auth !== undefined && { auth: args.auth }),
        cliEntry,
        hasConfig: configFile !== undefined,
        out,
        err,
      }
      return args.command === 'serve' ? await runServe(runOpts) : await runDev(runOpts)
    }
  } else {
    out(`✓ ${result.routes.length} route(s) checked, no problems.`)
  }
  return 0
}

// Run when executed as the `pangol` binary (often through a node_modules/.bin symlink), not when imported.
const entry = process.argv[1]
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (e: unknown) => {
    console.error(e)
    process.exitCode = 1
  })
}
