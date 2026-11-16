/**
 * Byte-level fidelity for one Markdown document.
 *
 * The editor works in LF space. Everything that is not the text itself — the
 * byte-order mark and the line-ending style — is recorded on the way in and
 * restored on the way out, so a one-character edit stays a one-line diff.
 */

/** Editable size bound, in bytes of the source file. */
export const MAX_BYTES = 2 * 1024 * 1024

/** Editable line bound. */
export const MAX_LINES = 5000

/**
 * Classify a decoded source string.
 * @param {string} raw - text as decoded, including a leading BOM when present.
 * @returns {{ ok: true, text: string, raw: string, eol: 'lf'|'crlf', bom: boolean, lines: number }
 *   | { ok: false, code: 'MIXED_EOL' }} the editable view of the file, or the fidelity refusal.
 */
export function analyzeText(raw) {
  const bom = raw.charCodeAt(0) === 0xfeff
  const body = bom ? raw.slice(1) : raw
  let crlf = 0
  let lf = 0
  let cr = 0
  for (let index = 0; index < body.length; index += 1) {
    const code = body.charCodeAt(index)
    if (code === 13) {
      if (body.charCodeAt(index + 1) === 10) {
        crlf += 1
        index += 1
      } else {
        cr += 1
      }
    } else if (code === 10) {
      lf += 1
    }
  }
  // Mixed terminators cannot be rewritten as a whole file without touching
  // lines nobody edited, so the document stays readable but not editable.
  if ((crlf > 0 && lf > 0) || cr > 0) {
    return { ok: false, code: 'MIXED_EOL', text: body.replace(/\r\n?/g, '\n') }
  }
  const eol = crlf > 0 ? 'crlf' : 'lf'
  const text = eol === 'crlf' ? body.replace(/\r\n/g, '\n') : body
  return { ok: true, text, raw, eol, bom, lines: text.split('\n').length }
}

/**
 * Decode complete file bytes into the editable view.
 * @param {Uint8Array} bytes - the file's bytes.
 * @returns {{ ok: true, text: string, raw: string, eol: 'lf'|'crlf', bom: boolean, lines: number, bytes: number }
 *   | { ok: false, code: 'ENCODING'|'MIXED_EOL' }} the editable view, or the refusal.
 */
export function decodeBytes(bytes) {
  let raw
  try {
    // `ignoreBOM` keeps a leading byte-order mark in the text, so the recorded
    // shape can put the same three bytes back on write.
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return { ok: false, code: 'ENCODING' }
  }
  const analyzed = analyzeText(raw)
  if (!analyzed.ok) return analyzed
  return { ...analyzed, bytes: bytes.length }
}

/**
 * Restore the recorded file shape around edited LF text.
 * @param {string} text - the editor's LF text.
 * @param {{ eol: 'lf'|'crlf', bom: boolean }} fidelity - the recorded shape.
 * @returns {string} the source string to write.
 */
export function encodeText(text, fidelity) {
  const shaped = fidelity.eol === 'crlf' ? text.replace(/\n/g, '\r\n') : text
  return fidelity.bom ? `\uFEFF${shaped}` : shaped
}
