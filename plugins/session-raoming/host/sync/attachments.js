import fsp from 'node:fs/promises';
import path from 'node:path';
import { RoamingError } from '../core/errors.js';
import { ATTACHMENT_AREAS, ROAMING_TEMP_PREFIX } from '../core/layout.js';
import {
  copyFileToTemp,
  createTempPath,
  ensureRealDirectory,
  ensureRealRoot,
  isAbortError,
  linkOrRenameNoReplace,
  lstatIfExists,
  removeFileQuietly,
  resolveDirectoryEntry,
  sameFingerprint,
} from './internal.js';

const CONCURRENCY = 4;
const CASE_INSENSITIVE_NAMES = process.platform === 'win32';

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function isIgnoredAttachmentName(name) {
  const comparable = CASE_INSENSITIVE_NAMES ? name.toLowerCase() : name;
  return comparable === 'tmp' || comparable.startsWith(ROAMING_TEMP_PREFIX);
}

/**
 * Additively merge the content-addressed attachment store between the local
 * `v1` root and a roaming `v1` root. Only `objects`, `files` and
 * `file-objects` are traversed, recursively.
 *
 * "Missing roots are an empty success" is interpreted for the *source* root
 * (and missing areas): nothing to merge means an OK empty result. A missing
 * target root is created when there is something to copy, because a first
 * push/pull must be able to populate a fresh store.
 *
 * Additive rules: target files are never deleted or overwritten. An existing
 * target regular file is counted as skipped; if its size differs from the
 * source it is also reported in `errors` and counted in `failed`. `tmp`
 * entries, symlinks and special files are skipped. Per-object failures never
 * throw; they are collected in `errors` and reflected in `failed` / `status`.
 * Copies use a same-directory temp file, fsync, verification and an atomic
 * no-replace publish (hard link, with a checked rename fallback on
 * filesystems without hard links). Concurrency is bounded to 4.
 *
 * `status` is `'ok'` when no error was collected, `'partial'` when errors
 * occurred but at least one file was copied or skipped, otherwise `'error'`.
 *
 * @param {object} input
 * @param {string} input.sourceRoot
 * @param {string} input.targetRoot
 * @param {'push' | 'pull'} input.direction
 * @param {AbortSignal} [input.signal]
 * @returns {Promise<{
 *   status: 'ok' | 'partial' | 'error',
 *   copied: number,
 *   skipped: number,
 *   failed: number,
 *   bytes: number,
 *   errors: { file: string, code: string, message: string }[]
 * }>}
 */
export async function syncAttachmentStore({
  sourceRoot,
  targetRoot,
  direction,
  signal,
} = {}) {
  if (direction !== 'push' && direction !== 'pull') {
    throw new RoamingError(
      'ATTACHMENT_DIRECTION_INVALID',
      'Attachment sync direction must be "push" or "pull".',
    );
  }
  if (
    typeof sourceRoot !== 'string' ||
    sourceRoot.length === 0 ||
    typeof targetRoot !== 'string' ||
    targetRoot.length === 0
  ) {
    throw new TypeError('syncAttachmentStore() needs sourceRoot and targetRoot strings.');
  }
  const source = path.resolve(sourceRoot);
  const target = path.resolve(targetRoot);
  const result = {
    status: 'ok',
    copied: 0,
    skipped: 0,
    failed: 0,
    bytes: 0,
    errors: [],
  };
  let aborted = false;

  /**
   * @param {string} file
   * @param {string} code
   * @param {string} message
   */
  const fail = (file, code, message) => {
    result.errors.push({ file, code, message });
    result.failed += 1;
  };

  const finish = () => {
    if (result.errors.length === 0) {
      result.status = 'ok';
    } else if (result.copied > 0 || result.skipped > 0) {
      result.status = 'partial';
    } else {
      result.status = 'error';
    }
    return result;
  };

  if (signal?.aborted) {
    fail('', 'ATTACHMENT_ABORTED', 'Attachment sync aborted before start.');
    return finish();
  }

  // Missing source root / areas = nothing to merge. The target root is not
  // created in that case.
  let sourceStats;
  try {
    sourceStats = await fsp.stat(source);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      return finish();
    }
    fail('', 'ATTACHMENT_SOURCE_ROOT_INVALID', `Cannot read attachment source root: ${errorMessage(error)}`);
    return finish();
  }
  if (!sourceStats.isDirectory()) {
    fail('', 'ATTACHMENT_SOURCE_ROOT_INVALID', 'Attachment source root is not a directory.');
    return finish();
  }
  let realSourceRoot;
  try {
    realSourceRoot = await fsp.realpath(source);
  } catch (error) {
    fail('', 'ATTACHMENT_SOURCE_ROOT_INVALID', `Cannot resolve attachment source root: ${errorMessage(error)}`);
    return finish();
  }

  const files = [];
  const walk = async (dir, parts, realDir) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      fail(parts.join('/'), 'ATTACHMENT_ENUMERATE_FAILED', `Cannot list attachment directory: ${errorMessage(error)}`);
      return;
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (aborted) {
        return;
      }
      if (signal?.aborted) {
        aborted = true;
        return;
      }
      const name = entry.name;
      if (isIgnoredAttachmentName(name)) {
        continue;
      }
      const absolute = path.join(dir, name);
      const childParts = [...parts, name];
      let stats;
      try {
        stats = await lstatIfExists(absolute);
      } catch (error) {
        fail(childParts.join('/'), 'ATTACHMENT_ENUMERATE_FAILED', `Cannot inspect attachment entry: ${errorMessage(error)}`);
        continue;
      }
      if (!stats || stats.isSymbolicLink()) {
        continue;
      }
      if (stats.isDirectory()) {
        // Windows reports junctions as directories; realpath comparison with
        // the parent detects them so they are skipped, not followed.
        const resolvedDir = await resolveDirectoryEntry(absolute, realDir);
        if (!resolvedDir.linked && resolvedDir.realPath) {
          await walk(absolute, childParts, resolvedDir.realPath);
        }
      } else if (stats.isFile()) {
        files.push({ rel: childParts.join('/'), parts: childParts, sourcePath: absolute });
      }
    }
  };

  for (const area of ATTACHMENT_AREAS) {
    if (aborted) {
      break;
    }
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const areaPath = path.join(source, area);
    let areaStats;
    try {
      areaStats = await lstatIfExists(areaPath);
    } catch (error) {
      fail(area, 'ATTACHMENT_ENUMERATE_FAILED', `Cannot inspect attachment area "${area}": ${errorMessage(error)}`);
      continue;
    }
    if (!areaStats || areaStats.isSymbolicLink() || !areaStats.isDirectory()) {
      continue;
    }
    const resolvedArea = await resolveDirectoryEntry(areaPath, realSourceRoot);
    if (resolvedArea.linked || !resolvedArea.realPath) {
      continue;
    }
    await walk(areaPath, [area], resolvedArea.realPath);
  }
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));

  if (aborted) {
    fail('', 'ATTACHMENT_ABORTED', 'Attachment sync aborted while scanning the source root.');
    return finish();
  }
  if (files.length === 0) {
    return finish();
  }

  // Prepare the target root and every target directory needed by a source
  // file, rejecting symlinked/junction/non-directory components.
  let realTargetRoot;
  try {
    realTargetRoot = await ensureRealRoot(target);
  } catch (error) {
    fail('', 'ATTACHMENT_TARGET_ROOT_INVALID', `Attachment target root is invalid: ${errorMessage(error)}`);
    return finish();
  }

  const directoryMap = new Map();
  for (const file of files) {
    for (let length = 1; length < file.parts.length; length += 1) {
      const prefix = file.parts.slice(0, length);
      const key = prefix.join('/');
      if (!directoryMap.has(key)) {
        directoryMap.set(key, prefix);
      }
    }
  }
  const directories = [...directoryMap.entries()]
    .map(([key, parts]) => ({ key, parts }))
    .sort((left, right) => {
      if (left.parts.length !== right.parts.length) {
        return left.parts.length - right.parts.length;
      }
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
    });
  const directoryErrors = new Map();
  const realDirectories = new Map();
  for (const directory of directories) {
    if (aborted) {
      break;
    }
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const directoryPath = path.join(target, ...directory.parts);
    try {
      const parentKey = directory.parts.slice(0, -1).join('/');
      const parentReal = parentKey ? realDirectories.get(parentKey) : realTargetRoot;
      if (!parentReal) {
        throw new Error('Parent target directory is unavailable.');
      }
      const real = await ensureRealDirectory(directoryPath, parentReal);
      realDirectories.set(directory.key, real);
    } catch (error) {
      directoryErrors.set(directory.key, {
        code: 'ATTACHMENT_TARGET_DIR_INVALID',
        message: `Cannot prepare target directory "${directory.key}": ${errorMessage(error)}`,
      });
    }
  }
  if (aborted) {
    if (!result.errors.some((entry) => entry.code === 'ATTACHMENT_ABORTED')) {
      fail('', 'ATTACHMENT_ABORTED', 'Attachment sync aborted while preparing the target root.');
    }
    return finish();
  }

  /**
   * Existing target files are never touched. Same-size files are treated as
   * the same content-addressed object (skipped silently); a differing size is
   * reported but still left unchanged.
   *
   * @param {{ rel: string }} file
   * @param {number} sourceSize
   * @param {import('node:fs').Stats} existingStats
   */
  const handleExistingTarget = (file, sourceSize, existingStats) => {
    if (existingStats.isSymbolicLink() || !existingStats.isFile()) {
      fail(file.rel, 'ATTACHMENT_TARGET_NOT_REGULAR', 'The target path exists but is not a regular file; left unchanged.');
      return;
    }
    result.skipped += 1;
    if (existingStats.size !== sourceSize) {
      fail(
        file.rel,
        'ATTACHMENT_TARGET_DIFFERS',
        `The target already exists with a different size (${existingStats.size} bytes vs ${sourceSize} bytes); left unchanged.`,
      );
    }
  };

  const processFile = async (file) => {
    if (aborted) {
      return;
    }
    if (signal?.aborted) {
      aborted = true;
      return;
    }
    const rel = file.rel;
    let sourceFileStats;
    try {
      sourceFileStats = await lstatIfExists(file.sourcePath);
    } catch (error) {
      fail(rel, 'ATTACHMENT_SOURCE_STAT_FAILED', `Cannot stat attachment source: ${errorMessage(error)}`);
      return;
    }
    if (!sourceFileStats || sourceFileStats.isSymbolicLink() || !sourceFileStats.isFile()) {
      return;
    }
    const sourceBefore = { size: sourceFileStats.size, mtimeMs: sourceFileStats.mtimeMs };
    const parentKey = file.parts.slice(0, -1).join('/');
    const directoryError = directoryErrors.get(parentKey);
    if (directoryError) {
      fail(rel, directoryError.code, directoryError.message);
      return;
    }
    const targetPath = path.join(target, ...file.parts);
    let targetFileStats;
    try {
      targetFileStats = await lstatIfExists(targetPath);
    } catch (error) {
      fail(rel, 'ATTACHMENT_TARGET_STAT_FAILED', `Cannot stat attachment target: ${errorMessage(error)}`);
      return;
    }
    if (targetFileStats) {
      handleExistingTarget(file, sourceBefore.size, targetFileStats);
      return;
    }

    const tempPath = createTempPath(targetPath);
    let copyInfo;
    try {
      copyInfo = await copyFileToTemp({ sourcePath: file.sourcePath, tempPath, signal });
    } catch (error) {
      if (isAbortError(error)) {
        aborted = true;
        fail(rel, 'ATTACHMENT_ABORTED', 'Attachment sync aborted while copying.');
        return;
      }
      fail(rel, 'ATTACHMENT_COPY_FAILED', `Cannot copy attachment file: ${errorMessage(error)}`);
      return;
    }
    try {
      if (signal?.aborted) {
        aborted = true;
        fail(rel, 'ATTACHMENT_ABORTED', 'Attachment sync aborted before committing the copy.');
        return;
      }
      let sourceAfter;
      try {
        sourceAfter = await lstatIfExists(file.sourcePath);
      } catch (error) {
        fail(rel, 'ATTACHMENT_SOURCE_STAT_FAILED', `Cannot re-stat attachment source: ${errorMessage(error)}`);
        return;
      }
      if (
        !sourceAfter ||
        sourceAfter.isSymbolicLink() ||
        !sourceAfter.isFile() ||
        !sameFingerprint(sourceBefore, sourceAfter)
      ) {
        fail(rel, 'ATTACHMENT_SOURCE_CHANGED', 'The attachment source changed while it was being copied; left for a later sync.');
        return;
      }
      if (copyInfo.bytes !== sourceBefore.size) {
        fail(
          rel,
          'ATTACHMENT_COPY_VERIFY_FAILED',
          `Copied ${copyInfo.bytes} bytes but the source file was ${sourceBefore.size} bytes.`,
        );
        return;
      }
      let placement;
      try {
        placement = await linkOrRenameNoReplace(tempPath, targetPath);
      } catch (error) {
        fail(rel, 'ATTACHMENT_COPY_FAILED', `Cannot move temporary attachment copy into place: ${errorMessage(error)}`);
        return;
      }
      if (placement === 'placed') {
        result.copied += 1;
        result.bytes += copyInfo.bytes;
        return;
      }
      // The target appeared between the check and the atomic publish.
      let existing;
      try {
        existing = await lstatIfExists(targetPath);
      } catch (error) {
        fail(rel, 'ATTACHMENT_TARGET_STAT_FAILED', `Cannot inspect concurrently created target: ${errorMessage(error)}`);
        return;
      }
      if (existing) {
        handleExistingTarget(file, sourceBefore.size, existing);
        return;
      }
      fail(rel, 'ATTACHMENT_TARGET_RACE', 'The target appeared and disappeared while the copy was being committed.');
    } finally {
      await removeFileQuietly(tempPath);
    }
  };

  let nextIndex = 0;
  const worker = async () => {
    for (;;) {
      if (aborted) {
        return;
      }
      if (signal?.aborted) {
        aborted = true;
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      if (index >= files.length) {
        return;
      }
      const file = files[index];
      try {
        await processFile(file);
      } catch (error) {
        fail(file.rel, 'ATTACHMENT_COPY_FAILED', `Unexpected attachment sync failure: ${errorMessage(error)}`);
      }
    }
  };
  const workerCount = Math.min(CONCURRENCY, files.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (aborted && !result.errors.some((entry) => entry.code === 'ATTACHMENT_ABORTED')) {
    fail('', 'ATTACHMENT_ABORTED', 'Attachment sync aborted.');
  }
  return finish();
}
