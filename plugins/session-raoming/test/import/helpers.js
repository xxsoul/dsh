/**
 * Shared fixtures for the W2 import tests. Everything uses real temporary
 * directories under the OS temp dir; callers clean them up through `t.after`.
 *
 * DSH services are replaced by small fakes that mirror the real synchronous or
 * asynchronous method signatures (sessionQuery, workspaceRegistry, sessionData,
 * agents, sessionTitle).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { createSessionMetadata, serializeSessionMetadata } from '../../host/core/metadata.js'
import { hostDeviceName } from '../../host/core/device.js'
import { sm3Hex } from '../../host/core/sm3.js'

/** Create a unique temp dir and register cleanup on the node:test context. */
export async function tempDir(t, prefix = 'dsh-roaming-import-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/** Build a minimal but valid v4 physical session header. */
export function sessionHeader(id, overrides = {}) {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: 1700000000000,
    isSeeded: false,
    delegationDepth: 0,
    ...overrides,
  }
}

/** Build one v4 event row. */
export function event(seq, type, data = {}, extra = {}) {
  return { type, seq, time: 1700000000000 + seq, data, ...extra }
}

/** Build a `session/title` event with the DSH payload shape. */
export function titleEvent(seq, title) {
  return event(seq, 'session/title', {
    title,
    messageSeqs: [],
    source: { kind: 'user' },
  })
}

/** Build a `turn/start` event. */
export function turnStart(seq, turn = 1) {
  return event(seq, 'turn/start', { turn })
}

/** Build a `turn/end` event. */
export function turnEnd(seq, turn = 1) {
  return event(seq, 'turn/end', { turn, reason: { kind: 'completed' } })
}

/** Build a `session/end-seed` event. */
export function endSeed(seq, inherited = true) {
  return event(seq, 'session/end-seed', inherited ? { inherited: true } : {})
}

/** Serialize header + events as a raw JSONL string. */
export function serializeLog(header, events) {
  return [header, ...events].map(value => JSON.stringify(value)).join('\n') + '\n'
}

/**
 * Write a session log into `sessionDir` as plain JSONL or as concatenated
 * Zstandard frames (one frame for the header plus one per event, like DSH).
 *
 * @returns {Promise<string>} the written file path.
 */
export async function writeSessionLog(sessionDir, {
  header,
  events,
  version = 4,
  compressed = false,
  name,
}) {
  await mkdir(sessionDir, { recursive: true })
  const baseName = name ?? (version === 0 ? 'session.jsonl' : `session.v${version}.jsonl`)
  const file = join(sessionDir, compressed ? `${baseName}.zstd` : baseName)
  if (compressed) {
    const frames = [header, ...events].map(value => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')))
    await writeFile(file, Buffer.concat(frames))
  } else {
    await writeFile(file, serializeLog(header, events), 'utf8')
  }
  return file
}

/**
 * Write `.dsh-roaming.json` into a session directory. Uses
 * `serializeSessionMetadata` so the fixture is exactly what the plugin writes.
 * An empty `sourceDevice` is accepted by the normalizer and represents a
 * metadata file without a source device.
 */
export async function writeMetadata(sessionDir, {
  sessionId,
  workspaceName = 'dsh',
  isDefaultWorkspace = false,
  dirName,
  sourceDevice = 'device-alpha',
  title = 'Remote title',
  enabledAt = '2026-01-01T00:00:00.000Z',
  updatedAt = '2026-01-02T00:00:00.000Z',
}) {
  await mkdir(sessionDir, { recursive: true })
  const computedDir = dirName ?? (isDefaultWorkspace ? 'dsh-default-workspace' : sm3Hex(workspaceName))
  const meta = createSessionMetadata({
    sessionId,
    workspaceName,
    isDefaultWorkspace,
    workspaceDirName: computedDir,
    sourceDevice: 'seed-device',
    title,
    enabledAt,
    now: updatedAt,
  })
  const raw = { ...meta, sourceDevice, title }
  const text = serializeSessionMetadata(raw)
  await writeFile(join(sessionDir, '.dsh-roaming.json'), text, 'utf8')
  return { meta, text }
}

/**
 * Build a roaming session tree under `root`:
 * `<root>/<workspaceDirName>/<sessionId>/` with metadata, a v4 log, and an
 * optional CSV.
 */
export async function setupRoamingSession(root, {
  sessionId = 'session-remote-1',
  workspaceName = 'dsh',
  isDefaultWorkspace = false,
  sourceDevice = 'device-alpha',
  title = 'Remote title',
  headerOverrides = {},
  events,
  csv,
  version = 4,
  compressed = false,
  metadata = true,
} = {}) {
  const workspaceDirName = isDefaultWorkspace ? 'dsh-default-workspace' : sm3Hex(workspaceName)
  const sessionDir = join(root, workspaceDirName, sessionId)
  await mkdir(sessionDir, { recursive: true })
  if (metadata) {
    await writeMetadata(sessionDir, {
      sessionId,
      workspaceName,
      isDefaultWorkspace,
      sourceDevice,
      title,
    })
  }
  const header = sessionHeader(sessionId, headerOverrides)
  const eventList = events ?? [turnStart(0), turnEnd(1), titleEvent(2, title)]
  const logFile = await writeSessionLog(sessionDir, {
    header,
    events: eventList,
    version,
    compressed,
  })
  if (typeof csv === 'string') {
    await writeFile(join(sessionDir, 'workspace-paths.csv'), csv, 'utf8')
  }
  return {
    root,
    sessionId,
    workspaceName,
    workspaceDirName,
    sessionDir,
    logFile,
    metaFile: join(sessionDir, '.dsh-roaming.json'),
    csvFile: join(sessionDir, 'workspace-paths.csv'),
    title,
    header,
    events: eventList,
  }
}

/**
 * Create a fake host context with a workspace registry and session-query
 * service. Workspaces are described by `{ id, title, path, sessionIds }`.
 */
export function createFakeHost({
  workspaces = [],
  localSessions = [],
  localTitles = {},
  titleFailures = [],
  listSessionsError = undefined,
  readTitlesError = undefined,
  calls = [],
} = {}) {
  const environments = new Map()
  const entities = []
  const paths = new Map()
  let created = 0

  const makeEntity = ({ id, title, path, sessionIds = [] }) => {
    const environmentId = `env-${id}`
    environments.set(environmentId, path)
    paths.set(id, path)
    const entity = {
      id,
      title,
      defaultEnvironmentId: environmentId,
      sessionIds: [...sessionIds],
      async attachSession(sessionId) {
        calls.push({ type: 'attach', workspaceId: id, sessionId })
        if (entity.sessionIds.includes(sessionId)) return
        for (const other of entities) {
          if (other.id !== id && other.sessionIds.includes(sessionId)) {
            throw new Error(`workspace '${other.id}' already accounts session '${sessionId}'`)
          }
        }
        entity.sessionIds.unshift(sessionId)
      },
      async setTitle(nextTitle) {
        entity.title = nextTitle
      },
    }
    return entity
  }

  for (const workspace of workspaces) {
    entities.push(makeEntity(workspace))
  }
  const sessionHeaderById = new Map(
    localSessions.map(item => {
      const header = item.header ?? item
      return [header.id, header]
    }),
  )

  const registry = {
    list() {
      return entities.slice()
    },
    get(id) {
      return entities.find(entity => entity.id === id)
    },
    resolveBySession(sessionId) {
      return entities.find(entity => entity.sessionIds.includes(sessionId))
    },
    async findByMainDirectory(path) {
      const wanted = resolve(path)
      return entities.filter(entity => resolve(paths.get(entity.id)) === wanted)
    },
    async create(path, title) {
      calls.push({ type: 'workspace.create', path, title })
      const wanted = resolve(path)
      const existing = entities.find(entity => resolve(paths.get(entity.id)) === wanted)
      if (existing !== undefined) return existing
      created += 1
      const entity = makeEntity({
        id: `ws-new-${created}`,
        title: title ?? basename(path),
        path,
      })
      entities.push(entity)
      return entity
    },
    environments: {
      mainDirectory(environmentId) {
        if (!environments.has(environmentId)) {
          const error = new Error(`unknown environment '${environmentId}'`)
          error.name = 'EnvironmentUnknownError'
          throw error
        }
        return environments.get(environmentId)
      },
    },
  }

  const sessionQuery = {
    async listSessions(signal) {
      calls.push({ type: 'listSessions' })
      if (listSessionsError !== undefined) throw listSessionsError
      void signal
      return localSessions.map(item => {
        const header = item.header ?? item
        return { header, live: false, persisted: true }
      })
    },
    async readTitleSnapshots(ids, signal) {
      calls.push({ type: 'readTitleSnapshots', ids: [...ids] })
      if (readTitlesError !== undefined) throw readTitlesError
      void signal
      return ids.map(sessionId => {
        if (titleFailures.includes(sessionId)) {
          return { sessionId, status: 'rejected', reason: new Error(`cannot read title of ${sessionId}`) }
        }
        const header = sessionHeaderById.get(sessionId) ?? { id: sessionId }
        const title = localTitles[sessionId]
        return {
          sessionId,
          status: 'fulfilled',
          value: {
            session: header,
            ...(typeof title === 'string' && title.length > 0
              ? { title: { title, messageSeqs: [], source: { kind: 'user' }, eventSeq: 0, updatedAt: 0 } }
              : {}),
          },
        }
      })
    },
  }

  return {
    ctx: {
      workspaceRegistry: registry,
      sessionQuery,
    },
    registry,
    entities,
    paths,
    calls,
    addWorkspace(workspace) {
      const entity = makeEntity(workspace)
      entities.push(entity)
      return entity
    },
    removeWorkspace(id) {
      const index = entities.findIndex(entity => entity.id === id)
      if (index !== -1) entities.splice(index, 1)
      paths.delete(id)
    },
    pathOf(workspaceOrId) {
      const id = typeof workspaceOrId === 'string' ? workspaceOrId : workspaceOrId.id
      return paths.get(id)
    },
  }
}

/**
 * Create fake sessionData/agents/sessionTitle services for import tests. All
 * calls go to the shared `calls` array so tests can assert ordering with
 * workspace attach calls from `createFakeHost`.
 */
export function createFakeImportServices({
  calls = [],
  createError = undefined,
  startError = undefined,
  renameError = undefined,
  disposeError = undefined,
  renameTitle = undefined,
} = {}) {
  let dataCounter = 0

  const sessionData = {
    async create(sessionId, meta, options) {
      calls.push({
        type: 'sessionData.create',
        sessionId,
        meta,
        seed: options?.seed,
        inheritedEventCount: options?.inheritedEventCount,
        signal: options?.signal,
      })
      if (createError !== undefined) throw createError
      dataCounter += 1
      return {
        header: { id: sessionId, ...meta },
        seq: options?.seed?.length ?? 0,
        dataId: dataCounter,
      }
    },
  }

  const agents = {
    async createFromData(data, options) {
      calls.push({
        type: 'agents.createFromData',
        sessionId: data.header.id,
        data,
        signal: options?.signal,
      })
      if (startError !== undefined) throw startError
      const session = { id: data.header.id, data }
      return {
        agent: { session },
        async dispose() {
          calls.push({ type: 'dispose', sessionId: data.header.id })
          if (disposeError !== undefined) throw disposeError
        },
      }
    },
  }

  const sessionTitle = {
    rename(session, title) {
      calls.push({ type: 'rename', sessionId: session.id, session, title })
      if (renameError !== undefined) throw renameError
      return {
        title: renameTitle ?? title,
        messageSeqs: [],
        source: { kind: 'user' },
        eventSeq: 100,
        updatedAt: 1700000000000,
      }
    },
  }

  return { sessionData, agents, sessionTitle }
}

/** Attach the fake import services (and optional overrides) to a fake ctx. */
export function withImportServices(ctx, services = {}) {
  return {
    ...ctx,
    sessionData: services.sessionData,
    agents: services.agents,
    sessionTitle: services.sessionTitle,
  }
}

/** Read a JSON file for assertions. */
export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

export { hostDeviceName }
