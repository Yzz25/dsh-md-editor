/**
 * The `dsh-resource://file/session/<sessionId>/<path>` address, read for the
 * Session id and the workspace path the file reads carry.
 *
 * The Client has no distributed address helper, so this parses the shape the
 * document preview registers rather than importing an internal package.
 *
 * Every segment is a URI segment: the address builder percent-encodes each path
 * segment, so a non-ASCII name arrives as `%E4%BD%BF…`. The file APIs take a
 * plain path, so the path must be decoded back before any read.
 * @param {string} address - a tab's content identity.
 * @returns {{ sessionId: string, path: string } | undefined} the Session and path,
 *   or undefined for any other address shape.
 */
export function parseAddress(address) {
  const match = /^dsh-resource:\/\/file\/session\/([^/]+)\/(.+)$/.exec(address)
  if (match === null) return undefined
  let sessionId = match[1]
  try {
    sessionId = decodeURIComponent(match[1])
  } catch {
    // A malformed escape keeps the raw id; the Host rejects unknown sessions.
  }
  let path = match[2]
  try {
    path = path.split('/').map((segment) => decodeURIComponent(segment)).join('/')
  } catch {
    // A malformed escape keeps the raw path; the read then fails with a message.
  }
  return { sessionId, path: normalizeSessionPath(path) }
}

/**
 * Strip URL-style leading slashes in front of a Windows drive letter.
 *
 * A file reference authored as `/C:/Users/…` reaches the resource address as
 * `session/<id>//C:/Users/…`, so the decoded path starts with `/C:/`. The
 * workspace-files host resolves that against the current drive root and
 * answers `not-found`; the drive-rooted `C:/Users/…` spelling resolves to the
 * real file. Only the extra slashes before a drive letter are removed, so
 * POSIX absolute paths (`/home/…`) and workspace-relative paths keep their
 * meaning.
 * @param {string} path - the decoded path from the address.
 * @returns {string} the path to send to the workspace-files host.
 */
function normalizeSessionPath(path) {
  return path.replace(/^\/+(?=[A-Za-z]:[\\/])/, '')
}
