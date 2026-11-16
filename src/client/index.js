/**
 * Browser half: register one Markdown document implementation that edits in place.
 *
 * The document-preview shell keeps owning the tab, the path header, the reload
 * and wrap controls, and the "open with" menu; this plugin contributes only the
 * implementation metadata and the body that runs under it.
 */
import { EditorBody } from './EditorBody.js'
import { EditorToolbar } from './Toolbar.js'
import { setClientContext } from './client-context.js'
import { en, zh } from './locales.js'

/** Implementation identity, shared by the metadata and the document slot key. */
export const ID = 'dsh-md-editor'

/** This plugin's client locale namespace. */
export const NS = 'mdEditor'

/**
 * Required browser services: the slot registry, copy, the document-preview
 * registry, and the workspace file reader the body loads content with.
 */
export const inject = ['slots', 'locale', 'documentPreviews', 'remote', 'remote.workspaceFiles']

/**
 * Register copy, the implementation metadata, its body, and its toolbar control.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the client context.
 */
export function apply(ctx) {
  setClientContext(ctx)
  ctx.effect(() => () => setClientContext(undefined), 'dsh-md-editor: context handle')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-md-editor: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.documentPreviews.register({
    id: ID,
    extensions: ['md', 'markdown'],
    // The external band outranks the shipped Markdown renderer, so a `.md` file
    // opens in the editor; the "open with" menu still lists the shipped viewer.
    priority: 'extension',
    title: () => t('viewer.label'),
    // The body reads the file itself. A renderer-mode body keeps running while
    // the shell reloads content, so a save never rebuilds the editor.
    loading: 'renderer',
    wrap: true,
  }), 'dsh-md-editor: document implementation')
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register(
    { name: 'sidebar.right.tab.document', key: ID, locale: NS },
    EditorBody,
  )), 'dsh-md-editor: document body')
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document.action', () => ctx.slots.register(
    { name: 'sidebar.right.tab.document.action', key: ID, locale: NS },
    EditorToolbar,
  )), 'dsh-md-editor: toolbar control')
}
