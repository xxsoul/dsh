/**
 * Title collision handling for imported roaming sessions.
 *
 * DSH keeps session titles in `session/title` events. When a loaded session's
 * remote title already exists on this machine, the import appends
 * `（从<device>漫游）` to the imported session's title exactly once, trimming the
 * original title by Unicode code points so the whole UTF-8 string stays within
 * DSH's 80-byte title budget without cutting the suffix.
 *
 * Collision scope is every local session except `origin === 'subagent'` and
 * `origin === 'side'`. Only this import-time rename is performed here; later
 * automatic title generation is DSH's own behavior and is not suppressed.
 *
 * @module session-raoming/import/titles
 */
import { RoamingError } from '../core/errors.js'
import { roamingTitleSuffix } from '../core/device.js'

/** Final fallback when neither metadata nor the CSV names a source device. */
export const UNKNOWN_DEVICE_NAME = '未知设备'

/** DSH's default title budget in UTF-8 bytes. */
export const DEFAULT_TITLE_MAX_BYTES = 80

/** Origin values whose sessions do not participate in title collision. */
const EXCLUDED_ORIGINS = new Set(['subagent', 'side'])

/**
 * Normalize a source-device value for the suffix. Missing/empty values use the
 * final `未知设备` fallback so the suffix is always renderable.
 *
 * @param {unknown} sourceDevice - device name from metadata, CSV, or caller.
 * @returns {string} a non-empty device name.
 */
export function resolveSourceDevice(sourceDevice) {
  return typeof sourceDevice === 'string' && sourceDevice.length > 0
    ? sourceDevice
    : UNKNOWN_DEVICE_NAME
}

/**
 * Truncate one string to a UTF-8 byte budget without splitting a code point.
 *
 * @param {string} input - title text.
 * @param {number} maxBytes - non-negative byte budget.
 * @returns {string} the longest leading code-point prefix within the budget.
 */
function truncateUtf8(input, maxBytes) {
  if (maxBytes <= 0) return ''
  let used = 0
  let output = ''
  for (const character of input) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output
}

/**
 * Build the imported session's final title: the original title (trimmed by
 * code points) followed by `（从<device>漫游）`.
 *
 * The suffix is never cut. With the default 80-byte budget and a device name
 * truncated to 8 code points the suffix is at most 47 bytes, so the original
 * title always has room; if a caller passes a smaller `maxBytes` that cannot
 * hold the suffix, the complete suffix alone is returned.
 *
 * @param {string} title - original (remote) title; may be empty.
 * @param {string} sourceDevice - device name; missing/empty falls back to `未知设备`.
 * @param {{ maxBytes?: number }} [options] - UTF-8 byte budget, default 80.
 * @returns {string} the suffixed title.
 * @throws {TypeError} for a non-string title or an invalid `maxBytes`.
 */
export function buildSuffixedTitle(title, sourceDevice, { maxBytes = DEFAULT_TITLE_MAX_BYTES } = {}) {
  if (typeof title !== 'string') {
    throw new TypeError('buildSuffixedTitle: title must be a string')
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('buildSuffixedTitle: maxBytes must be a positive safe integer')
  }
  const suffix = roamingTitleSuffix(resolveSourceDevice(sourceDevice))
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (suffixBytes >= maxBytes) {
    // The suffix must stay intact (visible) even when the caller's budget is too
    // small to hold it together with any prefix.
    return suffix
  }
  const trimmed = truncateUtf8(title, maxBytes - suffixBytes)
  return trimmed + suffix
}

/** Build a `LOCAL_SESSION_QUERY_FAILED` error from an underlying failure. */
function queryFailure(message, details, cause) {
  const reason = cause instanceof Error ? cause.message : String(cause)
  const error = new RoamingError('LOCAL_SESSION_QUERY_FAILED', `${message}: ${reason}`, {
    ...details,
    reason,
  })
  error.cause = cause
  return error
}

/** Require the DSH session-query service on the host context. */
function requireSessionQuery(ctx) {
  const sessionQuery = ctx?.sessionQuery
  if (sessionQuery === undefined || sessionQuery === null
    || typeof sessionQuery.listSessions !== 'function'
    || typeof sessionQuery.readTitleSnapshots !== 'function') {
    throw new RoamingError(
      'LOCAL_SESSION_QUERY_UNAVAILABLE',
      'the DSH sessionQuery service is required to inspect local session titles',
    )
  }
  return sessionQuery
}

/**
 * Return true when any local ordinary session already has exactly `title`.
 *
 * Local sessions are listed through `ctx.sessionQuery.listSessions()`, then
 * their latest titles are read through `ctx.sessionQuery.readTitleSnapshots(ids)`.
 * Sessions whose header origin is `subagent` or `side` are ignored.
 *
 * A failure to list or read local titles is surfaced as a
 * `LOCAL_SESSION_QUERY_FAILED` RoamingError instead of being treated as "no
 * collision": a missed collision would silently create duplicate titles.
 *
 * @param {object} ctx - host context with `sessionQuery`.
 * @param {string} title - exact title to look for.
 * @param {{ signal?: AbortSignal, records?: readonly object[] }} [options] -
 *   optional cancellation, and an already-fetched `listSessions()` result to
 *   avoid listing twice. When `records` is supplied the caller owns its
 *   freshness.
 * @returns {Promise<boolean>} true when a local ordinary session has the title.
 * @throws {RoamingError} `LOCAL_SESSION_QUERY_UNAVAILABLE` or
 *   `LOCAL_SESSION_QUERY_FAILED`.
 */
export async function findLocalTitleCollision(ctx, title, { signal, records: preloadedRecords } = {}) {
  if (typeof title !== 'string' || title.length === 0) return false
  const sessionQuery = requireSessionQuery(ctx)

  let records = preloadedRecords
  if (records === undefined) {
    try {
      records = await sessionQuery.listSessions(signal)
    } catch (error) {
      if (signal?.aborted) throw error
      throw queryFailure('failed to list local sessions while checking title collisions', {}, error)
    }
  }
  if (!Array.isArray(records)) {
    throw new RoamingError(
      'LOCAL_SESSION_QUERY_FAILED',
      'sessionQuery.listSessions() did not return an array',
    )
  }

  const ids = []
  const seen = new Set()
  for (const record of records) {
    const header = record?.header
    if (header === undefined || header === null) continue
    if (EXCLUDED_ORIGINS.has(header.origin)) continue
    const id = header.id
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  if (ids.length === 0) return false

  let results
  try {
    results = await sessionQuery.readTitleSnapshots(ids, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    throw queryFailure('failed to read local session titles while checking title collisions', {}, error)
  }
  if (!Array.isArray(results)) {
    throw new RoamingError(
      'LOCAL_SESSION_QUERY_FAILED',
      'sessionQuery.readTitleSnapshots() did not return an array',
    )
  }

  for (const result of results) {
    if (result?.status === 'rejected') {
      if (signal?.aborted) throw result.reason
      throw queryFailure(
        `failed to read the local title of session '${String(result.sessionId)}' while checking title collisions`,
        { sessionId: result.sessionId },
        result.reason,
      )
    }
    if (result?.status === 'fulfilled') {
      const observation = result.value
      const origin = observation?.session?.origin
      if (EXCLUDED_ORIGINS.has(origin)) continue
      if (extractLocalTitle(observation?.title) === title) return true
      continue
    }
    // Tolerate a simplified observation shape (a bare `{ title }` record) used
    // by small test doubles; the real service always returns status/value.
    if (extractLocalTitle(result?.title) === title) return true
  }
  return false
}

/**
 * Extract a title string from either a real `SessionTitleSnapshot` or a plain
 * string/fake observation.
 *
 * @param {unknown} value - snapshot, string, or undefined.
 * @returns {string | undefined} the title text when present.
 */
function extractLocalTitle(value) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && typeof value.title === 'string') {
    return value.title
  }
  return undefined
}
