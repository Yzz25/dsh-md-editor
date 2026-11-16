/** The editor body: owns one CodeMirror instance behind the document-preview shell. */
import { createElement as h, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { parseAddress } from './address.js'
import { clientContext } from './client-context.js'
import { EditorController } from './editor.js'
import { decodeBytes } from './fidelity.js'
import { zh } from './locales.js'
import { MAX_FONT_SIZE, MIN_FONT_SIZE, entryOf, setEditorFontSize } from './store.js'
import styles from 'virtual:styles'

/** @param {unknown} value - a wire byte array in any of its transferable shapes. */
function toBytes(value) {
  if (value instanceof Uint8Array) return value
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return new Uint8Array(0)
}

/**
 * Translate with the plugin's own Chinese dictionary when the locale service is unavailable.
 * @param {string} key - dictionary key.
 * @param {Record<string, unknown>} [params] - `{name}` substitutions.
 * @returns {string} the message.
 */
function fallbackTranslate(key, params) {
  let text = zh[key] ?? key
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) text = text.split(`{${name}}`).join(String(value))
  }
  return text
}

/**
 * A small padlock marking a read-only editor.
 * @returns {import('react').ReactNode} the glyph.
 */
function LockIcon() {
  return h(
    'svg',
    { width: 10, height: 10, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', key: 'lock' },
    h('rect', { x: 3.5, y: 7, width: 9, height: 6.5, rx: 1.4, fill: 'currentColor' }),
    h('path', { d: 'M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7', stroke: 'currentColor', strokeWidth: 1.4 }),
  )
}

/**
 * The Markdown document body for `sidebar.right.tab.document`.
 * @param {object} props - the document owner's inputs plus the tab's hooks and copy.
 * @returns {import('react').ReactNode} the editor surface.
 */
export function EditorBody(props) {
  const { content, resourceAddress, wrap, scrollportRef, useResource, useTabInfo, t } = props
  const tr = typeof t === 'function' ? t : fallbackTranslate
  const meta = useResource(resourceAddress)
  const { tab } = useTabInfo()
  const entry = entryOf(resourceAddress)
  const snapshot = useSyncExternalStore(entry.subscribe, entry.getSnapshot, entry.getSnapshot)
  const hostRef = useRef(null)
  const controllerRef = useRef(null)
  const sessionFile = useMemo(() => parseAddress(resourceAddress), [resourceAddress])
  const { requestFlush } = entry

  // Reading belongs to this implementation (`loading: 'renderer'`). The shell
  // hands over a revision handle instead of bytes, and — unlike a complete-bytes
  // body — it never unmounts the body when the file changes. That keeps the
  // editor's scroll position, caret, focus, and any unfinished input-method
  // composition intact across a save.
  const revision = content?.kind === 'renderer' ? content.revision : -1
  const observedVersion = meta.value?.version
  const [loaded, setLoaded] = useState({ source: undefined, version: undefined, path: undefined, seq: 0 })
  const appliedRef = useRef(0)
  const tokenRef = useRef(0)

  // Fetch the file whenever the shell reports a new revision or the file's
  // metadata version moves. One fetch per distinct (revision, version) pair:
  // the shell re-renders the body often, and a repeated read would be churn.
  const contentRef = useRef(content)
  contentRef.current = content
  const lastKeyRef = useRef('')
  useEffect(() => {
    const shell = contentRef.current
    if (sessionFile === undefined || shell?.kind !== 'renderer') return undefined
    const key = `${revision}:${observedVersion ?? ''}`
    if (lastKeyRef.current === key) return undefined
    lastKeyRef.current = key
    const token = ++tokenRef.current
    const controller = new AbortController()
    void (async () => {
      let result
      try {
        const remote = clientContext()?.remote
        if (remote?.workspaceFiles === undefined) throw new Error('no file reader')
        result = await remote.workspaceFiles.readBytes(sessionFile.sessionId, sessionFile.path, {}, controller.signal)
      } catch {
        if (token === tokenRef.current && controllerRef.current === null) {
          // Never leave the surface blank: an unreadable file is view-only and
          // says so, because the shell cannot show a reason for a body it has not
          // built yet.
          entry.patch({ status: 'readonly', code: 'unreadable', message: tr('banner.readonly.unreadable') })
          shell.failed()
        }
        return
      }
      if (token !== tokenRef.current || controller.signal.aborted) return
      if (result.ok !== true) {
        if (controllerRef.current === null) {
          entry.patch({ status: 'readonly', code: 'unreadable', message: tr('banner.readonly.unreadable') })
          shell.failed()
        }
        return
      }
      const source = decodeBytes(toBytes(result.value.data))
      setLoaded(previous => ({
        source,
        version: result.value.version,
        path: result.value.absolutePath,
        seq: previous.seq + 1,
      }))
      shell.loaded(result.value.version)
    })()
    return () => controller.abort()
  }, [sessionFile, revision, observedVersion])

  // One controller and one CodeMirror view per tab address, created on the first
  // read and kept across every later re-read.
  const ready = loaded.source !== undefined
  useEffect(() => {
    const host = hostRef.current
    if (host === null || !ready || controllerRef.current !== null) return undefined
    const controller = new EditorController({
      address: resourceAddress,
      sessionId: sessionFile?.sessionId,
      path: loaded.path ?? meta.value?.absolutePath,
      entry,
      t: tr,
    })
    controllerRef.current = controller
    controller.mount(host, {
      text: loaded.source.text ?? '',
      raw: loaded.source.raw ?? loaded.source.text ?? '',
      eol: loaded.source.eol ?? 'lf',
      bom: loaded.source.bom ?? false,
    }, { wrap })
    scrollportRef(controller.view.scrollDOM)
    // The owner restores its own remembered offset when it claims the
    // scrollport; this editor's offset is the newer one.
    controller.restoreScroll()
    return () => {
      scrollportRef(null)
      controller.dispose()
      if (controllerRef.current === controller) controllerRef.current = null
    }
    // The view is rebuilt only when the addressed document changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resourceAddress, ready])

  // The owner reports the Host path once the resource metadata is live; the
  // write channel may only be probed once that path is known.
  useEffect(() => {
    const controller = controllerRef.current
    if (controller === null) return
    const path = loaded.path ?? meta.value?.absolutePath
    controller.path = path
    if (path !== undefined) void controller.probe()
  }, [loaded.path, meta.value?.absolutePath])

  // A later read of the same tab feeds the live editor instead of rebuilding it.
  useEffect(() => {
    const controller = controllerRef.current
    if (controller === null || loaded.source === undefined) return
    if (appliedRef.current === loaded.seq) return
    appliedRef.current = loaded.seq
    controller.onSource(loaded.source, loaded.version)
  }, [loaded])

  useEffect(() => {
    controllerRef.current?.setWrap(wrap === true)
  }, [wrap])

  // A tab opened at a source line scrolls there once the document exists.
  const navigationRevision = tab.navigation?.revision
  const line = tab.navigation?.params?.line
  useEffect(() => {
    if (typeof line === 'number') controllerRef.current?.reveal(line)
  }, [navigationRevision, line])

  const status = snapshot.status
  const conflict = snapshot.conflict
  const readOnly = status === 'readonly'
  const stateLabel = tr(`status.${status}`)
  return h(
    'div',
    { className: 'md-editor', 'data-md-editor-state': status },
    h('style', { key: 'style' }, styles),
    conflict !== null && conflict !== undefined
      ? h(
        'div',
        { className: 'md-editor-banner', 'data-tone': 'conflict', 'data-md-editor-conflict': '' },
        h(
          'span',
          { className: 'md-editor-banner-text' },
          tr('banner.conflict.title'),
          h('span', { className: 'md-editor-banner-hint' }, tr('banner.conflict.hint')),
        ),
        h('button', {
          className: 'md-editor-button', type: 'button', 'data-md-editor-keep-mine': '',
          onClick: () => controllerRef.current?.keepMine(),
        }, tr('banner.conflict.keepMine')),
        h('button', {
          className: 'md-editor-button', type: 'button', 'data-md-editor-use-disk': '',
          onClick: () => controllerRef.current?.useDisk(),
        }, tr('banner.conflict.useDisk')),
      )
      : null,
    readOnly && snapshot.message !== ''
      ? h(
        'div',
        { className: 'md-editor-banner', 'data-tone': 'error', 'data-md-editor-readonly': snapshot.code },
        LockIcon(),
        h('span', { className: 'md-editor-banner-text' }, snapshot.message),
      )
      : null,
    status === 'error' && snapshot.message !== ''
      ? h(
        'div',
        { className: 'md-editor-banner', 'data-tone': 'error', 'data-md-editor-error': '' },
        h('span', { className: 'md-editor-banner-text' }, snapshot.message),
        h('button', {
          className: 'md-editor-button', type: 'button', 'data-md-editor-retry': '',
          onClick: () => controllerRef.current?.flush('toolbar'),
        }, tr('action.save')),
      )
      : null,
    h('div', { className: 'md-editor-host', ref: hostRef, 'data-md-editor-host': '' }),
    h(
      'div',
      { className: 'md-editor-foot' },
      h(
        'span',
        { className: 'md-editor-state', 'data-state': status, 'data-md-editor-status': status },
        h('span', { className: 'md-editor-dot', key: 'dot' }),
        readOnly ? LockIcon() : null,
        stateLabel,
      ),
      h(
        'span',
        { className: 'md-editor-font', 'data-md-editor-font': '' },
        h('button', {
          className: 'md-editor-button',
          type: 'button',
          'data-md-editor-font-smaller': '',
          title: tr('action.fontSmaller'),
          'aria-label': tr('action.fontSmaller'),
          disabled: snapshot.fontSize <= MIN_FONT_SIZE,
          onClick: () => setEditorFontSize(entry.getSnapshot().fontSize - 1),
        }, 'A-'),
        h(
          'span',
          { className: 'md-editor-font-value', title: tr('action.fontSize'), 'data-md-editor-font-value': '' },
          String(snapshot.fontSize),
        ),
        h('button', {
          className: 'md-editor-button',
          type: 'button',
          'data-md-editor-font-larger': '',
          title: tr('action.fontLarger'),
          'aria-label': tr('action.fontLarger'),
          disabled: snapshot.fontSize >= MAX_FONT_SIZE,
          onClick: () => setEditorFontSize(entry.getSnapshot().fontSize + 1),
        }, 'A+'),
      ),
      readOnly
        ? null
        : h('button', {
          className: 'md-editor-button', type: 'button', 'data-md-editor-autosave': '',
          'data-state': snapshot.manual ? 'off' : 'on',
          title: tr(snapshot.manual ? 'action.autosaveOn' : 'action.autosaveOff'),
          onClick: () => controllerRef.current?.setManual(!snapshot.manual),
        }, h('span', { className: 'md-editor-dot', key: 'dot' }), tr('action.autosave')),
      readOnly
        ? null
        : h('button', {
          className: 'md-editor-button', type: 'button', 'data-variant': 'primary', 'data-md-editor-save': '',
          disabled: status === 'saving' || conflict !== null && conflict !== undefined,
          onClick: () => requestFlush(),
        }, tr('action.save')),
      // Counts stay last: they are the one row element that may be clipped.
      h(
        'span',
        { className: 'md-editor-stat', 'data-md-editor-stat': '' },
        tr('stat.lines', { count: snapshot.lines }),
        ' · ',
        tr('stat.chars', { count: snapshot.chars }),
      ),
    ),
  )
}

