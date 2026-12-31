import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sm3Hex } from '../../host/core/sm3.js'
import {
  createWorkspaceForLoad,
  findWorkspaceCandidates,
  validateWorkspaceForRoaming,
  workspacePath,
  workspaceToInfo,
} from '../../host/import/workspaces.js'
import { createFakeHost, tempDir } from './helpers.js'

async function makeHost(t) {
  const root = await tempDir(t)
  const paths = {
    default: join(root, 'default'),
    dsh: join(root, 'dsh'),
    dup1: join(root, 'dup1'),
    dup2: join(root, 'dup2'),
    reserved: join(root, 'reserved'),
    other: join(root, 'other'),
  }
  for (const path of Object.values(paths)) await mkdir(path, { recursive: true })
  const calls = []
  const host = createFakeHost({
    workspaces: [
      { id: 'w-default', title: 'default-workspace', path: paths.default },
      { id: 'w-dsh', title: 'dsh', path: paths.dsh },
      { id: 'w-dup1', title: 'dup', path: paths.dup1 },
      { id: 'w-dup2', title: 'dup', path: paths.dup2 },
      { id: 'w-reserved', title: 'DSH-default-workspace', path: paths.reserved },
    ],
    calls,
  })
  return { root, paths, host, calls }
}

test('workspaceToInfo derives default/hash directory names and the main directory', async (t) => {
  const { host, paths } = await makeHost(t)

  const defaultInfo = workspaceToInfo(host.ctx, host.registry.get('w-default'))
  assert.deepEqual(defaultInfo, {
    workspaceId: 'w-default',
    title: 'default-workspace',
    path: paths.default,
    isDefaultWorkspace: true,
    workspaceDirName: 'dsh-default-workspace',
    sessionIds: [],
  })

  const dshInfo = workspaceToInfo(host.ctx, host.registry.get('w-dsh'))
  assert.equal(dshInfo.isDefaultWorkspace, false)
  assert.equal(dshInfo.workspaceDirName, sm3Hex('dsh'))
  assert.equal(sm3Hex('dsh').length, 64)
  assert.equal(dshInfo.path, paths.dsh)

  // Exact-string comparison: a case variant of the default title is not the
  // default workspace.
  const dshCaps = workspaceToInfo(host.ctx, { id: 'w-x', title: 'DSH', defaultEnvironmentId: 'env-w-dsh', sessionIds: [] })
  assert.equal(dshCaps.isDefaultWorkspace, false)
  assert.equal(dshCaps.workspaceDirName, sm3Hex('DSH'))
})

test('workspaceToInfo rejects reserved names, missing environments and non-workspaces', async (t) => {
  const { host } = await makeHost(t)

  assert.throws(
    () => workspaceToInfo(host.ctx, host.registry.get('w-reserved')),
    (error) => error.code === 'WORKSPACE_NAME_RESERVED' && error.details.workspaceId === 'w-reserved',
  )
  // Case-insensitive reservation check with a trailing-directory title.
  assert.throws(
    () => workspaceToInfo(host.ctx, { id: 'w-r2', title: 'dsh-DEFAULT-workspace', defaultEnvironmentId: 'env-w-dsh', sessionIds: [] }),
    (error) => error.code === 'WORKSPACE_NAME_RESERVED',
  )
  assert.throws(
    () => workspaceToInfo(host.ctx, null),
    (error) => error.code === 'WORKSPACE_NOT_FOUND',
  )
  assert.throws(
    () => workspaceToInfo(host.ctx, { id: 'w-empty', title: '', defaultEnvironmentId: 'env-w-dsh', sessionIds: [] }),
    (error) => error.code === 'WORKSPACE_NAME_INVALID' && error.details.workspaceId === 'w-empty',
  )
  assert.throws(
    () => workspacePath(host.ctx, { id: 'w-bad', defaultEnvironmentId: 'missing-env' }),
    (error) => error.code === 'WORKSPACE_ENVIRONMENT_MISSING' && error.details.environmentId === 'missing-env',
  )
  assert.throws(
    () => workspacePath(host.ctx, { id: 'w-bad' }),
    (error) => error.code === 'WORKSPACE_ENVIRONMENT_MISSING',
  )
  assert.throws(
    () => workspaceToInfo({}, { id: 'w', title: 'dsh', defaultEnvironmentId: 'env' }),
    (error) => error.code === 'WORKSPACE_REGISTRY_UNAVAILABLE',
  )
})

test('workspaceToInfo copies sessionIds', async (t) => {
  const { host, paths } = await makeHost(t)
  const entity = host.registry.get('w-dsh')
  entity.sessionIds = ['session-1', 'session-2']
  const info = workspaceToInfo(host.ctx, entity)
  assert.deepEqual(info.sessionIds, ['session-1', 'session-2'])
  info.sessionIds.push('mutated')
  assert.deepEqual(entity.sessionIds, ['session-1', 'session-2'])
  assert.equal(workspacePath(host.ctx, entity), paths.dsh)
})

test('validateWorkspaceForRoaming accepts unique ordinary/default workspaces and rejects duplicates and reserved names', async (t) => {
  const { host } = await makeHost(t)

  const dshInfo = validateWorkspaceForRoaming(host.ctx, host.registry.get('w-dsh'))
  assert.equal(dshInfo.title, 'dsh')
  const defaultInfo = validateWorkspaceForRoaming(host.ctx, host.registry.get('w-default'))
  assert.equal(defaultInfo.isDefaultWorkspace, true)

  assert.throws(
    () => validateWorkspaceForRoaming(host.ctx, host.registry.get('w-dup1')),
    (error) => {
      assert.equal(error.code, 'WORKSPACE_NAME_DUPLICATE')
      assert.equal(error.details.title, 'dup')
      assert.deepEqual(error.details.workspaceIds, ['w-dup1', 'w-dup2'])
      return true
    },
  )
  assert.throws(
    () => validateWorkspaceForRoaming(host.ctx, host.registry.get('w-reserved')),
    (error) => error.code === 'WORKSPACE_NAME_RESERVED',
  )
})

test('findWorkspaceCandidates matches exact titles, the default rule, and duplicates', async (t) => {
  const { host, paths } = await makeHost(t)

  const dsh = findWorkspaceCandidates(host.ctx, 'dsh', false)
  assert.deepEqual(dsh.map(item => item.workspaceId), ['w-dsh'])
  assert.equal(dsh[0].workspaceDirName, sm3Hex('dsh'))
  assert.equal(dsh[0].path, paths.dsh)

  // Case-sensitive exact comparison.
  assert.deepEqual(findWorkspaceCandidates(host.ctx, 'DSH', false).map(item => item.workspaceId), [])
  // Duplicate local titles are returned as multiple candidates.
  assert.deepEqual(
    findWorkspaceCandidates(host.ctx, 'dup', false).map(item => item.workspaceId),
    ['w-dup1', 'w-dup2'],
  )
  // A default remote workspace matches only local `default-workspace` titles,
  // regardless of the remote display name.
  assert.deepEqual(
    findWorkspaceCandidates(host.ctx, 'whatever-name', true).map(item => item.workspaceId),
    ['w-default'],
  )
  assert.deepEqual(findWorkspaceCandidates(host.ctx, 'missing', false), [])
  assert.throws(
    () => findWorkspaceCandidates(host.ctx, 'dsh-default-workspace', false),
    (error) => error.code === 'WORKSPACE_NAME_RESERVED',
  )
  assert.throws(
    () => findWorkspaceCandidates(host.ctx, 'DSH-DEFAULT-WORKSPACE', false),
    (error) => error.code === 'WORKSPACE_NAME_RESERVED',
  )
})

test('createWorkspaceForLoad validates the path and creates a new workspace with the desired title', async (t) => {
  const { host, calls } = await makeHost(t)
  const root = await tempDir(t)
  const freshPath = join(root, 'new-project')
  await mkdir(freshPath)
  const freshNested = join(root, 'nested', 'fresh')
  // `nested/fresh` does not exist yet: the planner never creates paths.
  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: freshNested, desiredTitle: 'fresh' }),
    (error) => error.code === 'WORKSPACE_PATH_INVALID' && error.details.reason === 'missing',
  )

  const created = await createWorkspaceForLoad(host.ctx, { path: freshPath, desiredTitle: '新项目' })
  assert.equal(created.title, '新项目')
  assert.equal(created.isDefaultWorkspace, false)
  assert.equal(created.workspaceDirName, sm3Hex('新项目'))
  assert.equal(created.path, freshPath)
  assert.deepEqual(
    calls.filter(call => call.type === 'workspace.create'),
    [{ type: 'workspace.create', path: freshPath, title: '新项目' }],
  )

  // A default remote workspace creates the local default workspace title.
  const defaultPath = join(root, 'default-new')
  await mkdir(defaultPath)
  const defaultCreated = await createWorkspaceForLoad(host.ctx, {
    path: defaultPath,
    desiredTitle: 'default-workspace',
  })
  assert.equal(defaultCreated.isDefaultWorkspace, true)
  assert.equal(defaultCreated.workspaceDirName, 'dsh-default-workspace')

  // Non-string/empty desired titles are caller errors.
  await assert.rejects(() => createWorkspaceForLoad(host.ctx, { path: freshPath, desiredTitle: '' }), TypeError)
})

test('createWorkspaceForLoad rejects relative paths, missing paths and files', async (t) => {
  const { host } = await makeHost(t)
  const root = await tempDir(t)
  const filePath = join(root, 'not-a-dir.txt')
  await writeFile(filePath, 'x', 'utf8')

  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: 'relative/dir', desiredTitle: 'x' }),
    (error) => error.code === 'WORKSPACE_PATH_INVALID' && error.details.reason === 'not-absolute',
  )
  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: join(root, 'does-not-exist'), desiredTitle: 'x' }),
    (error) => error.code === 'WORKSPACE_PATH_INVALID' && error.details.reason === 'missing',
  )
  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: filePath, desiredTitle: 'x' }),
    (error) => error.code === 'WORKSPACE_PATH_INVALID' && error.details.reason === 'not-a-directory',
  )
  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: '', desiredTitle: 'x' }),
    (error) => error.code === 'WORKSPACE_PATH_INVALID',
  )
  // A reserved non-default title is refused before any workspace is created.
  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: root, desiredTitle: 'dsh-default-workspace' }),
    (error) => error.code === 'WORKSPACE_NAME_RESERVED',
  )
})

test('createWorkspaceForLoad reuses a matching path workspace and rejects a different title', async (t) => {
  const { host, paths, calls } = await makeHost(t)

  // Matching title: reuse without calling create.
  const reused = await createWorkspaceForLoad(host.ctx, { path: paths.dsh, desiredTitle: 'dsh' })
  assert.equal(reused.workspaceId, 'w-dsh')
  assert.equal(reused.path, paths.dsh)
  assert.equal(calls.filter(call => call.type === 'workspace.create').length, 0)

  // Different existing title: PATH_IN_USE with details.
  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: paths.dsh, desiredTitle: 'other' }),
    (error) => {
      assert.equal(error.code, 'PATH_IN_USE')
      assert.equal(error.details.path, paths.dsh)
      assert.equal(error.details.desiredTitle, 'other')
      assert.equal(error.details.workspaceId, 'w-dsh')
      assert.equal(error.details.existingTitle, 'dsh')
      assert.deepEqual(error.details.existing, [{ workspaceId: 'w-dsh', title: 'dsh' }])
      return true
    },
  )

  // A second workspace at the same directory with a different title is also a
  // conflicting existing path-workspace.
  host.addWorkspace({ id: 'w-other', title: 'other', path: paths.dsh })
  await assert.rejects(
    () => createWorkspaceForLoad(host.ctx, { path: paths.dsh, desiredTitle: 'dsh' }),
    (error) => error.code === 'PATH_IN_USE'
      && error.details.existing.length === 2
      && error.details.existing.some(item => item.workspaceId === 'w-other'),
  )
})
