import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseWorkspacePathsCsv } from '../../host/core/csv.js'
import { sm3Hex } from '../../host/core/sm3.js'
import { adaptWorkingDirectoryEvents, importPlannedSession, planLoadRoamedSession } from '../../host/import/load.js'
import {
  createFakeHost,
  createFakeImportServices,
  endSeed,
  event,
  hostDeviceName,
  readJson,
  sessionHeader,
  setupRoamingSession,
  tempDir,
  titleEvent,
  turnEnd,
  turnStart,
  withImportServices,
  writeMetadata,
  writeSessionLog,
  serializeLog,
} from './helpers.js'

/** Plan one session with the given host; returns the plan or the thrown error. */
async function plan(host, session, { target, signal } = {}) {
  return await planLoadRoamedSession({
    ctx: host.ctx,
    methodRoot: session.root,
    workspaceDirName: session.workspaceDirName,
    sessionId: session.sessionId,
    target,
    signal,
  })
}

async function planError(host, session, options) {
  try {
    await plan(host, session, options)
  } catch (error) {
    return error
  }
  assert.fail('expected planning to reject')
}

async function importError(ctx, planValue, options) {
  try {
    await importPlannedSession({ ctx, plan: planValue, ...options })
  } catch (error) {
    return error
  }
  assert.fail('expected import to reject')
}

// ---------------------------------------------------------------- planning

test('plan: no matching workspace returns needs-workspace-path with current-machine CSV hints only', async (t) => {
  const root = await tempDir(t)
  const hostName = hostDeviceName()
  const csv = [
    'machine,workspacePath',
    `${hostName},C:\\Users\\me\\dsh`,
    'other-machine,/other/path',
    `${hostName},D:\\dup`,
    `${hostName},C:\\Users\\me\\dsh`,
    '',
  ].join('\n')
  const session = await setupRoamingSession(root, {
    workspaceName: 'dsh',
    title: '规划标题',
    sourceDevice: 'remote-box',
    csv,
  })
  const calls = []
  const host = createFakeHost({
    workspaces: [{ id: 'w-other', title: 'different', path: join(root, 'elsewhere') }],
    calls,
  })
  const result = await plan(host, session)
  assert.deepEqual(result, {
    kind: 'needs-workspace-path',
    workspaceName: 'dsh',
    isDefaultWorkspace: false,
    pathHints: [
      { machine: hostName, workspacePath: 'C:\\Users\\me\\dsh' },
      { machine: hostName, workspacePath: 'D:\\dup' },
    ],
  })
  assert.equal(calls.filter(call => call.type === 'workspace.create').length, 0)
  assert.equal(calls.filter(call => call.type === 'readTitleSnapshots').length, 0)
  // The path is never created by planning.
  assert.equal(calls.some(call => call.type === 'workspace.create'), false)
})

test('plan: needs-workspace-path without a CSV reports no hints', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, { workspaceName: 'dsh' })
  const host = createFakeHost({})
  assert.deepEqual(await plan(host, session), {
    kind: 'needs-workspace-path',
    workspaceName: 'dsh',
    isDefaultWorkspace: false,
    pathHints: [],
  })
})

test('plan: several matching workspaces returns needs-workspace-choice', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, { workspaceName: 'dsh', title: '标题' })
  const calls = []
  const host = createFakeHost({
    workspaces: [
      { id: 'w-1', title: 'dsh', path: join(root, 'one') },
      { id: 'w-2', title: 'dsh', path: join(root, 'two') },
    ],
    calls,
  })
  const result = await plan(host, session)
  assert.deepEqual(result, {
    kind: 'needs-workspace-choice',
    workspaceName: 'dsh',
    isDefaultWorkspace: false,
    candidates: [
      { workspaceId: 'w-1', title: 'dsh', path: join(root, 'one') },
      { workspaceId: 'w-2', title: 'dsh', path: join(root, 'two') },
    ],
  })
  assert.equal(calls.filter(call => call.type === 'workspace.create').length, 0)
  assert.equal(calls.filter(call => call.type === 'readTitleSnapshots').length, 0)
})

test('plan: a unique workspace is ready and keeps the source title when there is no local collision', async (t) => {
  const root = await tempDir(t)
  const workspaceDir = join(root, 'dsh-workspace')
  const session = await setupRoamingSession(root, {
    workspaceName: 'dsh',
    title: '独一无二',
    sourceDevice: 'remote-box',
  })
  const calls = []
  const host = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: workspaceDir }],
    calls,
  })
  const result = await plan(host, session)
  assert.equal(result.kind, 'ready')
  assert.equal(result.sessionId, session.sessionId)
  assert.equal(result.title, '独一无二')
  assert.equal(result.finalTitle, null)
  assert.equal(result.renamed, false)
  assert.equal(result.sourceDevice, 'remote-box')
  assert.equal(result.logFile, session.logFile)
  assert.match(result.logRevision, /^[0-9a-f]{64}$/)
  assert.equal(result.workspace.workspaceId, 'w-dsh')
  assert.equal(result.workspace.path, workspaceDir)
  assert.equal(result.workspace.isDefaultWorkspace, false)
  assert.equal(result.workspace.workspaceDirName, sm3Hex('dsh'))
  assert.deepEqual(result.workspace.sessionIds, [])
  assert.equal(calls.filter(call => call.type === 'workspace.create').length, 0)
  // No local ordinary session has a title, so no title read is necessary.
  assert.equal(calls.filter(call => call.type === 'readTitleSnapshots').length, 0)
})

test('plan: title collision adds the source device suffix; subagent/side sessions are ignored', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, {
    workspaceName: 'dsh',
    title: '同名标题',
    sourceDevice: 'MyComputer-01',
  })
  const host = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root, 'dsh') }],
    localSessions: [
      { header: { id: 'local-ordinary' } },
      { header: { id: 'local-subagent', origin: 'subagent' } },
      { header: { id: 'local-side', origin: 'side' } },
    ],
    localTitles: {
      'local-ordinary': '同名标题',
      'local-subagent': '同名标题',
      'local-side': '别的标题',
    },
  })
  const result = await plan(host, session)
  assert.equal(result.kind, 'ready')
  assert.equal(result.renamed, true)
  assert.equal(result.finalTitle, '同名标题（从MyComput漫游）')
  assert.equal(result.sourceDevice, 'MyComputer-01')
  assert.equal(result.title, '同名标题')

  // Only a subagent/side session holds the title: no collision, no rename.
  const host2 = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root, 'dsh') }],
    localSessions: [
      { header: { id: 'local-subagent', origin: 'subagent' } },
      { header: { id: 'local-side', origin: 'side' } },
    ],
    localTitles: { 'local-subagent': '同名标题', 'local-side': '同名标题' },
  })
  const result2 = await plan(host2, session)
  assert.equal(result2.renamed, false)
  assert.equal(result2.finalTitle, null)
})

test('plan: sourceDevice falls back to the CSV first machine and then to 未知设备', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, {
    workspaceName: 'dsh',
    title: '同名',
    sourceDevice: '',
    csv: 'machine,workspacePath\ncsv-machine-abcdef,/some/path\nsecond-machine,/other\n',
  })
  const host = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root, 'dsh') }],
    localSessions: [{ header: { id: 'local-1' } }],
    localTitles: { 'local-1': '同名' },
  })
  const result = await plan(host, session)
  assert.equal(result.kind, 'ready')
  assert.equal(result.sourceDevice, 'csv-machine-abcdef')
  assert.equal(result.finalTitle, '同名（从csv-mach漫游）')

  const root2 = await tempDir(t)
  const session2 = await setupRoamingSession(root2, {
    workspaceName: 'dsh',
    title: '同名',
    sourceDevice: '',
  })
  const host2 = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root2, 'dsh') }],
    localSessions: [{ header: { id: 'local-1' } }],
    localTitles: { 'local-1': '同名' },
  })
  const result2 = await plan(host2, session2)
  assert.equal(result2.sourceDevice, '未知设备')
  assert.equal(result2.finalTitle, '同名（从未知设备漫游）')
})

test('plan: a default remote workspace matches only local default-workspace titles', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, {
    workspaceName: 'default-workspace',
    isDefaultWorkspace: true,
    title: '默认工作区里的会话',
  })
  const host = createFakeHost({
    workspaces: [
      { id: 'w-default', title: 'default-workspace', path: join(root, 'default-dir') },
      { id: 'w-dsh', title: 'dsh', path: join(root, 'dsh-dir') },
    ],
  })
  const result = await plan(host, session)
  assert.equal(result.kind, 'ready')
  assert.equal(result.workspace.workspaceId, 'w-default')
  assert.equal(result.workspace.isDefaultWorkspace, true)
  assert.equal(result.workspace.workspaceDirName, 'dsh-default-workspace')

  // Without a local default workspace, the remote default does not fall back to
  // another workspace: it asks for a path.
  const host2 = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root, 'dsh-dir') }],
  })
  const result2 = await plan(host2, session)
  assert.equal(result2.kind, 'needs-workspace-path')
  assert.equal(result2.isDefaultWorkspace, true)
  assert.equal(result2.workspaceName, 'default-workspace')
})

test('plan: target.workspaceId must exist and match the remote workspace rule', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, { workspaceName: 'dsh', title: 't' })
  const host = createFakeHost({
    workspaces: [
      { id: 'w-1', title: 'dsh', path: join(root, 'one') },
      { id: 'w-2', title: 'dsh', path: join(root, 'two') },
      { id: 'w-other', title: 'other', path: join(root, 'other') },
    ],
  })
  const result = await plan(host, session, { target: { workspaceId: 'w-2' } })
  assert.equal(result.kind, 'ready')
  assert.equal(result.workspace.workspaceId, 'w-2')
  assert.equal(result.workspace.path, join(root, 'two'))

  const mismatch = await planError(host, session, { target: { workspaceId: 'w-other' } })
  assert.equal(mismatch.code, 'WORKSPACE_TARGET_MISMATCH')
  assert.equal(mismatch.details.expectedTitle, 'dsh')
  assert.equal(mismatch.details.localTitle, 'other')

  const missing = await planError(host, session, { target: { workspaceId: 'w-missing' } })
  assert.equal(missing.code, 'WORKSPACE_NOT_FOUND')
  assert.equal(missing.details.workspaceId, 'w-missing')
})

test('plan: target.workspaceId for a default remote workspace accepts a local default workspace', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, {
    workspaceName: 'default-workspace',
    isDefaultWorkspace: true,
    title: 't',
  })
  const host = createFakeHost({
    workspaces: [
      { id: 'w-default', title: 'default-workspace', path: join(root, 'default-dir') },
      { id: 'w-dsh', title: 'dsh', path: join(root, 'dsh-dir') },
    ],
  })
  const ok = await plan(host, session, { target: { workspaceId: 'w-default' } })
  assert.equal(ok.kind, 'ready')
  assert.equal(ok.workspace.workspaceId, 'w-default')
  const bad = await planError(host, session, { target: { workspaceId: 'w-dsh' } })
  assert.equal(bad.code, 'WORKSPACE_TARGET_MISMATCH')
})

test('plan: target.path creates a workspace only for a concrete target and reuses matching ones', async (t) => {
  const root = await tempDir(t)
  const targetPath = join(root, 'new-workspace')
  await mkdir(targetPath, { recursive: true })
  const session = await setupRoamingSession(root, {
    workspaceName: '新项目',
    title: '导入标题',
    sourceDevice: 'source-device-xyz',
  })
  const calls = []
  const host = createFakeHost({ calls })
  const result = await plan(host, session, { target: { path: targetPath } })
  assert.equal(result.kind, 'ready')
  assert.equal(result.workspace.title, '新项目')
  assert.equal(result.workspace.path, targetPath)
  assert.equal(result.workspace.workspaceDirName, sm3Hex('新项目'))
  assert.equal(result.renamed, false)
  assert.deepEqual(
    calls.filter(call => call.type === 'workspace.create'),
    [{ type: 'workspace.create', path: targetPath, title: '新项目' }],
  )

  // Planning again with the same path reuses the workspace (no second create).
  const callsBefore = calls.filter(call => call.type === 'workspace.create').length
  const again = await plan(host, session, { target: { path: targetPath } })
  assert.equal(again.kind, 'ready')
  assert.equal(again.workspace.workspaceId, result.workspace.workspaceId)
  assert.equal(calls.filter(call => call.type === 'workspace.create').length, callsBefore)

  // The same path cannot host a different title.
  const otherSession = await setupRoamingSession(await tempDir(t), {
    sessionId: 'session-other-title',
    workspaceName: '另一个项目',
    title: 't',
  })
  const conflict = await planError(host, otherSession, { target: { path: targetPath } })
  assert.equal(conflict.code, 'PATH_IN_USE')
})

test('plan: target.path never creates a missing directory', async (t) => {
  const root = await tempDir(t)
  const targetPath = join(root, 'missing-dir')
  const session = await setupRoamingSession(root, { workspaceName: 'dsh', title: 't' })
  const calls = []
  const host = createFakeHost({ calls })
  const error = await planError(host, session, { target: { path: targetPath } })
  assert.equal(error.code, 'WORKSPACE_PATH_INVALID')
  assert.equal(error.details.reason, 'missing')
  assert.equal(calls.filter(call => call.type === 'workspace.create').length, 0)

  const relative = await planError(host, session, { target: { path: 'relative/path' } })
  assert.equal(relative.code, 'WORKSPACE_PATH_INVALID')
  assert.equal(relative.details.reason, 'not-absolute')
})

test('plan: already-local returns local title/workspace without writes', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, { workspaceName: 'dsh', title: '远端标题' })
  const calls = []
  const host = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root, 'dsh'), sessionIds: [session.sessionId] }],
    localSessions: [{ header: { id: session.sessionId } }],
    localTitles: { [session.sessionId]: '本地标题' },
    calls,
  })
  const result = await plan(host, session)
  assert.deepEqual(result, {
    kind: 'already-local',
    sessionId: session.sessionId,
    workspaceId: 'w-dsh',
    title: '本地标题',
  })
  assert.deepEqual(
    calls.filter(call => call.type === 'readTitleSnapshots').map(call => call.ids),
    [[session.sessionId]],
  )
  assert.equal(calls.filter(call => call.type === 'workspace.create').length, 0)

  // No local title: fall back to the remote title; no owning workspace: null.
  const host2 = createFakeHost({
    localSessions: [{ header: { id: session.sessionId } }],
    localTitles: {},
  })
  const result2 = await plan(host2, session)
  assert.deepEqual(result2, {
    kind: 'already-local',
    sessionId: session.sessionId,
    workspaceId: null,
    title: '远端标题',
  })

  // A failing local title read does not block opening the existing session.
  const host3 = createFakeHost({
    localSessions: [{ header: { id: session.sessionId } }],
    titleFailures: [session.sessionId],
  })
  const result3 = await plan(host3, session)
  assert.equal(result3.kind, 'already-local')
  assert.equal(result3.title, '远端标题')

  // A simplified `{ sessionId, title }` shape from small test doubles is accepted.
  const host4 = createFakeHost({
    localSessions: [{ header: { id: session.sessionId } }],
  })
  host4.ctx.sessionQuery.readTitleSnapshots = async ids => ids.map(id => ({
    sessionId: id,
    title: '简化标题',
  }))
  const result4 = await plan(host4, session)
  assert.equal(result4.kind, 'already-local')
  assert.equal(result4.title, '简化标题')
})

test('plan: open-turn snapshots are rejected with SESSION_BUSY_SNAPSHOT when the session is not local', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, {
    workspaceName: 'dsh',
    title: 't',
    events: [turnStart(0), event(1, 'user/message', {})],
  })
  const host = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root, 'dsh') }],
  })
  const error = await planError(host, session)
  assert.equal(error.code, 'SESSION_BUSY_SNAPSHOT')
  assert.equal(error.details.sessionId, session.sessionId)
})

test('plan: already-local wins even when the remote log is busy, corrupt or unsupported', async (t) => {
  // Busy remote snapshot: the local copy is still returned and opened as-is.
  const busyRoot = await tempDir(t)
  const busySession = await setupRoamingSession(busyRoot, {
    sessionId: 'session-local-busy',
    workspaceName: 'dsh',
    title: '远端标题',
    events: [turnStart(0), event(1, 'user/message', {})],
  })
  const busyHost = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(busyRoot, 'dsh'), sessionIds: [busySession.sessionId] }],
    localSessions: [{ header: { id: busySession.sessionId } }],
    localTitles: { [busySession.sessionId]: '本地标题' },
  })
  assert.deepEqual(await plan(busyHost, busySession), {
    kind: 'already-local',
    sessionId: busySession.sessionId,
    workspaceId: 'w-dsh',
    title: '本地标题',
  })
  assert.equal(busyHost.calls.filter(call => call.type === 'workspace.create').length, 0)

  // Corrupt remote log (invalid JSON) and no local title: the metadata title is
  // the fallback because the log is never parsed on this path.
  const corruptRoot = await tempDir(t)
  const corrupt = await setupRoamingSession(corruptRoot, {
    sessionId: 'session-local-corrupt',
    workspaceName: 'dsh',
    title: '远端标题',
  })
  await writeMetadata(corrupt.sessionDir, {
    sessionId: corrupt.sessionId,
    workspaceName: 'dsh',
    sourceDevice: 'dev',
    title: '元数据标题',
  })
  await writeFile(join(corrupt.sessionDir, 'session.v4.jsonl'), 'not-json-at-all\n', 'utf8')
  const corruptHost = createFakeHost({
    localSessions: [{ header: { id: corrupt.sessionId } }],
    localTitles: {},
  })
  assert.deepEqual(await plan(corruptHost, corrupt), {
    kind: 'already-local',
    sessionId: corrupt.sessionId,
    workspaceId: null,
    title: '元数据标题',
  })
  assert.equal(corruptHost.calls.filter(call => call.type === 'readTitleSnapshots').length, 1)

  // Unsupported remote generation (v5) with a valid metadata file.
  const v5Root = await tempDir(t)
  const v5 = await setupRoamingSession(v5Root, {
    sessionId: 'session-local-v5',
    workspaceName: 'dsh',
    title: 't',
  })
  await writeSessionLog(v5.sessionDir, {
    header: { ...sessionHeader(v5.sessionId), version: 5 },
    events: [],
    version: 5,
  })
  const v5Host = createFakeHost({
    localSessions: [{ header: { id: v5.sessionId } }],
    localTitles: { [v5.sessionId]: 'v5 本地标题' },
  })
  assert.deepEqual(await plan(v5Host, v5), {
    kind: 'already-local',
    sessionId: v5.sessionId,
    workspaceId: null,
    title: 'v5 本地标题',
  })

  // Neither a local title nor a metadata title nor a readable log: title is null.
  const noTitleRoot = await tempDir(t)
  const noTitle = await setupRoamingSession(noTitleRoot, {
    sessionId: 'session-local-notitle',
    workspaceName: 'dsh',
    title: '',
  })
  await writeFile(join(noTitle.sessionDir, 'session.v4.jsonl'), 'garbage\n', 'utf8')
  const noTitleHost = createFakeHost({
    localSessions: [{ header: { id: noTitle.sessionId } }],
    localTitles: {},
  })
  const noTitleResult = await plan(noTitleHost, noTitle)
  assert.equal(noTitleResult.kind, 'already-local')
  assert.equal(noTitleResult.title, null)
})

test('plan: metadata and log validation failures use stable codes', async (t) => {
  const root = await tempDir(t)

  // Missing metadata file.
  const noMeta = await setupRoamingSession(root, { sessionId: 'session-no-meta', workspaceName: 'dsh', metadata: false })
  const host = createFakeHost({
    workspaces: [{ id: 'w-dsh', title: 'dsh', path: join(root, 'dsh') }],
  })
  assert.equal((await planError(host, noMeta)).code, 'REMOTE_METADATA_INVALID')

  // Metadata sessionId mismatch.
  const wrongIdRoot = await tempDir(t)
  const wrongId = await setupRoamingSession(wrongIdRoot, { sessionId: 'session-requested', workspaceName: 'dsh' })
  await writeMetadata(wrongId.sessionDir, {
    sessionId: 'session-other',
    workspaceName: 'dsh',
    sourceDevice: 'dev',
    title: 't',
  })
  assert.equal((await planError(host, wrongId)).code, 'SESSION_ID_MISMATCH')

  // Metadata workspace directory mismatch.
  const wrongDirRoot = await tempDir(t)
  const wrongDir = await setupRoamingSession(wrongDirRoot, { workspaceName: 'dsh' })
  await writeMetadata(wrongDir.sessionDir, {
    sessionId: wrongDir.sessionId,
    workspaceName: 'another-workspace',
    sourceDevice: 'dev',
    title: 't',
  })
  assert.equal((await planError(host, wrongDir)).code, 'REMOTE_METADATA_INVALID')

  // Reserved non-default workspace name in raw metadata.
  const reservedRoot = await tempDir(t)
  const reserved = await setupRoamingSession(reservedRoot, { workspaceName: 'dsh' })
  const rawMeta = {
    schemaVersion: 1,
    kind: 'dsh-session-roaming',
    sessionId: reserved.sessionId,
    workspace: {
      name: 'dsh-default-workspace',
      isDefault: false,
      dirName: sm3Hex('dsh-default-workspace'),
    },
    sourceDevice: 'dev',
    title: 't',
  }
  await writeFile(reserved.metaFile, JSON.stringify(rawMeta), 'utf8')
  assert.equal((await planError(host, reserved)).code, 'REMOTE_METADATA_INVALID')

  // Unsupported log generation.
  const v5Root = await tempDir(t)
  const v5 = await setupRoamingSession(v5Root, { workspaceName: 'dsh' })
  await writeSessionLog(v5.sessionDir, {
    header: { ...sessionHeader(v5.sessionId), version: 5 },
    events: [],
    version: 5,
  })
  assert.equal((await planError(host, v5)).code, 'SESSION_FORMAT_UNSUPPORTED')

  // Log with a different session id.
  const logIdRoot = await tempDir(t)
  const logId = await setupRoamingSession(logIdRoot, { workspaceName: 'dsh' })
  await writeSessionLog(logId.sessionDir, {
    header: sessionHeader('someone-else'),
    events: [],
    version: 4,
  })
  assert.equal((await planError(host, logId)).code, 'REMOTE_SESSION_LOG_INVALID')
})

test('plan: invalid request arguments are LOAD_REQUEST_INVALID', async (t) => {
  const root = await tempDir(t)
  const session = await setupRoamingSession(root, { workspaceName: 'dsh' })
  const host = createFakeHost({})
  const base = {
    ctx: host.ctx,
    methodRoot: root,
    workspaceDirName: session.workspaceDirName,
    sessionId: session.sessionId,
  }
  for (const [patch, field] of [
    [{ methodRoot: '' }, 'methodRoot'],
    [{ sessionId: '../escape' }, 'sessionId'],
    [{ sessionId: '' }, 'sessionId'],
    [{ workspaceDirName: 'not-a-dir' }, 'workspaceDirName'],
  ]) {
    await assert.rejects(
      () => planLoadRoamedSession({ ...base, ...patch }),
      (error) => error.code === 'LOAD_REQUEST_INVALID' && error.details.field === field,
    )
  }
  await assert.rejects(
    () => planLoadRoamedSession({ ...base, target: {} }),
    (error) => error.code === 'LOAD_REQUEST_INVALID',
  )
  await assert.rejects(
    () => planLoadRoamedSession({ ...base, target: { path: 'x', workspaceId: 'w' } }),
    (error) => error.code === 'LOAD_REQUEST_INVALID',
  )
  await assert.rejects(
    () => planLoadRoamedSession({ ...base, target: 'nope' }),
    (error) => error.code === 'LOAD_REQUEST_INVALID',
  )
  await assert.rejects(
    () => planLoadRoamedSession({ ...base, ctx: null }),
    (error) => error.code === 'LOAD_REQUEST_INVALID',
  )
})

// ---------------------------------------------------------------- importing

async function makeImportFixture(t, {
  sessionOptions = {},
  workspaces,
  localSessions = [],
  localTitles = {},
  csv = 'machine,workspacePath\nexisting-machine,/existing/path\n',
  services = {},
  serviceCalls,
} = {}) {
  const root = await tempDir(t)
  const workspaceDir = join(root, 'local-workspace')
  await mkdir(workspaceDir, { recursive: true })
  const session = await setupRoamingSession(root, {
    workspaceName: 'dsh',
    title: '远端标题',
    sourceDevice: 'remote-device-1',
    csv: csv === null ? undefined : csv,
    ...sessionOptions,
  })
  if (sessionOptions.metadataTitle !== undefined) {
    await writeMetadata(session.sessionDir, {
      sessionId: session.sessionId,
      workspaceName: session.workspaceName,
      sourceDevice: sessionOptions.sourceDevice ?? 'remote-device-1',
      title: sessionOptions.metadataTitle,
    })
  }
  const calls = serviceCalls ?? []
  const host = createFakeHost({
    workspaces: workspaces ?? [{ id: 'w-dsh', title: 'dsh', path: workspaceDir }],
    localSessions,
    localTitles,
    calls,
  })
  const importServices = createFakeImportServices({ calls, ...services })
  const ctx = withImportServices(host.ctx, importServices)
  const readyPlan = await planLoadRoamedSession({
    ctx,
    methodRoot: session.root,
    workspaceDirName: session.workspaceDirName,
    sessionId: session.sessionId,
    target: sessionOptions.target,
  })
  return { root, workspaceDir, session, host, calls, ctx, plan: readyPlan, importServices }
}

test('import: full flow creates, disposes, attaches, updates CSV and refreshes metadata', async (t) => {
  const controller = new AbortController()
  const fixture = await makeImportFixture(t, {
    sessionOptions: { metadataTitle: 'stale-metadata-title' },
  })
  const { session, host, ctx, calls, workspaceDir } = fixture
  assert.equal(fixture.plan.kind, 'ready')
  const before = await readJson(session.metaFile)
  assert.equal(before.title, 'stale-metadata-title')
  assert.equal(before.updatedAt, '2026-01-02T00:00:00.000Z')

  const result = await importPlannedSession({ ctx, plan: fixture.plan, signal: controller.signal })
  assert.deepEqual(result, {
    kind: 'loaded',
    sessionId: session.sessionId,
    workspaceId: 'w-dsh',
    title: '远端标题',
    originalTitle: '远端标题',
    renamed: false,
    warnings: [],
  })

  // Service call order: create -> start -> dispose -> attach (no rename).
  assert.deepEqual(
    calls.map(call => call.type).filter(type => ['sessionData.create', 'agents.createFromData', 'rename', 'dispose', 'attach'].includes(type)),
    ['sessionData.create', 'agents.createFromData', 'dispose', 'attach'],
  )

  const createCall = calls.find(call => call.type === 'sessionData.create')
  assert.equal(createCall.sessionId, session.sessionId)
  assert.deepEqual(createCall.meta, {
    cwd: workspaceDir,
    isSeeded: false,
    createdAt: 1700000000000,
    delegationDepth: 0,
  })
  assert.deepEqual(createCall.seed, session.events)
  assert.equal(createCall.inheritedEventCount, 0)
  assert.equal(createCall.signal, controller.signal)
  const startCall = calls.find(call => call.type === 'agents.createFromData')
  assert.equal(startCall.signal, controller.signal)

  // The session is attached to the target workspace.
  assert.ok(host.registry.get('w-dsh').sessionIds.includes(session.sessionId))

  // CSV gained this machine's target workspace path and kept the old row.
  const csvText = await readFile(session.csvFile, 'utf8')
  const rows = parseWorkspacePathsCsv(csvText)
  assert.deepEqual(rows, [
    { machine: 'existing-machine', workspacePath: '/existing/path' },
    { machine: hostDeviceName(), workspacePath: workspaceDir },
  ])

  // Metadata title/updatedAt refreshed to the SOURCE title; enabledAt kept.
  const after = await readJson(session.metaFile)
  assert.equal(after.title, '远端标题')
  assert.equal(after.enabledAt, before.enabledAt)
  assert.equal(after.sourceDevice, before.sourceDevice)
  assert.notEqual(after.updatedAt, before.updatedAt)
  assert.ok(!Number.isNaN(Date.parse(after.updatedAt)))
  assert.equal(after.workspace.name, 'dsh')
})

test('import: rename runs while the session is live, before dispose and attach', async (t) => {
  const fixture = await makeImportFixture(t, {
    localSessions: [{ header: { id: 'local-session' } }],
    localTitles: { 'local-session': '同名标题' },
    sessionOptions: {
      title: '同名标题',
      sourceDevice: 'source-device-123456',
      headerOverrides: {
        isSeeded: true,
        createdAt: 1600000000000,
        agentPreset: 'preset-x',
        origin: 'rewind',
        parentSession: 'parent-1',
        delegationDepth: 2,
      },
      events: [
        turnStart(0),
        endSeed(1),
        turnEnd(2),
        titleEvent(3, '同名标题'),
      ],
    },
  })
  const { session, ctx, calls, workspaceDir } = fixture
  assert.equal(fixture.plan.kind, 'ready')
  assert.equal(fixture.plan.renamed, true)
  assert.equal(fixture.plan.finalTitle, '同名标题（从source-d漫游）')

  const result = await importPlannedSession({ ctx, plan: fixture.plan })
  assert.deepEqual(result, {
    kind: 'loaded',
    sessionId: session.sessionId,
    workspaceId: 'w-dsh',
    title: '同名标题（从source-d漫游）',
    originalTitle: '同名标题',
    renamed: true,
    warnings: [],
  })

  assert.deepEqual(
    calls.map(call => call.type).filter(type => ['sessionData.create', 'agents.createFromData', 'rename', 'dispose', 'attach'].includes(type)),
    ['sessionData.create', 'agents.createFromData', 'rename', 'dispose', 'attach'],
  )
  const createCall = calls.find(call => call.type === 'sessionData.create')
  assert.deepEqual(createCall.meta, {
    cwd: workspaceDir,
    isSeeded: true,
    createdAt: 1600000000000,
    agentPreset: 'preset-x',
    origin: 'rewind',
    parentSession: 'parent-1',
    delegationDepth: 2,
  })
  assert.equal(createCall.inheritedEventCount, 1)
  assert.deepEqual(createCall.seed, session.events)

  const renameCall = calls.find(call => call.type === 'rename')
  assert.equal(renameCall.sessionId, session.sessionId)
  assert.equal(renameCall.title, '同名标题（从source-d漫游）')
  assert.equal(renameCall.session.id, session.sessionId)

  // Metadata keeps the SOURCE title (never the local suffix).
  const after = await readJson(session.metaFile)
  assert.equal(after.title, '同名标题')
})

test('import: a custom accepted rename title is reported in the result', async (t) => {
  const fixture = await makeImportFixture(t, {
    localSessions: [{ header: { id: 'local-session' } }],
    localTitles: { 'local-session': '同名' },
    sessionOptions: { title: '同名', sourceDevice: 'dev' },
    services: { renameTitle: '同名（从dev漫游） trimmed' },
  })
  const result = await importPlannedSession({ ctx: fixture.ctx, plan: fixture.plan })
  assert.equal(result.title, '同名（从dev漫游） trimmed')
  assert.equal(result.originalTitle, '同名')
})

test('import: no title event means no rename, no metadata refresh, and null titles', async (t) => {
  const fixture = await makeImportFixture(t, {
    sessionOptions: {
      events: [turnStart(0), turnEnd(1)],
    },
  })
  const { session, ctx } = fixture
  assert.equal(fixture.plan.kind, 'ready')
  assert.equal(fixture.plan.title, null)
  assert.equal(fixture.plan.renamed, false)
  const before = await readJson(session.metaFile)
  const result = await importPlannedSession({ ctx, plan: fixture.plan })
  assert.equal(result.title, null)
  assert.equal(result.originalTitle, null)
  assert.equal(result.renamed, false)
  assert.deepEqual(result.warnings, [])
  const after = await readJson(session.metaFile)
  assert.equal(after.updatedAt, before.updatedAt)
  assert.equal(after.title, before.title)
})

test('import: refuses non-ready and malformed plans before touching DSH services', async (t) => {
  const fixture = await makeImportFixture(t)
  const { ctx, calls } = fixture
  const baseline = calls.length

  const errors = []
  for (const badPlan of [
    { kind: 'already-local', sessionId: 'x' },
    { kind: 'needs-workspace-path' },
    null,
    { kind: 'ready' },
  ]) {
    errors.push(await importError(ctx, badPlan))
  }
  assert.equal(errors[0].code, 'LOAD_PLAN_NOT_READY')
  assert.equal(errors[1].code, 'LOAD_PLAN_NOT_READY')
  assert.equal(errors[2].code, 'LOAD_PLAN_NOT_READY')
  assert.equal(errors[3].code, 'LOAD_PLAN_INVALID')

  const baseReady = { ...fixture.plan }
  const variants = [
    { ...baseReady, renamed: true, finalTitle: null },
    { ...baseReady, renamed: false, finalTitle: 'unexpected' },
    { ...baseReady, title: 'changed-but-renamed-false' },
    { ...baseReady, logFile: join(fixture.root, 'other-session', 'session.v4.jsonl') },
    { ...baseReady, logRevision: 42 },
    { ...baseReady, workspace: { ...baseReady.workspace, workspaceId: '' } },
  ]
  for (const variant of variants) {
    const error = await importError(ctx, variant)
    assert.ok(['LOAD_PLAN_INVALID', 'REMOTE_SESSION_CHANGED'].includes(error.code), `${error.code}: ${error.message}`)
  }
  assert.equal(calls.length, baseline)
})

test('import: a log that changed after planning is rejected with REMOTE_SESSION_CHANGED', async (t) => {
  const fixture = await makeImportFixture(t)
  const { session, ctx, calls } = fixture

  // Append another event: same title, different revision.
  const events = [...session.events, event(3, 'user/message', { text: 'changed' })]
  await writeSessionLog(session.sessionDir, {
    header: session.header,
    events,
    version: 4,
  })
  const error = await importError(ctx, fixture.plan)
  assert.equal(error.code, 'REMOTE_SESSION_CHANGED')
  assert.equal(error.details.sessionId, session.sessionId)
  assert.notEqual(error.details.plannedRevision, error.details.currentRevision)
  assert.equal(calls.filter(call => call.type === 'sessionData.create').length, 0)
  assert.equal(calls.filter(call => call.type === 'attach').length, 0)
})

test('import: a title change after planning is rejected with REMOTE_SESSION_CHANGED', async (t) => {
  const fixture = await makeImportFixture(t)
  const { session, ctx } = fixture
  const events = [...session.events, titleEvent(3, '另一个标题')]
  await writeSessionLog(session.sessionDir, {
    header: session.header,
    events,
    version: 4,
  })
  const error = await importError(ctx, fixture.plan)
  assert.equal(error.code, 'REMOTE_SESSION_CHANGED')
  // The revision check fires first when the plan carries one; the title check
  // is exercised by the no-revision test below.
  assert.equal(error.details.sessionId, session.sessionId)
  assert.equal(error.details.plannedRevision, fixture.plan.logRevision)
  assert.notEqual(error.details.currentRevision, fixture.plan.logRevision)
})

test('import: an open turn that appeared after planning is SESSION_BUSY_SNAPSHOT', async (t) => {
  const fixture = await makeImportFixture(t)
  const { session, ctx } = fixture
  const events = [...session.events, event(3, 'turn/start', { turn: 2 })]
  await writeSessionLog(session.sessionDir, {
    header: session.header,
    events,
    version: 4,
  })
  const error = await importError(ctx, fixture.plan)
  assert.equal(error.code, 'SESSION_BUSY_SNAPSHOT')
})

test('import: a plan created without logRevision still validates title drift', async (t) => {
  const fixture = await makeImportFixture(t)
  const { session, ctx } = fixture
  const events = [...session.events, titleEvent(3, '改了标题')]
  await writeSessionLog(session.sessionDir, {
    header: session.header,
    events,
    version: 4,
  })
  const { logRevision, ...withoutRevision } = fixture.plan
  void logRevision
  const error = await importError(ctx, withoutRevision)
  assert.equal(error.code, 'REMOTE_SESSION_CHANGED')
  assert.equal(error.details.plannedTitle, '远端标题')
  assert.equal(error.details.currentTitle, '改了标题')
})

test('import: a workspace deleted or renamed after planning is rejected before creating the session', async (t) => {
  const fixture = await makeImportFixture(t)
  const { host, ctx, calls, plan: readyPlan } = fixture
  const baseline = calls.length

  host.registry.get('w-dsh').title = 'renamed-workspace'
  const mismatch = await importError(ctx, readyPlan)
  assert.equal(mismatch.code, 'WORKSPACE_TARGET_MISMATCH')
  assert.equal(calls.length, baseline)
  host.registry.get('w-dsh').title = 'dsh'

  host.removeWorkspace('w-dsh')
  const missing = await importError(ctx, readyPlan)
  assert.equal(missing.code, 'WORKSPACE_NOT_FOUND')
  assert.equal(calls.length, baseline)
  assert.equal(calls.filter(call => call.type === 'sessionData.create').length, 0)
})

test('import: creation, startup, rename, dispose and attach failures surface as stable errors', async (t) => {
  // sessionData.create failure.
  {
    const failure = new Error('storage is full')
    const fixture = await makeImportFixture(t, { services: { createError: failure } })
    const error = await importError(fixture.ctx, fixture.plan)
    assert.equal(error.code, 'SESSION_CREATE_FAILED')
    assert.equal(error.cause, failure)
    assert.equal(fixture.calls.filter(call => call.type === 'agents.createFromData').length, 0)
  }

  // agents.createFromData failure: no dispose is attempted by us (the factory
  // owns cleanup after ownership transfers).
  {
    const failure = new Error('no agent factory registered')
    const fixture = await makeImportFixture(t, { services: { startError: failure } })
    const error = await importError(fixture.ctx, fixture.plan)
    assert.equal(error.code, 'SESSION_START_FAILED')
    assert.equal(error.cause, failure)
    assert.equal(fixture.calls.filter(call => call.type === 'dispose').length, 0)
  }

  // Rename failure: the live handle is disposed and nothing is attached.
  {
    const failure = new Error('title rejected')
    const fixture = await makeImportFixture(t, {
      localSessions: [{ header: { id: 'local-session' } }],
      localTitles: { 'local-session': '同名' },
      sessionOptions: { title: '同名', sourceDevice: 'dev' },
      services: { renameError: failure },
    })
    assert.equal(fixture.plan.renamed, true)
    const error = await importError(fixture.ctx, fixture.plan)
    assert.equal(error.code, 'SESSION_TITLE_RENAME_FAILED')
    assert.equal(error.cause, failure)
    assert.equal(fixture.calls.filter(call => call.type === 'dispose').length, 1)
    assert.equal(fixture.calls.filter(call => call.type === 'attach').length, 0)
    const csv = await readFile(fixture.session.csvFile, 'utf8')
    assert.equal(csv, 'machine,workspacePath\nexisting-machine,/existing/path\n')
  }

  // Dispose failure: surfaces, retries teardown once in cleanup, never attaches.
  {
    const failure = new Error('dispose failed')
    const fixture = await makeImportFixture(t, { services: { disposeError: failure } })
    const error = await importError(fixture.ctx, fixture.plan)
    assert.equal(error.code, 'SESSION_DISPOSE_FAILED')
    assert.equal(error.cause, failure)
    assert.equal(fixture.calls.filter(call => call.type === 'dispose').length, 2)
    assert.equal(fixture.calls.filter(call => call.type === 'attach').length, 0)
  }
})

test('import: attach and CSV failures surface after the session was created', async (t) => {
  // attachSession failure.
  {
    const fixture = await makeImportFixture(t)
    fixture.host.registry.get('w-dsh').attachSession = async () => {
      throw new Error('attach boom')
    }
    const error = await importError(fixture.ctx, fixture.plan)
    assert.equal(error.code, 'WORKSPACE_ATTACH_FAILED')
    assert.equal(error.details.sessionId, fixture.session.sessionId)
    assert.equal(error.details.workspaceId, 'w-dsh')
    assert.equal(fixture.calls.filter(call => call.type === 'dispose').length, 1)
    const csv = await readFile(fixture.session.csvFile, 'utf8')
    assert.equal(csv, 'machine,workspacePath\nexisting-machine,/existing/path\n')
  }

  // CSV update failure: the CSV path is a directory, so reading it fails.
  {
    const fixture = await makeImportFixture(t, { csv: null })
    await mkdir(fixture.session.csvFile, { recursive: true })
    const error = await importError(fixture.ctx, fixture.plan)
    assert.equal(error.code, 'WORKSPACE_PATHS_UPDATE_FAILED')
    assert.equal(error.details.file, fixture.session.csvFile)
    // The attach had already happened before the CSV step.
    assert.equal(fixture.calls.filter(call => call.type === 'attach').length, 1)
  }
})

test('import: target.path workspace from planning is used with its current path', async (t) => {
  const root = await tempDir(t)
  const targetPath = join(root, 'import-target')
  await mkdir(targetPath, { recursive: true })
  const session = await setupRoamingSession(root, {
    workspaceName: '新项目',
    title: '导入到新工作区',
    sourceDevice: 'dev',
    csv: undefined,
  })
  const calls = []
  const host = createFakeHost({ workspaces: [], calls })
  const importServices = createFakeImportServices({ calls })
  const ctx = withImportServices(host.ctx, importServices)
  const readyPlan = await planLoadRoamedSession({
    ctx,
    methodRoot: root,
    workspaceDirName: session.workspaceDirName,
    sessionId: session.sessionId,
    target: { path: targetPath },
  })
  assert.equal(readyPlan.kind, 'ready')
  const createdId = readyPlan.workspace.workspaceId
  assert.ok(createdId.startsWith('ws-new-'))

  const result = await importPlannedSession({ ctx, plan: readyPlan })
  assert.equal(result.workspaceId, createdId)
  assert.ok(host.registry.get(createdId).sessionIds.includes(session.sessionId))
  const rows = parseWorkspacePathsCsv(await readFile(join(session.sessionDir, 'workspace-paths.csv'), 'utf8'))
  assert.deepEqual(rows, [{ machine: hostDeviceName(), workspacePath: targetPath }])
  const createCall = calls.find(call => call.type === 'sessionData.create')
  assert.equal(createCall.meta.cwd, targetPath)
})

test('import: signal cancellation before import rejects with the abort reason', async (t) => {
  const fixture = await makeImportFixture(t)
  const controller = new AbortController()
  const reason = new Error('caller went away')
  controller.abort(reason)
  const error = await importError(fixture.ctx, fixture.plan, { signal: controller.signal })
  assert.equal(error, reason)
  assert.equal(fixture.calls.filter(call => call.type === 'sessionData.create').length, 0)
})

test('import: the happy path returns an empty warnings array', async (t) => {
  // The metadata title/updatedAt refresh is best-effort: its failure warnings
  // cannot be injected without a filesystem fault hook, so this test pins the
  // normal shape; the failure path is a plain try/catch around that refresh.
  const fixture = await makeImportFixture(t)
  const result = await importPlannedSession({ ctx: fixture.ctx, plan: fixture.plan })
  assert.equal(result.kind, 'loaded')
  assert.deepEqual(result.warnings, [])
})

test('import: workspace-root/change directories from another platform adapt to the target workspace', async (t) => {
  const foreignCwd = process.platform === 'win32'
    ? '/Users/remote/taas-platform/.agents/worktrees/dsh-1'
    : 'C:\\Users\\remote\\taas-platform\\.agents\\worktrees\\dsh-1'
  const root = await tempDir(t)
  const nativeOther = join(root, 'other-local-dir')
  const originalEvents = [
    turnStart(0),
    event(1, 'workspace-root/change', { cwd: foreignCwd }),
    event(2, 'workspace-root/change', { cwd: nativeOther, host: { id: 'host-1', cwd: nativeOther } }),
    turnEnd(3),
    titleEvent(4, '远端标题'),
  ]
  const fixture = await makeImportFixture(t, { sessionOptions: { events: originalEvents } })
  assert.equal(fixture.plan.kind, 'ready')
  const result = await importPlannedSession({ ctx: fixture.ctx, plan: fixture.plan })
  assert.equal(result.kind, 'loaded')

  const createCall = fixture.calls.find(call => call.type === 'sessionData.create')
  assert.equal(createCall.meta.cwd, fixture.workspaceDir)
  // The foreign host path is replaced with the target workspace main directory.
  assert.equal(createCall.seed[1].data.cwd, fixture.workspaceDir)
  // A native absolute path and the optional execution host are preserved.
  assert.deepEqual(createCall.seed[2], originalEvents[2])
  // The validated source rows and the remote log stay untouched.
  assert.equal(originalEvents[1].data.cwd, foreignCwd)
  const remoteText = await readFile(fixture.session.logFile, 'utf8')
  assert.ok(remoteText.includes(JSON.stringify(foreignCwd).slice(1, -1)))
})

test('adaptWorkingDirectoryEvents rewrites relative cwd values and keeps other event data', () => {
  const target = join(process.cwd(), 'target-workspace')
  const original = [
    event(0, 'workspace-root/change', { cwd: 'relative/dir', host: { id: 'host-1', cwd: 'C:\\host' } }),
    event(1, 'turn/start', { turn: 1 }),
  ]
  const adapted = adaptWorkingDirectoryEvents(original, target)
  assert.notEqual(adapted, original)
  assert.equal(adapted[0].data.cwd, target)
  assert.deepEqual(adapted[0].data.host, { id: 'host-1', cwd: 'C:\\host' })
  assert.equal(adapted[1], original[1])
  assert.equal(original[0].data.cwd, 'relative/dir')

  const native = [event(0, 'workspace-root/change', { cwd: target })]
  assert.equal(adaptWorkingDirectoryEvents(native, target), native)
  assert.equal(adaptWorkingDirectoryEvents([event(0, 'turn/start', { turn: 1 })], target)[0].type, 'turn/start')
})
