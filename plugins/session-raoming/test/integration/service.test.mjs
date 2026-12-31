import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SessionRoamingService } from '../../host/service.js'
import { hostDeviceName } from '../../host/core/device.js'
import { sm3Hex } from '../../host/core/sm3.js'
import {
  SESSION_META_FILE, WORKSPACE_PATHS_FILE, sessionDataDir, workspaceDataDir,
} from '../../host/core/layout.js'

async function withTemp(run) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-roaming-service-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function fakeEnvironment(root, { methods, workspaces, sessionIds, titles, sessionFile }) {
  const workspaceById = new Map(workspaces.map(workspace => [workspace.id, workspace]))
  const workspaceBySession = new Map()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds ?? []) workspaceBySession.set(sessionId, workspace)
  }
  const sessions = new Map()
  for (const sessionId of sessionIds) {
    sessions.set(sessionId, {
      header: { id: sessionId, cwd: workspaceBySession.get(sessionId)?.path ?? root },
    })
  }
  const ctx = {
    workspaceRegistry: {
      list: () => [...workspaceById.values()],
      get: id => workspaceById.get(id),
      resolveBySession: sessionId => workspaceBySession.get(sessionId),
      resolveByPath: path => [...workspaceById.values()].find(workspace => workspace.path === path),
      findByMainDirectory: path => [...workspaceById.values()].filter(workspace => workspace.path === path),
      environments: {
        mainDirectory: environmentId => {
          const workspace = [...workspaceById.values()].find(item => item.defaultEnvironmentId === environmentId)
          return workspace?.path ?? root
        },
      },
    },
    sessions: {
      get: sessionId => sessions.get(sessionId),
      flush: async () => true,
    },
    sessionPersistence: {
      stat: async sessionId => {
        if (!sessions.has(sessionId)) return undefined
        return {
          header: { id: sessionId },
          location: { kind: 'jsonl', path: join(root, 'local-sessions', sessionId, 'session.v4.jsonl.zstd') },
        }
      },
    },
    sessionQuery: {
      listSessions: async () => [...sessions.values()],
      readTitle: async sessionId => {
        const title = titles.get(sessionId)
        return title === undefined ? undefined : { title }
      },
      readTitleSnapshots: async ids => ids.map(id => ({
        sessionId: id,
        title: titles.get(id) ?? null,
      })),
    },
    sessionTitle: {
      get: session => ({ title: titles.get(session.id) ?? '' }),
      rename: async () => undefined,
    },
    sessionData: {},
    agents: {},
    fiber: {},
  }
  return ctx
}

function workspace(id, title, path, sessionIds) {
  return {
    id,
    title,
    path,
    defaultEnvironmentId: `env-${id}`,
    sessionIds,
    async attachSession(sessionId) {
      if (!this.sessionIds.includes(sessionId)) this.sessionIds = [sessionId, ...this.sessionIds]
    },
  }
}

function withMethodConfig(ctx, initialMethods) {
  let methods = initialMethods.map(method => ({ ...method }))
  const config = {
    methods: {
      get: () => methods,
    },
  }
  const editor = {
    edit: async (_entry, change) => {
      const next = change({ methods: methods.map(method => ({ ...method })) })
      methods = next.methods.map(method => ({ ...method }))
    },
  }
  ctx.fiber = { entry: { id: 'session-roaming' } }
  ctx.get = name => (name === 'configEditor' ? editor : undefined)
  return { config, current: () => methods }
}

test('enable, sync, list, conflict detection and disable work against a real directory layout', async () => {
  await withTemp(async (root) => {
    const methodRoot = join(root, 'OneDrive', 'DSH')
    await mkdir(methodRoot, { recursive: true })
    const sourceDir = join(root, 'local-sessions', 'session-1')
    await mkdir(sourceDir, { recursive: true })
    const sourceFile = join(sourceDir, 'session.v4.jsonl.zstd')
    await writeFile(sourceFile, 'first-session-bytes')

    const ws = workspace('ws-1', 'dsh', join(root, 'projects', 'dsh'), ['session-1'])
    const titles = new Map([['session-1', '测试会话']])
    const method = {
      id: 'method-1',
      name: 'OneDrive',
      type: 'onedrive',
      directory: methodRoot,
      intervalSeconds: 60,
    }
    const ctx = fakeEnvironment(root, {
      methods: [method],
      workspaces: [ws],
      sessionIds: ['session-1'],
      titles,
    })
    const service = new SessionRoamingService(ctx, { methods: [method] }, { dshHome: join(root, 'dsh-home') })
    service.now = () => 1_800_000_000_000
    await service.init()

    assert.deepEqual(service.getStateView().bindings, {})
    const enabled = await service.enableSession('session-1', 'method-1')
    assert.equal(enabled.enabled, true)
    assert.equal(enabled.sync.ok, true)
    assert.equal(enabled.sync.copied, 1)

    const dirName = sm3Hex('dsh')
    assert.equal(ws.title === 'default-workspace' ? null : dirName.length, 64)
    const remoteDir = sessionDataDir(methodRoot, dirName, 'session-1')
    assert.equal(await readFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'utf8'), 'first-session-bytes')
    const metadata = JSON.parse(await readFile(join(remoteDir, SESSION_META_FILE), 'utf8'))
    assert.equal(metadata.sessionId, 'session-1')
    assert.equal(metadata.workspace.name, 'dsh')
    assert.equal(metadata.title, '测试会话')
    assert.equal(metadata.sourceDevice, hostDeviceName())
    const csv = await readFile(join(remoteDir, WORKSPACE_PATHS_FILE), 'utf8')
    assert.match(csv, /^machine,workspacePath\n/)
    assert.ok(csv.includes(`${hostDeviceName()},`))
    assert.ok(csv.includes(ws.path))

    const state = service.getStateView()
    assert.deepEqual(state.bindings['session-1'].methodIds, ['method-1'])
    assert.equal(state.bindings['session-1'].lastStatus, 'ok')
    assert.equal(state.bindings['session-1'].perMethod['method-1'].lastStatus, 'ok')
    assert.equal(state.bindings['session-1'].perMethod['method-1'].methodName, 'OneDrive')

    const listed = await service.listRemoteSessions('method-1')
    assert.equal(listed.sessions.length, 1)
    assert.equal(listed.sessions[0].sessionId, 'session-1')
    assert.equal(listed.sessions[0].title, '测试会话')
    assert.equal(listed.sessions[0].localExists, true)
    assert.ok(listed.sessions[0].machinePaths.some(row => row.workspacePath === ws.path))

    // Unchanged files are not copied again.
    const noop = await service.syncSession('session-1')
    assert.equal(noop.results[0].ok, true)
    assert.equal(noop.results[0].copied, 0)
    assert.equal(noop.results[0].unchanged, 1)

    // A local change is copied atomically to the roaming directory.
    await writeFile(sourceFile, 'first-session-bytes-and-more')
    const changed = await service.syncSession('session-1')
    assert.equal(changed.results[0].ok, true)
    assert.equal(changed.results[0].copied, 1)
    assert.equal(await readFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'utf8'), 'first-session-bytes-and-more')

    // A target changed outside this machine while the local source did not change is a conflict.
    await writeFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'remote-is-longer-than-local')
    const conflict = await service.syncSession('session-1')
    assert.equal(conflict.results[0].ok, false)
    assert.equal(conflict.results[0].status, 'conflict')
    assert.equal(conflict.results[0].conflict.code, 'REMOTE_CHANGED')
    assert.equal(await readFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'utf8'), 'remote-is-longer-than-local')
    assert.equal(service.getStateView().bindings['session-1'].lastStatus, 'conflict')
    assert.equal(service.getStateView().bindings['session-1'].perMethod['method-1'].lastStatus, 'conflict')

    // Disabling without deletion stops sync and keeps the remote directory.
    const stopped = await service.disableSession('session-1', false)
    assert.equal(stopped.results.length, 1)
    assert.deepEqual(service.getStateView().bindings, {})
    assert.ok((await stat(remoteDir)).isDirectory())
    await assert.rejects(() => service.syncSession('session-1'), error => error.code === 'SESSION_NOT_ENABLED')

    // Re-enabling adopts the existing metadata and then delete-on-disable removes only the validated session dir.
    await writeFile(sourceFile, 'third-version')
    await service.enableSession('session-1', 'method-1')
    // Make the remote older than the local source so the adoption rule pushes the local file.
    await writeFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'x')
    await service.syncSession('session-1')
    assert.equal(await readFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'utf8'), 'third-version')
    await service.disableSession('session-1', true)
    await assert.rejects(() => stat(remoteDir), error => error.code === 'ENOENT')
    assert.deepEqual(service.getStateView().bindings, {})
    assert.ok((await stat(methodRoot)).isDirectory())
  })
})

test('method configuration edits flow through ConfigEditor and refuse removing a method in use', async () => {
  await withTemp(async (root) => {
    const methodRoot = join(root, 'OneDrive', 'DSH')
    const secondRoot = join(root, 'OneDrive', 'DSH-2')
    await mkdir(methodRoot, { recursive: true })
    await mkdir(secondRoot, { recursive: true })
    const sourceDir = join(root, 'local-sessions', 'session-1')
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, 'session.v4.jsonl.zstd'), 'bytes')

    const ws = workspace('ws-1', 'dsh', join(root, 'projects', 'dsh'), ['session-1'])
    const method = { id: 'm1', name: 'OneDrive', type: 'onedrive', directory: methodRoot, intervalSeconds: 60 }
    const ctx = fakeEnvironment(root, {
      methods: [method],
      workspaces: [ws],
      sessionIds: ['session-1'],
      titles: new Map(),
    })
    const { config, current } = withMethodConfig(ctx, [method])
    const service = new SessionRoamingService(ctx, config, { dshHome: join(root, 'dsh-home') })
    await service.init()
    await service.enableSession('session-1', 'm1')
    await assert.rejects(
      () => service.deleteMethod('m1'),
      error => error.code === 'METHOD_IN_USE' && error.details.sessionIds.includes('session-1'),
    )

    const created = await service.createMethod({
      name: 'Second',
      type: 'onedrive',
      directory: secondRoot,
      intervalSeconds: 30,
    })
    assert.equal(created.method.name, 'Second')
    assert.equal(created.method.intervalSeconds, 30)
    assert.equal(current().length, 2)
    assert.equal(current().some(item => item.name === 'Second'), true)

    const updated = await service.updateMethod(created.method.id, { name: 'Second renamed', intervalSeconds: 120 })
    assert.equal(updated.method.name, 'Second renamed')
    assert.equal(updated.method.intervalSeconds, 120)
    assert.equal(current().find(item => item.id === created.method.id).intervalSeconds, 120)

    await assert.rejects(
      () => service.createMethod({
        name: 'Second renamed',
        type: 'onedrive',
        directory: join(root, 'OneDrive', 'DSH-3'),
        intervalSeconds: 30,
      }),
      error => error.code === 'METHOD_DIRECTORY_INVALID' || error.code === 'METHOD_NAME_DUPLICATE',
    )
    await assert.rejects(
      () => service.updateMethod(created.method.id, { intervalSeconds: 9 }),
      error => error.code === 'INTERVAL_OUT_OF_RANGE',
    )

    await service.disableSession('session-1', false)
    await service.deleteMethod('m1')
    assert.deepEqual(current().map(item => item.name), ['Second renamed'])
    await service.deleteMethod(created.method.id)
    assert.deepEqual(current(), [])
    assert.deepEqual(service.getStateView().methods, [])
  })
})

test('dispose performs a bounded final sync for enabled sessions', async () => {
  await withTemp(async (root) => {
    const methodRoot = join(root, 'OneDrive', 'DSH')
    await mkdir(methodRoot, { recursive: true })
    const sourceDir = join(root, 'local-sessions', 'session-1')
    await mkdir(sourceDir, { recursive: true })
    const sourceFile = join(sourceDir, 'session.v4.jsonl.zstd')
    await writeFile(sourceFile, 'base')
    const ws = workspace('ws-1', 'dsh', join(root, 'projects', 'dsh'), ['session-1'])
    const method = { id: 'm1', name: 'OneDrive', type: 'onedrive', directory: methodRoot, intervalSeconds: 60 }
    const ctx = fakeEnvironment(root, {
      methods: [method],
      workspaces: [ws],
      sessionIds: ['session-1'],
      titles: new Map(),
    })
    const service = new SessionRoamingService(ctx, { methods: [method] }, {
      dshHome: join(root, 'dsh-home'),
      shutdownBudgetMs: 3000,
    })
    await service.init()
    await service.enableSession('session-1', 'm1')
    const remoteDir = sessionDataDir(methodRoot, sm3Hex('dsh'), 'session-1')
    assert.equal(await readFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'utf8'), 'base')

    await writeFile(sourceFile, 'base-plus-changes-written-before-quit')
    await service.dispose()
    assert.equal(await readFile(join(remoteDir, 'session.v4.jsonl.zstd'), 'utf8'), 'base-plus-changes-written-before-quit')
    await assert.rejects(() => service.syncSession('session-1'), error => error.code === 'SERVICE_DISPOSED')
  })
})

test('enable rejects sessions without a workspace and workspaces with duplicate titles', async () => {
  await withTemp(async (root) => {
    const methodRoot = join(root, 'OneDrive', 'DSH')
    await mkdir(methodRoot, { recursive: true })
    const sourceDir = join(root, 'local-sessions', 'session-1')
    await mkdir(sourceDir, { recursive: true })
    await writeFile(join(sourceDir, 'session.v4.jsonl.zstd'), 'bytes')

    const ws = workspace('ws-1', 'dsh', join(root, 'projects', 'dsh'), ['session-1'])
    const method = { id: 'm', name: 'OneDrive', type: 'onedrive', directory: methodRoot, intervalSeconds: 10 }
    const ctx = fakeEnvironment(root, {
      methods: [method],
      workspaces: [ws],
      sessionIds: ['session-1'],
      titles: new Map(),
    })
    const service = new SessionRoamingService(ctx, { methods: [method] }, { dshHome: join(root, 'dsh-home') })
    await service.init()
    await assert.rejects(
      () => service.enableSession('session-missing', 'm'),
      error => error.code === 'SESSION_NOT_IN_WORKSPACE',
    )
    await assert.rejects(
      () => service.enableSession('session-1', 'unknown-method'),
      error => error.code === 'METHOD_NOT_FOUND',
    )

    const duplicate = workspace('ws-2', 'dsh', join(root, 'projects', 'dsh-2'), [])
    ctx.workspaceRegistry.list = () => [ws, duplicate]
    await assert.rejects(
      () => service.enableSession('session-1', 'm'),
      error => error.code === 'WORKSPACE_NAME_DUPLICATE',
    )
  })
})
