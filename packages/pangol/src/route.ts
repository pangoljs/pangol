import type { RegisteredUser } from './auth.js'
import type { StandardSchemaLike } from './runtime/def.js'
import type { AnySchema, Infer, Schema, SseEvent } from './schema.js'

export type Auth =
  | 'public'
  | 'optional'
  | 'user'
  | { readonly permission: string; readonly scope?: string }
  | { readonly scope: string; readonly permission?: string }
type SchemaOutput<S> = S extends AnySchema ? Infer<S>
  : S extends { readonly '~standard': { readonly types: { readonly output: infer O } } }
    ? unknown extends O ? Record<string, unknown> : O
    : S extends StandardSchemaLike ? Record<string, unknown>
      : never
type SchemaPrivate<S> = S extends AnySchema ? S['isPrivate'] : false
type AnySchemaLike = AnySchema | StandardSchemaLike
// params, query and body are always objects: fields are validated, unknown keys dropped.
// Private fields are allowed in input (e.g. a password); only responses refuse them.
type InputSchema =
  | Schema<Readonly<Record<string, unknown>>, boolean>
  | StandardSchemaLike<Readonly<Record<string, unknown>>>
  | undefined
type Field<K extends string, S extends InputSchema> = S extends AnySchemaLike
  ? { readonly [P in K]: SchemaOutput<S> } : {}
type AuthContext<A extends Auth> = A extends 'public' ? {}
  : { readonly user: A extends 'optional' ? RegisteredUser | null : RegisteredUser }

export type InputContext<A extends Auth, P extends InputSchema, Q extends InputSchema, B extends InputSchema, RB extends boolean = false> =
  (P extends AnySchema ? Field<'params', P> : { readonly params: Readonly<Record<string, string>> })
  & Field<'query', Q> & Field<'body', B> & AuthContext<A>
  & (RB extends true ? { readonly rawBody: Uint8Array } : {})
  & { readonly ip: string; readonly headers: Omit<Headers, 'append' | 'delete' | 'set'> }

declare const result: unique symbol
export interface Created<T> { readonly [result]: 'created'; readonly value: T }
export interface NoContent { readonly [result]: 'noContent' }
export interface SseStream<T> { readonly [result]: 'sse'; readonly source: AsyncIterable<T | SseEvent<T>> | Iterable<T | SseEvent<T>> }
/** Registered 4xx codes. A 2xx would skip response filtering; a 5xx should be a thrown error. */
export type FailStatus =
  | 400 | 401 | 402 | 403 | 404 | 405 | 406 | 407 | 408 | 409 | 410 | 411 | 412 | 413 | 414 | 415
  | 416 | 417 | 421 | 422 | 423 | 424 | 425 | 426 | 428 | 429 | 431 | 451
export interface Failure { readonly [result]: 'failure'; readonly status: FailStatus; readonly message: string }
type ResponseValue<S extends AnySchemaLike> = SchemaOutput<S> extends undefined
  ? NoContent | Failure
  : SchemaOutput<S> extends AsyncIterable<infer Item>
    ? AsyncIterable<Item> | Iterable<Item> | SseStream<Item> | Failure
    : SchemaOutput<S> | Created<SchemaOutput<S>> | Failure
type ResponseHelpers<S extends AnySchemaLike> = {
  readonly fail: (status: FailStatus, message: string) => Failure
} & (SchemaOutput<S> extends undefined
  ? { readonly noContent: () => NoContent }
  : SchemaOutput<S> extends AsyncIterable<infer Item>
    ? { readonly sse: (source: AsyncIterable<Item | SseEvent<Item>> | Iterable<Item | SseEvent<Item>>) => SseStream<Item> }
    : { readonly created: (value: SchemaOutput<S>) => Created<SchemaOutput<S>> })

type Context<A extends Auth, P extends InputSchema, Q extends InputSchema, B extends InputSchema, R, S extends AnySchemaLike, RB extends boolean = false> =
  InputContext<A, P, Q, B, RB> & ResponseHelpers<S>
  & ([R] extends [never] ? {} : { readonly resource: NonNullable<Awaited<R>> })

export interface IdempotencyOption {
  readonly ttlMs?: number | undefined
  readonly required?: boolean | undefined
}

export interface McpOption {
  readonly name?: string | undefined
  readonly description?: string | undefined
}

export interface RouteDefinition<A extends Auth, P extends InputSchema, Q extends InputSchema, B extends InputSchema, R, S extends AnySchemaLike, RB extends boolean = false> {
  readonly auth: A
  readonly params?: P
  readonly query?: Q
  readonly body?: B
  readonly rawBody?: RB
  readonly response: S
  readonly load?: (context: InputContext<A, P, Q, B, RB>) => R
  readonly owner?: 'none' | 'query' | ((context: InputContext<A, P, Q, B, RB>, record: NonNullable<Awaited<NoInfer<R>>>) => boolean)
  readonly scope?: (context: InputContext<A, P, Q, B, RB>) => (row: SchemaOutput<S> extends readonly (infer Item)[] ? Item : SchemaOutput<S>) => boolean
  readonly handler: (context: Context<A, P, Q, B, NoInfer<R>, NoInfer<S>, RB>) =>
    ResponseValue<NoInfer<S>> | Promise<ResponseValue<NoInfer<S>>>
  readonly rateLimit?: string
  readonly idempotent?: boolean | IdempotencyOption
  readonly description?: string
  readonly mcp?: boolean | McpOption
}

// Declarations the generics accept but the framework must refuse; the string is the error shown.
type AuthRule<A> = A extends { readonly permission: '' }
  ? 'auth.permission must not be empty'
  : A extends { readonly scope: '' }
    ? 'auth.scope must not be empty'
    : unknown
type ResponseRule<S extends AnySchemaLike> = undefined extends SchemaOutput<S>
  ? [SchemaOutput<S>] extends [undefined] ? unknown : 'response must not be optional: use t.empty() with c.noContent()'
  : SchemaPrivate<S> extends false ? unknown : 'response must not include a .private() field: use Model.public() or .omit(...)'
type Rules<A extends Auth, S extends AnySchemaLike> = { readonly auth: AuthRule<A>; readonly response: ResponseRule<S> }

/** Declaration only: this does not dispatch requests or execute unvalidated handlers. */
export function route<
  const A extends Auth,
  S extends AnySchemaLike,
  R,
  P extends InputSchema = undefined,
  Q extends InputSchema = undefined,
  B extends InputSchema = undefined,
  RB extends boolean = false,
>(definition: RouteDefinition<A, P, Q, B, R, S, RB> & {
  readonly load: (context: InputContext<A, P, Q, B, RB>) => R
} & (A extends 'public' ? { readonly owner?: 'none' | 'query' } : {}) & Rules<A, S>): RouteDefinition<A, P, Q, B, R, S, RB>
export function route<
  const A extends Auth,
  S extends AnySchemaLike,
  P extends InputSchema = undefined,
  Q extends InputSchema = undefined,
  B extends InputSchema = undefined,
  RB extends boolean = false,
>(definition: Omit<RouteDefinition<A, P, Q, B, never, S, RB>, 'load' | 'owner'> & {
  readonly load?: never
  readonly owner?: 'none' | 'query'
} & Rules<A, S>): RouteDefinition<A, P, Q, B, never, S, RB>
export function route(definition: object): object {
  return Object.freeze({ ...definition })
}
