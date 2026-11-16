/**
 * Host half: the one write channel the browser half needs.
 *
 * The Sidebar's file channel is read-only, so this route turns one authenticated
 * browser request into one version-guarded filesystem write. Every request is
 * re-authorized here, every path is fenced to the Session's workspace, and the
 * write carries the sandbox policy the Session resolved.
 */

/** Route prefix owned by this plugin. */
const PREFIX = '/md-editor'

/** Largest request body accepted, in bytes; the client never sends edits this big. */
const MAX_REQUEST_BYTES = 12 * 1024 * 1024

/** Largest single write accepted, in bytes. */
const MAX_WRITE_BYTES = 8 * 1024 * 1024

/** Services the route needs before it can answer at all. */
export const inject = ['webServer', 'connection', 'fs']

/** Plugin name for diagnostics. */
export const name = 'dsh-md-editor'

/** Largest text the read answer carries back, in bytes. */
const MAX_READ_BYTES = 8 * 1024 * 1024

/**
 * Read one file as text while keeping a leading byte-order mark, which the
 * filesystem provider's own decoder would drop.
 * @param {object} ctx - the plugin context.
 * @param {object} target - the resolved file.
 * @returns {Promise<string>} the file's text as written.
 */
async function readRawText(ctx, target) {
  const bytes = await ctx.fs.readBytes(target, undefined, MAX_READ_BYTES)
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - the response.
 * @param {number} status - HTTP status.
 * @param {object} body - the JSON payload.
 */
function json(res, status, body) {
  if (res.headersSent) {
    res.end()
    return
  }
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

/**
 * Read a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @returns {Promise<object>} the parsed body.
 */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES) throw Object.assign(new Error('request body too large'), { status: 413 })
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('request is not valid JSON'), { status: 400 })
  }
}

/**
 * Reject a request the connection layer does not trust.
 * @param {object} ctx - the plugin context.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @returns {number|undefined} the rejection status, or undefined when the request may proceed.
 */
function rejectionOf(ctx, req) {
  const connection = ctx.get('connection')
  if (typeof connection?.requestRejection !== 'function') return 403
  return connection.requestRejection({ headers: req.headers })
}

/**
 * Resolve the addressed file and prove it lives inside the Session's workspace.
 * @param {object} ctx - the plugin context.
 * @param {object} body - the decoded request body.
 * @returns {Promise<{ ok: true, session: object, target: object } | { ok: false, code: string }>} the target or a refusal code.
 */
async function locate(ctx, body) {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
  const path = typeof body.path === 'string' ? body.path : undefined
  if (sessionId === undefined || path === '') return { ok: false, code: 'NO_SESSION' }
  if (path === undefined) return { ok: false, code: 'NO_PATH' }
  const sessions = ctx.get('sessions')
  const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
  if (session === undefined) return { ok: false, code: 'NO_SESSION' }
  const cwd = session.header?.cwd
  if (typeof cwd !== 'string' || cwd === '') return { ok: false, code: 'NO_WORKSPACE' }
  let rootTarget
  let target
  try {
    rootTarget = await ctx.fs.resolve(cwd)
    target = await ctx.fs.resolve(path)
  } catch {
    return { ok: false, code: 'FS_NOT_FOUND' }
  }
  if (!ctx.fs.contains(rootTarget, target)) return { ok: false, code: 'OUTSIDE_WORKSPACE' }
  return { ok: true, session, target }
}

/**
 * Resolve the sandbox policy for one Session.
 * @param {object} ctx - the plugin context.
 * @param {object} session - the live Session.
 * @returns {object|undefined} the policy, when the service is present.
 */
function policyOf(ctx, session) {
  const sandboxPolicy = ctx.get('sandboxPolicy')
  if (typeof sandboxPolicy?.resolve !== 'function') return undefined
  try {
    return sandboxPolicy.resolve({ session })
  } catch {
    return undefined
  }
}

/**
 * Answer one request: a metadata probe or a guarded write.
 * @param {object} ctx - the plugin context.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @param {import('node:http').ServerResponse} res - the response.
 * @returns {Promise<void>} resolves once the response was written.
 */
async function handle(ctx, req, res) {
  if (req.method !== 'POST') {
    json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' })
    return
  }
  const rejection = rejectionOf(ctx, req)
  if (rejection !== undefined) {
    json(res, rejection, { ok: false, code: 'UNAUTHORIZED' })
    return
  }
  const body = await readJson(req)
  const located = await locate(ctx, body)
  if (located.ok !== true) {
    json(res, 200, { ok: false, code: located.code })
    return
  }
  const policy = policyOf(ctx, located.session)
  if (body.op === 'probe') {
    const info = await ctx.fs.stat(located.target)
    if (info === undefined || info.type !== 'file') {
      json(res, 200, { ok: false, code: 'FS_NOT_FOUND' })
      return
    }
    json(res, 200, {
      ok: true,
      version: info.version,
      bytes: typeof info.size === 'number' ? info.size : null,
      mode: policy?.mode ?? 'workspace-write',
    })
    return
  }
  if (body.op !== 'save') {
    json(res, 400, { ok: false, code: 'UNKNOWN_OP' })
    return
  }
  const content = typeof body.content === 'string' ? body.content : undefined
  if (content === undefined) {
    json(res, 400, { ok: false, code: 'NO_CONTENT' })
    return
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
    json(res, 200, { ok: false, code: 'FS_TOO_LARGE' })
    return
  }
  const version = typeof body.version === 'string' ? body.version : undefined
  const intent = version === undefined ? undefined : { kind: 'replaceIfVersion', version }
  try {
    const outcome = await ctx.fs.writeText(located.target, content, intent, undefined, policy)
    json(res, 200, { ok: true, version: outcome.version })
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN'
    if (code === 'FS_STALE_VERSION') {
      // Hand back the current disk state so the UI can offer both sides.
      let diskText
      let info
      try {
        info = await ctx.fs.stat(located.target)
        diskText = await readRawText(ctx, located.target)
      } catch {
        diskText = undefined
      }
      json(res, 200, {
        ok: false,
        code,
        ...(info === undefined ? {} : { version: info.version }),
        ...(diskText === undefined ? {} : { diskText }),
      })
      return
    }
    json(res, 200, { ok: false, code, message: typeof error?.message === 'string' ? error.message : '' })
  }
}

/**
 * Register the route for the plugin's lifetime.
 * @param {object} ctx - the plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    handler: (req, res) => {
      void handle(ctx, req, res).catch((error) => {
        // A handler must answer; anything unexpected is a request-level failure.
        json(res, error?.status ?? 500, { ok: false, code: 'INTERNAL' })
      })
    },
  }), 'dsh-md-editor: /md-editor route')
}
