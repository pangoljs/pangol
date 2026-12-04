// Schema -> SchemaDef: the typed form the validator and serializer compile from. Reading the
// loose `options` record happens once here, so the compilers never cast.
// Supports both pangol `Schema` and Standard Schema v1 (`~standard.jsonSchema`, SPEC section 6).
import { SCHEMA_BRAND, Schema } from '../schema.js'

interface Modifiers { readonly optional: boolean; readonly hasDefault: boolean; readonly default?: unknown; readonly private: boolean }
interface Bounded { readonly min?: number; readonly max?: number }

export type SchemaDef = Modifiers & (
  | { readonly kind: 'string'; readonly pattern?: RegExp } & Bounded
  | { readonly kind: 'id' | 'uuid' }
  | { readonly kind: 'email'; readonly max: number }
  | { readonly kind: 'money'; readonly scale: number; readonly min?: bigint; readonly max?: bigint; readonly currency?: string }
  | { readonly kind: 'int' | 'number' } & Bounded
  | { readonly kind: 'bool' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'file'; readonly maxSize?: number; readonly types?: readonly string[] }
  | { readonly kind: 'stream'; readonly item: SchemaDef }
  | { readonly kind: 'enum'; readonly values: readonly string[] }
  | { readonly kind: 'array'; readonly item: SchemaDef } & Bounded
  | { readonly kind: 'object' | 'multipart'; readonly fields: readonly (readonly [name: string, def: SchemaDef])[] }
)

export interface StandardSchemaLike<O = unknown> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => unknown
    readonly jsonSchema?: {
      readonly input: (options: { readonly target: string }) => Record<string, unknown>
      readonly output: (options: { readonly target: string }) => Record<string, unknown>
    }
    readonly types?: { readonly input: unknown; readonly output: O } | undefined
  }
}

export function isStandardSchema(value: unknown): value is StandardSchemaLike {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false
  const std = (value as { '~standard'?: unknown })['~standard']
  return typeof std === 'object' && std !== null && (std as { version?: unknown }).version === 1
}

function isPangolSchema(value: unknown): value is Schema<unknown, boolean> {
  return (
    value instanceof Schema ||
    (typeof value === 'object' &&
      value !== null &&
      (value as { [SCHEMA_BRAND]?: unknown })[SCHEMA_BRAND] === true &&
      typeof (value as { kind?: unknown }).kind === 'string')
  )
}

export const isSchemaLike = (value: unknown): boolean => isPangolSchema(value) || isStandardSchema(value)

const num = (v: unknown) => (typeof v === 'number' ? v : undefined)
const big = (v: unknown) => (typeof v === 'bigint' ? v : undefined)
const bounds = (o: Readonly<Record<string, unknown>>): Bounded => {
  const min = num(o['min']), max = num(o['max'])
  return { ...(min !== undefined && { min }), ...(max !== undefined && { max }) }
}

function fromStandardJsonSchema(raw: Record<string, unknown>, direction: 'input' | 'output', path: string, optional: boolean): SchemaDef {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError(`${path}: Standard Schema produced an invalid JSON Schema`)
  }
  const hasDefault = Object.hasOwn(raw, 'default') && !optional
  const modifiers: Modifiers = {
    optional,
    private: raw['writeOnly'] === true,
    hasDefault,
    ...(hasDefault && { default: raw['default'] }),
  }

  if (Array.isArray(raw['enum'])) {
    const values = raw['enum']
    if (values.length === 0 || !values.every((v) => typeof v === 'string')) {
      throw new TypeError(`${path}: Standard Schema enum must contain non-empty strings`)
    }
    return { ...modifiers, kind: 'enum', values }
  }

  const type = raw['type']
  if (type === 'string') {
    const fmt = raw['format']
    if (fmt === 'uuid') return { ...modifiers, kind: 'uuid' }
    if (fmt === 'email') return { ...modifiers, kind: 'email', max: num(raw['maxLength']) ?? 254 }
    const pattern = typeof raw['pattern'] === 'string' ? new RegExp(raw['pattern']) : undefined
    const min = num(raw['minLength']), max = num(raw['maxLength']) ?? 10_000
    return { ...modifiers, kind: 'string', ...(min !== undefined && { min }), max, ...(pattern !== undefined && { pattern }) }
  }
  if (type === 'integer' || type === 'number') {
    const min = num(raw['minimum']), max = num(raw['maximum'])
    return { ...modifiers, kind: type === 'integer' ? 'int' : 'number', ...(min !== undefined && { min }), ...(max !== undefined && { max }) }
  }
  if (type === 'boolean') return { ...modifiers, kind: 'bool' }
  if (type === 'array') {
    if (typeof raw['items'] !== 'object' || raw['items'] === null) throw new TypeError(`${path}: Standard Schema array needs items`)
    const min = num(raw['minItems']), max = num(raw['maxItems']) ?? 1_000
    return { ...modifiers, kind: 'array', item: fromStandardJsonSchema(raw['items'] as Record<string, unknown>, direction, `${path}[]`, false), ...(min !== undefined && { min }), max }
  }
  if (type === 'object') {
    if (direction === 'output' && raw['additionalProperties'] !== false) {
      throw new TypeError(`${path}: response schema accepts extra keys (additionalProperties must be false, rule C11)`)
    }
    const props = (raw['properties'] ?? {}) as Record<string, unknown>
    const required = new Set(Array.isArray(raw['required']) ? raw['required'].filter((r): r is string => typeof r === 'string') : [])
    const fields = Object.entries(props).map(([name, sub]) => {
      if (name === '__proto__') throw new TypeError(`${path}: a field cannot be named "__proto__"`)
      return [name, fromStandardJsonSchema(sub as Record<string, unknown>, direction, `${path}.${name}`, !required.has(name))] as const
    })
    return { ...modifiers, kind: 'object', fields }
  }
  throw new TypeError(`${path}: unsupported Standard Schema JSON Schema construct (type=${String(type)})`)
}

export function toDef(schema: unknown, direction: 'input' | 'output' = 'input'): SchemaDef {
  if (isStandardSchema(schema)) {
    const js = schema['~standard'].jsonSchema
    if (js === undefined || typeof js.input !== 'function' || typeof js.output !== 'function') {
      throw new TypeError('Standard Schema library must implement ~standard.jsonSchema for build-time compilation (SPEC section 6)')
    }
    let raw: Record<string, unknown>
    try { raw = direction === 'output' ? js.output({ target: 'draft-2020-12' }) : js.input({ target: 'draft-2020-12' }) } catch {
      raw = direction === 'output' ? js.output({ target: 'draft-07' }) : js.input({ target: 'draft-07' })
    }
    return fromStandardJsonSchema(raw, direction, direction === 'output' ? 'response' : 'input', false)
  }
  if (!isPangolSchema(schema)) throw new TypeError('expected a schema built with t (e.g. t.object({...})) or a Standard Schema')
  const o = schema.options
  const hasDefault = Object.hasOwn(o, 'default') && o['optional'] !== true
  const modifiers: Modifiers = { optional: o['optional'] === true, private: o['private'] === true, hasDefault, ...(hasDefault && { default: o['default'] }) }
  switch (schema.kind) {
    case 'string': {
      const pattern = o['pattern']
      return { ...modifiers, kind: 'string', ...bounds(o), ...(pattern instanceof RegExp && { pattern }) }
    }
    case 'id': case 'uuid': case 'bool': case 'empty':
      return { ...modifiers, kind: schema.kind }
    case 'file': {
      const maxSize = num(o['maxSize'])
      const types = Array.isArray(o['types']) && o['types'].every((t) => typeof t === 'string') ? o['types'] as readonly string[] : undefined
      return { ...modifiers, kind: 'file', ...(maxSize !== undefined && { maxSize }), ...(types !== undefined && { types }) }
    }
    case 'int': case 'number':
      return { ...modifiers, kind: schema.kind, ...bounds(o) }
    case 'email': {
      const max = num(o['max'])
      if (max === undefined) throw new TypeError('t.email needs a max length')
      return { ...modifiers, kind: 'email', max }
    }
    case 'money': {
      const scale = num(o['scale']), min = big(o['min']), max = big(o['max'])
      if (scale === undefined) throw new TypeError('t.money needs a scale')
      const currency = o['currency']
      return { ...modifiers, kind: 'money', scale, ...(min !== undefined && { min }), ...(max !== undefined && { max }), ...(typeof currency === 'string' && { currency }) }
    }
    case 'enum': {
      const values = o['values']
      if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) throw new TypeError('t.enum needs string values')
      return { ...modifiers, kind: 'enum', values }
    }
    case 'array':
      return { ...modifiers, kind: 'array', item: toDef(o['item'], direction), ...bounds(o) }
    case 'stream':
      return { ...modifiers, kind: 'stream', item: toDef(o['item'], direction) }
    case 'object': case 'multipart': {
      const properties = o['properties']
      if (typeof properties !== 'object' || properties === null) throw new TypeError(`t.${schema.kind} needs an object of schemas`)
      const fields = Object.entries(properties).map(([name, s]) => {
        // `out[name] = value` on a plain object would set its prototype instead of a field
        if (name === '__proto__') throw new TypeError(`t.${schema.kind}: a field cannot be named "__proto__"`)
        return [name, toDef(s, direction)] as const
      })
      return { ...modifiers, kind: schema.kind, fields }
    }
    default:
      throw new TypeError(`unknown schema kind "${schema.kind}"`)
  }
}
