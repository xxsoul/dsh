import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  localAttachmentRoot,
  localStateDir,
  localStatePath,
  resolveDshHome,
} from '../../host/core/env.js';

test('resolveDshHome falls back to ~/.dsh', () => {
  const expected = path.resolve(os.homedir(), '.dsh');
  assert.equal(resolveDshHome({}), expected);
  assert.equal(resolveDshHome({ DSH_HOME: '' }), expected);
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), expected);
  assert.equal(resolveDshHome({ DSH_HOME: undefined }), expected);
  assert.ok(path.isAbsolute(resolveDshHome({})));
});

test('resolveDshHome uses DSH_HOME and returns an absolute path', () => {
  assert.equal(resolveDshHome({ DSH_HOME: path.join(os.tmpdir(), 'custom-dsh') }), path.resolve(os.tmpdir(), 'custom-dsh'));
  assert.equal(resolveDshHome({ DSH_HOME: '  relative-home  ' }), path.resolve('relative-home'));
  assert.ok(path.isAbsolute(resolveDshHome({ DSH_HOME: 'relative-home' })));
});

test('local paths are derived from the DSH home', () => {
  const home = path.join(os.tmpdir(), 'dsh-home-example');
  assert.equal(localStateDir(home), path.join(home, 'session-roaming'));
  assert.equal(localStatePath(home), path.join(home, 'session-roaming', 'state.json'));
  assert.equal(localAttachmentRoot(home), path.join(home, 'attachments', 'v1'));
});
