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
  return { sessionId, path }
}
