// PII & credential redaction for server logs (SPEC section 6 & 17, v0.2).
import { toDef, type SchemaDef } from '../runtime/def.js'

export const REDACTED = '[REDACTED]'

const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key'])

function redactDef(def: SchemaDef, value: unknown): unknown {
  if (def.private) return value === undefined ? undefined : REDACTED
  if (value === null || value === undefined) return value
  if (def.kind === 'array' && Array.isArray(value)) {
    return value.map((item) => redactDef(def.item, item))
  }
  if ((def.kind === 'object' || def.kind === 'multipart') && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    const fields = new Map(def.fields)
    for (const [k, v] of Object.entries(src)) {
      const fieldDef = fields.get(k)
      if (fieldDef !== undefined) out[k] = redactDef(fieldDef, v)
      else out[k] = looksSensitiveName(k) ? REDACTED : v
    }
    return out
  }
  return value
}

const SENSITIVE_NAME = /(?:password|passwd|secret|token|hash|salt|ssn|otp|credential|apikey|api_key|privatekey|private_key)/i
const looksSensitiveName = (name: string): boolean => SENSITIVE_NAME.test(name)

/** Redact `.private()` fields (and sensitive-looking keys) before logging an input/payload object. */
export function redactForLog(schema: unknown, value: unknown): unknown {
  return redactDef(toDef(schema, 'input'), value)
}

/** Return a plain copy of headers with Authorization, Cookie, Set-Cookie, and API key headers masked. */
export function redactHeaders(headers: Headers | Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? REDACTED : v
    })
    return out
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? REDACTED : v
  }
  return out
}

/** Mask Bearer tokens and JWT-like credentials in error log strings. */
export function redactErrorText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${REDACTED}`)
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, REDACTED)
}
