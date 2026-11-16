/** The document toolbar's control for this renderer: save state and Save now. */
import { createElement as h, Fragment, useSyncExternalStore } from 'react'
import { zh } from './locales.js'
import { entryOf } from './store.js'
import styles from 'virtual:styles'

/**
 * Translate with the plugin's own Chinese dictionary when the locale service is unavailable.
 * @param {string} key - dictionary key.
 * @returns {string} the message.
 */
function fallbackTranslate(key) {
  return zh[key] ?? key
}

/**
 * The compact control that sits beside the document toolbar's own tools.
 * @param {object} props - the tab hooks and this implementation's copy.
 * @returns {import('react').ReactNode} the control.
 */
export function EditorToolbar(props) {
  const { useTabInfo, t } = props
  const tr = typeof t === 'function' ? t : fallbackTranslate
  const { tab } = useTabInfo()
  const entry = entryOf(tab.contentId)
  const snapshot = useSyncExternalStore(entry.subscribe, entry.getSnapshot, entry.getSnapshot)
  const status = snapshot.status
  if (status === 'readonly') return null
  return h(
    Fragment,
    null,
    h('style', { key: 'style' }, styles),
    h(
      'button',
      {
        key: 'button',
        type: 'button',
        className: 'md-editor-tool',
        'data-state': status,
        'data-md-editor-tool': '',
        title: tr(`status.${status}`),
        onClick: () => entry.requestFlush(),
      },
      h('span', { className: 'md-editor-dot', key: 'dot' }),
      tr(`status.${status}`),
    ),
  )
}
