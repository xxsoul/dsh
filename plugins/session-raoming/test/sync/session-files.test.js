import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncSessionFiles } from '../../host/sync/session-files.js';

const TEMP_PREFIX = '.dsh-roaming.tmp-';

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-roaming-sync-'));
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
  // Only accept a link that lstat/readlink can actually observe. Some Windows
  // sandboxes accept fs.symlink(..., 'junction') but expose a plain directory.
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

test('initial sync copies regular files, ignores plugin-owned/temp files and leaves target extras alone', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, {
    'session.v4.jsonl': 'line1\nline2\n',
    'empty.bin': Buffer.alloc(0),
    'nested/deep/file.txt': 'deep',
    '目录/文件.jsonl': 'unicode',
    '.dsh-roaming.json': '{"source":"must-not-be-copied"}',
    'workspace-paths.csv': 'machine,workspacePath\nSOURCE,C:\\source\n',
    'nested/.dsh-roaming.json': '{}',
    'nested/workspace-paths.csv': 'machine,workspacePath\n',
    '.dsh-roaming.tmp-abc': 'own-temp',
    'nested/.dsh-roaming.tmp-xyz': 'own-temp',
  });
  await fs.mkdir(target, { recursive: true });
  await writeTree(target, {
    '.dsh-roaming.json': '{"target":"keep"}',
    'workspace-paths.csv': 'target-csv',
    'unrelated-extra.txt': 'extra',
  });

  const result = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1000 });
  const expected = ['empty.bin', 'nested/deep/file.txt', 'session.v4.jsonl', '目录/文件.jsonl'];
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.copied, expected);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.unchanged, 0);
  assert.deepEqual(result.errors, []);
  assert.equal(Object.hasOwn(result, 'conflict'), false);
  assert.equal(Object.hasOwn(result, 'conflicts'), false);

  for (const relative of expected) {
    assert.equal(await readTarget(target, relative), await fs.readFile(path.join(source, ...relative.split('/')), 'utf8'));
  }
  // Never copy plugin-owned files or temp names; never touch target extras.
  assert.equal(await readTarget(target, '.dsh-roaming.json'), '{"target":"keep"}');
  assert.equal(await readTarget(target, 'workspace-paths.csv'), 'target-csv');
  assert.equal(await readTarget(target, 'unrelated-extra.txt'), 'extra');
  assert.equal(await exists(path.join(target, 'nested', '.dsh-roaming.json')), false);
  assert.equal(await exists(path.join(target, 'nested', 'workspace-paths.csv')), false);
  assert.equal(await exists(path.join(target, '.dsh-roaming.tmp-abc')), false);

  assert.deepEqual(Object.keys(result.baseline.files), expected);
  for (const relative of expected) {
    const entry = result.baseline.files[relative];
    assert.deepEqual(Object.keys(entry).sort(), ['source', 'target']);
    assert.deepEqual(Object.keys(entry.source).sort(), ['mtimeMs', 'size']);
    assert.deepEqual(Object.keys(entry.target).sort(), ['mtimeMs', 'size']);
    const sourceSize = (await fs.stat(path.join(source, ...relative.split('/')))).size;
    assert.equal(entry.source.size, sourceSize);
    assert.equal(entry.target.size, sourceSize);
    assert.ok(Number.isFinite(entry.source.mtimeMs));
    assert.ok(Number.isFinite(entry.target.mtimeMs));
  }
  assert.deepEqual(await collectTemps(target), []);
});

test('never deletes target extras and prunes baseline entries for removed source files', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.jsonl': 'A', 'b.jsonl': 'B' });
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.deepEqual(first.copied, ['a.jsonl', 'b.jsonl']);

  await writeTree(target, { 'extra.txt': 'extra', 'nested/extra2.txt': 'extra2' });
  await fs.rm(path.join(source, 'a.jsonl'));
  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.copied, []);
  assert.deepEqual(second.skipped, []);
  assert.equal(second.unchanged, 1);
  assert.deepEqual(second.errors, []);
  assert.deepEqual(Object.keys(second.baseline.files), ['b.jsonl']);

  // Target files are never deleted, including the source file we removed.
  assert.equal(await readTarget(target, 'a.jsonl'), 'A');
  assert.equal(await readTarget(target, 'b.jsonl'), 'B');
  assert.equal(await readTarget(target, 'extra.txt'), 'extra');
  assert.equal(await readTarget(target, 'nested/extra2.txt'), 'extra2');
});

test('unchanged content is not recopied and refreshed fingerprints update the baseline', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.jsonl': 'stable' });
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.deepEqual(first.copied, ['a.jsonl']);

  const sourceFile = path.join(source, 'a.jsonl');
  const targetFile = path.join(target, 'a.jsonl');
  const targetMtime = (await fs.stat(targetFile)).mtimeMs;

  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.copied, []);
  assert.deepEqual(second.skipped, []);
  assert.equal(second.unchanged, 1);
  assert.equal((await fs.stat(targetFile)).mtimeMs, targetMtime);
  assert.deepEqual(second.baseline, first.baseline);

  // Source mtime changes but bytes are identical: accepted without copying.
  const future = new Date(Date.now() + 5000);
  await fs.utimes(sourceFile, future, future);
  const third = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: second.baseline,
    now: 3,
  });
  assert.equal(third.status, 'ok');
  assert.deepEqual(third.copied, []);
  assert.equal(third.unchanged, 1);
  assert.equal((await fs.stat(targetFile)).mtimeMs, targetMtime);
  assert.equal(
    third.baseline.files['a.jsonl'].source.mtimeMs,
    (await fs.stat(sourceFile)).mtimeMs,
  );

  // Target mtime changes but bytes are identical: accepted without rewriting.
  const targetFuture = new Date(Date.now() + 9000);
  await fs.utimes(targetFile, targetFuture, targetFuture);
  const targetChangedMtime = (await fs.stat(targetFile)).mtimeMs;
  const fourth = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: third.baseline,
    now: 4,
  });
  assert.equal(fourth.status, 'ok');
  assert.deepEqual(fourth.copied, []);
  assert.equal(fourth.unchanged, 1);
  assert.equal((await fs.stat(targetFile)).mtimeMs, targetChangedMtime);
  assert.equal(
    fourth.baseline.files['a.jsonl'].target.mtimeMs,
    targetChangedMtime,
  );
  assert.equal(await readTarget(target, 'a.jsonl'), 'stable');
});

test('a target unchanged since baseline is overwritten when the source changes', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.jsonl': 'version-1' });
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.deepEqual(first.copied, ['a.jsonl']);

  // Same size, different bytes.
  await writeTree(source, { 'a.jsonl': 'version-2' });
  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.copied, ['a.jsonl']);
  assert.equal(await readTarget(target, 'a.jsonl'), 'version-2');

  // Different size.
  await writeTree(source, { 'a.jsonl': 'version-2-extended' });
  const third = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: second.baseline,
    now: 3,
  });
  assert.equal(third.status, 'ok');
  assert.deepEqual(third.copied, ['a.jsonl']);
  assert.equal(await readTarget(target, 'a.jsonl'), 'version-2-extended');
  assert.equal(third.baseline.files['a.jsonl'].source.size, 'version-2-extended'.length);
  assert.equal(third.baseline.files['a.jsonl'].target.size, 'version-2-extended'.length);
});

test('target changed while source did not yields REMOTE_CHANGED and other files still sync', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.jsonl': 'source-v1', 'new.txt': 'new-file' });
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.deepEqual(first.copied, ['a.jsonl', 'new.txt']);

  // Remote target gets an equal-size but different content; a fresh source
  // file appears in the same run.
  await fs.writeFile(path.join(target, 'a.jsonl'), 'remote-v1');
  await writeTree(source, { 'fresh.txt': 'fresh' });
  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  assert.equal(second.status, 'conflict');
  assert.deepEqual(Object.keys(second.conflict).sort(), ['code', 'file', 'message']);
  assert.equal(second.conflict.code, 'REMOTE_CHANGED');
  assert.equal(second.conflict.file, 'a.jsonl');
  assert.match(second.conflict.message, /a\.jsonl/);
  assert.equal(Object.hasOwn(second, 'conflicts'), false);
  assert.deepEqual(second.copied, ['fresh.txt']);
  assert.deepEqual(second.skipped, []);
  assert.equal(second.unchanged, 1);
  assert.deepEqual(second.errors, []);
  assert.equal(await readTarget(target, 'a.jsonl'), 'remote-v1');
  assert.equal(await readTarget(target, 'fresh.txt'), 'fresh');
  assert.deepEqual(
    second.baseline.files['a.jsonl'],
    first.baseline.files['a.jsonl'],
  );
  assert.ok(second.baseline.files['fresh.txt']);

  // The conflict persists on the next run until someone resolves it.
  const third = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: second.baseline,
    now: 3,
  });
  assert.equal(third.status, 'conflict');
  assert.equal(third.conflict.code, 'REMOTE_CHANGED');
  assert.equal(third.conflict.file, 'a.jsonl');
  assert.deepEqual(third.copied, []);
  assert.equal(third.unchanged, 2);
  assert.equal(await readTarget(target, 'a.jsonl'), 'remote-v1');
});

test('both target and source changed differently yields REMOTE_DIVERGED', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.jsonl': 'v1' });
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.deepEqual(first.copied, ['a.jsonl']);

  await fs.writeFile(path.join(source, 'a.jsonl'), 'source-changed');
  await fs.writeFile(path.join(target, 'a.jsonl'), 'target-changed');
  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  assert.equal(second.status, 'conflict');
  assert.equal(second.conflict.code, 'REMOTE_DIVERGED');
  assert.equal(second.conflict.file, 'a.jsonl');
  assert.match(second.conflict.message, /a\.jsonl/);
  assert.deepEqual(second.copied, []);
  assert.deepEqual(second.skipped, []);
  assert.equal(second.unchanged, 0);
  assert.deepEqual(second.errors, []);
  assert.equal(await readTarget(target, 'a.jsonl'), 'target-changed');
  assert.equal(await readTarget(source, 'a.jsonl'), 'source-changed');
  assert.deepEqual(second.baseline.files['a.jsonl'], first.baseline.files['a.jsonl']);
});

test('without a baseline, identical targets are accepted, appended logs copy and newer targets conflict', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, {
    'append.bin': 'abcdef',
    'log.bin': 'abcdef',
    'older.bin': 'abcdef',
    'same.bin': 'identical',
  });
  await writeTree(target, {
    'append.bin': 'abc',
    'log.bin': 'abcdefXX',
    'older.bin': 'ab',
    'same.bin': 'identical',
  });
  const result = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.equal(result.status, 'conflict');
  assert.equal(Object.hasOwn(result, 'conflicts'), false);
  assert.deepEqual(result.conflict, {
    code: 'REMOTE_NOT_OLDER',
    file: 'log.bin',
    message: result.conflict.message,
  });
  assert.equal(result.conflict.file, 'log.bin');
  assert.match(result.conflict.message, /log\.bin/);
  assert.deepEqual(result.copied, ['append.bin', 'older.bin']);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.unchanged, 1);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(Object.keys(result.baseline.files), ['append.bin', 'older.bin', 'same.bin']);

  assert.equal(await readTarget(target, 'append.bin'), 'abcdef');
  assert.equal(await readTarget(target, 'older.bin'), 'abcdef');
  assert.equal(await readTarget(target, 'log.bin'), 'abcdefXX');
  assert.equal(await readTarget(target, 'same.bin'), 'identical');
});

test('identical bytes are accepted even when both sides changed since baseline', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.jsonl': 'v1' });
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.deepEqual(first.copied, ['a.jsonl']);

  await fs.writeFile(path.join(source, 'a.jsonl'), 'shared-v2');
  await fs.writeFile(path.join(target, 'a.jsonl'), 'shared-v2');
  const targetMtime = (await fs.stat(path.join(target, 'a.jsonl'))).mtimeMs;
  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.copied, []);
  assert.deepEqual(second.skipped, []);
  assert.equal(second.unchanged, 1);
  assert.deepEqual(second.errors, []);
  assert.equal((await fs.stat(path.join(target, 'a.jsonl'))).mtimeMs, targetMtime);
  assert.equal(second.baseline.files['a.jsonl'].source.size, 'shared-v2'.length);
  assert.equal(second.baseline.files['a.jsonl'].target.size, 'shared-v2'.length);
  assert.equal(second.baseline.files['a.jsonl'].source.mtimeMs, (await fs.stat(path.join(source, 'a.jsonl'))).mtimeMs);
});

test('a missing target is restored even when a baseline exists', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.jsonl': 'v1' });
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  await fs.rm(path.join(target, 'a.jsonl'));

  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.copied, ['a.jsonl']);
  assert.equal(await readTarget(target, 'a.jsonl'), 'v1');
  assert.deepEqual(second.errors, []);
});

test('a file whose source changes while copying is skipped and keeps its old baseline', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  const sourceFile = path.join(source, 'big.bin');
  const targetFile = path.join(target, 'big.bin');
  const oldSize = 4 * 1024 * 1024;
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(sourceFile, Buffer.alloc(oldSize, 0x61));
  const first = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.deepEqual(first.copied, ['big.bin']);
  const oldTargetMtime = (await fs.stat(targetFile)).mtimeMs;

  // Overwrite the source with a larger different payload, then append to it
  // while the sync is copying the new payload.
  await fs.writeFile(sourceFile, Buffer.alloc(8 * 1024 * 1024, 0x62));
  let finished = false;
  let changed = false;
  const watcher = (async () => {
    while (!finished) {
      let names = [];
      try {
        names = await fs.readdir(target);
      } catch {
        names = [];
      }
      if (names.some((name) => name.startsWith(TEMP_PREFIX))) {
        await fs.appendFile(sourceFile, Buffer.from('appended-while-copying'));
        changed = true;
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
    }
  })();
  const second = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: first.baseline,
    now: 2,
  });
  finished = true;
  await watcher;

  assert.equal(changed, true, 'the watcher should observe the temp copy');
  assert.equal(second.status, 'ok');
  assert.deepEqual(second.copied, []);
  assert.deepEqual(second.skipped, ['big.bin']);
  assert.equal(second.unchanged, 0);
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.baseline, first.baseline);
  assert.equal((await fs.stat(targetFile)).size, oldSize);
  assert.equal((await fs.stat(targetFile)).mtimeMs, oldTargetMtime);
  assert.deepEqual(await collectTemps(target), []);
});

test('blocked target paths are reported as errors and never leave temp files', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'blocked.txt': 'data', 'sub/file.txt': 'nested' });
  await fs.mkdir(path.join(target, 'blocked.txt'), { recursive: true });
  await fs.writeFile(path.join(target, 'sub'), 'i am a file');

  const result = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.equal(result.status, 'error');
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.errors.map((entry) => entry.file).sort(), ['blocked.txt', 'sub/file.txt']);
  assert.deepEqual(
    result.errors.map((entry) => entry.code).sort(),
    ['TARGET_NOT_REGULAR', 'TARGET_PATH_BLOCKED'],
  );
  assert.equal((await fs.stat(path.join(target, 'blocked.txt'))).isDirectory(), true);
  assert.equal(await fs.readFile(path.join(target, 'sub'), 'utf8'), 'i am a file');
  assert.deepEqual(await collectTemps(target), []);
  assert.deepEqual(result.baseline, { files: {} });
});

test('abort before start and abort during a copy clean up and never commit the target', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'big.bin': Buffer.alloc(8 * 1024 * 1024, 0x63) });

  const controller = new AbortController();
  controller.abort();
  const preAborted = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    signal: controller.signal,
    now: 1,
  });
  assert.equal(preAborted.status, 'error');
  assert.equal(preAborted.errors[0].code, 'ABORTED');
  assert.deepEqual(preAborted.copied, []);
  assert.equal(await exists(target), false);

  const running = new AbortController();
  let finished = false;
  let aborted = false;
  const watcher = (async () => {
    while (!finished) {
      let names = [];
      try {
        names = await fs.readdir(target);
      } catch {
        names = [];
      }
      if (names.some((name) => name.startsWith(TEMP_PREFIX))) {
        running.abort();
        aborted = true;
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
    }
  })();
  const result = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    signal: running.signal,
    now: 2,
  });
  finished = true;
  await watcher;

  assert.equal(aborted, true, 'the watcher should observe the temp copy');
  assert.equal(result.status, 'error');
  assert.deepEqual(result.copied, []);
  assert.ok(result.errors.some((entry) => entry.code === 'ABORTED'));
  assert.equal(await exists(path.join(target, 'big.bin')), false);
  assert.deepEqual(await collectTemps(target), []);
});

test('missing or invalid source directories return an error and preserve the previous baseline', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  const previousBaseline = {
    files: {
      'a.jsonl': {
        source: { size: 1, mtimeMs: 10 },
        target: { size: 1, mtimeMs: 20 },
      },
    },
  };
  const missing = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline,
    now: 1,
  });
  assert.equal(missing.status, 'error');
  assert.equal(missing.errors[0].code, 'SOURCE_DIR_MISSING');
  assert.deepEqual(missing.baseline, previousBaseline);
  assert.equal(await exists(target), false);

  const missingNoBaseline = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.equal(missingNoBaseline.status, 'error');
  assert.equal(missingNoBaseline.baseline, null);

  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, 'not a directory');
  const invalid = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.equal(invalid.status, 'error');
  assert.equal(invalid.errors[0].code, 'SOURCE_DIR_INVALID');
  assert.equal(await exists(target), false);
});

test('multiple conflicts expose conflict plus the extra conflicts array, sorted by file', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.txt': 'abcd', 'b.txt': 'abcd' });
  await writeTree(target, { 'a.txt': 'wxyz', 'b.txt': 'abcdefgh' });

  const result = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.equal(result.status, 'conflict');
  assert.equal(result.conflict.code, 'REMOTE_NOT_OLDER');
  assert.equal(result.conflict.file, 'a.txt');
  assert.equal(Array.isArray(result.conflicts), true);
  assert.deepEqual(result.conflicts.map((entry) => entry.file), ['a.txt', 'b.txt']);
  assert.deepEqual(result.conflicts.map((entry) => entry.code), ['REMOTE_NOT_OLDER', 'REMOTE_NOT_OLDER']);
  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.baseline, { files: {} });
  assert.equal(await readTarget(target, 'a.txt'), 'wxyz');
  assert.equal(await readTarget(target, 'b.txt'), 'abcdefgh');
});

test('a malformed previous baseline is treated as no baseline', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  await writeTree(source, { 'a.txt': 'abcdef' });
  await writeTree(target, { 'a.txt': 'ab' });
  const result = await syncSessionFiles({
    sourceDir: source,
    targetDir: target,
    previousBaseline: { files: { 'a.txt': { source: 'bad', target: 'bad' } } },
    now: 1,
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.copied, ['a.txt']);
  assert.equal(await readTarget(target, 'a.txt'), 'abcdef');
  assert.ok(result.baseline.files['a.txt']);
});

test('source symbolic directory links are skipped instead of followed', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  const target = path.join(base, 'target');
  const outside = path.join(base, 'outside');
  await writeTree(source, { 'real.jsonl': 'real' });
  await writeTree(outside, { 'secret.jsonl': 'secret' });
  const link = path.join(source, 'linkdir');
  if (!(await makeDirLink(outside, link))) {
    t.skip('symbolic directory links are not observable in this environment');
    return;
  }
  const result = await syncSessionFiles({ sourceDir: source, targetDir: target, now: 1 });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.copied, ['real.jsonl']);
  assert.deepEqual(Object.keys(result.baseline.files), ['real.jsonl']);
  assert.equal(await exists(path.join(target, 'linkdir')), false);
  assert.equal(await exists(path.join(target, 'linkdir', 'secret.jsonl')), false);
});

test('a linked target root or linked target directory is rejected without writing outside', async (t) => {
  const base = await makeTempDir(t);
  const source = path.join(base, 'source');
  await writeTree(source, { 'sub/file.txt': 'data' });
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);

  // Case 1: the target session directory itself is a link.
  const linkedRoot = path.join(base, 'target-link');
  if (await makeDirLink(outside, linkedRoot)) {
    const result = await syncSessionFiles({ sourceDir: source, targetDir: linkedRoot, now: 1 });
    assert.equal(result.status, 'error');
    assert.equal(result.errors[0].code, 'TARGET_DIR_INVALID');
    assert.equal(await exists(path.join(outside, 'sub', 'file.txt')), false);
  } else {
    t.diagnostic('target-root link case skipped: links are not observable in this environment');
  }

  // Case 2: a nested target directory is a link.
  const linkedParent = path.join(base, 'target-nested');
  await fs.mkdir(linkedParent);
  if (await makeDirLink(outside, path.join(linkedParent, 'sub'))) {
    const result = await syncSessionFiles({ sourceDir: source, targetDir: linkedParent, now: 2 });
    assert.equal(result.status, 'error');
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].file, 'sub/file.txt');
    assert.equal(result.errors[0].code, 'TARGET_PATH_BLOCKED');
    assert.equal(await exists(path.join(outside, 'file.txt')), false);
  } else {
    t.diagnostic('target-parent link case skipped: links are not observable in this environment');
  }
});
