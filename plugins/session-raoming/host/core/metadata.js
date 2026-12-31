import { RoamingError } from './errors.js';
import {
  DEFAULT_WORKSPACE_DIR,
  isReservedWorkspaceName,
  isWorkspaceDirName,
  isValidSessionDirName,
  workspaceDirName as deriveWorkspaceDirName,
} from './layout.js';
import { sm3Hex } from './sm3.js';

/** Marker written into every `.dsh-roaming.json`. */
export const METADATA_KIND = 'dsh-session-roaming';
/** Only supported schema version of `.dsh-roaming.json`. */
export const METADATA_SCHEMA_VERSION = 1;

const INVALID_METADATA_CODE = 'REMOTE_METADATA_INVALID';

/**
 * @param {string} message
 * @param {unknown} [details]
 * @returns {RoamingError}
 */
function invalidMetadata(message, details = undefined) {
  return new RoamingError(INVALID_METADATA_CODE, message, details);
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
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function toIsoString(value, label) {
  let date;
  if (value === undefined || value === null) {
    date = new Date();
  } else if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value);
  } else if (typeof value === 'string') {
    date = new Date(value);
  } else {
    throw invalidMetadata(`Session metadata ${label} must be a valid date.`);
  }
  if (Number.isNaN(date.getTime())) {
    throw invalidMetadata(`Session metadata ${label} must be a valid date.`);
  }
  return date.toISOString();
}

/**
 * Derive a workspace directory name, converting layout's reserved-name error
 * into the metadata error code used by parse/update.
 *
 * @param {string} name
 * @param {boolean} isDefault
 * @returns {string}
 */
function deriveDirName(name, isDefault) {
  try {
    return deriveWorkspaceDirName(name, isDefault);
  } catch (error) {
    if (error instanceof RoamingError) {
      throw invalidMetadata(error.message, error.details);
    }
    throw error;
  }
}

/**
 * Validate and normalize a metadata object. Marker, schema version, session
 * id and workspace name/hash consistency are mandatory; an absent
 * sourceDevice/title is accepted (as empty) so the load flow can fall back to
 * the CSV machine or `未知设备`. Absent timestamps remain absent.
 *
 * @param {unknown} raw
 * @returns {object}
 */
function normalizeMetadata(raw) {
  if (!isPlainObject(raw)) {
    throw invalidMetadata('Session metadata must be a JSON object.');
  }
  if (raw.kind !== METADATA_KIND) {
    throw invalidMetadata('Session metadata kind is not "dsh-session-roaming".');
  }
  if (raw.schemaVersion !== METADATA_SCHEMA_VERSION) {
    throw invalidMetadata(`Unsupported session metadata schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (!isValidSessionDirName(raw.sessionId)) {
    throw invalidMetadata('Session metadata has an invalid sessionId.');
  }
  const workspace = raw.workspace;
  if (!isPlainObject(workspace)) {
    throw invalidMetadata('Session metadata workspace is missing.');
  }
  const { name, isDefault, dirName } = workspace;
  if (typeof name !== 'string' || name.length === 0) {
    throw invalidMetadata('Session metadata workspace.name must be a non-empty string.');
  }
  if (typeof isDefault !== 'boolean') {
    throw invalidMetadata('Session metadata workspace.isDefault must be a boolean.');
  }
  if (typeof dirName !== 'string' || !isWorkspaceDirName(dirName)) {
    throw invalidMetadata('Session metadata workspace.dirName is not a valid roaming directory name.');
  }
  if (isDefault) {
    if (dirName !== DEFAULT_WORKSPACE_DIR) {
      throw invalidMetadata('Default workspace metadata must use the dsh-default-workspace directory.');
    }
  } else {
    if (isReservedWorkspaceName(name)) {
      throw invalidMetadata('Session metadata uses a reserved workspace title for a non-default workspace.');
    }
    if (dirName !== sm3Hex(name)) {
      throw invalidMetadata('Session metadata workspace.dirName does not match the hash of workspace.name.');
    }
  }

  const sourceDevice = raw.sourceDevice === undefined ? '' : raw.sourceDevice;
  if (typeof sourceDevice !== 'string') {
    throw invalidMetadata('Session metadata sourceDevice must be a string.');
  }
  const title = raw.title === undefined ? '' : raw.title;
  if (typeof title !== 'string') {
    throw invalidMetadata('Session metadata title must be a string.');
  }

  const normalized = {
    schemaVersion: METADATA_SCHEMA_VERSION,
    kind: METADATA_KIND,
    sessionId: raw.sessionId,
    workspace: { name, isDefault, dirName },
    sourceDevice,
    title,
  };
  if (raw.enabledAt !== undefined) {
    if (!isIsoDateString(raw.enabledAt)) {
      throw invalidMetadata('Session metadata enabledAt must be an ISO-8601 string.');
    }
    normalized.enabledAt = raw.enabledAt;
  }
  if (raw.updatedAt !== undefined) {
    if (!isIsoDateString(raw.updatedAt)) {
      throw invalidMetadata('Session metadata updatedAt must be an ISO-8601 string.');
    }
    normalized.updatedAt = raw.updatedAt;
  }
  return normalized;
}

/**
 * Create mandatory session metadata for a newly enabled session.
 *
 * @param {object} input
 * @param {string} input.sessionId
 * @param {string} input.workspaceName
 * @param {boolean} input.isDefaultWorkspace
 * @param {string} [input.workspaceDirName] derived from workspaceName when omitted
 * @param {string} input.sourceDevice
 * @param {string} [input.title]
 * @param {string | number | Date} [input.enabledAt]
 * @param {string | number | Date} [input.now]
 * @returns {object}
 */
export function createSessionMetadata({
  sessionId,
  workspaceName,
  isDefaultWorkspace,
  workspaceDirName,
  sourceDevice,
  title = '',
  enabledAt,
  now,
} = {}) {
  if (typeof workspaceName !== 'string' || workspaceName.length === 0) {
    throw invalidMetadata('workspaceName must be a non-empty string.');
  }
  if (typeof isDefaultWorkspace !== 'boolean') {
    throw invalidMetadata('isDefaultWorkspace must be a boolean.');
  }
  if (typeof sourceDevice !== 'string' || sourceDevice.trim().length === 0) {
    throw invalidMetadata('sourceDevice must be a non-empty string.');
  }
  if (typeof title !== 'string') {
    throw invalidMetadata('title must be a string.');
  }
  const nowIso = toIsoString(now, 'now');
  const enabledIso = enabledAt === undefined ? nowIso : toIsoString(enabledAt, 'enabledAt');
  const dirName =
    workspaceDirName === undefined
      ? deriveDirName(workspaceName, isDefaultWorkspace)
      : workspaceDirName;
  if (typeof dirName !== 'string') {
    throw invalidMetadata('workspaceDirName must be a string.');
  }

  return normalizeMetadata({
    schemaVersion: METADATA_SCHEMA_VERSION,
    kind: METADATA_KIND,
    sessionId,
    workspace: {
      name: workspaceName,
      isDefault: isDefaultWorkspace,
      dirName,
    },
    sourceDevice,
    title,
    enabledAt: enabledIso,
    updatedAt: nowIso,
  });
}

/**
 * Parse and validate `.dsh-roaming.json` text. Any mismatch / malformed JSON
 * throws RoamingError `REMOTE_METADATA_INVALID`.
 *
 * @param {string | Uint8Array} text
 * @returns {object}
 */
export function parseSessionMetadata(text) {
  let source;
  if (typeof text === 'string') {
    source = text;
  } else if (text instanceof Uint8Array) {
    source = Buffer.from(text.buffer, text.byteOffset, text.byteLength).toString('utf8');
  } else {
    throw invalidMetadata('Session metadata must be JSON text.');
  }
  let raw;
  try {
    raw = JSON.parse(stripBom(source));
  } catch (error) {
    throw invalidMetadata(`Session metadata is not valid JSON: ${error.message}`);
  }
  return normalizeMetadata(raw);
}

/**
 * Return a copy of `meta` with the allowed patch applied. Only `title`,
 * `sourceDevice` and workspace information may change; `enabledAt`,
 * `sessionId`, `kind` and `schemaVersion` are always preserved. `updatedAt`
 * is stamped from `now`. Workspace info can be supplied as a
 * `{ name | workspaceName, isDefault | isDefaultWorkspace,
 * dirName | workspaceDirName }` object in `patch.workspace`, or as the
 * top-level `workspaceName`, `isDefaultWorkspace`, `workspaceDirName` fields.
 * When the workspace name/default flag changes without an explicit dirName,
 * the dirName is re-derived; an explicit dirName must be consistent.
 *
 * @param {object} meta
 * @param {object} [patch]
 * @param {string | number | Date} [now]
 * @returns {object}
 */
export function updateSessionMetadata(meta, patch = {}, now = Date.now()) {
  const current = normalizeMetadata(meta);
  if (patch === undefined || patch === null) {
    patch = {};
  }
  if (!isPlainObject(patch)) {
    throw invalidMetadata('Session metadata patch must be an object.');
  }

  let title = current.title;
  if (patch.title !== undefined) {
    if (typeof patch.title !== 'string') {
      throw invalidMetadata('Session metadata title must be a string.');
    }
    title = patch.title;
  }
  let sourceDevice = current.sourceDevice;
  if (patch.sourceDevice !== undefined) {
    if (typeof patch.sourceDevice !== 'string') {
      throw invalidMetadata('Session metadata sourceDevice must be a string.');
    }
    sourceDevice = patch.sourceDevice;
  }

  let name = current.workspace.name;
  let isDefault = current.workspace.isDefault;
  let dirName = current.workspace.dirName;
  let workspaceTouched = false;
  let dirSpecified = false;

  const assignWorkspaceName = (value) => {
    if (typeof value !== 'string' || value.length === 0) {
      throw invalidMetadata('Session metadata workspace name must be a non-empty string.');
    }
    name = value;
    workspaceTouched = true;
  };
  const assignWorkspaceDefault = (value) => {
    if (typeof value !== 'boolean') {
      throw invalidMetadata('Session metadata workspace.isDefault must be a boolean.');
    }
    isDefault = value;
    workspaceTouched = true;
  };
  const assignWorkspaceDir = (value) => {
    if (typeof value !== 'string') {
      throw invalidMetadata('Session metadata workspace dirName must be a string.');
    }
    dirName = value;
    workspaceTouched = true;
    dirSpecified = true;
  };

  if (patch.workspace !== undefined) {
    if (!isPlainObject(patch.workspace)) {
      throw invalidMetadata('Session metadata workspace patch must be an object.');
    }
    const workspacePatch = patch.workspace;
    if (workspacePatch.name !== undefined) assignWorkspaceName(workspacePatch.name);
    if (workspacePatch.workspaceName !== undefined) assignWorkspaceName(workspacePatch.workspaceName);
    if (workspacePatch.isDefault !== undefined) assignWorkspaceDefault(workspacePatch.isDefault);
    if (workspacePatch.isDefaultWorkspace !== undefined) assignWorkspaceDefault(workspacePatch.isDefaultWorkspace);
    if (workspacePatch.dirName !== undefined) assignWorkspaceDir(workspacePatch.dirName);
    if (workspacePatch.workspaceDirName !== undefined) assignWorkspaceDir(workspacePatch.workspaceDirName);
  }
  if (patch.workspaceName !== undefined) assignWorkspaceName(patch.workspaceName);
  if (patch.isDefaultWorkspace !== undefined) assignWorkspaceDefault(patch.isDefaultWorkspace);
  if (patch.workspaceDirName !== undefined) assignWorkspaceDir(patch.workspaceDirName);

  if (workspaceTouched && !dirSpecified) {
    dirName = deriveDirName(name, isDefault);
  }

  const next = {
    schemaVersion: current.schemaVersion,
    kind: current.kind,
    sessionId: current.sessionId,
    workspace: { name, isDefault, dirName },
    sourceDevice,
    title,
    updatedAt: toIsoString(now, 'now'),
  };
  if (current.enabledAt !== undefined) {
    next.enabledAt = current.enabledAt;
  }
  return normalizeMetadata(next);
}

/**
 * Serialize metadata as 2-space JSON with a trailing newline.
 *
 * @param {object} meta
 * @returns {string}
 */
export function serializeSessionMetadata(meta) {
  const normalized = normalizeMetadata(meta);
  return `${JSON.stringify(normalized, null, 2)}\n`;
}
