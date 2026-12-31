import { RoamingError } from './errors.js';
import {
  DEFAULT_WORKSPACE_DIR,
  isReservedWorkspaceName,
  isWorkspaceDirName,
  isValidSessionDirName,
} from './layout.js';
import { sm3Hex } from './sm3.js';
import { atomicWriteFile, ensureDir, readTextIfExists } from './files.js';
import { localStateDir, localStatePath } from './env.js';

const LOCAL_STATE_VERSION = 1;
const LOCAL_STATE_INVALID = 'LOCAL_STATE_INVALID';
const LAST_STATUSES = new Set(['ok', 'conflict', 'error', 'skipped']);

/**
 * @param {string} message
 * @returns {RoamingError}
 */
function invalidState(message) {
  return new RoamingError(LOCAL_STATE_INVALID, message);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {string}
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isIsoDateString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !Number.isNaN(Date.parse(value));
}

/**
 * @param {Record<string, any>} binding
 * @param {string} sessionId
 * @returns {void}
 */
function validateBinding(binding, sessionId) {
  if (!isPlainObject(binding)) {
    throw invalidState(`Local state binding for session "${sessionId}" must be an object.`);
  }
  const { workspaceId, workspaceName, workspaceDirName, isDefaultWorkspace, enabledAt } = binding;
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    throw invalidState(`Local state binding for session "${sessionId}" needs a workspaceId.`);
  }
  if (typeof workspaceName !== 'string' || workspaceName.length === 0) {
    throw invalidState(`Local state binding for session "${sessionId}" needs a workspaceName.`);
  }
  if (typeof isDefaultWorkspace !== 'boolean') {
    throw invalidState(`Local state binding for session "${sessionId}" needs a boolean isDefaultWorkspace.`);
  }
  if (typeof workspaceDirName !== 'string' || !isWorkspaceDirName(workspaceDirName)) {
    throw invalidState(`Local state binding for session "${sessionId}" has an invalid workspaceDirName.`);
  }
  if (isDefaultWorkspace) {
    if (workspaceDirName !== DEFAULT_WORKSPACE_DIR) {
      throw invalidState(`Default workspace binding for session "${sessionId}" must use dsh-default-workspace.`);
    }
  } else {
    if (isReservedWorkspaceName(workspaceName)) {
      throw invalidState(`Local state binding for session "${sessionId}" uses a reserved workspace name.`);
    }
    if (workspaceDirName !== sm3Hex(workspaceName)) {
      throw invalidState(`Local state binding for session "${sessionId}" has a workspaceDirName that does not match its workspaceName.`);
    }
  }
  if (!isIsoDateString(enabledAt)) {
    throw invalidState(`Local state binding for session "${sessionId}" needs an ISO enabledAt.`);
  }
  if (binding.lastSyncAt !== undefined && !isIsoDateString(binding.lastSyncAt)) {
    throw invalidState(`Local state binding for session "${sessionId}" has an invalid lastSyncAt.`);
  }
  if (binding.lastStatus !== undefined && !LAST_STATUSES.has(binding.lastStatus)) {
    throw invalidState(`Local state binding for session "${sessionId}" has an invalid lastStatus.`);
  }
  if (binding.lastMessage !== undefined && typeof binding.lastMessage !== 'string') {
    throw invalidState(`Local state binding for session "${sessionId}" has a non-string lastMessage.`);
  }
  if (
    binding.baseline !== undefined &&
    binding.baseline !== null &&
    !isPlainObject(binding.baseline)
  ) {
    throw invalidState(`Local state binding for session "${sessionId}" has an invalid baseline.`);
  }
}

/**
 * @param {unknown} state
 * @returns {void}
 */
function validateState(state) {
  if (!isPlainObject(state)) {
    throw invalidState('Local state must be a JSON object.');
  }
  if (state.version !== LOCAL_STATE_VERSION) {
    throw invalidState(`Unsupported local state version: ${String(state.version)}`);
  }
  if (!isPlainObject(state.bindings)) {
    throw invalidState('Local state bindings must be an object.');
  }
  for (const [methodId, sessions] of Object.entries(state.bindings)) {
    if (methodId.length === 0) {
      throw invalidState('Local state method ids must be non-empty strings.');
    }
    if (!isPlainObject(sessions)) {
      throw invalidState(`Local state bindings for method "${methodId}" must be an object.`);
    }
    for (const [sessionId, binding] of Object.entries(sessions)) {
      if (!isValidSessionDirName(sessionId)) {
        throw invalidState(`Local state contains an invalid session id: ${sessionId}`);
      }
      validateBinding(binding, sessionId);
    }
  }
}

/**
 * A fresh empty local state.
 *
 * @returns {{ version: number, bindings: Record<string, Record<string, object>> }}
 */
export function emptyState() {
  return { version: LOCAL_STATE_VERSION, bindings: {} };
}

/**
 * Serialize local state as 2-space JSON with a trailing newline.
 *
 * @param {object} state
 * @returns {string}
 */
export function serializeLocalState(state) {
  return `${JSON.stringify(state, null, 2)}\n`;
}

/**
 * Parse and validate local state. Unknown extra fields are preserved.
 * Any syntax/schema/workspace-consistency problem throws RoamingError
 * `LOCAL_STATE_INVALID`.
 *
 * @param {string} text
 * @returns {object}
 */
export function parseLocalState(text) {
  if (typeof text !== 'string') {
    throw invalidState('Local state must be JSON text.');
  }
  let state;
  try {
    state = JSON.parse(stripBom(text));
  } catch (error) {
    throw invalidState(`Local state is not valid JSON: ${error.message}`);
  }
  validateState(state);
  return state;
}

/**
 * Read local state. A missing file yields emptyState(); a corrupt file throws
 * RoamingError `LOCAL_STATE_INVALID`.
 *
 * @param {string} dshHome
 * @returns {Promise<object>}
 */
export async function readLocalState(dshHome) {
  const text = await readTextIfExists(localStatePath(dshHome));
  if (text === undefined) {
    return emptyState();
  }
  return parseLocalState(text);
}

/**
 * Validate and atomically write local state (same-directory temp + fsync +
 * rename). Invalid state throws before anything is written.
 *
 * @param {string} dshHome
 * @param {object} state
 * @returns {Promise<void>}
 */
export async function writeLocalState(dshHome, state) {
  const text = serializeLocalState(state);
  parseLocalState(text);
  await ensureDir(localStateDir(dshHome));
  await atomicWriteFile(localStatePath(dshHome), text);
}
