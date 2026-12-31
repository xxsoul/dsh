import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ROAMING_TEMP_PREFIX } from './layout.js';

let tempSequence = 0;

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Build a unique plugin temp path next to `target`. Every temp name starts
 * with ROAMING_TEMP_PREFIX, which session sync ignores.
 *
 * @param {string} target
 * @returns {string}
 */
function tempPathFor(target) {
  tempSequence = (tempSequence + 1) % 0xffffff;
  const name =
    `${ROAMING_TEMP_PREFIX}${process.pid.toString(36)}-${Date.now().toString(36)}-` +
    `${tempSequence.toString(36)}-${randomBytes(4).toString('hex')}`;
  return path.join(path.dirname(target), name);
}

/**
 * Rename with a few retries for the transient Windows locks caused by
 * antivirus scanners and sync clients.
 *
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
async function renameWithRetry(from, to) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      const retryable = error && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY');
      if (!retryable || attempt === 4) {
        throw error;
      }
      await delay(15 * (attempt + 1));
    }
  }
  throw lastError;
}

/**
 * @param {string} file
 * @returns {Promise<void>}
 */
async function unlinkQuietly(file) {
  try {
    await fsp.unlink(file);
  } catch (error) {
    if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
      // The original error is more useful than a cleanup error.
    }
  }
}

/**
 * Create a directory and its parents (idempotent).
 *
 * @param {string} dir
 * @returns {Promise<string>} the created/existing directory.
 */
export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Atomically write `data` to `file`: create a same-directory temp file, write,
 * fsync, close, then rename over the target. The temp file is removed when
 * anything fails, so readers never observe a partial file.
 *
 * @param {string} file
 * @param {string | Uint8Array} data
 * @returns {Promise<void>}
 */
export async function atomicWriteFile(file, data) {
  let payload;
  if (typeof data === 'string') {
    payload = Buffer.from(data, 'utf8');
  } else if (data instanceof Uint8Array) {
    payload = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  } else {
    throw new TypeError('atomicWriteFile() expects a string or Uint8Array.');
  }

  const target = path.resolve(file);
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true });
  const temp = tempPathFor(target);
  let handle;
  let committed = false;
  try {
    handle = await fsp.open(temp, 'wx');
    await handle.writeFile(payload);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithRetry(temp, target);
    committed = true;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignored: the temp file is removed below
      }
    }
    if (!committed) {
      await unlinkQuietly(temp);
    }
  }
}

/**
 * Read a UTF-8 file; `undefined` when it does not exist.
 *
 * @param {string} file
 * @returns {Promise<string | undefined>}
 */
export async function readTextIfExists(file) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Read and parse a JSON file; `undefined` when it does not exist. A UTF-8 BOM
 * is tolerated; malformed JSON throws the JSON parse error for the caller to
 * convert into a stable code.
 *
 * @param {string} file
 * @returns {Promise<unknown>}
 */
export async function readJsonIfExists(file) {
  const text = await readTextIfExists(file);
  if (text === undefined) {
    return undefined;
  }
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return JSON.parse(normalized);
}

/**
 * True when any filesystem entry (file, directory or symlink) exists at path.
 *
 * @param {string} file
 * @returns {Promise<boolean>}
 */
export async function pathExists(file) {
  try {
    await fsp.lstat(file);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}

/**
 * SHA-256 of a file as lowercase hex.
 *
 * @param {string} file
 * @returns {Promise<string>}
 */
export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/**
 * @param {string} target
 * @returns {Promise<void>}
 */
async function unlinkWithRetry(target) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fsp.unlink(target);
      return;
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        return;
      }
      lastError = error;
      if (!error || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 3) {
        throw error;
      }
      try {
        await fsp.chmod(target, 0o666);
      } catch {
        // best effort for read-only entries
      }
      await delay(15 * (attempt + 1));
    }
  }
  throw lastError;
}

/**
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function rmdirWithRetry(dir) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fsp.rmdir(dir);
      return;
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        return;
      }
      lastError = error;
      if (!error || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 3) {
        throw error;
      }
      try {
        await fsp.chmod(dir, 0o777);
      } catch {
        // best effort for read-only directories
      }
      await delay(15 * (attempt + 1));
    }
  }
  throw lastError;
}

/**
 * @param {string} value
 * @returns {string}
 */
function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
function samePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

/**
 * @param {string} target
 * @returns {Promise<string | undefined>}
 */
async function realPathOf(target) {
  try {
    return await fsp.realpath(target);
  } catch {
    return undefined;
  }
}

/**
 * Remove a symlink entry. On Windows a directory symlink may only be removed
 * with rmdir; a junction is detected separately via realpath.
 *
 * @param {string} entry
 * @returns {Promise<void>}
 */
async function removeLinkEntry(entry) {
  try {
    await unlinkWithRetry(entry);
  } catch (error) {
    if (process.platform === 'win32') {
      await rmdirWithRetry(entry);
      return;
    }
    throw error;
  }
}

/**
 * Remove the contents of a real directory tree without following junctions
 * (Windows reports junctions as directories from lstat, so they are detected
 * by comparing realpath with the expected parent/name).
 *
 * @param {string} resolved
 * @returns {Promise<void>}
 */
async function removeDirectoryContents(resolved) {
  const realDir = await realPathOf(resolved);
  if (!realDir) {
    // An unresolvable directory is treated as a link-like entry: try to remove
    // the directory entry itself, never its contents.
    await rmdirWithRetry(resolved);
    return;
  }
  let names;
  try {
    names = await fsp.readdir(resolved);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return;
    }
    throw error;
  }
  for (const name of names) {
    const child = path.join(resolved, name);
    let stats;
    try {
      stats = await fsp.lstat(child);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        continue;
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      await removeLinkEntry(child);
      continue;
    }
    if (stats.isDirectory()) {
      const realChild = await realPathOf(child);
      if (!realChild || !samePath(realChild, path.join(realDir, name))) {
        // Junction / mount point: remove only the reparse point itself.
        await rmdirWithRetry(child);
      } else {
        await removeTree(child);
      }
      continue;
    }
    await unlinkWithRetry(child);
  }
  await rmdirWithRetry(resolved);
}

/**
 * Recursively remove a directory tree without following symbolic links.
 * A missing path is a no-op. A symlink or Windows junction is removed itself,
 * never its target. Windows reports junctions as directories from lstat, so
 * reparse-style directory links are detected by comparing resolved paths.
 *
 * @param {string} target
 * @returns {Promise<void>}
 */
export async function removeTree(target) {
  if (typeof target !== 'string' || target.length === 0) {
    return;
  }
  const resolved = path.resolve(target);
  if (resolved === path.parse(resolved).root) {
    throw new Error('Refusing to remove a filesystem root directory.');
  }
  let stats;
  try {
    stats = await fsp.lstat(resolved);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return;
    }
    throw error;
  }
  if (stats.isDirectory()) {
    const parent = path.dirname(resolved);
    if (parent !== resolved) {
      const realParent = await realPathOf(parent);
      const realRoot = await realPathOf(resolved);
      if (!realParent || !realRoot || !samePath(realRoot, path.join(realParent, path.basename(resolved)))) {
        // The root itself is a junction/reparse point: remove the link, not
        // the target directory.
        await rmdirWithRetry(resolved);
        return;
      }
    }
    await removeDirectoryContents(resolved);
    return;
  }
  if (stats.isSymbolicLink()) {
    await removeLinkEntry(resolved);
    return;
  }
  await unlinkWithRetry(resolved);
}

/**
 * `lstat` result, or `undefined` when the path does not exist. Symbolic links
 * are not followed.
 *
 * @param {string} file
 * @returns {Promise<import('node:fs').Stats | undefined>}
 */
export async function statSafe(file) {
  try {
    return await fsp.lstat(file);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return undefined;
    }
    throw error;
  }
}
