/// <reference types="node" />
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const pkg = fileURLToPath(new URL('../..', import.meta.url))
let project = ''
const bin = () => join(project, 'node_modules/pangol/dist/cli/main.js')
const write = (file: string, text: string) => {
  mkdirSync(dirname(join(project, file)), { recursive: true })
  writeFileSync(join(project, file), text)
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      s.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function killTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid !== undefined) {
    try { execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }) } catch {}
  } else {
    try { child.kill('SIGTERM') } catch {}
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
    const t = setTimeout(resolve, 2_000)
    child.once('exit', () => { clearTimeout(t); resolve() })
  })
}

async function waitFor<T>(fn: () => Promise<T>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    try { return await fn() } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 100)) }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'pangol-dev-serve-'))
  const installed = join(project, 'node_modules/pangol')
  mkdirSync(installed, { recursive: true })
  cpSync(join(pkg, 'package.json'), join(installed, 'package.json'))
  execFileSync(process.execPath, [join(pkg, 'node_modules/typescript/bin/tsc'), '-p', join(pkg, 'tsconfig.build.json'), '--outDir', join(installed, 'dist')])
  symlinkSync(join(pkg, 'node_modules/typescript'), join(project, 'node_modules/typescript'), 'dir')
  write('package.json', '{ "name": "dev-app", "version": "0.1.0", "type": "module" }')
  write('tsconfig.json', '{ "compilerOptions": { "module": "NodeNext", "strict": true } }')
  write('pangol.config.ts', `import { defineConfig } from 'pangol'
export default defineConfig({ runtime: 'node', hostname: '127.0.0.1' })
`)
  write('src/routes/health.get.ts', `import { route, t } from 'pangol'
export default route({ auth: 'public', response: t.object({ v: t.int() }), handler: () => ({ v: 1 }) })
`)
}, 60_000)

afterAll(() => {
  if (project !== '') rmSync(project, { recursive: true, force: true })
})

describe('pangol serve and pangol dev', () => {
  it('pangol serve runs the generated server on the given port', async () => {
    const port = await freePort()
    const child = spawn(process.execPath, [bin(), 'serve', String(port)], {
      cwd: project,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    })
    try {
      const body = await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        if (res.status !== 200) throw new Error(`status ${res.status}`)
        return await res.json()
      })
      expect(body).toEqual({ v: 1 })
      expect(readFileSync(join(project, '.pangol/server.ts'), 'utf8')).toContain('startServer')
    } finally {
      await killTree(child)
    }
  }, 20_000)

  it('pangol dev reloads on valid changes and keeps the previous server running on check errors', async () => {
    const port = await freePort()
    const child = spawn(process.execPath, [bin(), 'dev', String(port)], {
      cwd: project,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    })
    let stderr = ''
    child.stderr.on('data', (c) => { stderr += String(c) })
    try {
      expect(await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        if (res.status !== 200) throw new Error(`status ${res.status}`)
        return await res.json()
      })).toEqual({ v: 1 })

      // Valid edit -> server restarts and serves v: 2
      write('src/routes/health.get.ts', `import { route, t } from 'pangol'
export default route({ auth: 'public', response: t.object({ v: t.int() }), handler: () => ({ v: 2 }) })
`)
      await waitFor(async () => {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        const json = await res.json() as { v: number }
        if (json.v !== 2) throw new Error(`got v=${json.v}`)
      })

      // Broken edit -> error printed, previous server (v: 2) keeps answering!
      write('src/routes/health.get.ts', `import { route, t } from 'pangol'
export default route({ response: t.object({ v: t.int() }), handler: () => ({ v: 3 }) } as never)
`)
      await waitFor(async () => {
        if (!stderr.includes('keeping previous server running')) throw new Error('waiting for error output')
      })
      const stillAlive = await fetch(`http://127.0.0.1:${port}/health`)
      expect(stillAlive.status).toBe(200)
      expect(await stillAlive.json()).toEqual({ v: 2 })
    } finally {
      await killTree(child)
    }
  }, 30_000)
})
