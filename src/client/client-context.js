/**
 * The plugin's client context, kept for service lookups made from components.
 *
 * Slot components receive owner props and hooks, not the plugin context, so the
 * context is published here when the plugin activates.
 */
let current

/**
 * Publish the activating context.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the client plugin context.
 */
export function setClientContext(ctx) {
  current = ctx
}

/**
 * Read the live client context.
 * @returns {import('@deepseek-ai/cordis').Context|undefined} the context, while the plugin is active.
 */
export function clientContext() {
  return current
}
