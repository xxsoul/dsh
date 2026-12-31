import { createHash, randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ROAMING_TEMP_PREFIX } from '../core/layout.js';

/** Bytes read per chunk while copying a file. */
const CHUNK_SIZE = 256 * 1024;

let tempSequence = 0;

/**
 * Thrown internally when a sync observes an aborted AbortSignal. Callers map
 * it to their stable ABORTED/ATTACHMENT_ABORTED result errors.
 */
export class SyncAbortError extends Error {
  /**
   * @param {string} [message]
   */
  constructor(message = 'Sync aborted') {
    super(message);
    this.name = 'AbortError';
    this.code = 'ABORTED';
  }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isAbortError(error) {
  return error instanceof SyncAbortError || (!!error && error.code === 'ABORTED');
}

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
 * Create a unique temp path in the target's directory. Temp names start with
 * ROAMING_TEMP_PREFIX and are ignored by both sync directions.
 *
 * @param {string} targetPath
 * @param {number} [timestamp]
 * @returns {string}
 */
export function createTempPath(targetPath, timestamp = Date.now()) {
  tempSequence = (tempSequence + 1) % 0xffffff;
  const stamp = typeof timestamp === 'number' && Number.isFinite(timestamp) ? Math.trunc(timestamp) : Date.now();
  const name =
    `${ROAMING_TEMP_PREFIX}${process.pid.toString(36)}-${stamp.toString(36)}-` +
    `${tempSequence.toString(36)}-${randomBytes(4).toString('hex')}`;
  return path.join(path.dirname(targetPath), name);
}

/**
 * lstat without following symbolic links; `undefined` when missing.
 *
 * @param {string} target
 * @returns {Promise<import('node:fs').Stats | undefined>}
 */
export async function lstatIfExists(target) {
  try {
    return await fsp.lstat(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Remove a file without throwing when it is already gone. Returns false when
 * cleanup failed for another reason.
 *
 * @param {string} file
 * @returns {Promise<boolean>}
 */
export async function removeFileQuietly(file) {
  try {
    await fsp.unlink(file);
    return true;
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return true;
    }
    return false;
  }
}

/**
 * Rename with a few retries for transient Windows locks.
 *
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
export async function renameWithRetry(from, to) {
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
 * True when two stat-like objects have the same size and mtimeMs. This is the
 * per-file fingerprint used by the session baseline.
 *
 * @param {{ size: number, mtimeMs: number } | undefined} left
 * @param {{ size: number, mtimeMs: number } | undefined} right
 * @returns {boolean}
 */
export function sameFingerprint(left, right) {
  return (
    !!left &&
    !!right &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs
  );
}

/**
 * @param {{ size: number, mtimeMs: number }} stats
 * @returns {{ size: number, mtimeMs: number }}
 */
export function fingerprintOf(stats) {
  return { size: stats.size, mtimeMs: stats.mtimeMs };
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Resolve a directory entry and report whether it is a link-like entry
 * (symbolic link, Windows junction or another reparse point). lstat() on
 * Windows reports junctions as directories, so a realpath comparison with the
 * expected parent/name is required. An unresolvable entry is treated as a
 * link-like entry, which makes callers skip it rather than follow it.
 *
 * @param {string} entryPath
 * @param {string} parentRealPath
 * @returns {Promise<{ linked: boolean, realPath: string | undefined }>}
 */
export async function resolveDirectoryEntry(entryPath, parentRealPath) {
  try {
    const resolved = path.resolve(entryPath);
    const real = await fsp.realpath(resolved);
    const expected = path.join(parentRealPath, path.basename(resolved));
    return { linked: !samePath(real, expected), realPath: real };
  } catch {
    return { linked: true, realPath: undefined };
  }
}

/**
 * Ensure `dirPath` is a real directory (not a symlink/junction) and return its
 * real path. The parent must already be real and is given as `parentRealPath`.
 * A non-directory component throws an error with code `PATH_BLOCKED`.
 *
 * @param {string} dirPath
 * @param {string} parentRealPath
 * @returns {Promise<string>}
 */
export async function ensureRealDirectory(dirPath, parentRealPath) {
  let stats = await lstatIfExists(dirPath);
  if (!stats) {
    try {
      await fsp.mkdir(dirPath);
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw error;
      }
    }
    stats = await lstatIfExists(dirPath);
  }
  if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
    const error = new Error(`Target path component is not a real directory: ${path.basename(dirPath)}`);
    error.code = 'PATH_BLOCKED';
    throw error;
  }
  const resolved = await resolveDirectoryEntry(dirPath, parentRealPath);
  if (resolved.linked || !resolved.realPath) {
    const error = new Error(`Target path component is a link or junction: ${path.basename(dirPath)}`);
    error.code = 'PATH_BLOCKED';
    throw error;
  }
  return resolved.realPath;
}

/**
 * Ensure a sync root exists and is a real directory (not a symlink/junction;
 * links in ancestors are allowed). Returns its real path. Missing directories
 * are created recursively. A non-directory or link root throws an error with
 * code `ROOT_INVALID`.
 *
 * @param {string} rootPath
 * @returns {Promise<string>}
 */
export async function ensureRealRoot(rootPath) {
  let stats = await lstatIfExists(rootPath);
  if (!stats) {
    await fsp.mkdir(rootPath, { recursive: true });
    stats = await lstatIfExists(rootPath);
  }
  if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
    const error = new Error('The sync target root is not a real directory.');
    error.code = 'ROOT_INVALID';
    throw error;
  }
  const parent = path.dirname(rootPath);
  const parentReal = parent === rootPath ? await fsp.realpath(rootPath) : await fsp.realpath(parent);
  const resolved = await resolveDirectoryEntry(rootPath, parentReal);
  if (resolved.linked || !resolved.realPath) {
    const error = new Error('The sync target root is a link or junction.');
    error.code = 'ROOT_INVALID';
    throw error;
  }
  return resolved.realPath;
}

/**
 * Copy a source file into a same-directory temp file, fsync it and return its
 * size, SHA-256 and final stat. The temp path must not exist yet. On any
 * failure (including abort) the temp file is removed before the error is
 * rethrown, so this never leaves a partial target behind.
 *
 * @param {object} input
 * @param {string} input.sourcePath
 * @param {string} input.tempPath
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.chunkSize]
 * @returns {Promise<{ bytes: number, hash: string, tempStat: import('node:fs').Stats }>}
 */
export async function copyFileToTemp({ sourcePath, tempPath, signal, chunkSize = CHUNK_SIZE }) {
  let sourceHandle;
  let tempHandle;
  let failed = false;
  try {
    sourceHandle = await fsp.open(sourcePath, 'r');
    tempHandle = await fsp.open(tempPath, 'wx');
    const buffer = Buffer.allocUnsafe(chunkSize);
    const hash = createHash('sha256');
    let readPosition = 0;
    let writePosition = 0;
    let bytes = 0;
    for (;;) {
      if (signal?.aborted) {
        throw new SyncAbortError();
      }
      const { bytesRead } = await sourceHandle.read(buffer, 0, chunkSize, readPosition);
      if (bytesRead === 0) {
        break;
      }
      readPosition += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        if (signal?.aborted) {
          throw new SyncAbortError();
        }
        const { bytesWritten } = await tempHandle.write(
          buffer,
          offset,
          bytesRead - offset,
          writePosition,
        );
        if (!bytesWritten || bytesWritten <= 0) {
          throw new Error('Failed to write a complete temporary file.');
        }
        offset += bytesWritten;
        writePosition += bytesWritten;
      }
      bytes += bytesRead;
    }
    if (signal?.aborted) {
      throw new SyncAbortError();
    }
    await tempHandle.sync();
    const tempStat = await tempHandle.stat();
    if (tempStat.size !== bytes) {
      throw new Error(`Temporary file size mismatch: expected ${bytes}, got ${tempStat.size}.`);
    }
    return { bytes, hash: hash.digest('hex'), tempStat };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (tempHandle) {
      try {
        await tempHandle.close();
      } catch {
        // ignored: the temp file is removed below
      }
    }
    if (sourceHandle) {
      try {
        await sourceHandle.close();
      } catch {
        // ignored: the source is read-only for this module
      }
    }
    if (failed) {
      await removeFileQuietly(tempPath);
    }
  }
}

/**
 * Publish a completed temp file at `targetPath` without overwriting an
 * existing target. Hard-linking first keeps the "create if absent" check
 * atomic; if the filesystem does not support hard links we re-check the
 * target and fall back to rename. Returns `'placed'` when the target was
 * created and `'exists'` when another file already owns the path.
 *
 * @param {string} tempPath
 * @param {string} targetPath
 * @returns {Promise<'placed' | 'exists'>}
 */
export async function linkOrRenameNoReplace(tempPath, targetPath) {
  try {
    await fsp.link(tempPath, targetPath);
    return 'placed';
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      return 'exists';
    }
    const existing = await lstatIfExists(targetPath);
    if (existing) {
      return 'exists';
    }
    await renameWithRetry(tempPath, targetPath);
    return 'placed';
  }
}
