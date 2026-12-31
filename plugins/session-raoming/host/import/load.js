/**
 * Load planning and import of one roaming session into the local DSH store.
 *
 * `planLoadRoamedSession` is read-only: it validates `.dsh-roaming.json` and the
 * current v4 session log, decides whether the session is already local, resolves
 * the target workspace, and detects the title collision that would require a
 * `（从<device>漫游）` suffix. The only write it can perform is creating/reusing a
 * workspace when the caller supplies a concrete `target.path`.
 *
 * `importPlannedSession` performs the actual import: it re-reads and revalidates
 * the remote log (rejecting files that changed after planning), creates the
 * session through the public DSH services, optionally renames it while it is
 * live, disposes the live handle, attaches the session to the workspace, upserts
 * the machine/path row in the roaming CSV, and best-effort refreshes the
 * metadata title/updatedAt. Loading never enables roaming and never copies
 * attachments (the Host service owns that).
 *
 * Expected failures throw {@link RoamingError} with stable codes. Codes owned by
 * this module and its siblings:
 * - `LOAD_REQUEST_INVALID`, `LOAD_PLAN_NOT_READY`, `LOAD_PLAN_INVALID`
 * - `SESSION_ID_MISMATCH`, `SESSION_BUSY_SNAPSHOT`, `REMOTE_SESSION_CHANGED`
 * - `WORKSPACE_NOT_FOUND`, `WORKSPACE_TARGET_MISMATCH`, `WORKSPACE_ATTACH_FAILED`
 * - `WORKSPACE_PATHS_CSV_INVALID`, `WORKSPACE_PATHS_UPDATE_FAILED`
 * - `LOCAL_SESSION_QUERY_UNAVAILABLE`, `LOCAL_SESSION_QUERY_FAILED`
 * - `HOST_SERVICE_UNAVAILABLE`
 * - `SESSION_CREATE_FAILED`, `SESSION_START_FAILED`, `SESSION_TITLE_RENAME_FAILED`,
 *   `SESSION_DISPOSE_FAILED`
 *
 * @module session-raoming/import/load
 */
import { basename, dirname, join } from 'node:path'
import { RoamingError } from '../core/errors.js'
import { hostDeviceName } from '../core/device.js'
import {
  DEFAULT_WORKSPACE_TITLE,
  SESSION_META_FILE,
  WORKSPACE_PATHS_FILE,
  isDefaultWorkspaceTitle,
  isReservedWorkspaceName,
  isValidSessionDirName,
  isWorkspaceDirName,
} from '../core/layout.js'
import {
  parseWorkspacePathsCsv,
  upsertWorkspacePathCsv,
} from '../core/csv.js'
import {
  parseSessionMetadata,
  serializeSessionMetadata,
  updateSessionMetadata,
} from '../core/metadata.js'
import {
  atomicWriteFile,
  readTextIfExists,
  sha256File,
} from '../core/files.js'
import { readSessionLog } from './session-log.js'
import {
  buildSuffixedTitle,
  findLocalTitleCollision,
  resolveSourceDevice,
} from './titles.js'
import {
  createWorkspaceForLoad,
  findWorkspaceCandidates,
  workspaceToInfo,
} from './workspaces.js'

/** Session event carrying the Session's authoritative working directory. */
const WORKSPACE_ROOT_CHANGE = 'workspace-root/change'

/**
 * Whether `cwd` is an absolute directory path for the current host platform.
 * On Windows `path.isAbsolute('/Users/remote')` is true (current-drive root), so
 * a POSIX-rooted path roamed from macOS/Linux is treated as foreign there.
 *
 * @param {unknown} cwd - candidate working directory value.
 * @returns {boolean} true when the value is native absolute for this host.
 */
function isLocalAbsoluteDirectory(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  if (process.platform === 'win32') {
    return cwd.startsWith('/') ? cwd.startsWith('//') : /^[A-Za-z]:[\\/]/u.test(cwd) || cwd.startsWith('\\\\')
  }
  return cwd.startsWith('/')
}

/**
 * Adapt the imported event seed to the target workspace.
 *
 * A roamed session can contain `workspace-root/change` events recorded on
 * another device. Their `cwd` may not be a native absolute path here (for
 * example a Windows drive path on macOS/Linux); DSH's `workingDirectory`
 * projection validates it with the host platform's `path.isAbsolute`, so
 * history loading would fail with `Invalid input`. Replace only directories
 * that are not usable absolute paths on this host with the target workspace
 * main directory; native absolute paths and all other fields (including an
 * optional execution host) are preserved.
 *
 * Neither the input array nor its event objects are mutated. When no rewrite
 * is needed the original array is returned.
 *
 * @param {readonly object[]} events - validated v4 event rows in seq order.
 * @param {string} workspacePath - target workspace main directory.
 * @returns {readonly object[]} original or rewritten event rows.
 */
export function adaptWorkingDirectoryEvents(events, workspacePath) {
  if (!Array.isArray(events) || typeof workspacePath !== 'string' || workspacePath.length === 0) {
    return events
  }
  let changed = false
  const adapted = events.map(event => {
    if (event === null || typeof event !== 'object' || event.type !== WORKSPACE_ROOT_CHANGE) return event
    const data = event.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return event
    if (isLocalAbsoluteDirectory(data.cwd)) return event
    changed = true
    return { ...event, data: { ...data, cwd: workspacePath } }
  })
  return changed ? adapted : events
}

/** Describe an unknown thrown value without leaking a stack. */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Return a stable lowercase/uppercase code carried by an underlying error, if any. */
function causeCodeOf(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : undefined
}

/** Attach the original error as `cause` and return the RoamingError. */
function withCause(roamingError, cause) {
  roamingError.cause = cause
  return roamingError
}

/** Require the DSH workspace registry on the host context. */
function requireWorkspaceRegistry(ctx) {
  const registry = ctx?.workspaceRegistry
  if (registry === undefined || registry === null || typeof registry !== 'object') {
    throw new RoamingError(
      'WORKSPACE_REGISTRY_UNAVAILABLE',
      'the DSH workspaceRegistry service is required to load a roaming session',
    )
  }
  return registry
}

/** Require the DSH session-query service (list + title snapshots). */
function requireSessionQuery(ctx) {
  const sessionQuery = ctx?.sessionQuery
  if (sessionQuery === undefined || sessionQuery === null
    || typeof sessionQuery.listSessions !== 'function'
    || typeof sessionQuery.readTitleSnapshots !== 'function') {
    throw new RoamingError(
      'LOCAL_SESSION_QUERY_UNAVAILABLE',
      'the DSH sessionQuery service is required to inspect local sessions',
    )
  }
  return sessionQuery
}

/** Build a `LOCAL_SESSION_QUERY_FAILED` error around an underlying failure. */
function localQueryFailure(message, details, cause) {
  const reason = describeError(cause)
  return withCause(new RoamingError('LOCAL_SESSION_QUERY_FAILED', `${message}: ${reason}`, {
    ...details,
    reason,
  }), cause)
}

/**
 * Validate and normalize the `target` argument:
 * `undefined`/`null`, `{ workspaceId }`, or `{ path }`.
 *
 * @param {unknown} target - raw target.
 * @returns {{ kind: 'none' } | { kind: 'workspaceId', workspaceId: string } | { kind: 'path', path: string }}
 */
function normalizeTarget(target) {
  if (target === undefined || target === null) return { kind: 'none' }
  if (typeof target !== 'object' || Array.isArray(target)) {
    throw new RoamingError('LOAD_REQUEST_INVALID', 'target must be an object', { field: 'target' })
  }
  const hasWorkspaceId = target.workspaceId !== undefined
  const hasPath = target.path !== undefined
  if (hasWorkspaceId === hasPath) {
    throw new RoamingError(
      'LOAD_REQUEST_INVALID',
      'target must contain exactly one of workspaceId or path',
      { field: 'target' },
    )
  }
  if (hasWorkspaceId) {
    if (typeof target.workspaceId !== 'string' || target.workspaceId.length === 0) {
      throw new RoamingError('LOAD_REQUEST_INVALID', 'target.workspaceId must be a non-empty string', {
        field: 'target.workspaceId',
      })
    }
    return { kind: 'workspaceId', workspaceId: target.workspaceId }
  }
  if (typeof target.path !== 'string' || target.path.length === 0) {
    throw new RoamingError('LOAD_REQUEST_INVALID', 'target.path must be a non-empty string', {
      field: 'target.path',
    })
  }
  return { kind: 'path', path: target.path }
}

/**
 * Read and validate the roaming metadata file of one session directory.
 *
 * @param {string} sessionDir - `<...>/<workspace-dir>/<session-id>`.
 * @param {{ sessionId: string, expectedWorkspaceDirName?: string }} options -
 *   identity the metadata must carry.
 * @returns {Promise<{ file: string, text: string, meta: object }>} raw text,
 *   parsed/normalized metadata, and the metadata file path.
 * @throws {RoamingError} `REMOTE_METADATA_INVALID` or `SESSION_ID_MISMATCH`.
 */
async function readRemoteMetadata(sessionDir, { sessionId, expectedWorkspaceDirName }) {
  const file = join(sessionDir, SESSION_META_FILE)
  let text
  try {
    text = await readTextIfExists(file)
  } catch (error) {
    throw withCause(new RoamingError(
      'REMOTE_METADATA_INVALID',
      `cannot read the roaming metadata '${file}': ${describeError(error)}`,
      { file, reason: describeError(error) },
    ), error)
  }
  if (text === undefined) {
    throw new RoamingError(
      'REMOTE_METADATA_INVALID',
      `the roaming session directory has no metadata file '${SESSION_META_FILE}'`,
      { file, reason: 'missing' },
    )
  }
  let meta
  try {
    meta = parseSessionMetadata(text)
  } catch (error) {
    if (error instanceof RoamingError) throw error
    throw withCause(new RoamingError(
      'REMOTE_METADATA_INVALID',
      `cannot parse the roaming metadata '${file}': ${describeError(error)}`,
      { file, reason: describeError(error) },
    ), error)
  }
  if (meta.sessionId !== sessionId) {
    throw new RoamingError(
      'SESSION_ID_MISMATCH',
      `roaming metadata session id '${String(meta.sessionId)}' does not match the requested session id '${sessionId}'`,
      { sessionId, metadataSessionId: meta.sessionId },
    )
  }
  if (expectedWorkspaceDirName !== undefined && meta.workspace.dirName !== expectedWorkspaceDirName) {
    throw new RoamingError(
      'REMOTE_METADATA_INVALID',
      `roaming metadata workspace directory '${meta.workspace.dirName}' does not match the directory '${expectedWorkspaceDirName}' it was read from`,
      { file, expectedDirName: expectedWorkspaceDirName, metadataDirName: meta.workspace.dirName },
    )
  }
  return { file, text, meta }
}

/**
 * Derive the effective remote workspace identity used for matching and display.
 *
 * A remote default workspace only ever maps to the local stored title
 * `default-workspace`, regardless of the display name recorded in metadata.
 *
 * @param {object} meta - normalized roaming metadata.
 * @returns {{ workspaceName: string, isDefaultWorkspace: boolean }} effective identity.
 */
function describeRemoteWorkspace(meta) {
  const isDefaultWorkspace = meta.workspace.isDefault === true
  return {
    isDefaultWorkspace,
    workspaceName: isDefaultWorkspace ? DEFAULT_WORKSPACE_TITLE : meta.workspace.name,
  }
}

/**
 * List every local logical session through the DSH session-query service.
 *
 * @param {object} ctx - host context.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<object[]>} `SessionRecord[]`.
 */
async function listLocalSessions(ctx, signal) {
  const sessionQuery = requireSessionQuery(ctx)
  let records
  try {
    records = await sessionQuery.listSessions(signal)
  } catch (error) {
    if (signal?.aborted) throw error
    throw localQueryFailure('failed to list local sessions', {}, error)
  }
  if (!Array.isArray(records)) {
    throw new RoamingError(
      'LOCAL_SESSION_QUERY_FAILED',
      'sessionQuery.listSessions() did not return an array',
    )
  }
  return records
}

/**
 * Best-effort local title of an already-local session. The `already-local`
 * result is display metadata: a failure to read the local title falls back to
 * the remote title instead of blocking the caller from opening the session.
 */
async function readLocalTitleForAlreadyLocal(ctx, sessionId, signal) {
  const sessionQuery = requireSessionQuery(ctx)
  try {
    const results = await sessionQuery.readTitleSnapshots([sessionId], signal)
    const first = Array.isArray(results) ? results[0] : undefined
    if (first?.status === 'rejected') return undefined
    const observation = first?.status === 'fulfilled' ? first.value : first
    const title = extractLocalTitle(observation?.title)
    return title !== undefined && title.length > 0 ? title : undefined
  } catch (error) {
    if (signal?.aborted) throw error
    return undefined
  }
}

/**
 * Extract a title string from a real `SessionTitleSnapshot` or from the plain
 * string/bare `{ title }` shape used by some test doubles.
 */
function extractLocalTitle(value) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && typeof value.title === 'string') {
    return value.title
  }
  return undefined
}

/**
 * Build a lazy reader for the session's `workspace-paths.csv`.
 *
 * @param {string} sessionDir - roaming session directory.
 * @returns {() => Promise<{ file: string, text: string, rows: { machine: string, workspacePath: string }[] }>}
 *   a memoized reader.
 */
function makeCsvReader(sessionDir) {
  const file = join(sessionDir, WORKSPACE_PATHS_FILE)
  let pending
  return () => {
    if (pending === undefined) {
      pending = (async () => {
        let text
        try {
          text = await readTextIfExists(file)
        } catch (error) {
          throw withCause(new RoamingError(
            'WORKSPACE_PATHS_CSV_INVALID',
            `cannot read the workspace path map '${file}': ${describeError(error)}`,
            { file, reason: describeError(error) },
          ), error)
        }
        let rows
        try {
          rows = parseWorkspacePathsCsv(text ?? '')
        } catch (error) {
          throw withCause(new RoamingError(
            'WORKSPACE_PATHS_CSV_INVALID',
            `cannot parse the workspace path map '${file}': ${describeError(error)}`,
            { file, reason: describeError(error) },
          ), error)
        }
        return { file, text: text ?? '', rows }
      })()
    }
    return pending
  }
}

/** Hash the selected log file, mapping a vanished file to a stable code. */
async function hashLogFile(logFile) {
  try {
    return await sha256File(logFile)
  } catch (error) {
    if (error !== null && typeof error === 'object'
      && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      throw withCause(new RoamingError(
        'REMOTE_SESSION_FILE_MISSING',
        `session log file '${logFile}' disappeared while reading`,
        { file: logFile },
      ), error)
    }
    throw error
  }
}

/**
 * Plan loading one roaming session.
 *
 * Order of decisions: validate the roaming metadata, return `already-local`
 * when the local store already has the session id (before the remote log is
 * read, so a busy or corrupt remote snapshot never blocks opening the local
 * copy), then read/validate the v4 log, resolve the target workspace (unique
 * match, choice, or path), read current-machine path hints from the CSV, and
 * compute title collision + suffix. No workspace is created in a `needs-*`
 * result; a workspace is created/reused only for a concrete `target.path`.
 *
 * @param {object} options
 * @param {object} options.ctx - host context with workspaceRegistry/sessionQuery.
 * @param {string} options.methodRoot - roaming method root directory.
 * @param {string} options.workspaceDirName - roaming workspace directory name.
 * @param {string} options.sessionId - session id to load.
 * @param {undefined | { workspaceId: string } | { path: string }} [options.target] -
 *   explicit target workspace, or none to match by title.
 * @param {AbortSignal} [options.signal] - optional cancellation.
 * @returns {Promise<object>} one of `already-local`, `needs-workspace-choice`,
 *   `needs-workspace-path`, `ready`.
 * @throws {RoamingError} for every expected failure.
 */
export async function planLoadRoamedSession({ ctx, methodRoot, workspaceDirName, sessionId, target, signal } = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new RoamingError('LOAD_REQUEST_INVALID', 'ctx is required', { field: 'ctx' })
  }
  if (typeof methodRoot !== 'string' || methodRoot.length === 0) {
    throw new RoamingError('LOAD_REQUEST_INVALID', 'methodRoot must be a non-empty string', {
      field: 'methodRoot',
    })
  }
  if (typeof sessionId !== 'string' || !isValidSessionDirName(sessionId)) {
    throw new RoamingError('LOAD_REQUEST_INVALID', 'sessionId is not a valid session directory name', {
      field: 'sessionId',
    })
  }
  if (typeof workspaceDirName !== 'string' || !isWorkspaceDirName(workspaceDirName)) {
    throw new RoamingError(
      'LOAD_REQUEST_INVALID',
      'workspaceDirName is not a valid roaming workspace directory name',
      { field: 'workspaceDirName' },
    )
  }
  const targetInfo = normalizeTarget(target)
  signal?.throwIfAborted()

  // Fail fast on missing host services so the plan never half-succeeds later.
  const registry = requireWorkspaceRegistry(ctx)
  requireSessionQuery(ctx)

  const sessionDir = join(methodRoot, workspaceDirName, sessionId)

  // 1. Validate the roaming metadata first: it identifies the session and its
  // workspace without parsing the session log.
  const { meta } = await readRemoteMetadata(sessionDir, {
    sessionId,
    expectedWorkspaceDirName: workspaceDirName,
  })
  const { workspaceName, isDefaultWorkspace } = describeRemoteWorkspace(meta)
  if (!isDefaultWorkspace && isReservedWorkspaceName(workspaceName)) {
    throw new RoamingError(
      'WORKSPACE_NAME_RESERVED',
      `remote workspace '${workspaceName}' uses the reserved DSH default-workspace directory name`,
      { workspaceName },
    )
  }

  // 2. A local session with the same id is never overwritten and is opened
  // as-is. This check intentionally runs BEFORE the remote log is read: a
  // remote snapshot that is busy, corrupt, or in an unsupported format must not
  // delay or block opening the local copy. No writes happen on this path.
  const records = await listLocalSessions(ctx, signal)
  const localRecord = records.find(record => record?.header?.id === sessionId)
  if (localRecord !== undefined) {
    if (typeof registry.resolveBySession !== 'function') {
      throw new RoamingError(
        'WORKSPACE_REGISTRY_UNAVAILABLE',
        'the DSH workspaceRegistry service does not provide resolveBySession',
      )
    }
    const owner = registry.resolveBySession(sessionId)
    const workspaceId = owner !== undefined && owner !== null && typeof owner.id === 'string'
      ? owner.id
      : null
    const localTitle = await readLocalTitleForAlreadyLocal(ctx, sessionId, signal)
    // The log is not read here, so the metadata title is the fallback.
    const metadataTitle = typeof meta.title === 'string' && meta.title.length > 0
      ? meta.title
      : null
    return {
      kind: 'already-local',
      sessionId,
      workspaceId,
      title: localTitle ?? metadataTitle,
    }
  }

  // 3. Only a session that is not local yet needs its current v4 log validated.
  const log = await readSessionLog(sessionDir, { expectedSessionId: sessionId })
  if (log.openTurn) {
    throw new RoamingError(
      'SESSION_BUSY_SNAPSHOT',
      `session '${sessionId}' has an open turn in the roaming snapshot; wait for it to finish and sync again`,
      { sessionId, logFile: log.file },
    )
  }

  // 4. Resolve the target workspace.
  let workspaceInfo
  if (targetInfo.kind === 'none') {
    const candidates = findWorkspaceCandidates(ctx, workspaceName, isDefaultWorkspace)
    if (candidates.length > 1) {
      return {
        kind: 'needs-workspace-choice',
        workspaceName,
        isDefaultWorkspace,
        candidates: candidates.map(candidate => ({
          workspaceId: candidate.workspaceId,
          title: candidate.title,
          path: candidate.path,
        })),
      }
    }
    if (candidates.length === 0) {
      // 5. Current-machine path hints from the CSV.
      const { rows } = await makeCsvReader(sessionDir)()
      const host = hostDeviceName()
      const seen = new Set()
      const pathHints = []
      for (const row of rows) {
        if (row.machine !== host) continue
        const key = `${row.machine}\u0000${row.workspacePath}`
        if (seen.has(key)) continue
        seen.add(key)
        pathHints.push({ machine: row.machine, workspacePath: row.workspacePath })
      }
      return {
        kind: 'needs-workspace-path',
        workspaceName,
        isDefaultWorkspace,
        pathHints,
      }
    }
    workspaceInfo = candidates[0]
  } else if (targetInfo.kind === 'workspaceId') {
    if (typeof registry.get !== 'function') {
      throw new RoamingError(
        'WORKSPACE_REGISTRY_UNAVAILABLE',
        'the DSH workspaceRegistry service does not provide get',
      )
    }
    const workspace = registry.get(targetInfo.workspaceId)
    if (workspace === undefined || workspace === null) {
      throw new RoamingError(
        'WORKSPACE_NOT_FOUND',
        `workspace '${targetInfo.workspaceId}' does not exist`,
        { workspaceId: targetInfo.workspaceId },
      )
    }
    const expectedTitle = isDefaultWorkspace ? DEFAULT_WORKSPACE_TITLE : workspaceName
    if (workspace.title !== expectedTitle) {
      throw new RoamingError(
        'WORKSPACE_TARGET_MISMATCH',
        `workspace '${targetInfo.workspaceId}' titled '${String(workspace.title)}' does not match the remote workspace '${expectedTitle}'`,
        {
          workspaceId: targetInfo.workspaceId,
          localTitle: workspace.title ?? null,
          expectedTitle,
          workspaceName,
          isDefaultWorkspace,
        },
      )
    }
    workspaceInfo = workspaceToInfo(ctx, workspace)
  } else {
    workspaceInfo = await createWorkspaceForLoad(ctx, {
      path: targetInfo.path,
      desiredTitle: workspaceName,
    })
  }

  // 6. Title collision + source device + revision for the ready plan.
  let sourceDevice = meta.sourceDevice.length > 0 ? meta.sourceDevice : undefined
  if (sourceDevice === undefined) {
    const { rows } = await makeCsvReader(sessionDir)()
    const first = rows.find(row => typeof row.machine === 'string' && row.machine.length > 0)
    sourceDevice = first?.machine
  }
  sourceDevice = resolveSourceDevice(sourceDevice)

  const title = log.title ?? null
  let renamed = false
  let finalTitle = null
  if (title !== null) {
    const collision = await findLocalTitleCollision(ctx, title, { signal, records })
    if (collision) {
      renamed = true
      finalTitle = buildSuffixedTitle(title, sourceDevice)
    }
  }

  const logRevision = await hashLogFile(log.file)

  return {
    kind: 'ready',
    sessionId,
    workspace: workspaceInfo,
    title,
    finalTitle,
    renamed,
    sourceDevice,
    logFile: log.file,
    // Enumerable additive field: importPlannedSession rejects a log that changed
    // after planning (for example because a sync or attachment pull ran between
    // the two calls).
    logRevision,
  }
}

/** Validate the shape of a ready plan produced by `planLoadRoamedSession`. */
function validateReadyPlan(plan) {
  const bad = (message, details) => new RoamingError(
    'LOAD_PLAN_INVALID',
    `invalid ready load plan: ${message}`,
    details,
  )
  if (plan.sessionId === undefined || !isValidSessionDirName(plan.sessionId)) {
    throw bad('sessionId is invalid', { field: 'sessionId' })
  }
  if (typeof plan.logFile !== 'string' || plan.logFile.length === 0) {
    throw bad('logFile is missing', { field: 'logFile' })
  }
  const workspace = plan.workspace
  if (workspace === null || workspace === undefined || typeof workspace !== 'object') {
    throw bad('workspace info is missing', { field: 'workspace' })
  }
  if (typeof workspace.workspaceId !== 'string' || workspace.workspaceId.length === 0) {
    throw bad('workspace.workspaceId is missing', { field: 'workspace.workspaceId' })
  }
  if (typeof workspace.title !== 'string' || workspace.title.length === 0) {
    throw bad('workspace.title is missing', { field: 'workspace.title' })
  }
  if (typeof workspace.workspaceDirName !== 'string' || !isWorkspaceDirName(workspace.workspaceDirName)) {
    throw bad('workspace.workspaceDirName is invalid', { field: 'workspace.workspaceDirName' })
  }
  if (typeof workspace.isDefaultWorkspace !== 'boolean') {
    throw bad('workspace.isDefaultWorkspace is missing', { field: 'workspace.isDefaultWorkspace' })
  }
  if (plan.title !== null && plan.title !== undefined && typeof plan.title !== 'string') {
    throw bad('title must be a string or null', { field: 'title' })
  }
  if (typeof plan.renamed !== 'boolean') {
    throw bad('renamed must be a boolean', { field: 'renamed' })
  }
  if (plan.renamed) {
    if (typeof plan.title !== 'string' || plan.title.length === 0) {
      throw bad('renamed plans require a non-empty title', { field: 'title' })
    }
    if (typeof plan.finalTitle !== 'string' || plan.finalTitle.length === 0) {
      throw bad('renamed plans require finalTitle', { field: 'finalTitle' })
    }
  } else if (plan.finalTitle !== null && plan.finalTitle !== undefined) {
    throw bad('finalTitle must be null when renamed is false', { field: 'finalTitle' })
  }
  if (plan.logRevision !== undefined && typeof plan.logRevision !== 'string') {
    throw bad('logRevision must be a string when present', { field: 'logRevision' })
  }
}

/**
 * Upsert this machine's workspace path into the session's roaming CSV.
 *
 * @param {string} csvFile - `workspace-paths.csv` inside the roaming session dir.
 * @param {string} workspacePath - local target workspace main directory.
 * @returns {Promise<void>}
 * @throws {RoamingError} `WORKSPACE_PATHS_UPDATE_FAILED`.
 */
async function updateWorkspacePathsCsv(csvFile, workspacePath) {
  let text
  try {
    text = await readTextIfExists(csvFile)
  } catch (error) {
    throw withCause(new RoamingError(
      'WORKSPACE_PATHS_UPDATE_FAILED',
      `cannot read the workspace path map '${csvFile}': ${describeError(error)}`,
      { file: csvFile, reason: describeError(error) },
    ), error)
  }
  let upsert
  try {
    upsert = upsertWorkspacePathCsv(text ?? '', {
      machine: hostDeviceName(),
      workspacePath,
    })
  } catch (error) {
    throw withCause(new RoamingError(
      'WORKSPACE_PATHS_UPDATE_FAILED',
      `cannot update the workspace path map '${csvFile}': ${describeError(error)}`,
      { file: csvFile, reason: describeError(error), causeCode: causeCodeOf(error) },
    ), error)
  }
  if (!upsert.changed && text !== undefined) return
  try {
    await atomicWriteFile(csvFile, upsert.text)
  } catch (error) {
    throw withCause(new RoamingError(
      'WORKSPACE_PATHS_UPDATE_FAILED',
      `cannot write the workspace path map '${csvFile}': ${describeError(error)}`,
      { file: csvFile, reason: describeError(error) },
    ), error)
  }
}

/**
 * Import a planned roaming session.
 *
 * Ownership of the created data passes to `ctx.agents.createFromData`. The
 * live handle is always disposed before the session is attached to the
 * workspace; a rename (only when planning detected a title collision) happens
 * while the session is still live. Any failure after the session was created is
 * surfaced as an error, never reported as success; the live handle is disposed
 * best-effort when possible, but an already-created local session is not
 * deleted.
 *
 * @param {object} options
 * @param {object} options.ctx - host context with sessionData/agents/sessionTitle/
 *   workspaceRegistry.
 * @param {object} options.plan - `ready` result from `planLoadRoamedSession`.
 * @param {AbortSignal} [options.signal] - optional cancellation forwarded to
 *   session creation and agent startup.
 * @returns {Promise<{
 *   kind: 'loaded',
 *   sessionId: string,
 *   workspaceId: string,
 *   title: string | null,
 *   originalTitle: string | null,
 *   renamed: boolean,
 *   warnings: string[],
 * }>}
 * @throws {RoamingError} for expected failures.
 */
export async function importPlannedSession({ ctx, plan, signal } = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new RoamingError('HOST_SERVICE_UNAVAILABLE', 'the host context is required', {
      service: 'ctx',
    })
  }
  if (plan === null || typeof plan !== 'object' || plan.kind !== 'ready') {
    throw new RoamingError(
      'LOAD_PLAN_NOT_READY',
      'importPlannedSession requires a ready load plan',
      { kind: plan !== null && typeof plan === 'object' ? plan.kind ?? null : null },
    )
  }
  validateReadyPlan(plan)
  signal?.throwIfAborted()

  const sessionId = plan.sessionId
  const sessionDir = dirname(plan.logFile)
  if (basename(sessionDir) !== sessionId) {
    throw new RoamingError(
      'LOAD_PLAN_INVALID',
      `invalid ready load plan: logFile '${plan.logFile}' is not inside the session directory '${sessionId}'`,
      { field: 'logFile', sessionId, logFile: plan.logFile },
    )
  }
  const workspaceDirOfSession = basename(dirname(sessionDir))

  // 1. Re-read and revalidate metadata + log; reject drift since planning.
  const { file: metaFile, text: metaText, meta } = await readRemoteMetadata(sessionDir, {
    sessionId,
    expectedWorkspaceDirName: workspaceDirOfSession,
  })
  const log = await readSessionLog(sessionDir, { expectedSessionId: sessionId })
  if (log.openTurn) {
    throw new RoamingError(
      'SESSION_BUSY_SNAPSHOT',
      `session '${sessionId}' has an open turn in the roaming snapshot; wait for it to finish and sync again`,
      { sessionId, logFile: log.file },
    )
  }
  if (log.file !== plan.logFile) {
    throw new RoamingError(
      'REMOTE_SESSION_CHANGED',
      'the roaming session log changed after it was planned; reload the session list and try again',
      {
        sessionId,
        plannedFile: plan.logFile,
        currentFile: log.file,
      },
    )
  }
  const revision = await hashLogFile(log.file)
  if (typeof plan.logRevision === 'string' && revision !== plan.logRevision) {
    throw new RoamingError(
      'REMOTE_SESSION_CHANGED',
      'the roaming session log changed after it was planned; reload the session list and try again',
      {
        sessionId,
        plannedRevision: plan.logRevision,
        currentRevision: revision,
      },
    )
  }
  const plannedTitle = plan.title ?? null
  const currentTitle = log.title ?? null
  if (plannedTitle !== currentTitle) {
    throw new RoamingError(
      'REMOTE_SESSION_CHANGED',
      'the roaming session title changed after it was planned; reload the session list and try again',
      {
        sessionId,
        plannedTitle,
        currentTitle,
      },
    )
  }

  // Target workspace: use its current state, and make sure it still matches the
  // workspace the plan was built for and the remote metadata's directory.
  const registry = requireWorkspaceRegistry(ctx)
  if (typeof registry.get !== 'function') {
    throw new RoamingError(
      'WORKSPACE_REGISTRY_UNAVAILABLE',
      'the DSH workspaceRegistry service does not provide get',
    )
  }
  const workspace = registry.get(plan.workspace.workspaceId)
  if (workspace === undefined || workspace === null) {
    throw new RoamingError(
      'WORKSPACE_NOT_FOUND',
      `workspace '${plan.workspace.workspaceId}' no longer exists`,
      { workspaceId: plan.workspace.workspaceId },
    )
  }
  const workspaceInfo = workspaceToInfo(ctx, workspace)
  if (workspaceInfo.title !== plan.workspace.title
    || workspaceInfo.workspaceDirName !== plan.workspace.workspaceDirName
    || workspaceInfo.isDefaultWorkspace !== plan.workspace.isDefaultWorkspace) {
    throw new RoamingError(
      'WORKSPACE_TARGET_MISMATCH',
      `workspace '${workspaceInfo.workspaceId}' changed after the load was planned`,
      {
        workspaceId: workspaceInfo.workspaceId,
        plannedTitle: plan.workspace.title,
        currentTitle: workspaceInfo.title,
        plannedDirName: plan.workspace.workspaceDirName,
        currentDirName: workspaceInfo.workspaceDirName,
      },
    )
  }
  if (workspaceInfo.workspaceDirName !== meta.workspace.dirName) {
    throw new RoamingError(
      'WORKSPACE_TARGET_MISMATCH',
      `the target workspace directory '${workspaceInfo.workspaceDirName}' does not match the remote workspace directory '${meta.workspace.dirName}'`,
      {
        workspaceId: workspaceInfo.workspaceId,
        workspaceDirName: workspaceInfo.workspaceDirName,
        metadataDirName: meta.workspace.dirName,
      },
    )
  }

  // Required host services (checked before anything is created).
  const sessionData = ctx.sessionData
  const agents = ctx.agents
  const sessionTitle = ctx.sessionTitle
  if (sessionData === null || sessionData === undefined || typeof sessionData.create !== 'function') {
    throw new RoamingError('HOST_SERVICE_UNAVAILABLE', 'the DSH sessionData service is required', {
      service: 'sessionData',
    })
  }
  if (agents === null || agents === undefined || typeof agents.createFromData !== 'function') {
    throw new RoamingError('HOST_SERVICE_UNAVAILABLE', 'the DSH agents service is required', {
      service: 'agents',
    })
  }
  if (plan.renamed
    && (sessionTitle === null || sessionTitle === undefined || typeof sessionTitle.rename !== 'function')) {
    throw new RoamingError('HOST_SERVICE_UNAVAILABLE', 'the DSH sessionTitle service is required to rename the imported session', {
      service: 'sessionTitle',
    })
  }
  if (typeof workspace.attachSession !== 'function') {
    throw new RoamingError('HOST_SERVICE_UNAVAILABLE', 'the target workspace does not provide attachSession', {
      service: 'workspace',
    })
  }

  // 2. Build header metadata: preserve createdAt/agentPreset/isSeeded and the
  // inherited cut; cwd becomes the target workspace's main directory.
  const header = log.header
  const headerMeta = {
    cwd: workspaceInfo.path,
    isSeeded: log.isSeeded,
    ...(header.createdAt === undefined ? {} : { createdAt: header.createdAt }),
    ...(header.agentPreset === undefined ? {} : { agentPreset: header.agentPreset }),
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
    ...(header.delegationDepth === undefined ? {} : { delegationDepth: header.delegationDepth }),
  }
  const inheritedEventCount = log.isSeeded ? log.inheritedEventCount : 0
  // Working-directory changes from the source device must also be usable on
  // this host; otherwise DSH's workingDirectory projection rejects the seed.
  const seedEvents = adaptWorkingDirectoryEvents(log.events, workspaceInfo.path)

  let data
  try {
    data = await sessionData.create(sessionId, headerMeta, {
      seed: seedEvents,
      inheritedEventCount,
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw withCause(new RoamingError(
      'SESSION_CREATE_FAILED',
      `failed to create the imported session '${sessionId}': ${describeError(error)}`,
      { sessionId, reason: describeError(error), causeCode: causeCodeOf(error) },
    ), error)
  }

  let handle
  try {
    handle = await agents.createFromData(data, { signal })
  } catch (error) {
    if (signal?.aborted) throw error
    throw withCause(new RoamingError(
      'SESSION_START_FAILED',
      `failed to start the imported session '${sessionId}': ${describeError(error)}`,
      { sessionId, reason: describeError(error), causeCode: causeCodeOf(error) },
    ), error)
  }

  let disposed = false
  const warnings = []
  const disposeHandle = async () => {
    if (disposed) return
    try {
      await handle.dispose()
      disposed = true
    } catch (error) {
      throw withCause(new RoamingError(
        'SESSION_DISPOSE_FAILED',
        `failed to dispose the live imported session '${sessionId}': ${describeError(error)}`,
        { sessionId, reason: describeError(error) },
      ), error)
    }
  }

  let acceptedTitle = plannedTitle
  try {
    // 3. Apply the collision suffix while the session is still live.
    if (plan.renamed) {
      let snapshot
      try {
        snapshot = await sessionTitle.rename(handle.agent.session, plan.finalTitle)
      } catch (error) {
        throw withCause(new RoamingError(
          'SESSION_TITLE_RENAME_FAILED',
          `failed to rename the imported session '${sessionId}': ${describeError(error)}`,
          { sessionId, finalTitle: plan.finalTitle, reason: describeError(error) },
        ), error)
      }
      acceptedTitle = snapshot !== null && typeof snapshot === 'object'
        && typeof snapshot.title === 'string' && snapshot.title.length > 0
        ? snapshot.title
        : plan.finalTitle
    }

    // 4. Dispose the live handle, attach the session, update CSV + metadata.
    await disposeHandle()
    try {
      await workspace.attachSession(sessionId)
    } catch (error) {
      throw withCause(new RoamingError(
        'WORKSPACE_ATTACH_FAILED',
        `failed to attach the imported session '${sessionId}' to workspace '${workspaceInfo.workspaceId}': ${describeError(error)}`,
        {
          sessionId,
          workspaceId: workspaceInfo.workspaceId,
          reason: describeError(error),
          causeCode: causeCodeOf(error),
        },
      ), error)
    }

    await updateWorkspacePathsCsv(join(sessionDir, WORKSPACE_PATHS_FILE), workspaceInfo.path)

    // Best-effort: keep the remote metadata's title/updatedAt aligned with the
    // source title (never the local suffixed title). Failure here is a warning,
    // not a failed import: the local session is already loaded.
    if (typeof plannedTitle === 'string' && plannedTitle.length > 0) {
      try {
        const nextMeta = updateSessionMetadata(meta, { title: plannedTitle }, new Date().toISOString())
        const nextText = serializeSessionMetadata(nextMeta)
        if (nextText !== metaText) await atomicWriteFile(metaFile, nextText)
      } catch (error) {
        warnings.push(`更新漫游元数据标题失败：${describeError(error)}`)
      }
    }

    return {
      kind: 'loaded',
      sessionId,
      workspaceId: workspaceInfo.workspaceId,
      title: acceptedTitle,
      originalTitle: plannedTitle,
      renamed: plan.renamed === true,
      warnings,
    }
  } catch (error) {
    // Surface the primary failure; make sure a still-live handle is torn down.
    if (!disposed) {
      try {
        await handle.dispose()
        disposed = true
      } catch {
        // The primary error is the one the caller must see.
      }
    }
    throw error
  }
}
