import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  atomicWriteFile,
  ensureDir,
  pathExists,
  readJsonIfExists,
  readTextIfExists,
  removeTree,
  sha256File,
  statSafe,
} from '../../host/core/files.js';

const TEMP_PREFIX = '.dsh-roaming.tmp-';

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-roaming-files-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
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
  // A link only counts when lstat/readlink can actually observe it. Some
  // Windows sandboxes accept fs.symlink(..., 'junction') but expose a plain
  // directory afterwards; the tests that need a link must skip there.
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
    // Roll back only the directory entry; rmdir does not follow a junction.
    try {
      await fs.rmdir(linkPath);
    } catch {
      // The temporary directory teardown will clean up inside the temp tree.
    }
  }
  return false;
}

test('ensureDir creates nested directories and is idempotent', async (t) => {
  const dir = await makeTempDir(t);
  const nested = path.join(dir, 'a', 'b', 'c');
  assert.equal(await ensureDir(nested), nested);
  assert.equal((await fs.stat(nested)).isDirectory(), true);
  await ensureDir(nested);
  assert.equal((await fs.stat(nested)).isDirectory(), true);
});

test('atomicWriteFile writes, overwrites and leaves no temp file', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'state.json');
  await atomicWriteFile(file, 'first');
  assert.equal(await fs.readFile(file, 'utf8'), 'first');
  assert.deepEqual(await collectTemps(dir), []);

  await atomicWriteFile(file, 'second-content');
  assert.equal(await fs.readFile(file, 'utf8'), 'second-content');
  assert.deepEqual(await collectTemps(dir), []);
  assert.deepEqual(await fs.readdir(dir), ['state.json']);

  // Missing parent directories are created.
  const nested = path.join(dir, 'deep', 'more', 'file.txt');
  await atomicWriteFile(nested, 'nested');
  assert.equal(await fs.readFile(nested, 'utf8'), 'nested');
});

test('atomicWriteFile supports binary data and concurrent writers', async (t) => {
  const dir = await makeTempDir(t);
  const bytes = Buffer.from([0, 1, 2, 255, 254, 10]);
  const binFile = path.join(dir, 'blob.bin');
  await atomicWriteFile(binFile, new Uint8Array(bytes));
  assert.deepEqual(await fs.readFile(binFile), bytes);
  await atomicWriteFile(binFile, bytes);
  assert.deepEqual(await fs.readFile(binFile), bytes);

  const shared = path.join(dir, 'shared.txt');
  await Promise.all(
    Array.from({ length: 8 }, (_, index) => atomicWriteFile(shared, `payload-${index}`)),
  );
  assert.match(await fs.readFile(shared, 'utf8'), /^payload-[0-7]$/);
  assert.deepEqual(await collectTemps(dir), []);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['blob.bin', 'shared.txt']);
});

test('atomicWriteFile removes its temp file when the final rename fails', async (t) => {
  const dir = await makeTempDir(t);
  const targetIsDirectory = path.join(dir, 'target-is-a-directory');
  await fs.mkdir(targetIsDirectory);
  await assert.rejects(atomicWriteFile(targetIsDirectory, 'data'));
  assert.equal((await fs.stat(targetIsDirectory)).isDirectory(), true);
  assert.deepEqual(await collectTemps(dir), []);
});

test('atomicWriteFile validates the data type before touching the filesystem', async (t) => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'never.json');
  await assert.rejects(atomicWriteFile(file, 123), TypeError);
  assert.equal(await pathExists(file), false);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('readTextIfExists and readJsonIfExists handle missing, BOM and malformed files', async (t) => {
  const dir = await makeTempDir(t);
  assert.equal(await readTextIfExists(path.join(dir, 'missing.txt')), undefined);
  assert.equal(await readJsonIfExists(path.join(dir, 'missing.json')), undefined);

  const textFile = path.join(dir, 'text.txt');
  await fs.writeFile(textFile, '你好，roaming\n', 'utf8');
  assert.equal(await readTextIfExists(textFile), '你好，roaming\n');

  const jsonFile = path.join(dir, 'data.json');
  await fs.writeFile(jsonFile, '\uFEFF{"a":1,"nested":{"b":[true,null]}}', 'utf8');
  assert.deepEqual(await readJsonIfExists(jsonFile), { a: 1, nested: { b: [true, null] } });

  const badFile = path.join(dir, 'bad.json');
  await fs.writeFile(badFile, '{not json', 'utf8');
  await assert.rejects(readJsonIfExists(badFile), SyntaxError);
});

test('pathExists and statSafe report existing and missing paths', async (t) => {
  const dir = await makeTempDir(t);
  const missing = path.join(dir, 'missing');
  assert.equal(await pathExists(missing), false);
  assert.equal(await statSafe(missing), undefined);

  const file = path.join(dir, 'file.txt');
  await fs.writeFile(file, 'x');
  assert.equal(await pathExists(file), true);
  const fileStats = await statSafe(file);
  assert.equal(fileStats.isFile(), true);

  const child = path.join(dir, 'child');
  await fs.mkdir(child);
  assert.equal((await statSafe(child)).isDirectory(), true);
});

test('sha256File hashes file contents', async (t) => {
  const dir = await makeTempDir(t);
  const empty = path.join(dir, 'empty');
  await fs.writeFile(empty, '');
  assert.equal(await sha256File(empty), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

  const abc = path.join(dir, 'abc.txt');
  await fs.writeFile(abc, 'abc');
  assert.equal(await sha256File(abc), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

  const binaryFile = path.join(dir, 'bytes.bin');
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  await fs.writeFile(binaryFile, bytes);
  const expected = createHash('sha256').update(bytes).digest('hex');
  assert.equal(await sha256File(binaryFile), expected);
});

test('removeTree removes nested trees and files, tolerates missing paths and readonly files', async (t) => {
  const dir = await makeTempDir(t);
  await removeTree(path.join(dir, 'never-existed'));

  const tree = path.join(dir, 'tree');
  await fs.mkdir(path.join(tree, 'nested', 'deep'), { recursive: true });
  await fs.writeFile(path.join(tree, 'root.txt'), 'root');
  await fs.writeFile(path.join(tree, 'nested', 'deep', 'leaf.txt'), 'leaf');
  await fs.chmod(path.join(tree, 'root.txt'), 0o444);
  await removeTree(tree);
  assert.equal(await pathExists(tree), false);

  const solo = path.join(dir, 'solo.txt');
  await fs.writeFile(solo, 'solo');
  await removeTree(solo);
  assert.equal(await pathExists(solo), false);
});

test('removeTree unlinks symlinks without touching their targets', async (t) => {
  const base = await makeTempDir(t);
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');

  const tree = path.join(base, 'tree');
  await fs.mkdir(tree);
  await fs.writeFile(path.join(tree, 'own.txt'), 'own');
  const link = path.join(tree, 'link-out');
  if (!(await makeDirLink(outside, link))) {
    t.skip('symbolic directory links are not observable in this environment');
    return;
  }
  await removeTree(tree);
  assert.equal(await pathExists(tree), false);
  assert.equal(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep');

  const rootLink = path.join(base, 'root-link');
  await makeDirLink(outside, rootLink);
  await removeTree(rootLink);
  assert.equal(await pathExists(rootLink), false);
  assert.equal(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep');
});
