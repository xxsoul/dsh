import fsp from 'node:fs/promises';
import path from 'node:path';
import { sha256File } from '../core/files.js';
import { ROAMING_TEMP_PREFIX, SESSION_META_FILE, WORKSPACE_PATHS_FILE } from '../core/layout.js';
import {
  copyFileToTemp,
  createTempPath,
  ensureRealDirectory,
  ensureRealRoot,
  fingerprintOf,
  isAbortError,
  lstatIfExists,
  removeFileQuietly,
  renameWithRetry,
  resolveDirectoryEntry,
  sameFingerprint,
} from './internal.js';

const CASE_INSENSITIVE_NAMES = process.platform === 'win32';
const IGNORED_FILE_NAMES = new Set([SESSION_META_FILE, WORKSPACE_PATHS_FILE]);
const IGNORED_COMPARABLE_NAMES = CASE_INSENSITIVE_NAMES
  ? new Set([...IGNORED_FILE_NAMES].map((name) => name.toLowerCase()))
  : IGNORED_FILE_NAMES;

/**
 * @param {string} name
 * @returns {boolean}
 */
function isIgnoredSourceName(name) {
  const comparable = CASE_INSENSITIVE_NAMES ? name.toLowerCase() : name;
  return IGNORED_COMPARABLE_NAMES.has(comparable) || comparable.startsWith(ROAMING_TEMP_PREFIX);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error);
}

/**
 * @param {{ size: number, mtimeMs: number } | undefined} value
 * @returns {boolean}
 */
function isFingerprint(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    Number.isFinite(value.size) &&
    value.size >= 0 &&
    Number.isFinite(value.mtimeMs)
  );
}

/**
 * Sanitize the opaque baseline previously returned by this module. A missing
 * or malformed baseline is treated as "no baseline"; individual malformed
 * entries are dropped.
 *
 * @param {unknown} previousBaseline
 * @returns {{ valid: boolean, files: Map<string, { source: { size: number, mtimeMs: number }, target: { size: number, mtimeMs: number } }> }}
 */
function normalizeBaseline(previousBaseline) {
  const result = { valid: false, files: new Map() };
  if (
    !previousBaseline ||
    typeof previousBaseline !== 'object' ||
    Array.isArray(previousBaseline)
  ) {
    return result;
  }
  const rawFiles = previousBaseline.files;
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    return result;
  }
  for (const [relativePath, entry] of Object.entries(rawFiles)) {
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    if (!isFingerprint(entry.source) || !isFingerprint(entry.target)) {
      continue;
    }
    result.files.set(relativePath, {
      source: { size: entry.source.size, mtimeMs: entry.source.mtimeMs },
      target: { size: entry.target.size, mtimeMs: entry.target.mtimeMs },
    });
  }
  result.valid = true;
  return result;
}

/**
 * @param {string} targetRoot
 * @param {string[]} parts
 * @param {string} realTargetRoot
 * @returns {Promise<string>}
 */
async function ensureTargetParent(targetRoot, parts, realTargetRoot) {
  let current = targetRoot;
  let currentReal = realTargetRoot;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index]);
    try {
      currentReal = await ensureRealDirectory(current, currentReal);
    } catch {
      const blocked = new Error(
        `Target path component is not a real directory: ${parts.slice(0, index + 1).join('/')}`,
      );
      blocked.code = 'TARGET_PATH_BLOCKED';
      throw blocked;
    }
  }
  return current;
}

/**
 * @param {object} input
 * @param {string[]} input.copied
 * @param {string[]} input.skipped
 * @param {number} input.unchanged
 * @param {{ code: string, file: string, message: string }[]} input.conflicts
 * @param {{ file: string, code: string, message: string }[]} input.errors
 * @param {object | null} input.baseline
 * @returns {object}
 */
function buildResult({ copied, skipped, unchanged, conflicts, errors, baseline }) {
  const status = errors.length > 0 ? 'error' : conflicts.length > 0 ? 'conflict' : 'ok';
  const result = {
    status,
    copied: [...copied],
    skipped: [...skipped],
    unchanged,
  };
  if (conflicts.length > 0) {
    result.conflict = { ...conflicts[0] };
    if (conflicts.length > 1) {
      result.conflicts = conflicts.map((conflict) => ({ ...conflict }));
    }
  }
  result.errors = errors.map((entry) => ({ ...entry }));
  result.baseline = baseline;
  return result;
}

const CONFLICT_MESSAGES = {
  REMOTE_CHANGED: (file) =>
    `Target "${file}" changed since the last sync while the source did not; refusing to overwrite it.`,
  REMOTE_DIVERGED: (file) =>
    `Target "${file}" and the source both changed since the last sync; refusing to overwrite the target.`,
  REMOTE_NOT_OLDER: (file) =>
    `Target "${file}" already exists with different content and is not older than the source; refusing to overwrite it.`,
};

/**
 * Mirror local session files into the roaming session directory.
 *
 * Pure filesystem sync: no DSH imports and no local-state writes. It never
 * deletes target files, never follows symbolic links, ignores plugin-owned
 * metadata/CSV and temp files, writes through a same-directory temp file with
 * fsync+verify+rename, skips files that change while being copied, and uses
 * `previousBaseline` for three-way conflict protection.
 *
 * Additional details beyond the shared contract:
 * - `previousBaseline` is sanitized; a malformed baseline acts as no baseline.
 * - If several files conflict, `conflict` holds the first one and an extra
 *   `conflicts` array is present only in that case.
 * - A target that exists but is a symlink/directory/special file is reported
 *   as an error and never written through.
 * - A missing target is restored even when a baseline exists.
 * - A source directory that is missing/invalid returns `status: 'error'`; the
 *   prior baseline is preserved in that case (or null when there was none).
 * - `status` is `'error'` when any error was collected, otherwise `'conflict'`
 *   when any conflict occurred, otherwise `'ok'`.
 *
 * @param {object} input
 * @param {string} input.sourceDir
 * @param {string} input.targetDir
 * @param {object | null} [input.previousBaseline]
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.now]
 * @returns {Promise<{
 *   status: 'ok' | 'conflict' | 'error',
 *   copied: string[],
 *   skipped: string[],
 *   unchanged: number,
 *   conflict?: { code: string, file: string, message: string },
 *   conflicts?: { code: string, file: string, message: string }[],
 *   errors: { file: string, code: string, message: string }[],
 *   baseline: object | null
 * }>}
 */
export async function syncSessionFiles({
  sourceDir,
  targetDir,
  previousBaseline = null,
  signal,
  now = Date.now(),
} = {}) {
  if (
    typeof sourceDir !== 'string' ||
    sourceDir.length === 0 ||
    typeof targetDir !== 'string' ||
    targetDir.length === 0
  ) {
    throw new TypeError('syncSessionFiles() needs sourceDir and targetDir strings.');
  }
  const sourceRoot = path.resolve(sourceDir);
  const targetRoot = path.resolve(targetDir);
  const previous = normalizeBaseline(previousBaseline);
  const previousBaselineForReturn = previous.valid
    ? { files: Object.fromEntries(previous.files) }
    : null;

  const copied = [];
  const skipped = [];
  const conflicts = [];
  const errors = [];
  let unchanged = 0;
  let aborted = false;
  const tempStamp = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();

  const fatal = (code, message) => {
    errors.push({ file: '', code, message });
    return buildResult({
      copied,
      skipped,
      unchanged,
      conflicts,
      errors,
      baseline: previousBaselineForReturn,
    });
  };

  if (signal?.aborted) {
    return fatal('ABORTED', 'Session file sync aborted before start.');
  }

  let sourceStats;
  try {
    sourceStats = await fsp.stat(sourceRoot);
  } catch (error) {
    const missing = !!error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
    return fatal(
      missing ? 'SOURCE_DIR_MISSING' : 'SOURCE_DIR_UNREADABLE',
      `Cannot read source session directory: ${errorMessage(error)}`,
    );
  }
  if (!sourceStats.isDirectory()) {
    return fatal('SOURCE_DIR_INVALID', 'Source session path is not a directory.');
  }
  let realSourceRoot;
  try {
    realSourceRoot = await fsp.realpath(sourceRoot);
  } catch (error) {
    return fatal('SOURCE_DIR_UNREADABLE', `Cannot resolve source session directory: ${errorMessage(error)}`);
  }

  // Enumerate regular source files. Symbolic links and special files are
  // ignored; plugin-owned files and our own temp names are skipped at any
  // level.
  const files = [];
  let enumerationComplete = true;
  const walk = async (dir, parts, realDir) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      enumerationComplete = false;
      errors.push({
        file: parts.join('/'),
        code: 'SOURCE_ENUMERATE_FAILED',
        message: `Cannot list source directory: ${errorMessage(error)}`,
      });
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
      if (isIgnoredSourceName(name)) {
        continue;
      }
      const absolute = path.join(dir, name);
      const childParts = [...parts, name];
      let stats;
      try {
        stats = await lstatIfExists(absolute);
      } catch (error) {
        enumerationComplete = false;
        errors.push({
          file: childParts.join('/'),
          code: 'SOURCE_STAT_FAILED',
          message: `Cannot inspect source entry: ${errorMessage(error)}`,
        });
        continue;
      }
      if (!stats) {
        continue;
      }
      if (stats.isSymbolicLink()) {
        continue;
      }
      if (stats.isDirectory()) {
        // Windows reports junctions as directories; realpath comparison with
        // the parent detects them (and any other directory link) so they are
        // skipped instead of followed.
        const resolvedDir = await resolveDirectoryEntry(absolute, realDir);
        if (!resolvedDir.linked && resolvedDir.realPath) {
          await walk(absolute, childParts, resolvedDir.realPath);
        }
      } else if (stats.isFile()) {
        files.push({ rel: childParts.join('/'), parts: childParts, sourcePath: absolute });
      }
      // Sockets, FIFOs and devices are ignored.
    }
  };
  await walk(sourceRoot, [], realSourceRoot);
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));

  if (aborted) {
    errors.push({
      file: '',
      code: 'ABORTED',
      message: 'Session file sync aborted while scanning the source directory.',
    });
    return buildResult({
      copied,
      skipped,
      unchanged,
      conflicts,
      errors,
      baseline: previousBaselineForReturn,
    });
  }

  // The target session directory must be a real directory (not a symlink or
  // junction).
  let realTargetRoot;
  try {
    realTargetRoot = await ensureRealRoot(targetRoot);
  } catch (error) {
    return fatal('TARGET_DIR_INVALID', `Target session directory is invalid: ${errorMessage(error)}`);
  }

  const nextFiles = new Map();

  for (const file of files) {
    if (aborted) {
      break;
    }
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const rel = file.rel;
    const previousEntry = previous.files.get(rel);
    const targetPath = path.join(targetRoot, ...file.parts);

    let sourceFileStats;
    try {
      sourceFileStats = await lstatIfExists(file.sourcePath);
    } catch (error) {
      errors.push({
        file: rel,
        code: 'SOURCE_STAT_FAILED',
        message: `Cannot stat source file: ${errorMessage(error)}`,
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }
    if (!sourceFileStats || sourceFileStats.isSymbolicLink() || !sourceFileStats.isFile()) {
      // The file disappeared or stopped being a regular file after listing.
      continue;
    }
    const sourceBefore = fingerprintOf(sourceFileStats);

    let targetFileStats;
    try {
      targetFileStats = await lstatIfExists(targetPath);
    } catch (error) {
      errors.push({
        file: rel,
        code: 'TARGET_STAT_FAILED',
        message: `Cannot stat target file: ${errorMessage(error)}`,
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }
    if (targetFileStats && (targetFileStats.isSymbolicLink() || !targetFileStats.isFile())) {
      errors.push({
        file: rel,
        code: 'TARGET_NOT_REGULAR',
        message: 'The target path exists but is not a regular file.',
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }
    const targetBefore = targetFileStats ? fingerprintOf(targetFileStats) : undefined;
    let sourceHash;

    if (targetBefore) {
      const sourceUnchanged = !!previousEntry && sameFingerprint(sourceBefore, previousEntry.source);
      const targetUnchanged = !!previousEntry && sameFingerprint(targetBefore, previousEntry.target);
      if (sourceUnchanged && targetUnchanged) {
        unchanged += 1;
        nextFiles.set(rel, {
          source: { ...sourceBefore },
          target: { ...targetBefore },
        });
        continue;
      }

      if (sourceBefore.size === targetBefore.size) {
        let targetHash;
        try {
          sourceHash = await sha256File(file.sourcePath);
          targetHash = await sha256File(targetPath);
        } catch (error) {
          errors.push({
            file: rel,
            code: 'HASH_FAILED',
            message: `Cannot compare file contents: ${errorMessage(error)}`,
          });
          if (previousEntry) {
            nextFiles.set(rel, previousEntry);
          }
          continue;
        }
        if (sourceHash === targetHash) {
          // Identical bytes are always accepted, whatever the baseline says.
          unchanged += 1;
          nextFiles.set(rel, {
            source: { ...sourceBefore },
            target: { ...targetBefore },
          });
          continue;
        }
      }

      let conflictCode;
      if (previousEntry) {
        if (!targetUnchanged) {
          conflictCode = sourceUnchanged ? 'REMOTE_CHANGED' : 'REMOTE_DIVERGED';
        }
        // target unchanged since baseline => overwrite with the source.
      } else if (targetBefore.size >= sourceBefore.size) {
        conflictCode = 'REMOTE_NOT_OLDER';
      }
      if (conflictCode) {
        conflicts.push({
          code: conflictCode,
          file: rel,
          message: CONFLICT_MESSAGES[conflictCode](rel),
        });
        if (previousEntry) {
          nextFiles.set(rel, previousEntry);
        }
        continue;
      }
    }
    // Fall through to an atomic copy: target missing, target unchanged since
    // baseline, or a no-baseline target that is strictly older/smaller.

    const tempPath = createTempPath(targetPath, tempStamp);
    let copyInfo;
    try {
      await ensureTargetParent(targetRoot, file.parts, realTargetRoot);
      copyInfo = await copyFileToTemp({ sourcePath: file.sourcePath, tempPath, signal });
    } catch (error) {
      if (isAbortError(error)) {
        aborted = true;
        errors.push({
          file: rel,
          code: 'ABORTED',
          message: 'Session file sync aborted while copying.',
        });
        if (previousEntry) {
          nextFiles.set(rel, previousEntry);
        }
        break;
      }
      const code = error && error.code === 'TARGET_PATH_BLOCKED' ? 'TARGET_PATH_BLOCKED' : 'COPY_FAILED';
      errors.push({
        file: rel,
        code,
        message: `Cannot copy session file: ${errorMessage(error)}`,
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }

    if (signal?.aborted) {
      await removeFileQuietly(tempPath);
      aborted = true;
      errors.push({
        file: rel,
        code: 'ABORTED',
        message: 'Session file sync aborted before committing the copy.',
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      break;
    }

    let sourceAfter;
    try {
      sourceAfter = await lstatIfExists(file.sourcePath);
    } catch (error) {
      await removeFileQuietly(tempPath);
      errors.push({
        file: rel,
        code: 'SOURCE_STAT_FAILED',
        message: `Cannot re-stat source file after copying: ${errorMessage(error)}`,
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }
    if (
      !sourceAfter ||
      sourceAfter.isSymbolicLink() ||
      !sourceAfter.isFile() ||
      !sameFingerprint(sourceBefore, sourceAfter)
    ) {
      // Source was being written while we copied it: discard the temp copy,
      // report the file as skipped and keep its old baseline entry.
      await removeFileQuietly(tempPath);
      skipped.push(rel);
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }

    if (copyInfo.bytes !== sourceBefore.size) {
      await removeFileQuietly(tempPath);
      errors.push({
        file: rel,
        code: 'COPY_VERIFY_FAILED',
        message: `Copied ${copyInfo.bytes} bytes but the source file was ${sourceBefore.size} bytes.`,
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }
    if (sourceHash !== undefined && copyInfo.hash !== sourceHash) {
      await removeFileQuietly(tempPath);
      errors.push({
        file: rel,
        code: 'COPY_VERIFY_FAILED',
        message: 'The copied bytes do not match the source content read before copying.',
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }

    try {
      await renameWithRetry(tempPath, targetPath);
    } catch (error) {
      await removeFileQuietly(tempPath);
      errors.push({
        file: rel,
        code: 'COPY_FAILED',
        message: `Cannot move temporary copy into place: ${errorMessage(error)}`,
      });
      if (previousEntry) {
        nextFiles.set(rel, previousEntry);
      }
      continue;
    }

    let targetAfter;
    try {
      targetAfter = await lstatIfExists(targetPath);
    } catch {
      targetAfter = undefined;
    }
    if (!targetAfter || !targetAfter.isFile()) {
      targetAfter = copyInfo.tempStat;
    }
    copied.push(rel);
    nextFiles.set(rel, {
      source: { size: sourceAfter.size, mtimeMs: sourceAfter.mtimeMs },
      target: { size: targetAfter.size, mtimeMs: targetAfter.mtimeMs },
    });
  }

  if (aborted && !errors.some((entry) => entry.code === 'ABORTED')) {
    errors.push({
      file: '',
      code: 'ABORTED',
      message: 'Session file sync aborted.',
    });
  }
  if (aborted || !enumerationComplete) {
    // Do not forget baseline entries for files we could not process.
    for (const [rel, entry] of previous.files) {
      if (!nextFiles.has(rel)) {
        nextFiles.set(rel, entry);
      }
    }
  }

  return buildResult({
    copied,
    skipped,
    unchanged,
    conflicts,
    errors,
    baseline: { files: Object.fromEntries(nextFiles) },
  });
}
