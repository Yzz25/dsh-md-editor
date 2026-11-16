/**
 * One editor instance: the CodeMirror view, the autosave state machine, the
 * conflict gate, and the Host write calls.
 *
 * React owns mounting and prop changes only; every piece of live editing state
 * lives here so a re-render never rebuilds the document or loses an edit.
 */
import { Compartment, EditorState } from '@codemirror/state'
import {
  EditorView, dropCursor, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { insertNewlineContinueMarkup, markdown } from '@codemirror/lang-markdown'
import { MAX_BYTES, MAX_LINES, analyzeText, encodeText } from './fidelity.js'
import { clientContext } from './client-context.js'
import { clampFontSize, currentFontSize, setManualMode } from './store.js'

/** Autosave delay after the last keystroke. */
const AUTOSAVE_DELAY_MS = 800

/** Where the Host half answers. */
const ENDPOINT = '/md-editor'

/** Markdown syntax colors, all through the host's theme tokens. */
const markdownHighlight = HighlightStyle.define([
  { tag: tags.heading, color: 'var(--dsw-alias-label-primary)', fontWeight: '700' },
  { tag: tags.strong, color: 'var(--dsw-alias-label-primary)', fontWeight: '700' },
  { tag: tags.emphasis, color: 'var(--dsw-alias-label-primary)', fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--dsw-alias-brand-primary)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--dsw-alias-label-secondary)' },
  { tag: tags.monospace, color: 'var(--dsw-alias-state-warn-primary)' },
  { tag: tags.quote, color: 'var(--dsw-alias-label-secondary)', fontStyle: 'italic' },
  { tag: tags.strikethrough, color: 'var(--dsw-alias-label-secondary)', textDecoration: 'line-through' },
  { tag: tags.list, color: 'var(--dsw-alias-label-primary)' },
  { tag: tags.contentSeparator, color: 'var(--dsw-alias-label-secondary)' },
  { tag: tags.processingInstruction, color: 'var(--dsw-alias-state-idle-primary)' },
  { tag: tags.meta, color: 'var(--dsw-alias-label-secondary)' },
])

/** The editor surface itself; colors come from theme tokens so both themes work. */
const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-primary)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    lineHeight: '1.65',
    overflow: 'auto',
  },
  '.cm-content': { padding: '10px 0 56px', caretColor: 'var(--dsw-alias-brand-primary)' },
  '.cm-line': { padding: '0 12px' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    border: 'none',
    paddingLeft: '4px',
  },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--dsw-alias-label-primary)' },
  '.cm-activeLine': { backgroundColor: 'var(--dsw-alias-bg-layer-2)' },
  // The browser paints the selection itself: one highlight colour that follows
  // the host theme, and a text colour that stays readable over it.
  '.cm-content ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent)',
    color: 'inherit',
  },
  '.cm-content::selection': {
    backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent)',
    color: 'inherit',
  },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--dsw-alias-brand-primary)' },
  '.cm-panels': {
    backgroundColor: 'var(--dsw-alias-bg-layer-1)',
    color: 'var(--dsw-alias-label-primary)',
    borderTop: '1px solid var(--dsw-alias-border-l1)',
  },
  '.cm-panels input, .cm-panels button': {
    color: 'var(--dsw-alias-label-primary)',
    backgroundColor: 'var(--dsw-alias-bg-layer-2)',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: '4px',
    font: 'inherit',
  },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent)' },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, transparent)',
  },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent)',
  },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 18%, transparent)' },
})

/** Map a Host failure code to the banner key explaining a read-only degradation. */
const READONLY_BY_CODE = {
  OUTSIDE_WORKSPACE: 'outside',
  NO_WORKSPACE: 'noworkspace',
  NO_SESSION: 'noworkspace',
  UNAUTHORIZED: 'unknown',
  CHANNEL_DOWN: 'unknown',
  FS_PERMISSION_DENIED: 'permission',
  FS_SANDBOX_DENIED: 'permission',
  FS_NOT_FOUND: 'gone',
}

/** CodeMirror's own search-panel strings, mapped to this plugin's copy. */
const SEARCH_PHRASES = {
  'Find': 'cm.find',
  'Replace': 'cm.replace',
  'replace': 'cm.replace',
  'next': 'cm.next',
  'previous': 'cm.previous',
  'all': 'cm.all',
  'match case': 'cm.matchCase',
  'by word': 'cm.byWord',
  'regexp': 'cm.regexp',
  'replace all': 'cm.replaceAll',
  'close': 'cm.close',
  'current match': 'cm.currentMatch',
  'Go to line': 'cm.goToLine',
  'go': 'cm.go',
  'on line': 'cm.onLine',
  'replaced $ matches': 'cm.replacedMatches',
  'replaced match on line $': 'cm.replacedLine',
}

/**
 * Translate CodeMirror's built-in panel strings through this plugin's namespace.
 * @param {(key: string) => string} t - the plugin's translator.
 * @returns {Record<string, string>} the phrase table.
 */
function searchPhrases(t) {
  /** @type {Record<string, string>} */
  const phrases = {}
  for (const [phrase, key] of Object.entries(SEARCH_PHRASES)) phrases[phrase] = t(key)
  return phrases
}

/**
 * The editor's own text size, as a reconfigurable theme.
 * @param {number} size - the size in CSS pixels.
 * @returns {import('@codemirror/state').Extension} the theme extension.
 */
function fontTheme(size) {
  return EditorView.theme({ '&': { fontSize: `${size}px` } })
}

/**
 * POST one JSON command to the Host half.
 * @param {object} payload - the command, including its `op`.
 * @returns {Promise<{status: number, data: object}>} the HTTP status and the decoded body.
 */
async function callHost(payload) {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'same-origin',
  })
  let data = {}
  try {
    data = await response.json()
  } catch {
    data = { ok: false, code: 'CHANNEL_DOWN' }
  }
  return { status: response.status, data }
}

/** Where one address's caret and scroll were when its body last unmounted. */
const memories = new Map()

/** The editor for one tab. */
export class EditorController {
  /**
   * @param {object} options - identity, the shared store, and copy.
   * @param {string} options.address - the tab's resource address.
   * @param {string|undefined} options.sessionId - Session parsed from the address.
   * @param {string|undefined} options.path - absolute path reported by the file resource.
   * @param {object} options.entry - the shared per-tab store.
   * @param {(key: string, params?: object) => string} options.t - localized copy.
   */
  constructor({ address, sessionId, path, entry, t }) {
    this.address = address
    this.sessionId = sessionId
    this.path = path
    this.entry = entry
    this.t = t
    this.view = null
    this.disposed = false
    this.readOnly = false
    this.focused = false
    this.dirty = false
    this.saving = false
    this.queued = false
    this.timer = 0
    this.baseline = { version: undefined, text: '', raw: undefined }
    this.verifying = false
    this.pendingConflict = false
    this.pendingScroll = undefined
    this.scrollTop = 0
    this.composing = false
    this.deferred = false
    this.deferredSource = undefined
    this.scrollPin = undefined
    this.scrollPinListener = undefined
    this.scrollPinUntil = 0
    this.fidelity = undefined
    this.readOnlyCompartment = new Compartment()
    this.wrapCompartment = new Compartment()
    this.fontCompartment = new Compartment()
    this.fontSize = clampFontSize(currentFontSize())
    this.onBlur = (event) => {
      // A null relatedTarget means focus went nowhere usable — typically because
      // the body is being unmounted — and that is exactly the case where the
      // editor should come back focused.
      if (event?.relatedTarget != null) this.focused = false
      // A composition cannot outlive focus; a missed compositionend must not
      // block saving forever.
      if (this.composing) {
        this.composing = false
        if (this.dirty) this.schedule()
      }
      this.flush('blur')
    }
    this.onFocus = () => { this.focused = true }
    this.onScroll = () => {
      if (this.view !== null) this.scrollTop = this.view.scrollDOM.scrollTop
    }
    this.onVisibility = () => {
      if (globalThis.document?.visibilityState === 'hidden') this.flush('hidden')
    }
    this.onKeyDown = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        event.stopPropagation()
        this.flush('shortcut')
      }
    }
    // An unfinished input-method composition exists only in the DOM: the
    // document does not hold it yet. Writing the file now would move the
    // content under the composition, and the shell's re-read would rebuild the
    // editor and throw the composed characters away.
    this.onCompositionStart = () => { this.composing = true }
    this.onCompositionEnd = () => {
      this.composing = false
      const deferred = this.deferredSource
      this.deferredSource = undefined
      if (deferred !== undefined) {
        this.onSource(deferred.source, deferred.version)
        return
      }
      if (this.deferred === true) {
        this.deferred = false
        // Let CodeMirror finish applying the committed text first.
        setTimeout(() => { void this.save() }, 0)
        return
      }
      if (this.dirty) this.schedule()
    }
    this.entry.flush = () => this.flush('toolbar')
    this.uid = Math.random().toString(36).slice(2, 7)
  }

  /** @returns {string} the text currently in the editor. */
  currentText() {
    return this.view === null ? this.baseline.text : this.view.state.doc.toString()
  }

  /**
   * Whether an input-method composition is still in progress.
   *
   * The edit's own flag is authoritative; CodeMirror's counter is honoured only
   * while the editor has focus, because a composition cannot outlive focus and
   * a stale counter must never block saving forever.
   * @returns {boolean} true while composed text has not reached the document yet.
   */
  isComposing() {
    if (this.composing) return true
    return this.view !== null && this.view.composing && this.view.hasFocus
  }

  /**
   * Create the view for a decoded document.
   * @param {HTMLElement} host - the element the editor fills.
   * @param {object} source - the decoded document from {@link decodeBytes}.
   */
  mount(host, source, options = {}) {
    this.fidelity = { eol: source.eol, bom: source.bom }
    this.baseline = { version: undefined, text: source.text, raw: source.raw }
    // Wrapping is applied at creation so a mount never reflows the text right
    // after the scroll offset was restored.
    this.wrapped = options.wrap === true
    const memory = memories.get(this.address)
    // The document owner unmounts this body while it re-reads a changed file.
    // Unsaved edits must survive that round trip: the editor comes back with
    // them, and the conflict panel asks which side to keep.
    const pendingEdits = memory !== undefined && memory.dirty === true && memory.text !== source.text
    const initialText = pendingEdits ? memory.text : source.text
    const state = EditorState.create({
      doc: initialText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        dropCursor(),
        indentOnInput(),
        bracketMatching(),
        highlightSelectionMatches(),
        search({ top: true }),
        EditorState.phrases.of(searchPhrases(this.t)),
        syntaxHighlighting(markdownHighlight),
        markdown(),
        keymap.of([
          { key: 'Ctrl-s', run: () => { this.flush('shortcut'); return true } },
          { key: 'Mod-s', run: () => { this.flush('shortcut'); return true } },
          { key: 'Enter', run: insertNewlineContinueMarkup },
          indentWithTab,
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        editorTheme,
        this.fontCompartment.of(fontTheme(this.fontSize)),
        this.readOnlyCompartment.of([EditorState.readOnly.of(false), EditorView.editable.of(true)]),
        this.wrapCompartment.of(this.wrapped ? EditorView.lineWrapping : []),
        EditorView.updateListener.of((update) => { this.onUpdate(update) }),
      ],
    })
    this.view = new EditorView({ state, parent: host })
    this.view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true })
    this.view.dom.addEventListener('compositionstart', this.onCompositionStart)
    this.view.dom.addEventListener('compositionend', this.onCompositionEnd)
    host.ownerDocument.addEventListener('keydown', this.onKeyDown, true)
    host.addEventListener('focusout', this.onBlur)
    host.addEventListener('focusin', this.onFocus)
    globalThis.document?.addEventListener('visibilitychange', this.onVisibility)
    this.publishStats()
    this.publish('idle')
    this.entry.patch({ manual: this.entry.getSnapshot().manual, fontSize: this.fontSize })
    // The size preference is shared by every open editor.
    this.unsubscribe = this.entry.subscribe(() => {
      const size = this.entry.getSnapshot().fontSize
      if (size !== undefined && size !== this.fontSize) this.applyFontSize(size)
    })
    if (pendingEdits) {
      this.dirty = true
      this.pendingConflict = true
      this.entry.patch({
        status: 'conflict',
        code: '',
        message: '',
        conflict: { diskText: source.raw, diskVersion: undefined, mineText: memory.text },
      })
      this.view.dispatch({
        selection: { anchor: Math.min(memory.anchor, this.view.state.doc.length), head: Math.min(memory.head, this.view.state.doc.length) },
      })
      if (memory.focused) this.view.focus()
    }
    // The document owner unmounts the body while it re-reads a changed file, so
    // one address's last caret, status, and scroll survive that round trip.
    this.pendingScroll = memory?.scrollTop
    if (memory !== undefined && !pendingEdits && memory.text === source.text) {
      const length = this.view.state.doc.length
      this.view.dispatch({
        selection: { anchor: Math.min(memory.anchor, length), head: Math.min(memory.head, length) },
      })
      const restored = memory.status === 'saving' ? 'dirty' : memory.status === 'readonly' ? 'idle' : memory.status
      this.entry.patch({ status: restored })
      if (memory.focused) this.view.focus()
    }
    return this.view
  }

  /**
   * Re-apply the scroll offset this editor had before the owner re-read the file.
   *
   * The document owner claims the scrollport on mount and restores its own
   * remembered offset, which is measured against whatever renderer held the tab
   * before and can be stale; the editor's own offset is what the user left.
   */
  restoreScroll() {
    const top = this.pendingScroll
    this.pendingScroll = undefined
    if (this.view === null || top === undefined || !(top > 0)) return
    this.endScrollRestore()
    const apply = () => {
      if (this.disposed || this.view === null) return
      if (this.view.scrollDOM.scrollTop !== top) this.view.scrollDOM.scrollTop = top
    }
    // CodeMirror measures line heights asynchronously and may scroll the
    // selection into view from those measurements, so a fixed set of passes is
    // not enough: the surface has to be held at the user's offset until it
    // settles. A wheel, touch, mouse press, or key press ends the correction so
    // the reader always wins over the restoration.
    const stop = () => this.endScrollRestore()
    apply()
    requestAnimationFrame(apply)
    this.scrollPinUntil = performance.now() + 1200
    // A scroll event is the earliest sign of a move, so it reverts one frame
    // sooner than the poll below.
    this.scrollPinListener = () => {
      if (performance.now() > this.scrollPinUntil) {
        stop()
        return
      }
      apply()
    }
    this.view.scrollDOM.addEventListener('scroll', this.scrollPinListener, { passive: true })
    this.scrollPin = setInterval(() => {
      if (performance.now() > this.scrollPinUntil) {
        stop()
        return
      }
      apply()
    }, 80)
    this.scrollStops = [
      () => this.view?.scrollDOM.removeEventListener('wheel', stop),
      () => this.view?.scrollDOM.removeEventListener('touchstart', stop),
      () => this.view?.scrollDOM.removeEventListener('mousedown', stop, true),
      () => globalThis.document?.removeEventListener('keydown', stop, true),
    ]
    this.view.scrollDOM.addEventListener('wheel', stop, { passive: true, once: true })
    this.view.scrollDOM.addEventListener('touchstart', stop, { passive: true, once: true })
    this.view.scrollDOM.addEventListener('mousedown', stop, { capture: true, once: true })
    globalThis.document?.addEventListener('keydown', stop, true)
  }

  /** Drop any pending scroll-correction work. */
  endScrollRestore() {
    if (this.scrollPin !== undefined) clearInterval(this.scrollPin)
    this.scrollPin = undefined
    if (this.scrollPinListener !== undefined) {
      this.view?.scrollDOM.removeEventListener('scroll', this.scrollPinListener)
      this.scrollPinListener = undefined
    }
    for (const off of this.scrollStops ?? []) off()
    this.scrollStops = undefined
  }

  /**
   * Ask the Host whether this document is writable and take its current version.
   * @returns {Promise<void>} resolves once the probe answered.
   */
  async probe() {
    if (this.sessionId === undefined || this.path === undefined) return
    let answer
    try {
      answer = await callHost({ op: 'probe', sessionId: this.sessionId, path: this.path })
    } catch {
      this.degrade('unknown')
      return
    }
    if (this.disposed) return
    const { status, data } = answer
    if (status === 401 || status === 403) {
      this.degrade('unknown')
      return
    }
    if (data.ok !== true) {
      this.degrade(READONLY_BY_CODE[data.code] ?? 'unknown')
      return
    }
    this.baseline.version = data.version
    if (data.mode === 'read-only') this.degrade('permission')
    // A conflict restored across a body remount learns the disk version here.
    if (this.pendingConflict === true) {
      const conflict = this.entry.getSnapshot().conflict
      this.entry.patch({
        conflict: {
          ...conflict,
          diskVersion: data.version,
          mineText: this.currentText(),
        },
      })
      this.pendingConflict = false
    }
  }

  /**
   * Adopt a newly arrived source, from the first load or from a disk change.
   * @param {object} source - the decoded document from {@link decodeBytes}.
   * @param {string|undefined} version - the resource version observed with it.
   */
  onSource(source, version) {
    if (this.disposed || this.readOnly) return
    // Replacing the document under an unfinished composition would discard it.
    if (this.isComposing()) {
      this.deferredSource = { source, version }
      return
    }
    if (source.ok !== true) {
      this.degrade(source.code === 'MIXED_EOL' ? 'eol' : 'encoding')
      return
    }
    if (source.bytes > MAX_BYTES) {
      this.degrade('large')
      return
    }
    if (source.lines > MAX_LINES) {
      this.degrade('lines')
      return
    }
    if (this.view === null) return
    if (source.raw === this.baseline.raw) {
      if (version !== undefined) this.baseline.version = version
      return
    }
    // A re-read of the text this editor already shows — typically the echo of
    // this plugin's own write — refreshes the version without touching the view.
    if (source.text === this.currentText()) {
      this.baseline = { version, text: source.text, raw: source.raw }
      return
    }
    // The delivered bytes are only a hint: a re-read can race this plugin's own
    // write and carry the pre-write snapshot. The Host read is the authority.
    if (this.saving) return
    void this.verifyExternal(version)
  }

  /**
   * Compare the editor with the file the Host reports right now, then either
   * adopt the disk text or raise the conflict panel.
   * @param {string|undefined} hintedVersion - the version the re-read claimed.
   * @returns {Promise<void>} resolves once the comparison settled.
   */
  async verifyExternal(hintedVersion) {
    if (this.verifying || this.disposed || this.readOnly || this.isComposing()) return
    this.verifying = true
    let diskRaw
    let diskVersion
    try {
      if (this.sessionId === undefined || this.path === undefined) throw new Error('no file identity')
      const remote = clientContext()?.remote
      const result = await remote.workspaceFiles.readBytes(this.sessionId, this.path, {}, new AbortController().signal)
      if (result.ok !== true) throw new Error('read failed')
      diskRaw = new TextDecoder('utf-8', { ignoreBOM: true }).decode(result.value.data)
      diskVersion = result.value.version
    } catch {
      this.verifying = false
      return
    }
    this.verifying = false
    if (this.disposed || this.readOnly) return
    if (diskRaw === this.baseline.raw) {
      this.baseline.version = diskVersion ?? hintedVersion
      return
    }
    if (this.dirty) {
      this.entry.patch({
        status: 'conflict',
        code: '',
        message: '',
        conflict: { diskText: diskRaw, diskVersion: diskVersion ?? hintedVersion, mineText: this.currentText() },
      })
      return
    }
    this.reload(diskRaw, diskVersion ?? hintedVersion)
    this.publish('synced')
    this.clearTimer()
    this.timer = setTimeout(() => { if (!this.disposed && !this.dirty) this.publish('idle') }, 1600)
  }

  /**
   * Rebuild the editor content from disk without losing the read-only state.
   * @param {string} raw - the source text as decoded, including any BOM.
   * @param {string|undefined} version - its resource version.
   */
  reload(raw, version) {
    const analyzed = analyzeText(raw)
    if (analyzed.ok !== true) {
      this.degrade(analyzed.code === 'MIXED_EOL' ? 'eol' : 'encoding')
      return
    }
    this.fidelity = { eol: analyzed.eol, bom: analyzed.bom }
    this.baseline = { version, text: analyzed.text, raw }
    this.dirty = false
    this.entry.patch({ conflict: null })
    if (this.view !== null) {
      // Replacing the whole document moves the selection, and CodeMirror scrolls
      // a moved selection into view; the reader's offset must survive the swap.
      const scrollTop = this.view.scrollDOM.scrollTop
      this.view.dispatch({
        changes: { from: 0, to: this.view.state.doc.length, insert: analyzed.text },
        selection: { anchor: Math.min(this.view.state.selection.main.anchor, analyzed.text.length) },
      })
      if (scrollTop > 0) {
        const hold = () => {
          if (this.disposed || this.view === null) return
          if (this.view.scrollDOM.scrollTop !== scrollTop) this.view.scrollDOM.scrollTop = scrollTop
        }
        hold()
        requestAnimationFrame(hold)
        setTimeout(hold, 80)
      }
    }
    this.publishStats()
  }

  /**
   * Switch the automatic-saving preference and save what is pending when it is turned off.
   * @param {boolean} manual - true to stop saving automatically.
   */
  setManual(manual) {
    setManualMode(manual)
    if (manual) this.clearTimer()
    else if (this.dirty) this.schedule()
  }

  /**
   * Apply the document toolbar's wrapping preference.
   * @param {boolean} wrap - whether long lines wrap.
   */
  setWrap(wrap) {
    if (this.view === null) return
    const next = wrap === true
    // The body re-mounts with the tab's wrap preference; a no-op here keeps that
    // mount from reflowing the text and moving the restored scroll offset.
    if (next === this.wrapped) return
    this.wrapped = next
    this.endScrollRestore()
    this.view.dispatch({
      effects: this.wrapCompartment.reconfigure(next ? EditorView.lineWrapping : []),
    })
  }

  /**
   * Resize the editor text without rebuilding the document.
   * @param {number} size - the size in CSS pixels.
   */
  applyFontSize(size) {
    const clamped = clampFontSize(size)
    if (this.view === null || clamped === this.fontSize) return
    this.fontSize = clamped
    this.endScrollRestore()
    this.view.dispatch({ effects: this.fontCompartment.reconfigure(fontTheme(this.fontSize)) })
  }

  /**
   * Scroll one source line into view, for a tab opened at a line.
   * @param {number} line - 1-based line number.
   */
  reveal(line) {
    if (this.view === null || !Number.isFinite(line)) return
    this.endScrollRestore()
    const { doc } = this.view.state
    const number = Math.min(Math.max(1, Math.trunc(line)), doc.lines)
    const position = doc.line(number).from
    this.view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'center' }) })
    this.view.focus()
  }

  /**
   * Save if anything is pending.
   * @param {string} reason - what asked for the save; used to avoid autosave while a conflict stands.
   */
  flush(reason) {
    if (this.disposed || this.readOnly || this.view === null) return
    if (this.entry.getSnapshot().status === 'conflict') return
    // A save under an unfinished composition would move the content and, by
    // making the shell re-read the file, end the composition.
    if (this.isComposing()) {
      this.deferred = true
      return
    }
    this.clearTimer()
    if (reason !== 'shortcut' && reason !== 'toolbar' && !this.dirty) return
    void this.save()
  }

  /** Arm the autosave timer; manual mode leaves the edit pending. */
  schedule() {
    if (this.disposed || this.readOnly || this.entry.getSnapshot().manual) return
    this.clearTimer()
    this.timer = setTimeout(() => { void this.save() }, AUTOSAVE_DELAY_MS)
  }

  /** Cancel a pending autosave. */
  clearTimer() {
    if (this.timer !== 0) {
      clearTimeout(this.timer)
      this.timer = 0
    }
  }

  /**
   * Write the editor text to disk under the version guard.
   * @returns {Promise<void>} resolves once the attempt settled.
   */
  async save() {
    this.clearTimer()
    if (this.disposed || this.readOnly || this.view === null) return
    if (this.entry.getSnapshot().status === 'conflict') return
    if (this.isComposing()) {
      this.deferred = true
      return
    }
    const text = this.currentText()
    if (text === this.baseline.text && this.baseline.version !== undefined) {
      this.dirty = false
      this.publish('saved')
      return
    }
    if (this.saving) {
      this.queued = true
      return
    }
    this.saving = true
    this.entry.patch({ message: '' })
    this.publish('saving')
    let answer
    try {
      answer = await callHost({
        op: 'save',
        sessionId: this.sessionId,
        path: this.path,
        content: encodeText(text, this.fidelity),
        version: this.baseline.version,
      })
    } catch {
      this.saving = false
      this.publish('error', this.t('error.network'))
      return
    }
    this.saving = false
    if (this.disposed) return
    const { data } = answer
    if (data.ok === true) {
      this.baseline = { version: data.version, text, raw: encodeText(text, this.fidelity) }
      this.dirty = false
      this.publish('saved')
      this.entry.patch({ conflict: null })
    } else {
      this.handleFailure(data)
    }
    if (this.queued) {
      this.queued = false
      if (!this.readOnly && this.dirty) this.schedule()
    }
  }

  /**
   * Turn one Host failure into either a conflict panel or a read-only banner.
   * @param {{code?: string, message?: string, version?: string, diskText?: string}} data - the failure body.
   */
  handleFailure(data) {
    const code = data.code ?? 'UNKNOWN'
    if (code === 'FS_STALE_VERSION') {
      this.entry.patch({
        status: 'conflict',
        code: '',
        message: '',
        conflict: { diskText: data.diskText ?? null, diskVersion: data.version, mineText: this.currentText() },
      })
      return
    }
    if (code === 'FS_TOO_LARGE') {
      this.publish('error', this.t('error.tooLarge'))
      return
    }
    const reason = READONLY_BY_CODE[code]
    if (reason !== undefined) {
      this.degrade(reason)
      return
    }
    this.publish('error', this.t('error.unknown'))
  }

  /** Resolve a conflict in favor of the editor's text by writing over the disk version. */
  keepMine() {
    const conflict = this.entry.getSnapshot().conflict
    if (conflict === null) return
    this.baseline.version = conflict.diskVersion
    this.entry.patch({ conflict: null, status: 'dirty' })
    this.dirty = true
    void this.save()
  }

  /** Resolve a conflict in favor of the disk text. */
  useDisk() {
    const conflict = this.entry.getSnapshot().conflict
    if (conflict === null) return
    const raw = conflict.diskText
    if (typeof raw !== 'string') {
      this.entry.patch({ conflict: null, status: 'dirty' })
      void this.probe().then(() => this.publish('idle'))
      return
    }
    this.reload(raw, conflict.diskVersion)
    this.entry.patch({ status: 'saved' })
  }

  /**
   * Pin the editor read-only and explain why.
   * @param {string} reason - one of the `banner.readonly.*` keys.
   */
  degrade(reason) {
    this.readOnly = true
    this.clearTimer()
    this.dirty = false
    this.entry.patch({ conflict: null })
    if (this.view !== null) {
      this.view.dispatch({
        effects: this.readOnlyCompartment.reconfigure([
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
        ]),
      })
    }
    this.entry.patch({ status: 'readonly', code: reason, message: this.t(`banner.readonly.${reason}`) })
  }

  /**
   * Publish a status and its message.
   * @param {string} status - the state machine's current state.
   * @param {string} [message] - a user-facing line, when the state needs one.
   */
  publish(status, message = '') {
    if (this.readOnly && status !== 'readonly') return
    this.entry.patch({ status, message })
  }

  /** Refresh the visible line and character counts. */
  publishStats() {
    if (this.view === null) return
    const { doc } = this.view.state
    this.entry.patch({ lines: doc.lines, chars: doc.length })
  }

  /**
   * React to one CodeMirror update.
   * @param {import('@codemirror/view').ViewUpdate} update - the update.
   */
  onUpdate(update) {
    if (!update.docChanged) return
    this.publishStats()
    if (this.readOnly || this.disposed) return
    if (this.entry.getSnapshot().status === 'conflict') return
    // Undoing back to the saved text leaves nothing to write.
    if (this.currentText() === this.baseline.text) {
      this.dirty = false
      this.clearTimer()
      this.publish('saved')
      return
    }
    this.dirty = true
    this.publish('dirty')
    // Keep the edit pending until the input method commits it.
    if (this.isComposing()) {
      this.deferred = true
      return
    }
    this.schedule()
  }

  /** Write the pending text without waiting, for page teardown. */
  flushOnUnload() {
    if (this.disposed || this.readOnly || this.view === null || !this.dirty) return
    if (this.entry.getSnapshot().status === 'conflict') return
    // Composition text is not in the document yet; a write here would save half
    // an input-method session.
    if (this.isComposing()) return
    const text = this.currentText()
    try {
      void fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          op: 'save',
          sessionId: this.sessionId,
          path: this.path,
          content: encodeText(text, this.fidelity),
          version: this.baseline.version,
        }),
        credentials: 'same-origin',
        keepalive: true,
      })
    } catch {
      // A teardown write is best effort; the next open reports the disk state.
    }
  }

  /** Release the view, listeners, and the shared store's binding. */
  dispose() {
    if (this.disposed) return
    this.flushOnUnload()
    this.disposed = true
    this.clearTimer()
    this.endScrollRestore()
    this.unsubscribe?.()
    this.unsubscribe = undefined
    if (this.entry.flush !== null) this.entry.flush = null
    const host = this.view?.dom?.parentElement ?? null
    if (this.view !== null) {
      const selection = this.view.state.selection.main
      // The passive cleanup runs after React detached the DOM, where `scrollTop`
      // reads 0; the listener's last observation is the position to keep.
      const detached = this.view.scrollDOM.isConnected === false
      memories.set(this.address, {
        text: this.view.state.doc.toString(),
        dirty: this.dirty,
        anchor: selection.anchor,
        head: selection.head,
        scrollTop: detached ? this.scrollTop : this.view.scrollDOM.scrollTop,
        status: this.entry.getSnapshot().status,
        focused: this.focused === true,
      })
    }
    if (host !== null) {
      host.ownerDocument.removeEventListener('keydown', this.onKeyDown, true)
      host.removeEventListener('focusout', this.onBlur)
      host.removeEventListener('focusin', this.onFocus)
    }
    this.view?.scrollDOM.removeEventListener('scroll', this.onScroll)
    this.view?.dom.removeEventListener('compositionstart', this.onCompositionStart)
    this.view?.dom.removeEventListener('compositionend', this.onCompositionEnd)
    globalThis.document?.removeEventListener('visibilitychange', this.onVisibility)
    this.view?.destroy()
    this.view = null
  }
}

