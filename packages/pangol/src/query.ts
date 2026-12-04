// TanStack Query options helpers (`pangol/query`, SPEC sections 11 & 17).
// Zero runtime dependencies: works with TanStack Query v5 queryOptions / useQuery / useMutation.
import type { Client, Endpoint, Method } from './client.js'

type MethodPaths<Api, M extends Method> =
  Extract<keyof Api, `${M} ${string}`> extends `${M} ${infer P}` ? P : never

type Entry<Api, M extends Method, P extends string> =
  `${M} ${P}` extends keyof Api ? (Api[`${M} ${P}`] extends Endpoint ? Api[`${M} ${P}`] : never) : never

type IsNever<T> = [T] extends [never] ? true : false
type HasRequiredKey<T> = [T] extends [never] ? false : {} extends T ? false : true
type ParamsOpt<T> = IsNever<T> extends true ? {} : { readonly params: T }
type BodyOpt<T> = IsNever<T> extends true ? {} : { readonly body: T }
type QueryOpt<T> = IsNever<T> extends true ? {}
  : HasRequiredKey<T> extends true ? { readonly query: T } : { readonly query?: T }

type QueryInput<E extends Endpoint> = ParamsOpt<E['params']> & QueryOpt<E['query']> & { readonly headers?: Readonly<Record<string, string>> }
type NeedsQueryInput<E extends Endpoint> = (IsNever<E['params']> extends true ? false : true) | HasRequiredKey<E['query']>
type QueryArgs<E extends Endpoint> = true extends NeedsQueryInput<E> ? [options: QueryInput<E>] : [options?: QueryInput<E>]

type MutInput<E extends Endpoint> = ParamsOpt<E['params']> & QueryOpt<E['query']> & BodyOpt<E['body']> & { readonly headers?: Readonly<Record<string, string>> }

export interface PangolQueryClient<Api> {
  queryKey<P extends MethodPaths<Api, 'GET'>>(path: P, ...args: QueryArgs<Entry<Api, 'GET', P>>): readonly [P, ...(readonly unknown[])]
  queryOptions<P extends MethodPaths<Api, 'GET'>>(path: P, ...args: QueryArgs<Entry<Api, 'GET', P>>): {
    readonly queryKey: readonly [P, ...(readonly unknown[])]
    readonly queryFn: (context?: { readonly signal?: AbortSignal }) => Promise<Entry<Api, 'GET', P>['response']>
  }
  mutationOptions<M extends 'POST' | 'PUT' | 'PATCH' | 'DELETE', P extends MethodPaths<Api, M>>(method: M, path: P): {
    readonly mutationKey: readonly [M, P]
    readonly mutationFn: (variables: MutInput<Entry<Api, M, P>>) => Promise<Entry<Api, M, P>['response']>
  }
}

export function createQueryClient<Api>(client: Client<Api>): PangolQueryClient<Api> {
  const keyOf = (path: string, opt?: { readonly params?: unknown; readonly query?: unknown }): readonly [string, ...(readonly unknown[])] => {
    if (opt === undefined) return [path]
    const parts: unknown[] = [path]
    if (opt.params !== undefined) parts.push({ params: opt.params })
    if (opt.query !== undefined) parts.push({ query: opt.query })
    return parts as [string, ...unknown[]]
  }

  return {
    queryKey: (path, ...args) => keyOf(path, args[0] as { params?: unknown; query?: unknown }) as never,
    queryOptions: (path, ...args) => {
      const opt = args[0] as Record<string, unknown> | undefined
      return {
        queryKey: keyOf(path, opt as { params?: unknown; query?: unknown }) as never,
        queryFn: (ctx) => (client.get as (p: string, o?: unknown) => Promise<unknown>)(
          path,
          ctx?.signal !== undefined ? { ...opt, signal: ctx.signal } : opt,
        ) as never,
      }
    },
    mutationOptions: (method, path) => ({
      mutationKey: [method, path],
      mutationFn: (variables) => {
        const fn = method === 'POST' ? client.post : method === 'PUT' ? client.put : method === 'PATCH' ? client.patch : client.delete
        return (fn as (p: string, o?: unknown) => Promise<unknown>)(path, variables) as never
      },
    }),
  }
}
