/**
 * Read-only reader for the DSH v4 JSONL session log inside a roaming session
 * directory.
 *
 * The roaming store mirrors `<method-root>/<workspace-dir>/<session-id>/` and
 * therefore contains the physical generation files DSH wrote locally:
 * `session.vN.jsonl` (plain UTF-8 JSONL) or `session.vN.jsonl.zstd` (a
 * concatenation of Zstandard frames). Only the current format version (v4) is
 * supported; older generations are refused rather than migrated here.
 *
 * This module never writes, never follows plugin metadata, and never calls DSH
 * services. Expected failures throw {@link RoamingError} with stable codes:
 * - `REMOTE_SESSION_FILE_MISSING` — the directory or a supported log file is absent
 * - `SESSION_FORMAT_UNSUPPORTED` — a higher/older generation, a seeded log without
 *   an inherited marker, an unseeded log with one, or numbers outside the safe range
 * - `REMOTE_SESSION_LOG_INVALID` — corrupt JSON/Zstandard/UTF-8, a malformed header,
 *   a session-id mismatch, or non-contiguous event sequence numbers
 *
 * @module session-raoming/import/session-log
 */
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { RoamingError } from '../core/errors.js'

/** The only session format version this reader accepts. */
const SUPPORTED_SESSION_FORMAT_VERSION = 4

/**
 * Canonical generation basenames: `session.jsonl` is v0 and
 * `session.vN.jsonl` (N >= 1) is version N, optionally Zstandard-compressed.
 * Temporary, uppercase, leading-zero and `.v0` names are not generations.
 */
const CANONICAL_LOG_FILENAME = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/u

/** The event types that open and close a durable turn in the v4 log. */
const TURN_START = 'turn/start'
const TURN_END = 'turn/end'
const TITLE_EVENT = 'session/title'
const END_SEED_EVENT = 'session/end-seed'

/** Return true for a plain JSON object (not null, not an array). */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return true when an fs error means the path does not exist. */
function isMissingPathError(error) {
  return error !== null && typeof error === 'object'
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

/** Build a `REMOTE_SESSION_LOG_INVALID` error carrying stable details. */
function invalidLog(file, message, details = {}) {
  return new RoamingError(
    'REMOTE_SESSION_LOG_INVALID',
    `invalid session log '${file}': ${message}`,
    { file, ...details },
  )
}

/** Build a `SESSION_FORMAT_UNSUPPORTED` error carrying stable details. */
function unsupportedFormat(file, message, details = {}) {
  return new RoamingError(
    'SESSION_FORMAT_UNSUPPORTED',
    `unsupported session log '${file}': ${message}`,
    { file, ...details },
  )
}

/** Build a `REMOTE_SESSION_FILE_MISSING` error carrying stable details. */
function missingLog(sessionDir, message) {
  return new RoamingError(
    'REMOTE_SESSION_FILE_MISSING',
    message,
    { sessionDir },
  )
}

/**
 * Find the numerically highest canonical session generation in one roaming
 * session directory. Both plain and Zstandard-encoded generations are
 * considered; when the same version exists in both encodings, `.zstd` wins.
 *
 * `session.jsonl` is the released v0 name and is returned with `version: 0` so
 * `readSessionLog` can report the generation as unsupported rather than missing.
 *
 * @param {string} sessionDir - directory that mirrors one session (`<session-id>/`).
 * @returns {{ file: string, version: number, compressed: boolean } | undefined}
 *   the selected generation, or `undefined` when the directory is absent or
 *   contains no canonical session log.
 */
export function findCurrentSessionLog(sessionDir) {
  let entries
  try {
    entries = readdirSync(sessionDir, { withFileTypes: true })
  } catch (error) {
    if (isMissingPathError(error)) return undefined
    throw error
  }
  let best
  for (const entry of entries) {
    // Only regular files are generations. Symlinks and subdirectories are not
    // followed: the roaming directory is remote-controlled data.
    if (!entry.isFile()) continue
    const match = CANONICAL_LOG_FILENAME.exec(entry.name)
    if (match === null) continue
    const version = match[1] === undefined ? 0 : Number(match[1])
    if (!Number.isSafeInteger(version)) continue
    const compressed = match[2] !== undefined
    if (best === undefined
      || version > best.version
      || (version === best.version && compressed && !best.compressed)) {
      best = { file: join(sessionDir, entry.name), version, compressed }
    }
  }
  return best
}

/**
 * Fold the latest `session/title` event's `data.title`.
 *
 * @param {readonly object[]} events - validated event rows in seq order.
 * @returns {string | undefined} the latest non-empty title, or `undefined`.
 */
export function foldSessionTitle(events) {
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (!isPlainObject(event) || event.type !== TITLE_EVENT) continue
    if (!isPlainObject(event.data)) continue
    const title = event.data.title
    return typeof title === 'string' && title.length > 0 ? title : undefined
  }
  return undefined
}

/**
 * Detect whether the tail turn is still open: the most recent `turn/start` was
 * not followed by a `turn/end`. This mirrors DSH's own interrupted-turn scan.
 *
 * @param {readonly object[]} events - validated event rows in seq order.
 * @returns {boolean} true when the last turn boundary is a `turn/start`.
 */
function detectOpenTurn(events) {
  let openTurn = false
  for (const event of events) {
    if (event.type === TURN_START) openTurn = true
    else if (event.type === TURN_END) openTurn = false
  }
  return openTurn
}

/**
 * Validate a parsed v4 physical header.
 *
 * The reader is deliberately lenient about fields DSH itself validates when the
 * seed is imported (`createdAt`, `isSeeded`, `cwd`, ...): they are checked for
 * type when present so an obviously corrupt header fails during planning, while
 * a minimal but structurally sound v4 header is still accepted.
 *
 * @param {unknown} value - parsed first JSONL record.
 * @param {string} file - selected log path for error details.
 * @returns {object} the validated header record.
 */
function validateHeader(value, file) {
  if (!isPlainObject(value)) {
    throw invalidLog(file, 'the first line is not a JSON object', { line: 1 })
  }
  if (value.type !== 'session') {
    throw invalidLog(file, 'the first line is not a session header', { line: 1, type: value.type })
  }
  if (typeof value.version !== 'number' || !Number.isInteger(value.version)) {
    throw invalidLog(file, 'the session header version is not an integer', { line: 1 })
  }
  if (!Number.isSafeInteger(value.version)) {
    throw unsupportedFormat(file, `header version ${String(value.version)} is not a safe integer`, {
      version: value.version,
    })
  }
  if (value.version !== SUPPORTED_SESSION_FORMAT_VERSION) {
    throw unsupportedFormat(
      file,
      `session format v${value.version} is not supported (only v${SUPPORTED_SESSION_FORMAT_VERSION})`,
      { version: value.version },
    )
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw invalidLog(file, 'the session header id must be a non-empty string', { line: 1 })
  }
  if (value.createdAt !== undefined
    && (typeof value.createdAt !== 'number' || !Number.isSafeInteger(value.createdAt)
      || value.createdAt < 0 || Object.is(value.createdAt, -0))) {
    throw invalidLog(file, 'the session header createdAt must be a non-negative safe integer', { line: 1 })
  }
  if (value.isSeeded !== undefined && typeof value.isSeeded !== 'boolean') {
    throw invalidLog(file, 'the session header isSeeded must be a boolean', { line: 1 })
  }
  if (value.cwd !== undefined && typeof value.cwd !== 'string') {
    throw invalidLog(file, 'the session header cwd must be a string', { line: 1 })
  }
  if (value.parentSession !== undefined && typeof value.parentSession !== 'string') {
    throw invalidLog(file, 'the session header parentSession must be a string', { line: 1 })
  }
  if (value.agentPreset !== undefined && typeof value.agentPreset !== 'string') {
    throw invalidLog(file, 'the session header agentPreset must be a string', { line: 1 })
  }
  if (value.origin !== undefined
    && value.origin !== 'subagent' && value.origin !== 'side' && value.origin !== 'rewind') {
    throw invalidLog(file, 'the session header origin must be "subagent", "side", or "rewind"', { line: 1 })
  }
  if (value.delegationDepth !== undefined
    && (typeof value.delegationDepth !== 'number' || !Number.isSafeInteger(value.delegationDepth)
      || value.delegationDepth < 0 || Object.is(value.delegationDepth, -0))) {
    throw invalidLog(file, 'the session header delegationDepth must be a non-negative safe integer', { line: 1 })
  }
  return value
}

/**
 * Decode one physical log buffer into validated events.
 *
 * @param {readonly unknown[]} rows - parsed JSON rows after the header.
 * @param {string} file - selected log path for error details.
 * @returns {object[]} validated event rows, in log order.
 */
function validateEvents(rows, file) {
  const events = []
  for (let index = 0; index < rows.length; index += 1) {
    const line = index + 2
    const row = rows[index]
    if (!isPlainObject(row)) {
      throw invalidLog(file, `event at line ${line} is not a JSON object`, { line, index })
    }
    const seq = row.seq
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || Object.is(seq, -0)) {
      throw invalidLog(file, `event at line ${line} has an invalid seq`, { line, index, seq })
    }
    if (!Number.isSafeInteger(seq)) {
      throw unsupportedFormat(file, `event seq at line ${line} is not a safe integer`, {
        line,
        index,
        seq: String(seq),
      })
    }
    if (seq !== index) {
      throw invalidLog(
        file,
        `event at line ${line} has seq ${seq}; expected ${index} for a contiguous log`,
        { line, index, expectedSeq: index, actualSeq: seq },
      )
    }
    if (typeof row.type !== 'string' || row.type.length === 0) {
      throw invalidLog(file, `event at line ${line} has no event type`, { line, index, seq })
    }
    events.push(row)
  }
  return events
}

/**
 * Find the inherited seed marker: the LAST `session/end-seed { inherited: true }`
 * event. The final marker's seq is the exact inherited prefix length.
 *
 * @param {readonly object[]} events - validated event rows.
 * @returns {{ isSeeded: boolean, inheritedEventCount: number }} the seed state.
 */
function resolveInheritedCut(header, events, file) {
  const isSeeded = header.isSeeded === true
  let lastInheritedMarker = -1
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event.type === END_SEED_EVENT && isPlainObject(event.data) && event.data.inherited === true) {
      lastInheritedMarker = index
    }
  }
  if (isSeeded) {
    if (lastInheritedMarker === -1) {
      throw unsupportedFormat(
        file,
        'seeded session log has no session/end-seed { inherited: true } marker',
        { sessionId: header.id },
      )
    }
    return { isSeeded: true, inheritedEventCount: events[lastInheritedMarker].seq }
  }
  if (lastInheritedMarker !== -1) {
    throw unsupportedFormat(
      file,
      'unseeded session log contains a session/end-seed { inherited: true } marker',
      { sessionId: header.id, markerSeq: events[lastInheritedMarker].seq },
    )
  }
  return { isSeeded: false, inheritedEventCount: 0 }
}

/**
 * Read and validate the current v4 session log in one roaming session
 * directory. Does not modify any file and does not call DSH services.
 *
 * The returned `header` and `events` are freshly parsed JSON values, suitable
 * as the seed for `ctx.sessionData.create`. `inheritedEventCount` is `0` for an
 * unseeded session and the final inherited-marker seq for a seeded one.
 *
 * @param {string} sessionDir - directory that mirrors one session.
 * @param {{ expectedSessionId?: string }} [options] - optional identity check
 *   against the header's `id`.
 * @returns {Promise<{
 *   file: string,
 *   compressed: boolean,
 *   version: 4,
 *   header: object,
 *   events: object[],
 *   inheritedEventCount: number,
 *   title: string | undefined,
 *   openTurn: boolean,
 *   isSeeded: boolean,
 * }>}
 * @throws {RoamingError} with a stable `code` for every expected failure.
 */
export async function readSessionLog(sessionDir, { expectedSessionId } = {}) {
  const found = findCurrentSessionLog(sessionDir)
  if (found === undefined) {
    throw missingLog(sessionDir, `no session log file was found in '${sessionDir}'`)
  }
  if (found.version !== SUPPORTED_SESSION_FORMAT_VERSION) {
    throw unsupportedFormat(
      found.file,
      `session format v${found.version} is not supported (only v${SUPPORTED_SESSION_FORMAT_VERSION})`,
      { version: found.version, compressed: found.compressed },
    )
  }

  let bytes
  try {
    bytes = await readFile(found.file)
  } catch (error) {
    if (isMissingPathError(error)) {
      throw missingLog(sessionDir, `session log file '${found.file}' disappeared while reading`)
    }
    throw error
  }

  let decoded
  if (found.compressed) {
    try {
      decoded = zstdDecompressSync(bytes)
    } catch (error) {
      throw invalidLog(found.file, `Zstandard decompression failed: ${describeError(error)}`, {
        compressed: true,
      })
    }
  } else {
    decoded = bytes
  }

  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(decoded)
  } catch (error) {
    throw invalidLog(found.file, `the log is not valid UTF-8: ${describeError(error)}`, {
      compressed: found.compressed,
    })
  }

  // A single trailing newline terminates the last record. A final complete JSON
  // record without one is accepted; blank lines anywhere else are not.
  const content = text.endsWith('\n') ? text.slice(0, -1) : text
  if (content.length === 0) {
    throw invalidLog(found.file, 'the log is empty (no header line)', { line: 1 })
  }
  const lines = content.split('\n')
  const rows = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.length === 0) {
      throw invalidLog(found.file, `line ${index + 1} is empty`, { line: index + 1 })
    }
    try {
      rows.push(JSON.parse(line))
    } catch (error) {
      throw invalidLog(found.file, `line ${index + 1} is not valid JSON: ${describeError(error)}`, {
        line: index + 1,
      })
    }
  }

  const header = validateHeader(rows[0], found.file)
  if (expectedSessionId !== undefined && header.id !== expectedSessionId) {
    throw invalidLog(
      found.file,
      `the session header id '${header.id}' does not match the expected session id '${String(expectedSessionId)}'`,
      { expectedSessionId, actualSessionId: header.id },
    )
  }

  const events = validateEvents(rows.slice(1), found.file)
  const { isSeeded, inheritedEventCount } = resolveInheritedCut(header, events, found.file)

  return {
    file: found.file,
    compressed: found.compressed,
    version: SUPPORTED_SESSION_FORMAT_VERSION,
    header,
    events,
    inheritedEventCount,
    title: foldSessionTitle(events),
    openTurn: detectOpenTurn(events),
    isSeeded,
  }
}

/** Describe an unknown thrown value without leaking a stack. */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}
