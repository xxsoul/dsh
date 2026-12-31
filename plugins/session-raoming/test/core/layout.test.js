import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sm3Hex } from '../../host/core/sm3.js';
import {
  ATTACHMENTS_DIR,
  ATTACHMENTS_VERSION_DIR,
  ATTACHMENT_AREAS,
  DEFAULT_WORKSPACE_DIR,
  DEFAULT_WORKSPACE_TITLE,
  ROAMING_TEMP_PREFIX,
  SESSION_META_FILE,
  WORKSPACE_PATHS_FILE,
  attachmentDataDir,
  isDefaultWorkspaceTitle,
  isPathInside,
  isReservedWorkspaceName,
  isValidSessionDirName,
  isWorkspaceDirName,
  sessionDataDir,
  workspaceDataDir,
  workspaceDirName,
} from '../../host/core/layout.js';

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-roaming-layout-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

async function makeDirLink(target, linkPath) {
  // Only treat the entry as a link when lstat/readlink can observe it. Some
  // Windows sandboxes turn fs.symlink(..., 'junction') into a plain directory.
  const types = process.platform === 'win32' ? ['dir', 'junction'] : ['dir'];
  for (const type of types) {
    try {
      await fs.symlink(target, linkPath, type);
    } catch {
      continue;
    }
    let verified = false;
    try {
      const linkStats = await fs.lstat(linkPath);
      const linkTarget = await fs.readlink(linkPath);
      verified = linkStats.isSymbolicLink() && typeof linkTarget === 'string' && linkTarget.length > 0;
    } catch {
      verified = false;
    }
    if (verified) {
      return true;
    }
    try {
      await fs.rmdir(linkPath);
    } catch {
      // The temporary directory teardown will clean up inside the temp tree.
    }
  }
  return false;
}

test('layout constants match the frozen contract', () => {
  assert.equal(DEFAULT_WORKSPACE_TITLE, 'default-workspace');
  assert.equal(DEFAULT_WORKSPACE_DIR, 'dsh-default-workspace');
  assert.equal(SESSION_META_FILE, '.dsh-roaming.json');
  assert.equal(WORKSPACE_PATHS_FILE, 'workspace-paths.csv');
  assert.equal(ATTACHMENTS_DIR, 'attachments');
  assert.equal(ATTACHMENTS_VERSION_DIR, 'v1');
  assert.deepEqual([...ATTACHMENT_AREAS], ['objects', 'files', 'file-objects']);
  assert.equal(ROAMING_TEMP_PREFIX, '.dsh-roaming.tmp-');
});

test('workspace title predicates are exact and case rules are applied', () => {
  assert.equal(isDefaultWorkspaceTitle('default-workspace'), true);
  assert.equal(isDefaultWorkspaceTitle('Default-Workspace'), false);
  assert.equal(isDefaultWorkspaceTitle('default-workspace '), false);
  assert.equal(isDefaultWorkspaceTitle(undefined), false);

  assert.equal(isReservedWorkspaceName('dsh-default-workspace'), true);
  assert.equal(isReservedWorkspaceName('DSH-DEFAULT-WORKSPACE'), true);
  assert.equal(isReservedWorkspaceName('Dsh-Default-Workspace'), true);
  assert.equal(isReservedWorkspaceName('default-workspace'), false);
  assert.equal(isReservedWorkspaceName('dsh-default-workspace-2'), false);
  assert.equal(isReservedWorkspaceName(undefined), false);
});

test('workspaceDirName uses the fixed default dir or sm3(title)', () => {
  assert.equal(workspaceDirName('default-workspace', true), 'dsh-default-workspace');
  assert.equal(workspaceDirName('anything', true), 'dsh-default-workspace');
  assert.equal(workspaceDirName('dsh', false), sm3Hex('dsh'));
  assert.equal(workspaceDirName('会话工作区', false), sm3Hex('会话工作区'));
  assert.match(workspaceDirName('dsh', false), /^[0-9a-f]{64}$/);

  for (const reserved of ['dsh-default-workspace', 'DSH-DEFAULT-WORKSPACE', 'Dsh-Default-Workspace']) {
    assert.throws(
      () => workspaceDirName(reserved, false),
      (error) => error.name === 'RoamingError' && error.code === 'WORKSPACE_NAME_RESERVED',
    );
  }
  assert.throws(() => workspaceDirName('', false), TypeError);
  assert.throws(() => workspaceDirName(undefined, false), TypeError);
});

test('isWorkspaceDirName accepts the reserved dir or 64 lowercase hex only', () => {
  assert.equal(isWorkspaceDirName('dsh-default-workspace'), true);
  assert.equal(isWorkspaceDirName(sm3Hex('dsh')), true);
  assert.equal(isWorkspaceDirName(sm3Hex('dsh').toUpperCase()), false);
  assert.equal(isWorkspaceDirName('a'.repeat(63)), false);
  assert.equal(isWorkspaceDirName('g'.repeat(64)), false);
  assert.equal(isWorkspaceDirName('../dsh'), false);
  assert.equal(isWorkspaceDirName('DSH-DEFAULT-WORKSPACE'), false);
  assert.equal(isWorkspaceDirName(undefined), false);
});

test('isValidSessionDirName accepts one safe path segment and rejects unsafe names', () => {
  for (const valid of ['session-abc', 'session-123e4567', 'session.v1', '会话-1', 'a_b-c', 'COM0', 'COM10', 'a'.repeat(255)]) {
    assert.equal(isValidSessionDirName(valid), true, valid);
  }
  const invalid = [
    '',
    '.',
    '..',
    ' a',
    'a ',
    'a.',
    '...',
    'a/b',
    'a\\b',
    'a:b',
    'a*b',
    'a?b',
    'a"b',
    'a<b',
    'a>b',
    'a|b',
    'a\u0000b',
    'a\nb',
    'a\tb',
    'CON',
    'con',
    'Con.txt',
    'PRN',
    'AUX',
    'NUL',
    'COM1',
    'COM9',
    'LPT1',
    'lpt9.log',
    'a'.repeat(256),
  ];
  for (const value of invalid) {
    assert.equal(isValidSessionDirName(value), false, JSON.stringify(value));
  }
  assert.equal(isValidSessionDirName(undefined), false);
  assert.equal(isValidSessionDirName(123), false);
});

test('data directory helpers use validated segments', () => {
  const methodRoot = path.join(os.tmpdir(), 'roam-method');
  const workspaceDir = sm3Hex('dsh');
  assert.equal(workspaceDataDir(methodRoot, workspaceDir), path.join(methodRoot, workspaceDir));
  assert.equal(
    sessionDataDir(methodRoot, workspaceDir, 'session-1'),
    path.join(methodRoot, workspaceDir, 'session-1'),
  );
  assert.equal(sessionDataDir(methodRoot, 'dsh-default-workspace', 'session-1'), path.join(methodRoot, 'dsh-default-workspace', 'session-1'));
  assert.equal(attachmentDataDir(methodRoot), path.join(methodRoot, 'attachments', 'v1'));

  assert.throws(
    () => workspaceDataDir(methodRoot, '../escape'),
    (error) => error.name === 'RoamingError' && error.code === 'WORKSPACE_DIR_INVALID',
  );
  assert.throws(
    () => sessionDataDir(methodRoot, workspaceDir, '../escape'),
    (error) => error.name === 'RoamingError' && error.code === 'SESSION_ID_INVALID',
  );
  assert.throws(
    () => sessionDataDir(methodRoot, 'not-a-workspace-dir', 'session-1'),
    (error) => error.name === 'RoamingError' && error.code === 'WORKSPACE_DIR_INVALID',
  );
});

test('isPathInside uses path.relative, not a string prefix', () => {
  const parent = path.join(os.tmpdir(), 'roam-parent');
  assert.equal(isPathInside(parent, parent), false);
  assert.equal(isPathInside(parent, path.join(parent, 'child')), true);
  assert.equal(isPathInside(parent, path.join(parent, 'a', 'b', 'c')), true);
  assert.equal(isPathInside(parent, `${parent}2`), false);
  assert.equal(isPathInside(parent, path.join(parent, '..', 'sibling')), false);
  assert.equal(isPathInside(parent, path.dirname(parent)), false);
  assert.equal(isPathInside(parent, '..'), false);
  assert.equal(isPathInside('', parent), false);
  assert.equal(isPathInside(parent, ''), false);
  assert.equal(isPathInside(parent, 42), false);
});

test('isPathInside rejects a symbolic link that points outside the parent', async (t) => {
  const base = await makeTempDir(t);
  const parent = path.join(base, 'parent');
  const outside = path.join(base, 'outside');
  await fs.mkdir(parent);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'outside');
  const link = path.join(parent, 'link');
  const created = await makeDirLink(outside, link);
  if (!created) {
    t.skip('symbolic directory links are not observable in this environment');
    return;
  }
  assert.equal(isPathInside(parent, link), false);
  assert.equal(isPathInside(parent, path.join(link, 'secret.txt')), false);
  assert.equal(isPathInside(outside, path.join(link, 'secret.txt')), true);
  // A real nested directory is still inside.
  const realChild = path.join(parent, 'real');
  await fs.mkdir(realChild);
  assert.equal(isPathInside(parent, realChild), true);
});
