import fs from 'node:fs';
import path from 'node:path';
import { RoamingError } from './errors.js';
import { sm3Hex } from './sm3.js';

/** Stored title of DSH's default workspace (displayed as "默认工作区"). */
export const DEFAULT_WORKSPACE_TITLE = 'default-workspace';
/** Fixed roaming directory name of DSH's default workspace. */
export const DEFAULT_WORKSPACE_DIR = 'dsh-default-workspace';
/** Plugin-owned session metadata file. */
export const SESSION_META_FILE = '.dsh-roaming.json';
/** Plugin-owned workspace path CSV file. */
export const WORKSPACE_PATHS_FILE = 'workspace-paths.csv';
/** Top-level attachment directory inside a method root. */
export const ATTACHMENTS_DIR = 'attachments';
/** Versioned attachment directory inside ATTACHMENTS_DIR. */
export const ATTACHMENTS_VERSION_DIR = 'v1';
/** Areas merged inside an attachment v1 root. */
export const ATTACHMENT_AREAS = Object.freeze(['objects', 'files', 'file-objects']);
/**
 * Prefix of temporary files created by the plugin. Session sync ignores these
 * at every level; every writer removes its own temp file on failure.
 */
export const ROAMING_TEMP_PREFIX = '.dsh-roaming.tmp-';

const HASH_DIR_PATTERN = /^[0-9a-f]{64}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const INVALID_SEGMENT_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/;

/**
 * True only for the exact stored title of DSH's default workspace.
 *
 * @param {string} title
 * @returns {boolean}
 */
export function isDefaultWorkspaceTitle(title) {
  return typeof title === 'string' && title === DEFAULT_WORKSPACE_TITLE;
}

/**
 * True when a workspace title would collide with the fixed default-workspace
 * directory name (compared case-insensitively).
 *
 * @param {string} title
 * @returns {boolean}
 */
export function isReservedWorkspaceName(title) {
  return (
    typeof title === 'string' &&
    title.toLowerCase() === DEFAULT_WORKSPACE_DIR.toLowerCase()
  );
}

/**
 * Derive the roaming directory name of a workspace. The default workspace is
 * fixed to `dsh-default-workspace`; every other workspace uses `sm3(title)`.
 *
 * @param {string} title
 * @param {boolean} isDefault
 * @returns {string}
 * @throws {RoamingError} WORKSPACE_NAME_RESERVED for a non-default workspace
 *   whose title equals the reserved directory name.
 */
export function workspaceDirName(title, isDefault) {
  if (typeof title !== 'string' || title.length === 0) {
    throw new TypeError('Workspace title must be a non-empty string.');
  }
  if (isDefault) {
    return DEFAULT_WORKSPACE_DIR;
  }
  if (isReservedWorkspaceName(title)) {
    throw new RoamingError(
      'WORKSPACE_NAME_RESERVED',
      `Workspace title "${title}" is reserved; rename the workspace before enabling session roaming.`,
      { title },
    );
  }
  return sm3Hex(title);
}

/**
 * True when `name` is a directory name produced by `workspaceDirName`.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isWorkspaceDirName(name) {
  return typeof name === 'string' && (name === DEFAULT_WORKSPACE_DIR || HASH_DIR_PATTERN.test(name));
}

/**
 * True when `id` is safe to use as a single session directory segment on both
 * Windows and POSIX: no separators, no control or Windows-invalid characters,
 * no trailing dot/space, not a dot segment and not a reserved device name.
 *
 * @param {string} id
 * @returns {boolean}
 */
export function isValidSessionDirName(id) {
  if (typeof id !== 'string') {
    return false;
  }
  if (id.length === 0 || id.length > 255) {
    return false;
  }
  if (id === '.' || id === '..') {
    return false;
  }
  if (id !== id.trim()) {
    return false;
  }
  if (id.endsWith('.')) {
    return false;
  }
  if (INVALID_SEGMENT_CHARS.test(id)) {
    return false;
  }
  const base = id.split('.')[0];
  if (WINDOWS_RESERVED_NAME.test(base)) {
    return false;
  }
  return true;
}

/**
 * @param {string} workspaceDir
 * @returns {void}
 */
function assertWorkspaceDir(workspaceDir) {
  if (!isWorkspaceDirName(workspaceDir)) {
    throw new RoamingError(
      'WORKSPACE_DIR_INVALID',
      `Invalid workspace roaming directory name: ${String(workspaceDir)}`,
    );
  }
}

/**
 * @param {string} sessionId
 * @returns {void}
 */
function assertSessionId(sessionId) {
  if (!isValidSessionDirName(sessionId)) {
    throw new RoamingError(
      'SESSION_ID_INVALID',
      `Invalid session id for a roaming directory: ${String(sessionId)}`,
    );
  }
}

/**
 * `<methodRoot>/<workspaceDir>`
 *
 * @param {string} methodRoot
 * @param {string} workspaceDir
 * @returns {string}
 */
export function workspaceDataDir(methodRoot, workspaceDir) {
  assertWorkspaceDir(workspaceDir);
  return path.join(methodRoot, workspaceDir);
}

/**
 * `<methodRoot>/<workspaceDir>/<sessionId>`
 *
 * @param {string} methodRoot
 * @param {string} workspaceDir
 * @param {string} sessionId
 * @returns {string}
 */
export function sessionDataDir(methodRoot, workspaceDir, sessionId) {
  assertWorkspaceDir(workspaceDir);
  assertSessionId(sessionId);
  return path.join(methodRoot, workspaceDir, sessionId);
}

/**
 * `<methodRoot>/attachments/v1`
 *
 * @param {string} methodRoot
 * @returns {string}
 */
export function attachmentDataDir(methodRoot) {
  return path.join(methodRoot, ATTACHMENTS_DIR, ATTACHMENTS_VERSION_DIR);
}

/**
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
function isLexicallyInside(parent, child) {
  const relative = path.relative(parent, child);
  if (relative === '') {
    return false;
  }
  if (path.isAbsolute(relative)) {
    return false;
  }
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return false;
  }
  return true;
}

/**
 * Resolve `value` to its canonical path, resolving symbolic links/junctions in
 * the longest existing prefix and re-attaching the missing tail. If `value`
 * does not exist yet this still produces a canonical absolute path.
 *
 * @param {string} value
 * @returns {string}
 */
function canonicalPath(value) {
  const resolved = path.resolve(value);
  const missing = [];
  let current = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return missing.length === 0 ? real : path.join(real, ...missing.slice().reverse());
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Canonical containment test: `child` must be strictly inside `parent`
 * (the same path is not "inside"). Both paths are canonicalized (symbolic
 * links and Windows junctions resolved through the longest existing prefix)
 * and compared with `path.relative`, replacing the prefix-string hack. A link
 * pointing outside is rejected; a path that does not exist yet is resolved
 * through its existing ancestor.
 *
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isPathInside(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string' || parent === '' || child === '') {
    return false;
  }
  let canonicalParent;
  let canonicalChild;
  try {
    canonicalParent = canonicalPath(parent);
    canonicalChild = canonicalPath(child);
  } catch {
    canonicalParent = path.resolve(parent);
    canonicalChild = path.resolve(child);
  }
  return isLexicallyInside(canonicalParent, canonicalChild);
}
