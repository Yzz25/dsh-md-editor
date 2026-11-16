/**
 * Per-document shared state for the editor body and its toolbar control.
 *
 * The two live in different slot trees, so the state they share is a small
 * external store keyed by resource address; React subscribes with
 * `useSyncExternalStore`. Nothing here survives the page.
 */

const MANUAL_KEY = 'dsh-md-editor:manual'
const FONT_KEY = 'dsh-md-editor:font-size'

/** Smallest and largest editor font size, in CSS pixels. */
export const MIN_FONT_SIZE = 11
export const MAX_FONT_SIZE = 24

/** The editor font size before the user changes it. */
export const DEFAULT_FONT_SIZE = 13

/**
 * Keep one requested size inside the supported range.
 * @param {number} size - a requested size in pixels.
 * @returns {number} the nearest supported whole size.
 */
export function clampFontSize(size) {
  const rounded = Math.round(Number(size))
  if (!Number.isFinite(rounded)) return DEFAULT_FONT_SIZE
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, rounded))
}

/** @returns {number} the size the user last chose, or the default. */
export function currentFontSize() {
  try {
    const stored = globalThis.localStorage?.getItem(FONT_KEY)
    if (stored === null || stored === undefined) return DEFAULT_FONT_SIZE
    return clampFontSize(Number(stored))
  } catch {
    return DEFAULT_FONT_SIZE
  }
}

/**
 * Remember the editor font size and apply it to every open editor.
 * @param {number} size - the size to use, in CSS pixels.
 * @returns {number} the size actually stored.
 */
export function setEditorFontSize(size) {
  const next = clampFontSize(size)
  try {
    globalThis.localStorage?.setItem(FONT_KEY, String(next))
  } catch {
    // A storage-refusing profile keeps the in-memory value for this page.
  }
  for (const entry of entries.values()) entry.patch({ fontSize: next })
  return next
}

/** @returns {boolean} whether the user turned automatic saving off. */
export function isManualMode() {
  try {
    return globalThis.localStorage?.getItem(MANUAL_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Remember the user's automatic-saving preference.
 * @param {boolean} manual - true for manual only.
 */
export function setManualMode(manual) {
  try {
    globalThis.localStorage?.setItem(MANUAL_KEY, manual ? '1' : '0')
  } catch {
    // A storage-refusing profile keeps the in-memory value for this page.
  }
  for (const entry of entries.values()) entry.patch({ manual })
}

const entries = new Map()

/**
 * The store shared by one tab's body and toolbar control.
 * @param {string} address - the tab's resource address.
 * @returns {{ getSnapshot: () => object, subscribe: (listener: () => void) => () => void, patch: (next: object) => void, flush: (() => void)|null, requestFlush: () => void }}
 */
export function entryOf(address) {
  let entry = entries.get(address)
  if (entry === undefined) {
    let snapshot = {
      status: 'idle',
      message: '',
      code: '',
      manual: isManualMode(),
      fontSize: currentFontSize(),
      conflict: null,
      lines: 0,
      chars: 0,
    }
    const listeners = new Set()
    entry = {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      patch: (next) => {
        snapshot = { ...snapshot, ...next }
        for (const listener of listeners) listener()
      },
      flush: null,
      requestFlush: () => entry.flush?.(),
    }
    entries.set(address, entry)
  }
  return entry
}
