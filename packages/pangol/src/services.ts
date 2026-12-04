// Lifecycle services (`defineServices`, SPEC section 12): startup checks and graceful SIGTERM shutdown.

export interface ServicesDefinition {
  readonly onStart?: () => void | Promise<void>
  readonly onShutdown?: () => void | Promise<void>
}

export interface StoppableServer {
  close?(cb?: () => void): unknown
  closeIdleConnections?(): void
  closeAllConnections?(): void
  stop?(closeActiveConnections?: boolean): unknown
}

export interface StartServerOptions<S extends StoppableServer> {
  readonly serve: () => S | Promise<S>
  readonly services?: ServicesDefinition
  /** Maximum ms to wait for in-flight requests on SIGTERM/SIGINT. Default 25_000 (SPEC section 12). */
  readonly shutdownTimeoutMs?: number
  /** Register process SIGINT/SIGTERM listeners. Default true. */
  readonly handleSignals?: boolean
}

export interface RunningServer<S extends StoppableServer> {
  readonly server: S
  readonly shutdown: () => Promise<void>
}

/** Declare startup and shutdown hooks in `src/services.ts` (SPEC section 12). */
export function defineServices<const T extends ServicesDefinition>(services: T): Readonly<T> {
  return Object.freeze({ ...services })
}

async function closeServer(server: StoppableServer, timeoutMs: number): Promise<void> {
  if (typeof server.stop === 'function') {
    let timer: ReturnType<typeof setTimeout> | undefined
    const force = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        Promise.resolve(server.stop?.(true)).then(() => resolve(), () => resolve())
      }, timeoutMs)
    })
    await Promise.race([Promise.resolve(server.stop(false)).then(() => {}), force])
    if (timer !== undefined) clearTimeout(timer)
    return
  }
  if (typeof server.close === 'function') {
    server.closeIdleConnections?.()
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        server.closeAllConnections?.()
        resolve()
      }, timeoutMs)
      server.close?.(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

/** Run `services.onStart()`, start the server, and wire graceful shutdown on SIGTERM/SIGINT. */
export async function startServer<S extends StoppableServer>(options: StartServerOptions<S>): Promise<RunningServer<S>> {
  const { services, shutdownTimeoutMs = 25_000, handleSignals = true } = options
  await services?.onStart?.()
  const server = await options.serve()

  let stopping: Promise<void> | undefined
  const onSignal = () => { void shutdown() }

  const shutdown = (): Promise<void> => {
    if (stopping !== undefined) return stopping
    stopping = (async () => {
      if (handleSignals && typeof process !== 'undefined') {
        process.off('SIGTERM', onSignal)
        process.off('SIGINT', onSignal)
      }
      try {
        await closeServer(server, shutdownTimeoutMs)
      } finally {
        await services?.onShutdown?.()
      }
    })()
    return stopping
  }

  if (handleSignals && typeof process !== 'undefined') {
    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)
  }

  return { server, shutdown }
}
