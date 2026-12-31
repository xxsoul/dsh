/**
 * Session-roaming host service.
 *
 * Owns the configured method list, the machine-local enablement state, the per-method
 * timers, file/attachment synchronisation, and the operations behind the authenticated
 * HTTP route. All mutating work is serialized through one queue so a sync can never
 * race a disable/delete or another sync of the same data.
 */
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import {
  access, readdir, realpath, stat,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, parse as parsePath, resolve } from 'node:path'
import { setTimeout as sleepTimer } from 'node:timers/promises'

import { readConfiguredMethods, SUPPORTED_METHOD_TYPES } from './methods.js'
import { RoamingError } from './core/errors.js'
import {
  localAttachmentRoot, localStatePath, resolveDshHome,
} from './core/env.js'
import { hostDeviceName } from './core/device.js'
import {
  SESSION_META_FILE, WORKSPACE_PATHS_FILE, attachmentDataDir, isPathInside,
  isValidSessionDirName, isWorkspaceDirName, sessionDataDir, workspaceDataDir,
  workspaceDirName as computeWorkspaceDirName,
} from './core/layout.js'
import {
  parseWorkspacePathsCsv, upsertWorkspacePathCsv,
} from './core/csv.js'
import {
  createSessionMetadata, parseSessionMetadata, serializeSessionMetadata,
  updateSessionMetadata,
} from './core/metadata.js'
import {
  emptyState, readLocalState, writeLocalState,
} from './core/state.js'
import {
  atomicWriteFile, ensureDir, readTextIfExists, removeTree, statSafe,
} from './core/files.js'
import { syncSessionFiles } from './sync/session-files.js'
import { syncAttachmentStore } from './sync/attachments.js'
import {
  planLoadRoamedSession, importPlannedSession,
} from './import/load.js'
import {
  validateWorkspaceForRoaming, workspaceToInfo,
} from './import/workspaces.js'

const SHUTDOWN_BUDGET_MS = 3500
const METHOD_FIELDS = new Set(['name', 'intervalSeconds'])
const TYPE_ONEDRIVE = 'onedrive'

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function normalizePathForCompare(value) {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(a, b) {
  return normalizePathForCompare(a) === normalizePathForCompare(b)
}

function normalizeMethodName(value) {
  if (typeof value !== 'string') {
    throw new RoamingError('METHOD_NAME_INVALID', '漫游方式名称必须是字符串')
  }
  const name = value.trim()
  if (name.length === 0 || name.length > 80) {
    throw new RoamingError('METHOD_NAME_INVALID', '漫游方式名称不能为空，且不能超过 80 个字符')
  }
  return name
}

function validateIntervalSeconds(value) {
  if (!Number.isSafeInteger(value) || value < 10 || value > 3600) {
    throw new RoamingError('INTERVAL_OUT_OF_RANGE', '同步间隔必须是 10 到 3600 秒之间的整数')
  }
  return value
}

function validateMethodShape(method) {
  if (method === null || typeof method !== 'object') return undefined
  const id = typeof method.id === 'string' ? method.id : ''
  const name = typeof method.name === 'string' ? method.name.trim() : ''
  const type = method.type
  const directory = typeof method.directory === 'string' ? method.directory : ''
  const intervalSeconds = method.intervalSeconds
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) return undefined
  if (name.length === 0 || name.length > 80) return undefined
  if (!SUPPORTED_METHOD_TYPES.includes(type)) return undefined
  if (directory.length === 0 || !isAbsolute(directory)) return undefined
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 10 || intervalSeconds > 3600) return undefined
  return { id, name, type, directory, intervalSeconds }
}

function methodView(method) {
  return {
    id: method.id,
    name: method.name,
    type: method.type,
    directory: method.directory,
    intervalSeconds: method.intervalSeconds,
  }
}

/** Serialize one attachment outcome into the small shape the UI understands. */
function attachmentView(result) {
  if (!result || typeof result !== 'object') return undefined
  return {
    status: result.status,
    copied: result.copied ?? 0,
    skipped: result.skipped ?? 0,
    failed: result.failed ?? 0,
    errors: Array.isArray(result.errors) && result.errors.length > 0
      ? result.errors.slice(0, 20)
      : undefined,
  }
}

function attachmentWarningTexts(result, direction) {
  if (!result || !Array.isArray(result.errors) || result.errors.length === 0) return []
  return result.errors.slice(0, 20).map((entry) => {
    const label = direction === 'pull' ? '恢复附件失败' : '同步附件失败'
    return `${label}：${entry.file ? `${entry.file}: ` : ''}${entry.message}`
  })
}

export class SessionRoamingService {
  /**
   * @param {object} ctx - DSH Host context owning this plugin instance.
   * @param {object} config - Validated plugin config with a volatile `methods` reference.
   * @param {{ dshHome?: string, now?: () => number, shutdownBudgetMs?: number }} [options]
   */
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config
    this.dshHome = options.dshHome ?? resolveDshHome()
    this.now = options.now ?? (() => Date.now())
    this.shutdownBudgetMs = options.shutdownBudgetMs ?? SHUTDOWN_BUDGET_MS
    this.state = emptyState()
    this.methods = []
    this.warnings = []
    this.timers = new Map()
    this.timersStarted = false
    this.disposed = false
    this.activeOps = 0
    this.queue = Promise.resolve()
    this.disposePromise = undefined
    this.methodsSignature = ''
  }

  // ---------------------------------------------------------------- lifecycle

  async init() {
    try {
      this.state = await readLocalState(this.dshHome)
    } catch (error) {
      // Keep the plugin usable. Preserve the unreadable file before the next write
      // replaces it, and surface the condition in the state response.
      const warning = `本地漫游状态文件无法读取，已重置：${errorText(error)}`
      this.warnings.push(warning)
      const text = await readTextIfExists(localStatePath(this.dshHome)).catch(() => undefined)
      if (typeof text === 'string') {
        await atomicWriteFile(
          `${localStatePath(this.dshHome)}.corrupt-${this.now()}`,
          text,
        ).catch((backupError) => {
          console.warn('[session-roaming] failed to back up unreadable local state:', backupError)
        })
      }
      this.state = emptyState()
    }
    this._refreshMethodsFromConfig()
  }

  startTimers() {
    if (this.disposed) return
    this.timersStarted = true
    this._resetTimers()
  }

  async dispose() {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = (async () => {
      this.disposed = true
      this.timersStarted = false
      for (const timer of this.timers.values()) clearInterval(timer)
      this.timers.clear()

      if (!this._hasAnyConfiguredBinding()) return
      const finalTask = this._enqueue(async () => {
        await this._syncAllForShutdown()
      })
      try {
        await Promise.race([
          finalTask.catch((error) => {
            console.warn('[session-roaming] shutdown sync failed:', error)
          }),
          sleepTimer(this.shutdownBudgetMs, undefined, { ref: false }),
        ])
      } catch (error) {
        console.warn('[session-roaming] shutdown sync failed:', error)
      }
    })()
    return this.disposePromise
  }

  // ------------------------------------------------------------------- queue

  _enqueue(task) {
    this.activeOps += 1
    const result = this.queue.then(task)
    this.queue = result.then(() => undefined, () => undefined)
      .finally(() => {
        this.activeOps -= 1
      })
    return result
  }

  _assertUsable() {
    if (this.disposed) {
      throw new RoamingError('SERVICE_DISPOSED', '会话漫游服务正在关闭')
    }
  }

  // ---------------------------------------------------------------- methods

  _refreshMethodsFromConfig() {
    const raw = readConfiguredMethods(this.config)
    const seenIds = new Set()
    const methods = []
    for (const candidate of raw) {
      const method = validateMethodShape(candidate)
      if (method === undefined) {
        console.warn('[session-roaming] ignoring invalid configured method:', candidate)
        continue
      }
      if (seenIds.has(method.id)) {
        console.warn('[session-roaming] ignoring duplicate method id:', method.id)
        continue
      }
      seenIds.add(method.id)
      methods.push(method)
    }
    const signature = methods
      .map(method => [method.id, method.name, method.type, method.directory, method.intervalSeconds].join('\u0000'))
      .join('\u0001')
    const changed = signature !== this.methodsSignature
    this.methods = methods
    this.methodsSignature = signature
    if (changed && this.timersStarted && !this.disposed) this._resetTimers()
  }

  /** Called by the plugin's loader/volatile-update listener. */
  reloadMethods() {
    try {
      this._refreshMethodsFromConfig()
    } catch (error) {
      console.warn('[session-roaming] failed to reload methods configuration:', error)
    }
  }

  _resetTimers() {
    for (const timer of this.timers.values()) clearInterval(timer)
    this.timers.clear()
    if (!this.timersStarted || this.disposed) return
    for (const method of this.methods) {
      const timer = setInterval(() => {
        this._onTimer(method.id)
      }, method.intervalSeconds * 1000)
      timer.unref?.()
      this.timers.set(method.id, timer)
    }
  }

  _onTimer(methodId) {
    if (this.disposed || this.activeOps > 0) return
    if (!this.methods.some(method => method.id === methodId)) return
    this._enqueue(async () => {
      if (this.disposed || !this.methods.some(method => method.id === methodId)) return []
      return await this._syncMethodAllInternal(methodId)
    }).catch((error) => {
      console.warn('[session-roaming] periodic sync failed:', error)
    })
  }

  _methodOrThrow(methodId) {
    const method = this.methods.find(item => item.id === methodId)
    if (method === undefined) {
      throw new RoamingError('METHOD_NOT_FOUND', '找不到指定的漫游方式', { methodId })
    }
    return method
  }

  _methodView(methodId) {
    const method = this.methods.find(item => item.id === methodId)
    return method === undefined ? undefined : methodView(method)
  }

  async _editMethods(mutator) {
    const entry = this.ctx.fiber?.entry
    const editor = this.ctx.get?.('configEditor')
    if (entry === undefined || editor === undefined) {
      throw new RoamingError('METHOD_CONFIG_UNAVAILABLE', '当前 DSH 组合不支持保存插件配置')
    }
    try {
      await editor.edit(entry, (current) => {
        const existing = Array.isArray(current.methods) ? current.methods.map(item => ({ ...item })) : []
        return { ...current, methods: mutator(existing) }
      })
    } catch (error) {
      if (error instanceof RoamingError) throw error
      throw new RoamingError('METHOD_CONFIG_SAVE_FAILED', `保存漫游方式失败：${errorText(error)}`)
    }
    this._refreshMethodsFromConfig()
  }

  async _canonicalExistingDirectory(directory) {
    if (typeof directory !== 'string' || directory.length === 0 || !isAbsolute(directory)) {
      throw new RoamingError('METHOD_DIRECTORY_INVALID', 'OneDrive 目录必须是绝对路径')
    }
    let canonical
    try {
      canonical = await realpath(directory)
      const info = await stat(canonical)
      if (!info.isDirectory()) {
        throw new RoamingError('METHOD_DIRECTORY_INVALID', '选择的路径不是目录')
      }
    } catch (error) {
      if (error instanceof RoamingError) throw error
      throw new RoamingError('METHOD_DIRECTORY_INVALID', `OneDrive 目录不可用：${errorText(error)}`)
    }
    const root = parsePath(canonical).root
    if (canonical === root) {
      throw new RoamingError('DIRECTORY_UNSAFE', '不能选择磁盘根目录作为漫游根目录')
    }
    try {
      await access(canonical, fsConstants.R_OK | fsConstants.W_OK)
    } catch (error) {
      throw new RoamingError('METHOD_DIRECTORY_INVALID', `OneDrive 目录不可读写：${errorText(error)}`)
    }
    return canonical
  }

  async _assertDirectoryIsUsable(directory, methods, ignoreMethodId) {
    const canonical = await this._canonicalExistingDirectory(directory)
    let dshHomeCanonical = this.dshHome
    try {
      dshHomeCanonical = await realpath(this.dshHome)
    } catch {
      dshHomeCanonical = resolve(this.dshHome)
    }
    if (samePath(canonical, dshHomeCanonical)
      || isPathInside(dshHomeCanonical, canonical)
      || isPathInside(canonical, dshHomeCanonical)) {
      throw new RoamingError('DIRECTORY_OVERLAPS_DSH_HOME', '漫游根目录不能与 DSH 数据目录重叠')
    }
    for (const other of methods) {
      if (other.id === ignoreMethodId) continue
      if (samePath(canonical, other.directory)
        || isPathInside(canonical, other.directory)
        || isPathInside(other.directory, canonical)) {
        throw new RoamingError('METHOD_DIRECTORY_OVERLAP', '漫游根目录不能与其他漫游方式目录重叠', {
          methodId: other.id,
        })
      }
    }
    return canonical
  }

  async createMethod(input) {
    this._assertUsable()
    return await this._enqueue(async () => {
      if (input === null || typeof input !== 'object') {
        throw new RoamingError('INVALID_REQUEST', '请求体无效')
      }
      const name = normalizeMethodName(input.name)
      const type = input.type ?? TYPE_ONEDRIVE
      if (!SUPPORTED_METHOD_TYPES.includes(type)) {
        throw new RoamingError('METHOD_TYPE_UNSUPPORTED', '当前版本仅支持 OneDrive 漫游方式')
      }
      const intervalSeconds = validateIntervalSeconds(input.intervalSeconds ?? 300)
      const directory = await this._assertDirectoryIsUsable(input.directory, this.methods, undefined)
      if (this.methods.some(method => method.name.toLowerCase() === name.toLowerCase())) {
        throw new RoamingError('METHOD_NAME_DUPLICATE', '已存在同名的漫游方式')
      }
      const method = { id: randomUUID(), name, type, directory, intervalSeconds }
      await this._editMethods((existing) => {
        if (existing.some(item => item.name?.trim?.().toLowerCase?.() === name.toLowerCase())) {
          throw new RoamingError('METHOD_NAME_DUPLICATE', '已存在同名的漫游方式')
        }
        return [...existing, method]
      })
      return { method: this._methodView(method.id) ?? methodView(method) }
    })
  }

  async updateMethod(methodId, patch) {
    this._assertUsable()
    return await this._enqueue(async () => {
      const current = this._methodOrThrow(methodId)
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new RoamingError('INVALID_REQUEST', '请求体无效')
      }
      for (const key of Object.keys(patch)) {
        if (!METHOD_FIELDS.has(key)) {
          throw new RoamingError('INVALID_REQUEST', `不支持修改字段：${key}`)
        }
      }
      const nextName = patch.name === undefined ? current.name : normalizeMethodName(patch.name)
      const nextInterval = patch.intervalSeconds === undefined
        ? current.intervalSeconds
        : validateIntervalSeconds(patch.intervalSeconds)
      if (nextName.toLowerCase() !== current.name.toLowerCase()
        && this.methods.some(method => method.id !== methodId
          && method.name.toLowerCase() === nextName.toLowerCase())) {
        throw new RoamingError('METHOD_NAME_DUPLICATE', '已存在同名的漫游方式')
      }
      await this._editMethods((existing) => {
        let found = false
        const next = existing.map((item) => {
          if (item.id !== methodId) return item
          found = true
          return { ...item, name: nextName, intervalSeconds: nextInterval }
        })
        if (!found) throw new RoamingError('METHOD_NOT_FOUND', '找不到指定的漫游方式', { methodId })
        if (nextName.toLowerCase() !== current.name.toLowerCase()
          && next.some(item => item.id !== methodId && item.name?.trim?.().toLowerCase?.() === nextName.toLowerCase())) {
          throw new RoamingError('METHOD_NAME_DUPLICATE', '已存在同名的漫游方式')
        }
        return next
      })
      return { method: this._methodView(methodId) }
    })
  }

  async deleteMethod(methodId) {
    this._assertUsable()
    return await this._enqueue(async () => {
      this._methodOrThrow(methodId)
      const boundSessions = Object.keys(this.state.bindings?.[methodId] ?? {})
      if (boundSessions.length > 0) {
        throw new RoamingError('METHOD_IN_USE', '该漫游方式上仍有已启用的会话，请先关闭这些会话的漫游', {
          sessionIds: boundSessions,
        })
      }
      await this._editMethods((existing) => {
        if (!existing.some(item => item.id === methodId)) {
          throw new RoamingError('METHOD_NOT_FOUND', '找不到指定的漫游方式', { methodId })
        }
        return existing.filter(item => item.id !== methodId)
      })
      return {}
    })
  }

  // ------------------------------------------------------------- state views

  _hasAnyConfiguredBinding() {
    return this.methods.some(method => Object.keys(this.state.bindings?.[method.id] ?? {}).length > 0)
  }

  getStateView() {
    const bindingsBySession = new Map()
    for (const method of this.methods) {
      const entries = this.state.bindings?.[method.id] ?? {}
      for (const [sessionId, binding] of Object.entries(entries)) {
        let aggregate = bindingsBySession.get(sessionId)
        if (aggregate === undefined) {
          aggregate = {
            methodIds: [],
            lastSyncAt: undefined,
            lastStatus: undefined,
            lastMessage: undefined,
            perMethod: {},
          }
          bindingsBySession.set(sessionId, aggregate)
        }
        aggregate.methodIds.push(method.id)
        aggregate.perMethod[method.id] = {
          methodId: method.id,
          methodName: method.name,
          workspaceId: binding.workspaceId,
          workspaceName: binding.workspaceName,
          enabledAt: binding.enabledAt,
          ...(binding.lastSyncAt === undefined ? {} : { lastSyncAt: binding.lastSyncAt }),
          ...(binding.lastStatus === undefined ? {} : { lastStatus: binding.lastStatus }),
          ...(binding.lastMessage === undefined ? {} : { lastMessage: binding.lastMessage }),
        }
        const currentStamp = aggregate.lastSyncAt === undefined ? -1 : Date.parse(aggregate.lastSyncAt)
        const nextStamp = binding.lastSyncAt === undefined ? -1 : Date.parse(binding.lastSyncAt)
        if (aggregate.lastStatus === undefined || nextStamp >= currentStamp) {
          aggregate.lastSyncAt = binding.lastSyncAt ?? aggregate.lastSyncAt
          aggregate.lastStatus = binding.lastStatus ?? aggregate.lastStatus
          aggregate.lastMessage = binding.lastMessage
        }
      }
    }
    const bindings = {}
    for (const [sessionId, aggregate] of bindingsBySession) bindings[sessionId] = aggregate
    return {
      methods: this.methods.map(methodView),
      bindings,
      warnings: [...this.warnings],
    }
  }

  async _localSessionIds() {
    try {
      const records = await this.ctx.sessionQuery.listSessions()
      return new Set(records.map(record => record.header.id))
    } catch (error) {
      console.warn('[session-roaming] cannot list local sessions for existence checks:', error)
      return undefined
    }
  }

  async listRemoteSessions(methodId) {
    const method = this._methodOrThrow(methodId)
    const warnings = []
    let rootEntries
    try {
      rootEntries = await readdir(method.directory, { withFileTypes: true })
    } catch (error) {
      return {
        methodId,
        sessions: [],
        warnings: [`漫游目录当前不可用：${errorText(error)}`],
      }
    }
    const localIds = await this._localSessionIds()
    const sessions = []
    for (const workspaceEntry of rootEntries) {
      if (!workspaceEntry.isDirectory()) continue
      if (!isWorkspaceDirName(workspaceEntry.name)) continue
      const workspacePath = join(method.directory, workspaceEntry.name)
      let sessionEntries
      try {
        sessionEntries = await readdir(workspacePath, { withFileTypes: true })
      } catch (error) {
        warnings.push(`无法读取工作区目录 ${workspaceEntry.name}：${errorText(error)}`)
        continue
      }
      for (const sessionEntry of sessionEntries) {
        if (!sessionEntry.isDirectory()) continue
        if (!isValidSessionDirName(sessionEntry.name)) continue
        const sessionDir = join(workspacePath, sessionEntry.name)
        const metadataText = await readTextIfExists(join(sessionDir, SESSION_META_FILE)).catch(() => undefined)
        if (metadataText === undefined) {
          warnings.push(`会话目录 ${sessionEntry.name} 缺少漫游元数据，已跳过`)
          continue
        }
        let metadata
        try {
          metadata = parseSessionMetadata(metadataText)
        } catch (error) {
          warnings.push(`会话目录 ${sessionEntry.name} 的漫游元数据无效：${errorText(error)}`)
          continue
        }
        if (metadata.sessionId !== sessionEntry.name) {
          warnings.push(`会话目录 ${sessionEntry.name} 与元数据中的 session-id 不一致，已跳过`)
          continue
        }
        if (metadata.workspace.dirName !== workspaceEntry.name) {
          warnings.push(`会话目录 ${sessionEntry.name} 的工作区目录与元数据不一致，已跳过`)
          continue
        }
        let machinePaths = []
        try {
          const csvText = await readTextIfExists(join(sessionDir, WORKSPACE_PATHS_FILE))
          if (csvText !== undefined) machinePaths = parseWorkspacePathsCsv(csvText)
        } catch (error) {
          warnings.push(`无法读取 ${sessionEntry.name} 的工作区路径映射：${errorText(error)}`)
        }
        let localExists
        if (localIds !== undefined) {
          localExists = localIds.has(metadata.sessionId)
        } else {
          localExists = Boolean(this.ctx.sessions.get(metadata.sessionId))
          if (!localExists) {
            try {
              localExists = (await this.ctx.sessionPersistence.stat(metadata.sessionId)) !== undefined
            } catch {
              localExists = false
            }
          }
        }
        sessions.push({
          sessionId: metadata.sessionId,
          title: typeof metadata.title === 'string' && metadata.title.length > 0 ? metadata.title : null,
          workspaceName: metadata.workspace.name,
          isDefaultWorkspace: metadata.workspace.isDefault,
          workspaceDirName: metadata.workspace.dirName,
          sourceDevice: metadata.sourceDevice ?? '',
          updatedAt: metadata.updatedAt ?? metadata.enabledAt ?? '',
          machinePaths,
          localExists: Boolean(localExists),
        })
      }
    }
    sessions.sort((a, b) => {
      if (a.workspaceName !== b.workspaceName) return a.workspaceName.localeCompare(b.workspaceName)
      return a.sessionId.localeCompare(b.sessionId)
    })
    return { methodId, sessions, warnings }
  }

  // -------------------------------------------------------------- workspaces

  _workspaceForSession(sessionId) {
    const workspace = this.ctx.workspaceRegistry.resolveBySession(sessionId)
    if (workspace === undefined) {
      throw new RoamingError('SESSION_NOT_IN_WORKSPACE', '该会话尚未归入任何工作区，无法确定漫游工作区名称')
    }
    return workspace
  }

  _validateWorkspace(workspace) {
    return validateWorkspaceForRoaming(this.ctx, workspace)
  }

  _bindingMatchesWorkspace(binding, info) {
    return binding.workspaceId === info.workspaceId
      && binding.workspaceName === info.title
      && binding.workspaceDirName === info.workspaceDirName
      && Boolean(binding.isDefaultWorkspace) === Boolean(info.isDefaultWorkspace)
  }

  _assertBindingWorkspace(binding, info) {
    if (!this._bindingMatchesWorkspace(binding, info)) {
      throw new RoamingError('WORKSPACE_CHANGED', '工作区名称或归属已发生改变，请先关闭该会话的漫游后重新启用')
    }
  }

  async _workspacePath(workspace) {
    return workspaceToInfo(this.ctx, workspace).path
  }

  async _currentTitle(sessionId) {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) {
      try {
        const snapshot = this.ctx.sessionTitle.get(live)
        if (snapshot?.title) return snapshot.title
      } catch {
        // Fall through to the cold read below.
      }
    }
    try {
      const snapshot = await this.ctx.sessionQuery.readTitle(sessionId)
      return snapshot?.title
    } catch {
      return undefined
    }
  }

  // ----------------------------------------------------------- remote layout

  async _ensureRemoteSession(method, binding, sessionId, workspacePath, title, nowIso) {
    if (!isWorkspaceDirName(binding.workspaceDirName)) {
      throw new RoamingError('REMOTE_METADATA_INVALID', '工作区目录名非法')
    }
    let rootInfo
    try {
      rootInfo = await stat(method.directory)
    } catch (error) {
      throw new RoamingError('METHOD_DIRECTORY_UNAVAILABLE', `漫游目录当前不可用：${errorText(error)}`)
    }
    if (!rootInfo.isDirectory()) {
      throw new RoamingError('METHOD_DIRECTORY_UNAVAILABLE', '漫游根目录不是目录')
    }
    const computedDir = computeWorkspaceDirName(binding.workspaceName, Boolean(binding.isDefaultWorkspace))
    if (computedDir !== binding.workspaceDirName) {
      throw new RoamingError('WORKSPACE_CHANGED', '工作区目录名与名称不一致，请重新启用漫游')
    }
    const workspaceDir = workspaceDataDir(method.directory, binding.workspaceDirName)
    const targetDir = sessionDataDir(method.directory, binding.workspaceDirName, sessionId)
    await ensureDir(workspaceDir)
    const targetInfo = await statSafe(targetDir)
    if (targetInfo !== undefined && !targetInfo.isDirectory()) {
      throw new RoamingError('REMOTE_UNMANAGED_DATA', '漫游会话路径已被一个文件占用')
    }
    let existingEntries = []
    if (targetInfo !== undefined) {
      existingEntries = await readdir(targetDir)
    }
    const metaPath = join(targetDir, SESSION_META_FILE)
    const metaText = existingEntries.includes(SESSION_META_FILE)
      ? await readTextIfExists(metaPath)
      : undefined
    let metadata
    if (metaText !== undefined) {
      metadata = parseSessionMetadata(metaText)
      if (metadata.sessionId !== sessionId
        || metadata.workspace.dirName !== binding.workspaceDirName
        || metadata.workspace.name !== binding.workspaceName
        || Boolean(metadata.workspace.isDefault) !== Boolean(binding.isDefaultWorkspace)) {
        throw new RoamingError('REMOTE_METADATA_CONFLICT', '漫游目录中的会话元数据与当前工作区/session 不一致')
      }
    } else if (existingEntries.length > 0) {
      throw new RoamingError('REMOTE_UNMANAGED_DATA', '漫游目录中已有非本插件管理的文件，未覆盖')
    }
    if (targetInfo === undefined) await ensureDir(targetDir)
    const sourceDevice = metadata?.sourceDevice || hostDeviceName()
    if (metadata === undefined) {
      metadata = createSessionMetadata({
        sessionId,
        workspaceName: binding.workspaceName,
        isDefaultWorkspace: Boolean(binding.isDefaultWorkspace),
        workspaceDirName: binding.workspaceDirName,
        sourceDevice,
        title: title ?? '',
        enabledAt: nowIso,
        now: nowIso,
      })
    } else {
      const nextTitle = title ?? metadata.title ?? ''
      const sourceChanged = !metadata.sourceDevice
      if (nextTitle !== metadata.title || sourceChanged) {
        metadata = updateSessionMetadata(metadata, {
          title: nextTitle,
          sourceDevice: metadata.sourceDevice || sourceDevice,
        }, nowIso)
      }
    }
    const nextMetaText = serializeSessionMetadata(metadata)
    if (metaText !== nextMetaText) await atomicWriteFile(metaPath, nextMetaText)
    const csvPath = join(targetDir, WORKSPACE_PATHS_FILE)
    const csvBefore = await readTextIfExists(csvPath).catch(() => undefined)
    const upsert = upsertWorkspacePathCsv(csvBefore ?? '', {
      machine: hostDeviceName(),
      workspacePath,
    })
    if (csvBefore === undefined || upsert.changed || csvBefore !== upsert.text) {
      await atomicWriteFile(csvPath, upsert.text)
    }
    return { targetDir, metadata }
  }

  // --------------------------------------------------------------- sync work

  async _sourceDirectory(sessionId) {
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) {
      await this.ctx.sessions.flush(live)
    }
    const snapshot = await this.ctx.sessionPersistence.stat(sessionId)
    const location = snapshot?.location
    if (location === undefined || location === null || location.kind !== 'jsonl' || typeof location.path !== 'string') {
      throw new RoamingError('SESSION_STORE_UNSUPPORTED', '当前会话存储不是 JSONL 文件存储，无法执行目录漫游')
    }
    return dirname(location.path)
  }

  async _pushAttachments(method) {
    try {
      return await syncAttachmentStore({
        sourceRoot: localAttachmentRoot(this.dshHome),
        targetRoot: attachmentDataDir(method.directory),
        direction: 'push',
      })
    } catch (error) {
      return {
        status: 'error',
        copied: 0,
        skipped: 0,
        failed: 0,
        bytes: 0,
        errors: [{ file: '', code: 'ATTACHMENT_SYNC_FAILED', message: errorText(error) }],
      }
    }
  }

  async _pullAttachments(method) {
    try {
      return await syncAttachmentStore({
        sourceRoot: attachmentDataDir(method.directory),
        targetRoot: localAttachmentRoot(this.dshHome),
        direction: 'pull',
      })
    } catch (error) {
      return {
        status: 'error',
        copied: 0,
        skipped: 0,
        failed: 0,
        bytes: 0,
        errors: [{ file: '', code: 'ATTACHMENT_SYNC_FAILED', message: errorText(error) }],
      }
    }
  }

  _updateBinding(methodId, sessionId, patch) {
    const binding = this.state.bindings?.[methodId]?.[sessionId]
    if (binding === undefined) return undefined
    Object.assign(binding, patch)
    return binding
  }

  async _persistBindingUpdate(methodId, sessionId, patch) {
    const binding = this.state.bindings?.[methodId]?.[sessionId]
    if (binding === undefined) return
    const previous = { ...binding }
    Object.assign(binding, patch)
    try {
      await writeLocalState(this.dshHome, this.state)
    } catch (error) {
      Object.keys(binding).forEach((key) => { delete binding[key] })
      Object.assign(binding, previous)
      console.warn('[session-roaming] failed to persist binding update:', error)
    }
  }

  async _syncBindingInternal(method, sessionId, nowIso) {
    const binding = this.state.bindings?.[method.id]?.[sessionId]
    if (binding === undefined) {
      return {
        methodId: method.id, methodName: method.name, ok: false, status: 'error',
        copied: 0, skipped: 0, unchanged: 0,
        errors: [{ file: '', code: 'SESSION_NOT_ENABLED', message: '该会话未在此漫游方式上启用' }],
      }
    }
    let attachment
    try {
      const workspace = this._workspaceForSession(sessionId)
      const info = this._validateWorkspace(workspace)
      this._assertBindingWorkspace(binding, info)
      const workspacePath = info.path
      const title = await this._currentTitle(sessionId)
      const sourceDir = await this._sourceDirectory(sessionId)
      const { targetDir } = await this._ensureRemoteSession(
        method, binding, sessionId, workspacePath, title, nowIso,
      )
      const result = await syncSessionFiles({
        sourceDir,
        targetDir,
        previousBaseline: binding.baseline ?? null,
        now: Date.parse(nowIso),
      })
      const conflictMessage = result.conflict?.message
      const firstErrorMessage = result.errors?.[0]?.message
      const status = result.status
      await this._persistBindingUpdate(method.id, sessionId, {
        lastSyncAt: nowIso,
        lastStatus: status,
        lastMessage: conflictMessage ?? firstErrorMessage,
        // W1 keeps already-copied files' fresh fingerprints in the returned
        // baseline even when another file conflicted. Persisting it avoids
        // treating those copied files as "no baseline" on the next attempt.
        baseline: result.baseline ?? binding.baseline ?? null,
      })
      return {
        methodId: method.id,
        methodName: method.name,
        ok: status === 'ok',
        status,
        copied: result.copied.length,
        skipped: result.skipped.length,
        unchanged: result.unchanged,
        ...(result.conflict ? { conflict: result.conflict } : {}),
        ...(result.errors.length > 0 ? { errors: result.errors } : {}),
      }
    } catch (error) {
      const code = error instanceof RoamingError ? error.code : 'SYNC_FAILED'
      const message = errorText(error)
      await this._persistBindingUpdate(method.id, sessionId, {
        lastSyncAt: nowIso,
        lastStatus: 'error',
        lastMessage: message,
      })
      return {
        methodId: method.id, methodName: method.name, ok: false, status: 'error',
        copied: 0, skipped: 0, unchanged: 0,
        errors: [{ file: '', code, message }],
      }
    }
  }

  async _syncMethodAllInternal(methodId) {
    const method = this.methods.find(item => item.id === methodId)
    if (method === undefined) return []
    const sessionIds = Object.keys(this.state.bindings?.[methodId] ?? {})
    if (sessionIds.length === 0) return []
    const attachment = await this._pushAttachments(method)
    const results = []
    for (const sessionId of sessionIds) {
      if (this.state.bindings?.[methodId]?.[sessionId] === undefined) continue
      const result = await this._syncBindingInternal(method, sessionId, new Date(this.now()).toISOString())
      result.attachment = attachmentView(attachment)
      results.push(result)
    }
    return results
  }

  async _syncSessionInternal(sessionId, onlyMethodId) {
    const boundMethodIds = Object.keys(this.state.bindings ?? {})
      .filter(methodId => this.state.bindings[methodId]?.[sessionId] !== undefined)
      .filter(methodId => this.methods.some(method => method.id === methodId))
    const methodIds = onlyMethodId === undefined
      ? boundMethodIds
      : boundMethodIds.filter(methodId => methodId === onlyMethodId)
    if (methodIds.length === 0) {
      throw new RoamingError('SESSION_NOT_ENABLED', '该会话尚未启用数据漫游')
    }
    const ordered = this.methods.filter(method => methodIds.includes(method.id))
    const results = []
    for (const method of ordered) {
      const attachment = await this._pushAttachments(method)
      const result = await this._syncBindingInternal(method, sessionId, new Date(this.now()).toISOString())
      result.attachment = attachmentView(attachment)
      results.push(result)
    }
    return results
  }

  async _syncAllForShutdown() {
    for (const method of this.methods) {
      const sessionIds = Object.keys(this.state.bindings?.[method.id] ?? {})
      if (sessionIds.length === 0) continue
      try {
        const attachment = await this._pushAttachments(method)
        for (const sessionId of sessionIds) {
          if (this.state.bindings?.[method.id]?.[sessionId] === undefined) continue
          const result = await this._syncBindingInternal(method, sessionId, new Date(this.now()).toISOString())
          result.attachment = attachmentView(attachment)
        }
      } catch (error) {
        console.warn('[session-roaming] shutdown sync failed for method:', method.id, error)
      }
    }
  }

  // ------------------------------------------------------------ enable/disable

  async enableSession(sessionId, methodId) {
    this._assertUsable()
    return await this._enqueue(async () => {
      if (!isValidSessionDirName(sessionId)) {
        throw new RoamingError('INVALID_REQUEST', '无效的 session-id')
      }
      const method = this._methodOrThrow(methodId)
      const workspace = this._workspaceForSession(sessionId)
      const info = this._validateWorkspace(workspace)
      const nowIso = new Date(this.now()).toISOString()
      let binding = this.state.bindings?.[methodId]?.[sessionId]
      if (binding !== undefined) {
        this._assertBindingWorkspace(binding, info)
        const results = await this._syncSessionInternal(sessionId, methodId)
        return { sync: results[0], enabled: false }
      }
      const title = await this._currentTitle(sessionId)
      binding = {
        workspaceId: info.workspaceId,
        workspaceName: info.title,
        workspaceDirName: info.workspaceDirName,
        isDefaultWorkspace: Boolean(info.isDefaultWorkspace),
        enabledAt: nowIso,
      }
      await this._ensureRemoteSession(method, binding, sessionId, info.path, title, nowIso)
      const created = this.state.bindings?.[methodId]?.[sessionId] === undefined
      if (this.state.bindings === undefined) this.state.bindings = {}
      if (this.state.bindings[methodId] === undefined) this.state.bindings[methodId] = {}
      this.state.bindings[methodId][sessionId] = binding
      try {
        await writeLocalState(this.dshHome, this.state)
      } catch (error) {
        delete this.state.bindings[methodId][sessionId]
        throw new RoamingError('STATE_PERSIST_FAILED', `保存本地漫游状态失败：${errorText(error)}`)
      }
      const results = await this._syncSessionInternal(sessionId, methodId)
      return { sync: results[0], enabled: true }
    })
  }

  async syncSession(sessionId) {
    this._assertUsable()
    return await this._enqueue(async () => {
      if (!isValidSessionDirName(sessionId)) {
        throw new RoamingError('INVALID_REQUEST', '无效的 session-id')
      }
      const results = await this._syncSessionInternal(sessionId)
      return { results }
    })
  }

  async _scanSessionCopies(method, sessionId) {
    const found = []
    const failures = []
    let entries
    try {
      entries = await readdir(method.directory, { withFileTypes: true })
    } catch (error) {
      failures.push({ workspaceDirName: '', code: 'METHOD_DIRECTORY_UNAVAILABLE', message: errorText(error) })
      return { found, failures }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isWorkspaceDirName(entry.name)) continue
      const sessionDir = sessionDataDir(method.directory, entry.name, sessionId)
      const info = await statSafe(sessionDir)
      if (info === undefined) continue
      found.push(entry.name)
      if (!info.isDirectory()) {
        failures.push({
          workspaceDirName: entry.name, code: 'REMOTE_SESSION_NOT_DIRECTORY',
          message: '会话漫游路径不是目录',
        })
        continue
      }
      const metadataText = await readTextIfExists(join(sessionDir, SESSION_META_FILE)).catch(() => undefined)
      if (metadataText === undefined) {
        failures.push({
          workspaceDirName: entry.name, code: 'REMOTE_METADATA_MISSING',
          message: '缺少漫游元数据，未删除',
        })
        continue
      }
      try {
        const metadata = parseSessionMetadata(metadataText)
        if (metadata.sessionId !== sessionId || metadata.workspace.dirName !== entry.name) {
          failures.push({
            workspaceDirName: entry.name, code: 'REMOTE_METADATA_MISMATCH',
            message: '漫游元数据与会话不匹配，未删除',
          })
          continue
        }
      } catch (error) {
        failures.push({
          workspaceDirName: entry.name, code: 'REMOTE_METADATA_INVALID',
          message: `漫游元数据无效，未删除：${errorText(error)}`,
        })
        continue
      }
      if (!isPathInside(method.directory, sessionDir) || !isPathInside(method.directory, dirname(sessionDir))) {
        failures.push({
          workspaceDirName: entry.name, code: 'REMOTE_PATH_UNSAFE',
          message: '删除路径未通过目录边界校验',
        })
        continue
      }
      try {
        await removeTree(sessionDir)
      } catch (error) {
        failures.push({
          workspaceDirName: entry.name, code: 'REMOTE_DELETE_FAILED',
          message: errorText(error),
        })
      }
    }
    return { found, failures }
  }

  async disableSession(sessionId, deleteData) {
    this._assertUsable()
    return await this._enqueue(async () => {
      if (!isValidSessionDirName(sessionId)) {
        throw new RoamingError('INVALID_REQUEST', '无效的 session-id')
      }
      const boundMethodIds = new Set(Object.keys(this.state.bindings ?? {})
        .filter(methodId => this.state.bindings[methodId]?.[sessionId] !== undefined))
      if (boundMethodIds.size === 0) {
        throw new RoamingError('SESSION_NOT_ENABLED', '该会话尚未启用数据漫游')
      }
      const results = []
      for (const method of this.methods) {
        if (!deleteData && !boundMethodIds.has(method.id)) continue
        if (deleteData) {
          const scan = await this._scanSessionCopies(method, sessionId)
          if (!boundMethodIds.has(method.id) && scan.found.length === 0 && scan.failures.length === 0) {
            continue
          }
          results.push({
            methodId: method.id,
            methodName: method.name,
            found: scan.found.length,
            deleted: scan.found.length - scan.failures.filter(failure => (
              failure.code !== 'METHOD_DIRECTORY_UNAVAILABLE'
            )).length,
            failures: scan.failures,
          })
        } else {
          results.push({ methodId: method.id, methodName: method.name, found: 0, deleted: 0, failures: [] })
        }
      }
      const previous = this.state
      const nextState = {
        ...this.state,
        bindings: {},
      }
      for (const [methodId, entries] of Object.entries(this.state.bindings ?? {})) {
        const remaining = {}
        for (const [id, binding] of Object.entries(entries ?? {})) {
          if (id !== sessionId) remaining[id] = binding
        }
        if (Object.keys(remaining).length > 0) nextState.bindings[methodId] = remaining
      }
      this.state = nextState
      try {
        await writeLocalState(this.dshHome, this.state)
      } catch (error) {
        this.state = previous
        throw new RoamingError('STATE_PERSIST_FAILED', `保存本地漫游状态失败：${errorText(error)}`)
      }
      return { results }
    })
  }

  // ---------------------------------------------------------------- load flow

  async loadSession(input) {
    this._assertUsable()
    return await this._enqueue(async () => {
      if (input === null || typeof input !== 'object') {
        throw new RoamingError('INVALID_REQUEST', '请求体无效')
      }
      const method = this._methodOrThrow(input.methodId)
      const { sessionId, workspaceDirName } = input
      if (!isValidSessionDirName(sessionId)) {
        throw new RoamingError('INVALID_REQUEST', '无效的 session-id')
      }
      if (!isWorkspaceDirName(workspaceDirName)) {
        throw new RoamingError('INVALID_REQUEST', '无效的工作区目录名')
      }
      let target
      if (input.target !== undefined && input.target !== null) {
        if (typeof input.target !== 'object' || Array.isArray(input.target)) {
          throw new RoamingError('INVALID_REQUEST', '加载目标无效')
        }
        const keys = Object.keys(input.target)
        if (keys.length !== 1 || !['workspaceId', 'path'].includes(keys[0])) {
          throw new RoamingError('INVALID_REQUEST', '加载目标必须是 workspaceId 或 path')
        }
        if (keys[0] === 'workspaceId') {
          if (typeof input.target.workspaceId !== 'string' || input.target.workspaceId.length === 0) {
            throw new RoamingError('INVALID_REQUEST', '无效的 workspaceId')
          }
          target = { workspaceId: input.target.workspaceId }
        } else {
          if (typeof input.target.path !== 'string' || !isAbsolute(input.target.path)) {
            throw new RoamingError('INVALID_REQUEST', '工作区路径必须是绝对路径')
          }
          target = { path: input.target.path }
        }
      }
      const plan = await planLoadRoamedSession({
        ctx: this.ctx,
        methodRoot: method.directory,
        workspaceDirName,
        sessionId,
        target,
      })
      if (plan.kind !== 'ready') return plan
      const warnings = []
      const attachment = await this._pullAttachments(method)
      warnings.push(...attachmentWarningTexts(attachment, 'pull'))
      if (attachment.status !== 'ok') {
        warnings.push(`附件库仅部分恢复（${attachment.status}）`)
      }
      const imported = await importPlannedSession({ ctx: this.ctx, plan })
      return {
        ...imported,
        warnings: [...(Array.isArray(imported.warnings) ? imported.warnings : []), ...warnings],
      }
    })
  }
}

export { RoamingError }
