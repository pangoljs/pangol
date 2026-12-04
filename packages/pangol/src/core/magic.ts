// Magic-byte file type sniffing and peekable stream (SPEC section 8, v0.2).
// Never trusts client-supplied Content-Type or filename for binary file types; SVG and text
// formats without magic bytes must be explicitly opted into via `types`.

const startsWith = (b: Uint8Array, offset: number, sig: readonly number[]): boolean => {
  if (b.length < offset + sig.length) return false
  for (let i = 0; i < sig.length; i++) if (b[offset + i] !== sig[i]) return false
  return true
}

const asciiAt = (b: Uint8Array, offset: number, text: string): boolean => {
  if (b.length < offset + text.length) return false
  for (let i = 0; i < text.length; i++) if (b[offset + i] !== text.charCodeAt(i)) return false
  return true
}

/** Detect binary file MIME type from leading magic bytes, or `null` if unknown. */
export function detectMime(bytes: Uint8Array): string | null {
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return 'image/gif'
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return 'image/webp'
  if (asciiAt(bytes, 0, '%PDF-')) return 'application/pdf'
  if (startsWith(bytes, 0, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, 0, [0x50, 0x4b, 0x05, 0x06]) || startsWith(bytes, 0, [0x50, 0x4b, 0x07, 0x08])) return 'application/zip'
  if (startsWith(bytes, 0, [0x1f, 0x8b])) return 'application/gzip'
  if (asciiAt(bytes, 0, 'ID3') || (bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg'
  if (asciiAt(bytes, 4, 'ftyp')) return 'video/mp4'
  if (startsWith(bytes, 0, [0x00, 0x61, 0x73, 0x6d])) return 'application/wasm'
  return null
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true })
const TEXT_WITHOUT_MAGIC = new Set(['text/plain', 'text/csv', 'application/json'])

function isCleanUtf8(bytes: Uint8Array): string | null {
  for (let i = 0; i < Math.min(bytes.length, 4096); i++) if (bytes[i] === 0) return null
  try { return UTF8_FATAL.decode(bytes) } catch { return null }
}

function looksLikeSvg(bytes: Uint8Array): boolean {
  const text = isCleanUtf8(bytes.subarray(0, 4096))
  if (text === null) return false
  const trimmed = text.trimStart().toLowerCase()
  return trimmed.startsWith('<svg') || (trimmed.startsWith('<?xml') && trimmed.includes('<svg'))
}

/**
 * Verify file bytes against an explicit list of allowed MIME types.
 * Binary formats require matching magic bytes; SVG and text formats have no magic bytes and are
 * only accepted when explicitly listed in `allowed`.
 */
export function matchesAllowedMime(bytes: Uint8Array, partType: string, allowed: readonly string[]): { readonly ok: boolean; readonly detected: string | null } {
  const detected = detectMime(bytes)
  if (detected !== null) return { ok: allowed.includes(detected), detected }
  if (allowed.includes('image/svg+xml') && looksLikeSvg(bytes)) return { ok: true, detected: 'image/svg+xml' }
  if (TEXT_WITHOUT_MAGIC.has(partType) && allowed.includes(partType) && isCleanUtf8(bytes) !== null) {
    return { ok: true, detected: partType }
  }
  return { ok: false, detected: null }
}

/**
 * Peek up to `n` bytes from a ReadableStream without calling `tee()`, then return a new stream
 * that emits the buffered bytes before the remaining chunks (SPEC section 8).
 */
export async function peekStream(
  input: ReadableStream<Uint8Array>,
  n: number,
): Promise<{ readonly head: Uint8Array; readonly stream: ReadableStream<Uint8Array> }> {
  const reader = input.getReader()
  const buffered: Uint8Array[] = []
  let size = 0
  try {
    while (size < n) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > 0) {
        buffered.push(value)
        size += value.byteLength
      }
    }
  } catch (err) {
    reader.releaseLock()
    throw err
  }

  const combined = new Uint8Array(size)
  let offset = 0
  for (const chunk of buffered) { combined.set(chunk, offset); offset += chunk.byteLength }
  const head = combined.subarray(0, Math.min(n, size))
  let sentHead = false

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHead) {
        sentHead = true
        if (combined.byteLength > 0) controller.enqueue(combined)
        return
      }
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })

  return { head, stream }
}
