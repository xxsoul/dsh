/**
 * Workspace rules for importing roaming sessions.
 *
 * DSH workspace titles are display names and may be duplicated locally. The
 * roaming store keys its directory by the title's SM3 hash, with DSH's default
 * workspace fixed to `dsh-default-workspace`. Consequently:
 * - a local workspace whose title is the reserved directory name
 *   `dsh-default-workspace` (case-insensitive) cannot be enabled for roaming;
 * - a workspace whose title is not unique across local workspaces cannot be
 *   enabled for roaming;
 * - a roaming session resolves to the local workspace(s) whose title matches
 *   the remote workspace name, except that a remote default workspace only
 *   matches local workspaces titled `default-workspace`.
 *
 * All title comparisons are exact strings. Expected failures throw
 * {@link RoamingError} with stable codes (`WORKSPACE_NAME_RESERVED`,
 * `WORKSPACE_NAME_DUPLICATE`, `PATH_IN_USE` plus the supplementary workspace
 * codes declared in this module).
 *
 * @module session-raoming/import/workspaces
 */
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { RoamingError } from '../core/errors.js'
import {
  DEFAULT_WORKSPACE_TITLE,
  isDefaultWorkspaceTitle,
  isReservedWorkspaceName,
  workspaceDirName,
} from '../core/layout.js'

/** Describe an unknown thrown value without leaking a stack. */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Require the DSH workspace registry on the host context. */
function requireWorkspaceRegistry(ctx) {
  const registry = ctx?.workspaceRegistry
  if (registry === undefined || registry === null || typeof registry !== 'object') {
    throw new RoamingError(
      'WORKSPACE_REGISTRY_UNAVAILABLE',
      'the DSH workspaceRegistry service is required to resolve workspaces',
    )
  }
  return registry
}

/** Require one callable method on an object, with a stable failure code. */
function requireMethod(target, name, what) {
  if (target === undefined || target === null || typeof target[name] !== 'function') {
    throw new RoamingError(
      'WORKSPACE_REGISTRY_UNAVAILABLE',
      `the DSH workspaceRegistry service does not provide ${what}`,
    )
  }
  return target[name].bind(target)
}

/**
 * Read the main directory a workspace's sessions start in.
 *
 * @param {object} ctx - host context with `workspaceRegistry`.
 * @param {object} workspace - workspace entity (`defaultEnvironmentId`, ...).
 * @returns {string} the environment's main directory (absolute path).
 * @throws {RoamingError} `WORKSPACE_ENVIRONMENT_MISSING` when the workspace has
 *   no resolvable default environment.
 */
export function workspacePath(ctx, workspace) {
  const registry = requireWorkspaceRegistry(ctx)
  const environments = registry.environments
  if (environments === undefined || environments === null
    || typeof environments.mainDirectory !== 'function') {
    throw new RoamingError(
      'WORKSPACE_REGISTRY_UNAVAILABLE',
      'the DSH workspaceRegistry service does not provide environments.mainDirectory',
    )
  }
  const environmentId = workspace?.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId.length === 0) {
    throw new RoamingError(
      'WORKSPACE_ENVIRONMENT_MISSING',
      `workspace '${String(workspace?.id)}' has no default environment`,
      { workspaceId: workspace?.id ?? null },
    )
  }
  let directory
  try {
    directory = environments.mainDirectory(environmentId)
  } catch (error) {
    throw new RoamingError(
      'WORKSPACE_ENVIRONMENT_MISSING',
      `workspace '${String(workspace?.id)}' default environment '${environmentId}' cannot be resolved: ${describeError(error)}`,
      { workspaceId: workspace?.id ?? null, environmentId, reason: describeError(error) },
    )
  }
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new RoamingError(
      'WORKSPACE_ENVIRONMENT_MISSING',
      `workspace '${String(workspace?.id)}' default environment '${environmentId}' has no main directory`,
      { workspaceId: workspace?.id ?? null, environmentId },
    )
  }
  return directory
}

/**
 * Read the roaming-relevant facts about one local workspace.
 *
 * `isDefaultWorkspace` is derived from the local title (`default-workspace` is
 * DSH's default workspace); `workspaceDirName` is the fixed default directory
 * for that workspace and the SM3 hash of the title for every other one.
 *
 * @param {object} ctx - host context with `workspaceRegistry`.
 * @param {object} workspace - workspace entity.
 * @returns {{
 *   workspaceId: string,
 *   title: string,
 *   path: string,
 *   isDefaultWorkspace: boolean,
 *   workspaceDirName: string,
 *   sessionIds: string[],
 * }} workspace info.
 * @throws {RoamingError} `WORKSPACE_NAME_RESERVED` for a non-default workspace
 *   using the reserved directory name, or `WORKSPACE_ENVIRONMENT_MISSING`.
 */
export function workspaceToInfo(ctx, workspace) {
  if (workspace === undefined || workspace === null || typeof workspace !== 'object') {
    throw new RoamingError('WORKSPACE_NOT_FOUND', 'the workspace does not exist')
  }
  const workspaceId = workspace.id
  const title = workspace.title
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    throw new RoamingError('WORKSPACE_NOT_FOUND', 'the workspace has no id')
  }
  if (typeof title !== 'string') {
    throw new RoamingError('WORKSPACE_NOT_FOUND', `workspace '${workspaceId}' has no title`, { workspaceId })
  }
  if (title.length === 0) {
    throw new RoamingError(
      'WORKSPACE_NAME_INVALID',
      `workspace '${workspaceId}' has an empty title; give it a name before using it for roaming`,
      { workspaceId, title },
    )
  }
  const isDefaultWorkspace = isDefaultWorkspaceTitle(title)
  if (!isDefaultWorkspace && isReservedWorkspaceName(title)) {
    throw new RoamingError(
      'WORKSPACE_NAME_RESERVED',
      `workspace '${title}' uses the reserved DSH default-workspace directory name; rename the workspace first`,
      { workspaceId, title },
    )
  }
  let dirName
  try {
    dirName = workspaceDirName(title, isDefaultWorkspace)
  } catch (error) {
    throw new RoamingError(
      'WORKSPACE_NAME_RESERVED',
      `workspace '${title}' cannot be mapped to a roaming directory: ${describeError(error)}`,
      { workspaceId, title },
    )
  }
  return {
    workspaceId,
    title,
    path: workspacePath(ctx, workspace),
    isDefaultWorkspace,
    workspaceDirName: dirName,
    sessionIds: Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : [],
  }
}

/**
 * Validate that a local workspace may be enabled for roaming and return its info.
 *
 * Rejects a non-default workspace titled `dsh-default-workspace`
 * (case-insensitive) with `WORKSPACE_NAME_RESERVED`, and any workspace whose
 * title is shared by another local workspace with `WORKSPACE_NAME_DUPLICATE`.
 *
 * @param {object} ctx - host context with `workspaceRegistry`.
 * @param {object} workspace - workspace entity.
 * @returns {ReturnType<typeof workspaceToInfo>} the validated workspace info.
 * @throws {RoamingError} `WORKSPACE_NAME_RESERVED` or `WORKSPACE_NAME_DUPLICATE`.
 */
export function validateWorkspaceForRoaming(ctx, workspace) {
  const info = workspaceToInfo(ctx, workspace)
  const registry = requireWorkspaceRegistry(ctx)
  const list = requireMethod(registry, 'list', 'workspaceRegistry.list')()
  if (!Array.isArray(list)) {
    throw new RoamingError('WORKSPACE_REGISTRY_UNAVAILABLE', 'workspaceRegistry.list() did not return an array')
  }
  const matches = list.filter(item => item?.title === info.title)
  if (matches.length > 1) {
    throw new RoamingError(
      'WORKSPACE_NAME_DUPLICATE',
      `workspace title '${info.title}' is not unique across local workspaces; rename one of them before enabling roaming`,
      {
        workspaceId: info.workspaceId,
        title: info.title,
        workspaceIds: matches.map(item => item.id),
      },
    )
  }
  return info
}

/**
 * Find the local workspaces a roaming workspace resolves to.
 *
 * A remote default workspace matches only local workspaces titled
 * `default-workspace`; any other remote workspace matches local workspaces
 * whose title equals the remote name exactly. Nothing is created or written.
 *
 * @param {object} ctx - host context with `workspaceRegistry`.
 * @param {string} workspaceName - remote workspace title (metadata `workspace.name`).
 * @param {boolean} isDefaultWorkspace - remote metadata `workspace.isDefault`.
 * @returns {ReturnType<typeof workspaceToInfo>[]} matching workspace infos in
 *   registry order (empty when none match).
 * @throws {RoamingError} `WORKSPACE_NAME_RESERVED` for a non-default remote
 *   workspace using the reserved directory name.
 */
export function findWorkspaceCandidates(ctx, workspaceName, isDefaultWorkspace) {
  if (typeof workspaceName !== 'string') {
    throw new TypeError('findWorkspaceCandidates: workspaceName must be a string')
  }
  const isDefault = isDefaultWorkspace === true
  if (!isDefault && isReservedWorkspaceName(workspaceName)) {
    throw new RoamingError(
      'WORKSPACE_NAME_RESERVED',
      `remote workspace '${workspaceName}' uses the reserved DSH default-workspace directory name`,
      { workspaceName },
    )
  }
  const registry = requireWorkspaceRegistry(ctx)
  const list = requireMethod(registry, 'list', 'workspaceRegistry.list')()
  if (!Array.isArray(list)) {
    throw new RoamingError('WORKSPACE_REGISTRY_UNAVAILABLE', 'workspaceRegistry.list() did not return an array')
  }
  const wantedTitle = isDefault ? DEFAULT_WORKSPACE_TITLE : workspaceName
  const candidates = []
  for (const workspace of list) {
    if (workspace?.title !== wantedTitle) continue
    candidates.push(workspaceToInfo(ctx, workspace))
  }
  return candidates
}

/**
 * Create or reuse the local workspace a roaming session should load into.
 *
 * The path must be an absolute existing directory. An existing workspace whose
 * main directory is that path is reused only when its title equals
 * `desiredTitle`; otherwise the call fails with `PATH_IN_USE` carrying the
 * conflicting workspace(s). A non-default `desiredTitle` equal to the reserved
 * directory name is rejected. After `workspaceRegistry.create(...)`, the
 * resulting title is verified again.
 *
 * @param {object} ctx - host context with `workspaceRegistry`.
 * @param {{ path: string, desiredTitle: string }} options - target directory and
 *   remote workspace title.
 * @returns {Promise<ReturnType<typeof workspaceToInfo>>} the created/reused workspace info.
 * @throws {RoamingError} `WORKSPACE_PATH_INVALID`, `WORKSPACE_NAME_RESERVED`, or
 *   `PATH_IN_USE` (details list the conflicting workspace ids/titles).
 */
export async function createWorkspaceForLoad(ctx, { path, desiredTitle } = {}) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new RoamingError('WORKSPACE_PATH_INVALID', 'the workspace path must be a non-empty string', {
      path: path ?? null,
      reason: 'not-a-string',
    })
  }
  if (typeof desiredTitle !== 'string' || desiredTitle.length === 0) {
    throw new TypeError('createWorkspaceForLoad: desiredTitle must be a non-empty string')
  }
  if (!isAbsolute(path)) {
    throw new RoamingError(
      'WORKSPACE_PATH_INVALID',
      `the workspace path '${path}' must be absolute`,
      { path, reason: 'not-absolute' },
    )
  }
  let stats
  try {
    stats = await stat(path)
  } catch (error) {
    throw new RoamingError(
      'WORKSPACE_PATH_INVALID',
      `the workspace path '${path}' does not exist or cannot be read: ${describeError(error)}`,
      { path, reason: error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'missing' : 'unreadable' },
    )
  }
  if (!stats.isDirectory()) {
    throw new RoamingError(
      'WORKSPACE_PATH_INVALID',
      `the workspace path '${path}' is not a directory`,
      { path, reason: 'not-a-directory' },
    )
  }
  const isDefaultWorkspace = isDefaultWorkspaceTitle(desiredTitle)
  if (!isDefaultWorkspace && isReservedWorkspaceName(desiredTitle)) {
    throw new RoamingError(
      'WORKSPACE_NAME_RESERVED',
      `the workspace title '${desiredTitle}' uses the reserved DSH default-workspace directory name`,
      { path, desiredTitle },
    )
  }

  const registry = requireWorkspaceRegistry(ctx)
  const findByMainDirectory = requireMethod(registry, 'findByMainDirectory', 'workspaceRegistry.findByMainDirectory')
  const create = requireMethod(registry, 'create', 'workspaceRegistry.create')

  let existing
  try {
    existing = await findByMainDirectory(path)
  } catch (error) {
    throw new RoamingError(
      'WORKSPACE_PATH_INVALID',
      `the workspace path '${path}' cannot be resolved: ${describeError(error)}`,
      { path, reason: 'unresolvable' },
    )
  }
  if (!Array.isArray(existing)) {
    throw new RoamingError(
      'WORKSPACE_REGISTRY_UNAVAILABLE',
      'workspaceRegistry.findByMainDirectory() did not return an array',
    )
  }
  if (existing.length > 0) {
    const conflicting = existing.filter(item => item?.title !== desiredTitle)
    if (conflicting.length > 0) {
      throw pathInUse(path, desiredTitle, existing)
    }
    return workspaceToInfo(ctx, existing[0])
  }

  const created = await create(path, desiredTitle)
  if (created === undefined || created === null || typeof created !== 'object') {
    throw new RoamingError(
      'WORKSPACE_CREATE_FAILED',
      `workspaceRegistry.create() did not return a workspace for '${path}'`,
      { path, desiredTitle },
    )
  }
  if (created.title !== desiredTitle) {
    throw new RoamingError(
      'PATH_IN_USE',
      `the path '${path}' already starts the workspace '${String(created.title)}' (wanted '${desiredTitle}')`,
      {
        path,
        desiredTitle,
        workspaceId: created.id ?? null,
        existingTitle: created.title ?? null,
      },
    )
  }
  return workspaceToInfo(ctx, created)
}

/** Build the PATH_IN_USE error for one path with conflicting workspace titles. */
function pathInUse(path, desiredTitle, existing) {
  const described = existing.map(item => ({ workspaceId: item?.id ?? null, title: item?.title ?? null }))
  return new RoamingError(
    'PATH_IN_USE',
    `the path '${path}' already starts workspace '${String(described[0]?.title)}' (wanted '${desiredTitle}')`,
    {
      path,
      desiredTitle,
      workspaceId: described[0]?.workspaceId ?? null,
      existingTitle: described[0]?.title ?? null,
      existing: described,
    },
  )
}
