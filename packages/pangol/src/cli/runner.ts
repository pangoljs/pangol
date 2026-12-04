/// <reference types="node" />
// `pangol serve` and `pangol dev` (SPEC section 13, HANDOFF section 3.4).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, watch } from 'node:fs'
import { join } from 'node:path'
import type { Runtime } from '../config.js'
import { findProjectFile } from './build.js'

export interface RunnerOptions {
  readonly root: string
  readonly runtime: Runtime
  readonly port?: number
  readonly routes?: string
  readonly auth?: string
  readonly cliEntry: string
  readonly hasConfig: boolean
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

function serverCommand(root: string, runtime: Runtime, hasConfig: boolean): { command: string; args: string[] } {
  const userServer = findProjectFile(root, 'src/server')
  const entry = !hasConfig && userServer !== undefined ? join(root, userServer) : join(root, '.pangol/server.ts')
  if (runtime === 'bun') return { command: 'bun', args: [entry] }
  return { command: process.execPath, args: ['--import', 'pangol/register', entry] }
}

function spawnServer(root: string, runtime: Runtime, hasConfig: boolean, port: number | undefined): ChildProcess {
  const { command, args } = serverCommand(root, runtime, hasConfig)
  return spawn(command, args, {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      ...(port !== undefined && { PORT: String(port) }),
    },
  })
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      resolve()
    }, 2_000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
  })
}

export function runServe(options: RunnerOptions): Promise<number> {
  return new Promise((resolve) => {
    const child = spawnServer(options.root, options.runtime, options.hasConfig, options.port)
    const forward = (sig: NodeJS.Signals) => { try { child.kill(sig) } catch {} }
    process.on('SIGINT', forward)
    process.on('SIGTERM', forward)
    child.once('error', (e) => {
      process.off('SIGINT', forward)
      process.off('SIGTERM', forward)
      options.err(`pangol serve: ${e.message}`)
      resolve(1)
    })
    child.once('exit', (code) => {
      process.off('SIGINT', forward)
      process.off('SIGTERM', forward)
      resolve(code ?? 0)
    })
  })
}

export function runDev(options: RunnerOptions): Promise<number> {
  const buildArgs = [
    options.cliEntry,
    'build',
    '--root', options.root,
    '--runtime', options.runtime,
    ...(options.routes !== undefined ? ['--routes', options.routes] : []),
    ...(options.auth !== undefined ? ['--auth', options.auth] : []),
  ]

  let child = spawnServer(options.root, options.runtime, options.hasConfig, options.port)
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let reloading = false
  let queued = false

  const rebuildAndRestart = async () => {
    if (closed) return
    if (reloading) { queued = true; return }
    reloading = true
    try {
      const check = spawnSync(process.execPath, buildArgs, {
        cwd: options.root,
        encoding: 'utf8',
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
      })
      if (check.status !== 0) {
        if (check.stderr) options.err(check.stderr.trimEnd())
        options.err('pangol dev: keeping previous server running until errors are fixed.')
        return
      }
      if (check.stdout) options.out(check.stdout.trimEnd())
      await stopChild(child)
      if (!closed) child = spawnServer(options.root, options.runtime, options.hasConfig, options.port)
    } finally {
      reloading = false
      if (queued && !closed) { queued = false; void rebuildAndRestart() }
    }
  }

  const schedule = (_event: string, filename: string | null) => {
    if (closed) return
    if (filename !== null && (filename.startsWith('.pangol') || filename.endsWith('.tmp'))) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => { void rebuildAndRestart() }, 120)
  }

  const watchers: ReturnType<typeof watch>[] = []
  const srcDir = join(options.root, 'src')
  if (existsSync(srcDir)) watchers.push(watch(srcDir, { recursive: true }, schedule))
  const cfg = findProjectFile(options.root, 'pangol.config')
  if (cfg !== undefined) watchers.push(watch(join(options.root, cfg), schedule))

  return new Promise((resolve) => {
    const shutdown = async () => {
      if (closed) return
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      for (const w of watchers) w.close()
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      await stopChild(child)
      resolve(0)
    }
    const onSignal = () => { void shutdown() }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
  })
}
