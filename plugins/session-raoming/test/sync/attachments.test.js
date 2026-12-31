import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RoamingError } from '../../host/core/errors.js';
import { syncAttachmentStore } from '../../host/sync/attachments.js';

const TEMP_PREFIX = '.dsh-roaming.tmp-';

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-roaming-attach-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

async function writeTree(root, files) {
  for (const [relative, data] of Object.entries(files)) {
    const file = path.join(root, ...relative.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  }
}

async function readTarget(root, relative) {
  return fs.readFile(path.join(root, ...relative.split('/')), 'utf8');
}

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}

async function collectTemps(root) {
  const found = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.name.startsWith(TEMP_PREFIX)) {
        found.push(absolute);
      }
      if (entry.isDirectory()) {
        await walk(absolute);
      }
    }
  }
  await walk(root);
  return found;
}

async function makeDirLink(target, linkPath) {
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
      // The temp directory teardown removes everything inside the temp tree.
    }
  }
  return false;
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

test('push copies objects/files/file-objects recursively and skips tmp, unknown areas and links', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  const outside = path.join(base, 'outside');
  await writeTree(source, {
    'objects/aa/obj1': 'object-one',
    'objects/aa/obj2': 'object-two',
    'files/f1': 'file-one',
    'files/dir/f2': 'file-two',
    'file-objects/fo1': 'file-object-one',
    'tmp/t': 'tmp-root',
    'objects/tmp/t': 'tmp-in-objects',
    'files/aa/tmp/t': 'tmp-nested',
    'README.md': 'not in an attachment area',
    'other/x': 'unknown area',
    '.dsh-roaming.tmp-abc': 'own temp',
    'objects/aa/.dsh-roaming.tmp-xyz': 'own temp',
  });
  await writeTree(outside, { 'secret.txt': 'outside' });
  const linkCreated = await makeDirLink(outside, path.join(source, 'files', 'linkdir'));

  const result = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  const expected = [
    'file-objects/fo1',
    'files/dir/f2',
    'files/f1',
    'objects/aa/obj1',
    'objects/aa/obj2',
  ];
  assert.deepEqual(result, { status: 'ok', copied: 5, skipped: 0, failed: 0, bytes: 51, errors: [] });
  for (const relative of expected) {
    assert.equal(await readTarget(target, relative), await fs.readFile(path.join(source, ...relative.split('/')), 'utf8'));
  }
  for (const ignored of [
    'tmp',
    'objects/tmp',
    'files/aa/tmp',
    'README.md',
    'other',
    '.dsh-roaming.tmp-abc',
    'objects/aa/.dsh-roaming.tmp-xyz',
  ]) {
    assert.equal(await exists(path.join(target, ...ignored.split('/'))), false, ignored);
  }
  if (linkCreated) {
    assert.equal(await exists(path.join(target, 'files', 'linkdir')), false);
    assert.equal(await exists(path.join(target, 'files', 'linkdir', 'secret.txt')), false);
  }
  assert.deepEqual(await collectTemps(target), []);
});

test('a repeat push skips every existing target without rewriting it', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  await writeTree(source, {
    'objects/aa/obj1': 'object-one',
    'files/f1': 'file-one',
    'file-objects/fo1': 'file-object-one',
  });
  const first = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  assert.equal(first.copied, 3);

  const targetFile = path.join(target, 'files', 'f1');
  const targetMtime = (await fs.stat(targetFile)).mtimeMs;
  const second = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  assert.deepEqual(second, { status: 'ok', copied: 0, skipped: 3, failed: 0, bytes: 0, errors: [] });
  assert.equal((await fs.stat(targetFile)).mtimeMs, targetMtime);
  assert.equal(await readTarget(target, 'files/f1'), 'file-one');
  assert.deepEqual(await collectTemps(target), []);
});

test('existing targets are never overwritten: same size is skipped, different size is reported', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  await writeTree(source, {
    'objects/aa/x': 'source-data',
    'objects/aa/y': 'AAAA',
  });
  await writeTree(target, {
    'objects/aa/x': 'old',
    'objects/aa/y': 'BBBB',
  });

  const result = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  assert.equal(result.status, 'partial');
  assert.equal(result.copied, 0);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.bytes, 0);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(Object.keys(result.errors[0]).sort(), ['code', 'file', 'message']);
  assert.equal(result.errors[0].file, 'objects/aa/x');
  assert.equal(result.errors[0].code, 'ATTACHMENT_TARGET_DIFFERS');
  assert.match(result.errors[0].message, /different size/);

  assert.equal(await readTarget(target, 'objects/aa/x'), 'old');
  assert.equal(await readTarget(target, 'objects/aa/y'), 'BBBB');
  assert.deepEqual(await collectTemps(target), []);
});

test('merge is additive: target-only files survive and source removals do not delete targets', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  await writeTree(source, {
    'objects/aa/a': 'a-data',
    'files/f': 'f-data',
  });
  const first = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  assert.equal(first.copied, 2);

  await writeTree(target, { 'objects/extra': 'extra', 'files/zzz': 'zzz-data' });
  await fs.rm(path.join(source, 'files', 'f'));
  await writeTree(source, { 'objects/bb/c': 'c-data' });

  const second = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  assert.equal(second.status, 'ok');
  assert.equal(second.copied, 1);
  assert.equal(second.skipped, 1);
  assert.equal(second.failed, 0);
  assert.equal(second.bytes, 6);
  assert.deepEqual(second.errors, []);

  assert.equal(await readTarget(target, 'objects/aa/a'), 'a-data');
  assert.equal(await readTarget(target, 'objects/bb/c'), 'c-data');
  assert.equal(await readTarget(target, 'files/f'), 'f-data');
  assert.equal(await readTarget(target, 'objects/extra'), 'extra');
  assert.equal(await readTarget(target, 'files/zzz'), 'zzz-data');
  assert.deepEqual(await collectTemps(target), []);
});

test('missing roots are an empty success; a missing target is created when there is data to merge', async (t) => {
  const base = await makeTempDir(t);
  const missingSource = path.join(base, 'no-source');
  const missingTarget = path.join(base, 'no-target');

  const bothMissing = await syncAttachmentStore({
    sourceRoot: missingSource,
    targetRoot: missingTarget,
    direction: 'push',
  });
  assert.deepEqual(bothMissing, { status: 'ok', copied: 0, skipped: 0, failed: 0, bytes: 0, errors: [] });
  assert.equal(await exists(missingTarget), false);

  const existingTarget = path.join(base, 'existing-target');
  await writeTree(existingTarget, { 'objects/keep': 'keep' });
  const noSource = await syncAttachmentStore({
    sourceRoot: missingSource,
    targetRoot: existingTarget,
    direction: 'push',
  });
  assert.deepEqual(noSource, { status: 'ok', copied: 0, skipped: 0, failed: 0, bytes: 0, errors: [] });
  assert.equal(await readTarget(existingTarget, 'objects/keep'), 'keep');

  const source = path.join(base, 'fresh-source');
  await writeTree(source, { 'objects/aa/a': 'data' });
  const freshTarget = path.join(base, 'fresh-target');
  const fresh = await syncAttachmentStore({ sourceRoot: source, targetRoot: freshTarget, direction: 'push' });
  assert.equal(fresh.status, 'ok');
  assert.equal(fresh.copied, 1);
  assert.equal(fresh.bytes, 4);
  assert.equal(await readTarget(freshTarget, 'objects/aa/a'), 'data');
});

test('invalid source or target roots are reported without throwing', async (t) => {
  const base = await makeTempDir(t);
  const sourceAsFile = path.join(base, 'source-file');
  await fs.writeFile(sourceAsFile, 'not a directory');
  const target = path.join(base, 'target');
  const sourceInvalid = await syncAttachmentStore({ sourceRoot: sourceAsFile, targetRoot: target, direction: 'push' });
  assert.equal(sourceInvalid.status, 'error');
  assert.equal(sourceInvalid.copied, 0);
  assert.equal(sourceInvalid.failed, 1);
  assert.equal(sourceInvalid.errors[0].code, 'ATTACHMENT_SOURCE_ROOT_INVALID');
  assert.equal(await exists(target), false);

  const source = path.join(base, 'source');
  await writeTree(source, { 'objects/aa/a': 'data' });
  const targetAsFile = path.join(base, 'target-file');
  await fs.writeFile(targetAsFile, 'target file');
  const targetInvalid = await syncAttachmentStore({ sourceRoot: source, targetRoot: targetAsFile, direction: 'push' });
  assert.equal(targetInvalid.status, 'error');
  assert.equal(targetInvalid.copied, 0);
  assert.equal(targetInvalid.failed, 1);
  assert.equal(targetInvalid.errors[0].code, 'ATTACHMENT_TARGET_ROOT_INVALID');
  assert.equal(await fs.readFile(targetAsFile, 'utf8'), 'target file');
});

test('one failed object is collected while other objects still copy', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  await writeTree(source, {
    'objects/aa/blocked': 'blocked-data',
    'files/bb/ok': 'ok-data',
  });
  await writeTree(target, { 'objects/aa': 'i am a blocker file' });

  const result = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  assert.equal(result.status, 'partial');
  assert.equal(result.copied, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.bytes, 7);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].file, 'objects/aa/blocked');
  assert.equal(result.errors[0].code, 'ATTACHMENT_TARGET_DIR_INVALID');
  assert.equal(await readTarget(target, 'files/bb/ok'), 'ok-data');
  assert.equal(await readTarget(target, 'objects/aa'), 'i am a blocker file');
  assert.equal(await exists(path.join(target, 'objects', 'aa', 'blocked')), false);
  assert.deepEqual(await collectTemps(target), []);
});

test('pull never replaces a local file with different content and keeps local extras', async (t) => {
  const base = await makeTempDir(t);
  const remote = path.join(base, 'remote-v1');
  const local = path.join(base, 'local-v1');
  await writeTree(remote, {
    'objects/aa/new': 'remote-new',
    'objects/aa/same': 'remote-same',
  });
  await writeTree(local, {
    'objects/aa/local-extra': 'local',
    'objects/aa/same': 'local-same',
    'files/local': 'local-file',
  });

  const result = await syncAttachmentStore({ sourceRoot: remote, targetRoot: local, direction: 'pull' });
  assert.equal(result.status, 'partial');
  assert.equal(result.copied, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.bytes, 10);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].file, 'objects/aa/same');
  assert.equal(result.errors[0].code, 'ATTACHMENT_TARGET_DIFFERS');

  assert.equal(await readTarget(local, 'objects/aa/new'), 'remote-new');
  assert.equal(await readTarget(local, 'objects/aa/same'), 'local-same');
  assert.equal(await readTarget(local, 'objects/aa/local-extra'), 'local');
  assert.equal(await readTarget(local, 'files/local'), 'local-file');
  assert.deepEqual(await collectTemps(local), []);
});

test('linked source entries and linked target directories are skipped or rejected', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  const outside = path.join(base, 'outside');
  await writeTree(source, { 'objects/aa/real': 'real-data' });
  await writeTree(outside, { 'objects/aa/secret': 'outside-secret' });

  const sourceLink = path.join(source, 'files');
  const sourceLinkCreated = await makeDirLink(outside, sourceLink);
  if (!sourceLinkCreated) {
    t.diagnostic('source link case skipped: links are not observable in this environment');
  }
  await writeTree(source, { 'objects/aa/real': 'real-data' });

  const result = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  if (sourceLinkCreated) {
    assert.equal(result.copied, 1);
    assert.equal(result.errors.some((entry) => entry.file.includes('secret')), false);
    assert.equal(await exists(path.join(target, 'files', 'objects', 'aa', 'secret')), false);
  } else {
    assert.equal(result.copied, 1);
  }

  // Now make the target's objects directory a link to outside.
  const target2 = path.join(base, 'roaming-v1-linked');
  await fs.mkdir(target2);
  const outside2 = path.join(base, 'outside2');
  await fs.mkdir(outside2);
  const targetLink = path.join(target2, 'objects');
  if (await makeDirLink(outside2, targetLink)) {
    const linkedResult = await syncAttachmentStore({
      sourceRoot: source,
      targetRoot: target2,
      direction: 'push',
    });
    assert.equal(linkedResult.status, 'error');
    assert.equal(linkedResult.copied, 0);
    assert.ok(linkedResult.failed >= 1);
    assert.ok(linkedResult.errors.some((entry) => entry.code === 'ATTACHMENT_TARGET_DIR_INVALID'));
    assert.equal(await exists(path.join(outside2, 'aa', 'real')), false);
  } else {
    t.diagnostic('target link case skipped: links are not observable in this environment');
  }
});

test('abort before start and abort during a copy clean up temp files and never publish the target', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  await writeTree(source, { 'objects/aa/big': Buffer.alloc(8 * 1024 * 1024, 0x64) });

  const preAborted = new AbortController();
  preAborted.abort();
  const before = await syncAttachmentStore({
    sourceRoot: source,
    targetRoot: target,
    direction: 'push',
    signal: preAborted.signal,
  });
  assert.equal(before.status, 'error');
  assert.equal(before.copied, 0);
  assert.equal(before.skipped, 0);
  assert.equal(before.failed, 1);
  assert.equal(before.errors[0].code, 'ATTACHMENT_ABORTED');
  assert.equal(await exists(target), false);

  const running = new AbortController();
  let finished = false;
  let aborted = false;
  const watcher = (async () => {
    while (!finished) {
      if ((await collectTemps(target)).length > 0) {
        running.abort();
        aborted = true;
        return;
      }
      await delay(1);
    }
  })();
  const result = await syncAttachmentStore({
    sourceRoot: source,
    targetRoot: target,
    direction: 'push',
    signal: running.signal,
  });
  finished = true;
  await watcher;

  assert.equal(aborted, true, 'the watcher should observe the temp copy');
  assert.equal(result.status, 'error');
  assert.equal(result.copied, 0);
  assert.ok(result.errors.some((entry) => entry.code === 'ATTACHMENT_ABORTED'));
  assert.equal(await exists(path.join(target, 'objects', 'aa', 'big')), false);
  assert.deepEqual(await collectTemps(target), []);
});

test('many files are copied under bounded concurrency', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'local-v1');
  const target = path.join(base, 'roaming-v1');
  const files = {};
  let expectedBytes = 0;
  for (let index = 0; index < 20; index += 1) {
    const content = `payload-${String(index).padStart(2, '0')}`;
    expectedBytes += content.length;
    files[`objects/${String(index % 4).padStart(2, '0')}/obj-${index}`] = content;
    files[`files/f-${index}`] = content;
    files[`file-objects/fo-${index}`] = content;
  }
  await writeTree(source, files);
  const result = await syncAttachmentStore({ sourceRoot: source, targetRoot: target, direction: 'push' });
  assert.equal(result.status, 'ok');
  assert.equal(result.copied, 60);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.bytes, expectedBytes * 3);
  assert.deepEqual(result.errors, []);
  assert.equal(await readTarget(target, 'objects/00/obj-0'), 'payload-00');
  assert.equal(await readTarget(target, 'files/f-19'), 'payload-19');
  assert.equal(await readTarget(target, 'file-objects/fo-7'), 'payload-07');
  assert.deepEqual(await collectTemps(target), []);
});

test('an invalid direction throws a RoamingError', async () => {
  await assert.rejects(
    syncAttachmentStore({ sourceRoot: 'ignored-source', targetRoot: 'ignored-target', direction: 'sideways' }),
    (error) => error instanceof RoamingError && error.code === 'ATTACHMENT_DIRECTION_INVALID',
  );
});
