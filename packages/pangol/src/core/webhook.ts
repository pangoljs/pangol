// Constant-time webhook HMAC signature verification using Web Crypto (zero dependencies).

export interface VerifyWebhookOptions {
  readonly secret: string | Uint8Array
  readonly payload: Uint8Array
  /** Hex-encoded HMAC digest (with optional prefix such as "sha256="). */
  readonly signature: string | null | undefined
  readonly algorithm?: 'SHA-256' | 'SHA-512'
  readonly prefix?: string
}

const ENCODER = new TextEncoder()

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  let diff = 0
  for (let i = 0; i < a.byteLength; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

export async function verifyWebhookHmac(options: VerifyWebhookOptions): Promise<boolean> {
  const { secret, payload, signature, algorithm = 'SHA-256', prefix = '' } = options
  if (typeof signature !== 'string' || !signature.startsWith(prefix)) return false
  const provided = hexToBytes(signature.slice(prefix.length))
  if (provided === null) return false

  const rawKey = typeof secret === 'string' ? ENCODER.encode(secret) : secret
  const keyBytes = new Uint8Array(rawKey.byteLength)
  keyBytes.set(rawKey)
  const bodyBytes = new Uint8Array(payload.byteLength)
  bodyBytes.set(payload)

  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: algorithm }, false, ['sign'])
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, bodyBytes))
  return constantTimeEqual(expected, provided)
}
