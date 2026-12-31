/**
 * Session roaming — Web/Desktop client plugin.
 *
 * Single-file, no-JSX client bundle loaded through the DSH module loader. It only
 * requires `react`; every interaction with the Host goes through the same-origin
 * `/session-roaming/api` HTTP surface.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-roaming',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React
    const Fragment = React.Fragment

    const NS = 'sessionRoaming'
    const API_BASE = '/session-roaming/api'
    const MIN_INTERVAL = 10
    const MAX_INTERVAL = 3600
    const DEFAULT_INTERVAL = 300
    const INTERVAL_PRESETS = [30, 60, 300, 600, 1800, 3600]
    // Bounded retry window for opening a freshly imported session: the final
    // attempt lands about 2.95 seconds after the first one.
    const OPEN_SESSION_RETRY_DELAYS_MS = [0, 150, 300, 500, 800, 1200]
    const FOCUSABLE_SELECTOR = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

    // ------------------------------------------------------------------ dictionaries

    const zh = {
      'common.closeSymbol': '×',
      'common.emptyValue': '—',
      'common.cancel': '取消',
      'common.listSeparator': '；',
      'common.problemSeparator': '；',
      'common.problemItem': '{label}：{reason}',
      'common.moreProblems': '；另有 {count} 项',
      'common.moreItems': '；另有 {count} 项',
      'toast.dismiss': '关闭通知',

      'menu.root': '会话漫游',
      'menu.sync': '立即同步数据',
      'menu.disable': '关闭会话漫游',
      'menu.noMethods': '尚未添加漫游方式，请先在“会话漫游”设置中添加',
      'menu.noMethodsHelp': '如何添加漫游方式',
      'menu.noMethodsHelpToast': '请在“会话漫游”设置页添加漫游方式，然后重新打开此菜单。',
      'menu.enableMethod': '启用数据漫游：{name}',
      'menu.enabledMethod': '✓ 已启用：{name}',
      'menu.enabledSummary': '已启用：{names}',
      'menu.enabledSummaryToast': '已启用数据漫游：{names}。可使用“立即同步数据”或“关闭会话漫游”。',
      'menu.stateLoadFailed': '无法读取会话漫游状态：{reason}',
      'menu.stateRetry': '重试读取会话漫游状态',
      'menu.stateRetryProgress': '正在读取会话漫游状态…',
      'menu.stateRetrySuccess': '已读取会话漫游状态：配置了 {count} 个漫游方式。请重新打开菜单。',
      'menu.actionFailed': '会话漫游操作失败',
      'menu.enableProgress': '正在为“{name}”启用数据漫游…',
      'menu.enableSuccess': '已启用数据漫游：{name}',
      'menu.enableSyncWarning': '已启用数据漫游：{name}，但首次同步未完成：{reason}',
      'menu.enableAttachmentWarning': '已启用数据漫游：{name}，但有 {count} 个附件未能同步',
      'menu.enableFailed': '启用数据漫游失败：{reason}',
      'menu.syncProgress': '正在同步会话数据…',
      'menu.syncSuccess': '同步完成：{summary}',
      'menu.syncSummary': '已复制 {copied} 个文件，跳过 {skipped} 个',
      'menu.syncAttachmentWarning': '同步完成，已复制 {copied} 个文件、跳过 {skipped} 个，但有 {count} 个附件未能同步',
      'menu.syncFailed': '同步失败：{reason}',
      'menu.syncPartial': '同步部分失败：已复制 {copied} 个文件、跳过 {skipped} 个{attachment}；{problems}',
      'menu.syncAttachmentFailureNote': '；附件失败 {count} 个',
      'menu.disableSuccessDeleted': '已关闭会话漫游，并删除 {count} 个漫游会话副本',
      'menu.disableSuccessKept': '已关闭会话漫游，漫游数据已保留',
      'menu.disablePartial': '漫游已关闭，但部分数据删除失败（{count} 个问题）：{reason}',

      'disable.title': '关闭会话漫游',
      'disable.question': '是否删除所有漫游数据？',
      'disable.desc': '选择“是”会关闭此会话的漫游，并删除各漫游方式中的该会话数据；选择“否”只关闭漫游并保留数据。',
      'disable.session': '会话：{title}',
      'disable.yes': '是',
      'disable.no': '否',
      'disable.cancel': '取消',
      'disable.working': '正在关闭会话漫游…',

      'settings.title': '会话漫游',
      'settings.description': '在 OneDrive 同步目录中漫游会话。添加漫游方式后，可在会话菜单中启用、同步或关闭漫游。',
      'settings.loadNote': '在下方加载会话只会将其导入本机工作区，不会自动启用数据漫游；如需继续漫游，请在会话菜单中再次启用。',
      'settings.refresh': '刷新',
      'settings.refreshing': '刷新中…',
      'settings.loading': '加载中…',
      'settings.loadFailed': '读取漫游设置失败：{reason}',
      'settings.hostWarnings': '主机警告：{warnings}',
      'settings.methodsTitle': '漫游方式',
      'settings.methodsEmpty': '还没有漫游方式。添加一个 OneDrive 同步目录作为漫游方式。',
      'settings.addMethodTitle': '添加漫游方式',
      'settings.addSubmit': '添加',
      'settings.adding': '添加中…',
      'settings.editMethodTitle': '编辑漫游方式：{name}',
      'settings.edit': '编辑',
      'settings.save': '保存',
      'settings.saving': '保存中…',
      'settings.delete': '删除',
      'settings.deleteTitle': '删除漫游方式',
      'settings.deleteConfirm': '删除漫游方式“{name}”？此操作只移除本机配置，不会删除 OneDrive 目录中的文件。',
      'settings.deleting': '删除中…',
      'settings.fieldName': '名称',
      'settings.fieldNamePlaceholder': '例如：工作 OneDrive',
      'settings.fieldDirectory': '目录',
      'settings.fieldDirectoryPlaceholder': '尚未选择目录',
      'settings.pickDirectory': '选择目录…',
      'settings.picking': '正在选择…',
      'settings.directoryHint': '请选择一个 OneDrive 同步目录；插件只读写本地目录，不调用 OneDrive API。',
      'settings.fieldInterval': '同步间隔',
      'settings.intervalUnit': '秒',
      'settings.intervalPresetsLabel': '预设',
      'settings.intervalPreset': '{seconds} 秒',
      'settings.intervalHint': '请输入 10 到 3600 之间的整数秒。',
      'settings.typeOnedrive': 'OneDrive',
      'settings.methodInterval': '每 {seconds} 秒同步',
      'settings.addSuccess': '已添加漫游方式“{name}”。',
      'settings.updateSuccess': '已保存漫游方式“{name}”。',
      'settings.deleteSuccess': '已删除漫游方式“{name}”。',
      'settings.bindingsTitle': '本机漫游状态',
      'settings.bindingsEmpty': '本机还没有已启用漫游的会话。',
      'settings.bindingLastSync': '最近同步',
      'settings.unknownMethod': '未知漫游方式',
      'settings.syncStatus.ok': '同步正常',
      'settings.syncStatus.conflict': '同步冲突',
      'settings.syncStatus.error': '同步失败',
      'settings.syncStatus.skipped': '已跳过',
      'settings.syncStatus.never': '尚未同步',
      'settings.remoteTitle': '漫游会话',
      'settings.remoteEmpty': '还没有可加载的漫游会话。',
      'settings.remoteNoMethods': '添加漫游方式后，这里会列出可供加载的漫游会话。',
      'settings.remoteMethodFailed': '读取“{name}”的漫游会话失败：{reason}',
      'settings.remoteMethodWarnings': '读取“{name}”时出现警告：{warnings}',
      'settings.workspaceDefault': '默认工作区',
      'settings.workspaceUnnamed': '未命名工作区',
      'settings.sessionUntitled': '未命名会话',
      'settings.unknownDevice': '未知设备',
      'settings.sessionIdLabel': '会话 ID',
      'settings.sessionSourceLabel': '来源设备',
      'settings.sessionMachinePathsLabel': '机器路径',
      'settings.sessionMachinePath': '{machine}：{path}',
      'settings.sessionLocalExists': '本机已有',
      'settings.sessionUpdatedAtLabel': '更新时间',
      'settings.methodBadge': '方式：{name}',
      'settings.load': '加载',
      'settings.open': '打开',
      'settings.loadingAction': '加载中…',
      'settings.loadButtonAria': '加载会话“{title}”（方式：{method}，会话 ID：{sessionId}）',
      'settings.openButtonAria': '打开本机会话“{title}”（方式：{method}，会话 ID：{sessionId}）',
      'settings.sessionLoadSuccess': '已加载会话“{title}”。加载不会自动启用数据漫游。',
      'settings.sessionAlreadyLocal': '本机已存在该会话，已打开。加载不会自动启用数据漫游。',
      'settings.sessionLoadRenamed': '会话标题与现有会话重名，已重命名为“{title}”。',
      'settings.sessionLoadWarnings': '另有 {count} 条警告：{warnings}',
      'settings.sessionLoadPathPrompt': '工作区“{workspace}”在本机没有匹配项。请选择用于加载会话“{title}”的目录；插件会用原工作区名称创建或复用本机工作区。',
      'settings.sessionLoadPathPromptWithHints': '工作区“{workspace}”在本机没有匹配项。请选择用于加载会话“{title}”的目录；插件会用原工作区名称创建或复用本机工作区。此前使用的机器路径：{hints}',
      'settings.sessionOpenFailed': '会话“{title}”已导入，但暂时无法打开（会话 ID：{sessionId}）。请从侧边栏打开该会话，或点击“重试打开”。',
      'settings.sessionOpenFailedAlreadyLocal': '本机会话“{title}”暂时无法打开（会话 ID：{sessionId}）。请从侧边栏打开该会话，或点击“重试打开”。',
      'settings.sessionOpenRetry': '重试打开',
      'settings.workspaceChoiceTitle': '选择工作区',
      'settings.workspaceChoiceDesc': '选择用于加载会话“{title}”的本机工作区：',
      'settings.workspaceChoicePath': '路径：{path}',

      'error.FORBIDDEN': '只有 DSH 所有者可以使用会话漫游功能。',
      'error.ROUTE_NOT_FOUND': '接口不存在。',
      'error.METHOD_NOT_FOUND': '找不到指定的漫游方式，可能已被删除。',
      'error.WORKSPACE_NOT_FOUND': '找不到指定的工作区。',
      'error.REMOTE_SESSION_NOT_FOUND': '找不到指定的远端会话。',
      'error.NOT_FOUND': '找不到请求的资源。',
      'error.INVALID_REQUEST': '请求无效。',
      'error.METHOD_NAME_INVALID': '漫游方式名称不能为空，且不能超过 80 个字符。',
      'error.METHOD_TYPE_UNSUPPORTED': '当前版本仅支持 OneDrive 漫游方式。',
      'error.INTERVAL_OUT_OF_RANGE': '同步间隔必须是 10 到 3600 秒之间的整数。',
      'error.METHOD_DIRECTORY_INVALID': '漫游方式目录不可用，请选择一个可读写的绝对路径目录。',
      'error.DIRECTORY_UNSAFE': '不能选择磁盘根目录作为漫游根目录。',
      'error.DIRECTORY_OVERLAPS_DSH_HOME': '漫游根目录不能与 DSH 数据目录重叠。',
      'error.METHOD_NAME_DUPLICATE': '已存在同名的漫游方式。',
      'error.METHOD_DIRECTORY_DUPLICATE': '该目录已被另一个漫游方式使用。',
      'error.METHOD_DIRECTORY_OVERLAP': '漫游根目录不能与其他漫游方式目录重叠。',
      'error.METHOD_IN_USE': '该漫游方式上仍有已启用的会话，请先关闭这些会话的漫游再删除。',
      'error.PATH_IN_USE': '该目录已被其他工作区使用，或不能作为工作区路径。',
      'error.WORKSPACE_NAME_RESERVED': '工作区名称与保留名称冲突，请先重命名该工作区。',
      'error.WORKSPACE_NAME_DUPLICATE': '本机存在多个同名工作区，无法确定漫游会话属于哪个工作区。',
      'error.SESSION_BUSY_SNAPSHOT': '该远端会话还有未结束的轮次，暂时无法加载。',
      'error.REMOTE_SESSION_CHANGED': '远端会话在加载前发生了变化，请刷新后重试。',
      'error.REMOTE_METADATA_CONFLICT': '漫游目录中的会话元数据与当前工作区不一致。',
      'error.REMOTE_UNMANAGED_DATA': '漫游目录中已有非本插件管理的文件，未覆盖。',
      'error.WORKSPACE_CHANGED': '工作区名称或归属已改变，请先关闭该会话的漫游再重新启用。',
      'error.SESSION_NOT_ENABLED': '该会话尚未启用数据漫游。',
      'error.SESSION_NOT_IN_WORKSPACE': '该会话尚未归入任何工作区。',
      'error.METHOD_CONFIG_UNAVAILABLE': '当前 DSH 组合不支持保存插件配置。',
      'error.METHOD_CONFIG_SAVE_FAILED': '保存漫游方式配置失败。',
      'error.STATE_PERSIST_FAILED': '保存本地漫游状态失败。',
      'error.SESSION_STORE_UNSUPPORTED': '当前会话存储不是 JSONL 文件存储，无法执行目录漫游。',
      'error.SESSION_FORMAT_UNSUPPORTED': '该会话的格式不受支持。',
      'error.REMOTE_SESSION_LOG_INVALID': '远端会话日志无效或已损坏。',
      'error.REMOTE_METADATA_INVALID': '远端漫游元数据无效。',
      'error.REMOTE_SESSION_FILE_MISSING': '远端会话文件缺失。',
      'error.SERVICE_DISPOSED': '会话漫游服务正在关闭，请稍后重试。',
      'error.LOCAL_SESSION_QUERY_FAILED': '读取本机会话列表失败。',
      'error.LOCAL_SESSION_QUERY_UNAVAILABLE': '无法读取本机会话列表。',
      'error.WORKSPACE_REGISTRY_UNAVAILABLE': '无法读取本机工作区列表。',
      'error.WORKSPACE_PATH_INVALID': '工作区路径无效。',
      'error.WORKSPACE_CREATE_FAILED': '创建本机工作区失败。',
      'error.WORKSPACE_ENVIRONMENT_MISSING': '目标工作区的目录信息缺失。',
      'error.METHOD_DIRECTORY_UNAVAILABLE': '漫游目录当前不可用。',
      'error.PAYLOAD_TOO_LARGE': '请求体过大。',
      'error.METHOD_NOT_ALLOWED': '不支持的请求方法。',
      'error.INTERNAL': 'DSH 主机内部错误。',
      'error.SYNC_FAILED': '同步失败。',
      'error.ATTACHMENT_SYNC_FAILED': '附件同步失败。',
      'error.REMOTE_DELETE_FAILED': '删除远端漫游数据失败。',
      'error.REMOTE_METADATA_MISMATCH': '漫游元数据与会话不匹配，未删除。',
      'error.REMOTE_METADATA_MISSING': '缺少漫游元数据，未删除。',
      'error.REMOTE_PATH_UNSAFE': '删除路径未通过目录边界校验。',
      'error.REMOTE_SESSION_NOT_DIRECTORY': '会话漫游路径不是目录。',
      'error.REMOTE_CHANGED': '远端文件已更改，同步已跳过该文件以避免覆盖。',
      'error.REMOTE_DIVERGED': '远端和本机文件都发生了更改，无法自动同步。',
      'error.REMOTE_NOT_OLDER': '远端存在与本机冲突的文件，无法自动同步。',
      'error.NETWORK_ERROR': '无法连接到 DSH 主机，请检查连接后重试。',
      'error.INVALID_RESPONSE': '主机返回了无法识别的响应。',
      'error.HTTP_ERROR': '请求失败。',
      'error.UNKNOWN': '操作失败。',
      'error.PICKER_FAILED': '无法打开目录选择器。',
      'error.UI_WORKSPACE_UNAVAILABLE': '工作区功能当前不可用。',
      'error.VALIDATION_NAME': '请输入漫游方式名称。',
      'error.VALIDATION_DIRECTORY': '请选择漫游方式目录。',
      'error.VALIDATION_INTERVAL': '同步间隔必须是 10 到 3600 之间的整数秒。',
      'error.INVALID_LOAD_RESULT': '主机返回了无法识别的加载结果。',
      'error.WORKSPACE_CHOICE_EMPTY': '本机没有可用的工作区候选，请刷新后重试。',
      'error.WORKSPACE_TARGET_MISMATCH': '所选工作区与远端会话的工作区名称不匹配，请重新选择工作区。',
      'error.SESSION_DATA_MISSING': '本机会话数据尚未落盘或不可用。',
      'error.SESSION_CREATE_FAILED': '创建导入会话失败。',
      'error.SESSION_START_FAILED': '启动导入会话失败。',
      'error.SESSION_TITLE_RENAME_FAILED': '导入后为同名会话添加来源后缀失败。',
      'error.SESSION_DISPOSE_FAILED': '清理导入会话的临时实例失败。',
      'error.WORKSPACE_ATTACH_FAILED': '会话已导入，但加入目标工作区失败。',
      'error.LOAD_PLAN_INVALID': '加载计划已失效，请刷新后重试。',
      'error.HOST_SERVICE_UNAVAILABLE': '会话漫游宿主服务当前不可用。',
      'error.ABORTED': '操作已取消。',
      'error.ATTACHMENT_DIRECTION_INVALID': '附件同步方向无效。',
      'error.ATTACHMENT_TARGET_DIR_INVALID': '附件目标目录无效。',
      'error.COPY_FAILED': '复制文件失败。',
      'error.COPY_VERIFY_FAILED': '复制后校验文件失败。',
      'error.HASH_FAILED': '计算文件哈希失败。',
      'error.INTERNAL_ERROR': '内部错误。',
      'error.LOAD_PLAN_NOT_READY': '加载计划尚未就绪，请重试。',
      'error.LOAD_REQUEST_INVALID': '加载请求无效。',
      'error.SESSION_ID_INVALID': '会话 ID 无效。',
      'error.SESSION_ID_MISMATCH': '会话 ID 与日志或元数据不一致。',
      'error.SOURCE_ENUMERATE_FAILED': '读取源目录失败。',
      'error.SOURCE_STAT_FAILED': '读取源文件信息失败。',
      'error.TARGET_NOT_REGULAR': '目标路径不是普通文件。',
      'error.TARGET_STAT_FAILED': '读取目标文件信息失败。',
      'error.WORKSPACE_DIR_INVALID': '工作区目录名无效。',
      'error.WORKSPACE_NAME_INVALID': '工作区名称无效。',
      'error.WORKSPACE_PATHS_CSV_INVALID': 'workspace-paths.csv 格式无效。',
      'error.WORKSPACE_PATHS_UPDATE_FAILED': '更新 workspace-paths.csv 失败。',
      'error.LOCAL_STATE_INVALID': '本地漫游状态文件无效或已损坏。',
      'error.SOURCE_DIR_MISSING': '源会话目录不存在。',
      'error.SOURCE_DIR_UNREADABLE': '无法读取源会话目录。',
      'error.SOURCE_DIR_INVALID': '源会话路径不是目录。',
      'error.TARGET_DIR_INVALID': '目标会话目录无效。',
      'error.TARGET_PATH_BLOCKED': '目标路径被阻止（可能是符号链接或非普通路径）。',
      'error.PATH_BLOCKED': '路径被阻止。',
      'error.ROOT_INVALID': '根目录无效。',
      'error.ATTACHMENT_ABORTED': '附件同步已取消。',
      'error.ATTACHMENT_SOURCE_ROOT_INVALID': '附件源目录无效。',
      'error.ATTACHMENT_TARGET_ROOT_INVALID': '附件目标目录无效。',
      'error.ATTACHMENT_ENUMERATE_FAILED': '读取附件目录失败。',
      'error.ATTACHMENT_SOURCE_STAT_FAILED': '读取附件源文件信息失败。',
      'error.ATTACHMENT_TARGET_STAT_FAILED': '读取附件目标文件信息失败。',
      'error.ATTACHMENT_SOURCE_CHANGED': '附件源文件在复制期间发生变化，已留待下次同步。',
      'error.ATTACHMENT_TARGET_DIFFERS': '目标已存在内容不同的附件，未覆盖。',
      'error.ATTACHMENT_TARGET_NOT_REGULAR': '目标附件路径不是普通文件，未覆盖。',
      'error.ATTACHMENT_TARGET_RACE': '目标附件在提交复制时消失了。',
      'error.ATTACHMENT_COPY_FAILED': '复制附件文件失败。',
      'error.ATTACHMENT_COPY_VERIFY_FAILED': '复制后校验附件失败。',
    }

    const en = {
      'common.closeSymbol': '×',
      'common.emptyValue': '—',
      'common.cancel': 'Cancel',
      'common.listSeparator': '; ',
      'common.problemSeparator': '; ',
      'common.problemItem': '{label}: {reason}',
      'common.moreProblems': '; and {count} more',
      'common.moreItems': '; and {count} more',
      'toast.dismiss': 'Dismiss notification',

      'menu.root': 'Session roaming',
      'menu.sync': 'Sync data now',
      'menu.disable': 'Turn off session roaming',
      'menu.noMethods': 'No roaming methods yet. Add one in Session roaming settings first.',
      'menu.noMethodsHelp': 'How to add a roaming method',
      'menu.noMethodsHelpToast': 'Add a roaming method in Session roaming settings, then reopen this menu.',
      'menu.enableMethod': 'Enable roaming: {name}',
      'menu.enabledMethod': '✓ Enabled: {name}',
      'menu.enabledSummary': 'Enabled: {names}',
      'menu.enabledSummaryToast': 'Data roaming enabled: {names}. Use Sync data now or Turn off session roaming.',
      'menu.stateLoadFailed': 'Could not read session roaming state: {reason}',
      'menu.stateRetry': 'Retry reading session roaming state',
      'menu.stateRetryProgress': 'Reading session roaming state…',
      'menu.stateRetrySuccess': 'Session roaming state read: {count} roaming method(s) configured. Reopen the menu.',
      'menu.actionFailed': 'Session roaming action failed',
      'menu.enableProgress': 'Enabling data roaming for “{name}”…',
      'menu.enableSuccess': 'Data roaming enabled: {name}',
      'menu.enableSyncWarning': 'Data roaming enabled: {name}, but the first sync did not finish: {reason}',
      'menu.enableAttachmentWarning': 'Data roaming enabled: {name}, but {count} attachment(s) could not be synced',
      'menu.enableFailed': 'Could not enable data roaming: {reason}',
      'menu.syncProgress': 'Syncing session data…',
      'menu.syncSuccess': 'Sync complete: {summary}',
      'menu.syncSummary': '{copied} file(s) copied, {skipped} skipped',
      'menu.syncAttachmentWarning': 'Sync complete: {copied} copied, {skipped} skipped, but {count} attachment(s) could not be synced',
      'menu.syncFailed': 'Sync failed: {reason}',
      'menu.syncPartial': 'Sync partly failed: {copied} file(s) copied, {skipped} skipped{attachment}; {problems}',
      'menu.syncAttachmentFailureNote': '; {count} attachment failure(s)',
      'menu.disableSuccessDeleted': 'Session roaming turned off; {count} roamed session copy(ies) deleted',
      'menu.disableSuccessKept': 'Session roaming turned off; roaming data kept',
      'menu.disablePartial': 'Roaming turned off, but some data could not be deleted ({count} problem(s)): {reason}',

      'disable.title': 'Turn off session roaming',
      'disable.question': 'Delete all roaming data?',
      'disable.desc': 'Choose Yes to turn off roaming for this session and delete its data from every roaming method. Choose No to turn off roaming and keep the data.',
      'disable.session': 'Session: {title}',
      'disable.yes': 'Yes',
      'disable.no': 'No',
      'disable.cancel': 'Cancel',
      'disable.working': 'Turning off session roaming…',

      'settings.title': 'Session roaming',
      'settings.description': 'Roam sessions through a OneDrive-synced folder. After adding a roaming method, enable, sync, or turn off roaming from a session menu.',
      'settings.loadNote': 'Loading a session below imports it into a local workspace and does not enable data roaming. Enable roaming again from the session menu if you want to keep roaming it.',
      'settings.refresh': 'Refresh',
      'settings.refreshing': 'Refreshing…',
      'settings.loading': 'Loading…',
      'settings.loadFailed': 'Could not read roaming settings: {reason}',
      'settings.hostWarnings': 'Host warnings: {warnings}',
      'settings.methodsTitle': 'Roaming methods',
      'settings.methodsEmpty': 'No roaming methods yet. Add a OneDrive-synced folder as a roaming method.',
      'settings.addMethodTitle': 'Add roaming method',
      'settings.addSubmit': 'Add',
      'settings.adding': 'Adding…',
      'settings.editMethodTitle': 'Edit roaming method: {name}',
      'settings.edit': 'Edit',
      'settings.save': 'Save',
      'settings.saving': 'Saving…',
      'settings.delete': 'Delete',
      'settings.deleteTitle': 'Delete roaming method',
      'settings.deleteConfirm': 'Delete roaming method “{name}”? This only removes the local configuration and does not delete files in the OneDrive folder.',
      'settings.deleting': 'Deleting…',
      'settings.fieldName': 'Name',
      'settings.fieldNamePlaceholder': 'e.g. Work OneDrive',
      'settings.fieldDirectory': 'Folder',
      'settings.fieldDirectoryPlaceholder': 'No folder selected',
      'settings.pickDirectory': 'Choose folder…',
      'settings.picking': 'Choosing…',
      'settings.directoryHint': 'Choose a OneDrive-synced folder. The plugin reads and writes only the local folder and does not call the OneDrive API.',
      'settings.fieldInterval': 'Sync interval',
      'settings.intervalUnit': 'seconds',
      'settings.intervalPresetsLabel': 'Presets',
      'settings.intervalPreset': '{seconds} s',
      'settings.intervalHint': 'Enter a whole number of seconds between 10 and 3600.',
      'settings.typeOnedrive': 'OneDrive',
      'settings.methodInterval': 'Sync every {seconds} seconds',
      'settings.addSuccess': 'Roaming method “{name}” added.',
      'settings.updateSuccess': 'Roaming method “{name}” saved.',
      'settings.deleteSuccess': 'Roaming method “{name}” deleted.',
      'settings.bindingsTitle': 'Local roaming status',
      'settings.bindingsEmpty': 'No sessions have roaming enabled on this device.',
      'settings.bindingLastSync': 'Last sync',
      'settings.unknownMethod': 'Unknown roaming method',
      'settings.syncStatus.ok': 'Synced',
      'settings.syncStatus.conflict': 'Sync conflict',
      'settings.syncStatus.error': 'Sync failed',
      'settings.syncStatus.skipped': 'Skipped',
      'settings.syncStatus.never': 'Not synced yet',
      'settings.remoteTitle': 'Roamed sessions',
      'settings.remoteEmpty': 'No roamed sessions to load yet.',
      'settings.remoteNoMethods': 'After adding a roaming method, roamed sessions available for loading appear here.',
      'settings.remoteMethodFailed': 'Could not read roamed sessions for “{name}”: {reason}',
      'settings.remoteMethodWarnings': 'Warnings while reading “{name}”: {warnings}',
      'settings.workspaceDefault': 'Default workspace',
      'settings.workspaceUnnamed': 'Unnamed workspace',
      'settings.sessionUntitled': 'Untitled session',
      'settings.unknownDevice': 'Unknown device',
      'settings.sessionIdLabel': 'Session ID',
      'settings.sessionSourceLabel': 'Source device',
      'settings.sessionMachinePathsLabel': 'Machine paths',
      'settings.sessionMachinePath': '{machine}: {path}',
      'settings.sessionLocalExists': 'Already on this device',
      'settings.sessionUpdatedAtLabel': 'Updated',
      'settings.methodBadge': 'Method: {name}',
      'settings.load': 'Load',
      'settings.open': 'Open',
      'settings.loadingAction': 'Loading…',
      'settings.loadButtonAria': 'Load session “{title}” (method: {method}, session ID: {sessionId})',
      'settings.openButtonAria': 'Open local session “{title}” (method: {method}, session ID: {sessionId})',
      'settings.sessionLoadSuccess': 'Loaded session “{title}”. Loading does not enable data roaming.',
      'settings.sessionAlreadyLocal': 'This session already exists locally and was opened. Loading does not enable data roaming.',
      'settings.sessionLoadRenamed': 'The title collided with an existing session, so it was renamed to “{title}”.',
      'settings.sessionLoadWarnings': '{count} warning(s) were reported: {warnings}',
      'settings.sessionLoadPathPrompt': 'Workspace “{workspace}” has no local match. Choose the folder to load session “{title}” into; the plugin will create or reuse a local workspace with the original workspace name.',
      'settings.sessionLoadPathPromptWithHints': 'Workspace “{workspace}” has no local match. Choose the folder to load session “{title}” into; the plugin will create or reuse a local workspace with the original workspace name. Previously used machine paths: {hints}',
      'settings.sessionOpenFailed': 'Session “{title}” was imported but could not be opened yet (session ID: {sessionId}). Open it from the sidebar, or select Retry to open it again.',
      'settings.sessionOpenFailedAlreadyLocal': 'Local session “{title}” could not be opened yet (session ID: {sessionId}). Open it from the sidebar, or select Retry to open it again.',
      'settings.sessionOpenRetry': 'Retry to open',
      'settings.workspaceChoiceTitle': 'Choose a workspace',
      'settings.workspaceChoiceDesc': 'Choose the local workspace to load session “{title}” into:',
      'settings.workspaceChoicePath': 'Path: {path}',

      'error.FORBIDDEN': 'Only the DSH owner can use session roaming.',
      'error.ROUTE_NOT_FOUND': 'The API endpoint does not exist.',
      'error.METHOD_NOT_FOUND': 'The roaming method was not found; it may have been deleted.',
      'error.WORKSPACE_NOT_FOUND': 'The specified workspace was not found.',
      'error.REMOTE_SESSION_NOT_FOUND': 'The remote session was not found.',
      'error.NOT_FOUND': 'The requested resource was not found.',
      'error.INVALID_REQUEST': 'The request is invalid.',
      'error.METHOD_NAME_INVALID': 'The roaming method name must be 1–80 characters.',
      'error.METHOD_TYPE_UNSUPPORTED': 'This version supports only OneDrive roaming methods.',
      'error.INTERVAL_OUT_OF_RANGE': 'The sync interval must be a whole number between 10 and 3600 seconds.',
      'error.METHOD_DIRECTORY_INVALID': 'The roaming method folder is not usable. Choose a readable and writable absolute folder.',
      'error.DIRECTORY_UNSAFE': 'A disk root cannot be used as the roaming root.',
      'error.DIRECTORY_OVERLAPS_DSH_HOME': 'The roaming root must not overlap the DSH data folder.',
      'error.METHOD_NAME_DUPLICATE': 'A roaming method with this name already exists.',
      'error.METHOD_DIRECTORY_DUPLICATE': 'Another roaming method already uses this folder.',
      'error.METHOD_DIRECTORY_OVERLAP': 'The roaming root must not overlap another roaming method folder.',
      'error.METHOD_IN_USE': 'This roaming method still has sessions enabled. Turn off their roaming before deleting it.',
      'error.PATH_IN_USE': 'This folder is already used by another workspace or cannot be used as a workspace path.',
      'error.WORKSPACE_NAME_RESERVED': 'The workspace name conflicts with a reserved name. Rename the workspace first.',
      'error.WORKSPACE_NAME_DUPLICATE': 'Several local workspaces share this name, so the roamed workspace is ambiguous.',
      'error.SESSION_BUSY_SNAPSHOT': 'The remote session has an unfinished turn and cannot be loaded right now.',
      'error.REMOTE_SESSION_CHANGED': 'The remote session changed before loading. Refresh and try again.',
      'error.REMOTE_METADATA_CONFLICT': 'The session metadata in the roaming folder does not match the workspace.',
      'error.REMOTE_UNMANAGED_DATA': 'The roaming folder contains files not managed by this plugin; they were left untouched.',
      'error.WORKSPACE_CHANGED': 'The workspace name or membership changed. Turn off roaming for this session and enable it again.',
      'error.SESSION_NOT_ENABLED': 'Data roaming is not enabled for this session.',
      'error.SESSION_NOT_IN_WORKSPACE': 'The session is not in any workspace.',
      'error.METHOD_CONFIG_UNAVAILABLE': 'This DSH composition cannot save plugin configuration.',
      'error.METHOD_CONFIG_SAVE_FAILED': 'Could not save the roaming method configuration.',
      'error.STATE_PERSIST_FAILED': 'Could not save the local roaming state.',
      'error.SESSION_STORE_UNSUPPORTED': 'The session store is not a JSONL file store, so folder roaming is unavailable.',
      'error.SESSION_FORMAT_UNSUPPORTED': 'This session format is not supported.',
      'error.REMOTE_SESSION_LOG_INVALID': 'The remote session log is invalid or corrupted.',
      'error.REMOTE_METADATA_INVALID': 'The remote roaming metadata is invalid.',
      'error.REMOTE_SESSION_FILE_MISSING': 'The remote session file is missing.',
      'error.SERVICE_DISPOSED': 'Session roaming is shutting down; try again shortly.',
      'error.LOCAL_SESSION_QUERY_FAILED': 'Could not read local sessions.',
      'error.LOCAL_SESSION_QUERY_UNAVAILABLE': 'The local session list is unavailable.',
      'error.WORKSPACE_REGISTRY_UNAVAILABLE': 'The local workspace list is unavailable.',
      'error.WORKSPACE_PATH_INVALID': 'The workspace path is invalid.',
      'error.WORKSPACE_CREATE_FAILED': 'Could not create the local workspace.',
      'error.WORKSPACE_ENVIRONMENT_MISSING': 'The target workspace has no folder information.',
      'error.METHOD_DIRECTORY_UNAVAILABLE': 'The roaming folder is not available right now.',
      'error.PAYLOAD_TOO_LARGE': 'The request body is too large.',
      'error.METHOD_NOT_ALLOWED': 'The request method is not supported.',
      'error.INTERNAL': 'Internal DSH host error.',
      'error.SYNC_FAILED': 'Sync failed.',
      'error.ATTACHMENT_SYNC_FAILED': 'Attachment sync failed.',
      'error.REMOTE_DELETE_FAILED': 'Could not delete remote roaming data.',
      'error.REMOTE_METADATA_MISMATCH': 'The roaming metadata does not match the session; it was not deleted.',
      'error.REMOTE_METADATA_MISSING': 'Roaming metadata is missing; the folder was not deleted.',
      'error.REMOTE_PATH_UNSAFE': 'The deletion path failed the folder boundary check.',
      'error.REMOTE_SESSION_NOT_DIRECTORY': 'The roaming session path is not a folder.',
      'error.REMOTE_CHANGED': 'A remote file changed; sync skipped it to avoid overwriting it.',
      'error.REMOTE_DIVERGED': 'Both remote and local files changed; they cannot be synced automatically.',
      'error.REMOTE_NOT_OLDER': 'A remote file conflicts with the local one and cannot be auto-synced.',
      'error.NETWORK_ERROR': 'Could not reach the DSH host. Check the connection and try again.',
      'error.INVALID_RESPONSE': 'The host returned an unrecognized response.',
      'error.HTTP_ERROR': 'The request failed.',
      'error.UNKNOWN': 'The operation failed.',
      'error.PICKER_FAILED': 'Could not open the folder picker.',
      'error.UI_WORKSPACE_UNAVAILABLE': 'Workspace features are currently unavailable.',
      'error.VALIDATION_NAME': 'Enter a roaming method name.',
      'error.VALIDATION_DIRECTORY': 'Choose a folder for the roaming method.',
      'error.VALIDATION_INTERVAL': 'The sync interval must be a whole number of seconds between 10 and 3600.',
      'error.INVALID_LOAD_RESULT': 'The host returned an unrecognized load result.',
      'error.WORKSPACE_CHOICE_EMPTY': 'No local workspace candidates are available. Refresh and try again.',
      'error.WORKSPACE_TARGET_MISMATCH': 'The chosen workspace does not match the remote workspace name. Choose a workspace again.',
      'error.SESSION_DATA_MISSING': 'The local session data is not available yet.',
      'error.SESSION_CREATE_FAILED': 'Could not create the imported session.',
      'error.SESSION_START_FAILED': 'Could not start the imported session.',
      'error.SESSION_TITLE_RENAME_FAILED': 'Could not rename the imported session to add the source suffix.',
      'error.SESSION_DISPOSE_FAILED': 'Could not dispose of the temporary imported session instance.',
      'error.WORKSPACE_ATTACH_FAILED': 'The session was imported, but it could not be added to the target workspace.',
      'error.LOAD_PLAN_INVALID': 'The load plan is no longer valid. Refresh and try again.',
      'error.HOST_SERVICE_UNAVAILABLE': 'The session roaming host service is unavailable.',
      'error.ABORTED': 'The operation was cancelled.',
      'error.ATTACHMENT_DIRECTION_INVALID': 'The attachment sync direction is invalid.',
      'error.ATTACHMENT_TARGET_DIR_INVALID': 'The attachment target folder is invalid.',
      'error.COPY_FAILED': 'Could not copy a file.',
      'error.COPY_VERIFY_FAILED': 'Could not verify a copied file.',
      'error.HASH_FAILED': 'Could not hash a file.',
      'error.INTERNAL_ERROR': 'Internal error.',
      'error.LOAD_PLAN_NOT_READY': 'The load plan is not ready; try again.',
      'error.LOAD_REQUEST_INVALID': 'The load request is invalid.',
      'error.SESSION_ID_INVALID': 'The session ID is invalid.',
      'error.SESSION_ID_MISMATCH': 'The session ID does not match the log or metadata.',
      'error.SOURCE_ENUMERATE_FAILED': 'Could not read the source folder.',
      'error.SOURCE_STAT_FAILED': 'Could not read source file information.',
      'error.TARGET_NOT_REGULAR': 'The target path is not a regular file.',
      'error.TARGET_STAT_FAILED': 'Could not read target file information.',
      'error.WORKSPACE_DIR_INVALID': 'The workspace folder name is invalid.',
      'error.WORKSPACE_NAME_INVALID': 'The workspace name is invalid.',
      'error.WORKSPACE_PATHS_CSV_INVALID': 'The workspace-paths.csv file is invalid.',
      'error.WORKSPACE_PATHS_UPDATE_FAILED': 'Could not update workspace-paths.csv.',
      'error.LOCAL_STATE_INVALID': 'The local roaming state file is invalid or corrupted.',
      'error.SOURCE_DIR_MISSING': 'The source session folder does not exist.',
      'error.SOURCE_DIR_UNREADABLE': 'The source session folder cannot be read.',
      'error.SOURCE_DIR_INVALID': 'The source session path is not a folder.',
      'error.TARGET_DIR_INVALID': 'The target session folder is invalid.',
      'error.TARGET_PATH_BLOCKED': 'The target path was blocked (it may be a symlink or a non-regular path).',
      'error.PATH_BLOCKED': 'The path was blocked.',
      'error.ROOT_INVALID': 'The root folder is invalid.',
      'error.ATTACHMENT_ABORTED': 'Attachment sync was cancelled.',
      'error.ATTACHMENT_SOURCE_ROOT_INVALID': 'The attachment source folder is invalid.',
      'error.ATTACHMENT_TARGET_ROOT_INVALID': 'The attachment target folder is invalid.',
      'error.ATTACHMENT_ENUMERATE_FAILED': 'Could not list the attachment folder.',
      'error.ATTACHMENT_SOURCE_STAT_FAILED': 'Could not read attachment source file information.',
      'error.ATTACHMENT_TARGET_STAT_FAILED': 'Could not read attachment target file information.',
      'error.ATTACHMENT_SOURCE_CHANGED': 'An attachment source changed while it was being copied; it was left for a later sync.',
      'error.ATTACHMENT_TARGET_DIFFERS': 'A different attachment already exists at the target; it was not overwritten.',
      'error.ATTACHMENT_TARGET_NOT_REGULAR': 'The target attachment path is not a regular file; it was left unchanged.',
      'error.ATTACHMENT_TARGET_RACE': 'The target attachment disappeared while the copy was being committed.',
      'error.ATTACHMENT_COPY_FAILED': 'Could not copy an attachment file.',
      'error.ATTACHMENT_COPY_VERIFY_FAILED': 'Could not verify a copied attachment.',
    }

    // ------------------------------------------------------------------ styles

    const STYLES = `
.dshsr-root { display:flex; flex-direction:column; gap:24px; width:100%; min-width:0; box-sizing:border-box; padding:8px 0 32px; color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; }
.dshsr-root *, .dshsr-root *::before, .dshsr-root *::after { box-sizing:border-box; }
.dshsr-page-head { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:12px; min-width:0; }
.dshsr-head { flex:1 1 260px; display:flex; flex-direction:column; gap:8px; min-width:0; }
.dshsr-page-actions { flex:none; display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.dshsr-title { margin:0; font-size:18px; line-height:28px; font-weight:500; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dshsr-desc { margin:0; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-note { margin:0; padding:10px 12px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-layer-1); font-size:12.5px; line-height:19px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-section { display:flex; flex-direction:column; gap:12px; min-width:0; }
.dshsr-section-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; min-width:0; }
.dshsr-section-title { margin:0; font-size:14px; line-height:22px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-card { min-width:0; padding:16px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:14px; background:var(--dsw-alias-bg-layer-1); }
.dshsr-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; min-width:0; }
.dshsr-btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:32px; max-width:100%; padding:4px 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; line-height:1.4; text-align:center; cursor:pointer; overflow-wrap:anywhere; }
.dshsr-btn:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); }
.dshsr-btn:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.dshsr-btn:disabled { opacity:.55; cursor:not-allowed; }
.dshsr-btn-primary { border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-brand-primary); color:var(--dsw-alias-bg-base); font-weight:600; }
.dshsr-btn-primary:hover:not(:disabled) { background:var(--dsw-alias-brand-primary); filter:brightness(1.06); }
.dshsr-btn-danger { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l2)); color:var(--dsw-alias-state-error-primary); }
.dshsr-btn-danger:hover:not(:disabled) { background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.dshsr-btn-danger-solid { border-color:var(--dsw-alias-state-error-primary); background:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-bg-base); font-weight:600; }
.dshsr-btn-danger-solid:hover:not(:disabled) { background:var(--dsw-alias-state-error-primary); filter:brightness(1.06); }
.dshsr-input { width:100%; min-width:0; height:34px; padding:0 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; }
.dshsr-input::placeholder { color:var(--dsw-alias-label-secondary); opacity:.7; }
.dshsr-input:focus { outline:none; border-color:var(--dsw-alias-brand-primary); box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); }
.dshsr-input:disabled { opacity:.6; cursor:not-allowed; }
.dshsr-input[readonly] { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); }
.dshsr-form { display:flex; flex-direction:column; gap:14px; }
.dshsr-form-title { margin:0; font-size:13.5px; line-height:20px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-field { display:flex; flex-direction:column; gap:6px; min-width:0; }
.dshsr-label { font-size:12.5px; line-height:18px; font-weight:500; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.dshsr-hint { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.dshsr-grow { flex:1 1 220px; min-width:0; }
.dshsr-interval-input { flex:0 1 140px; width:140px; max-width:100%; }
.dshsr-unit { flex:none; font-size:13px; color:var(--dsw-alias-label-secondary); }
.dshsr-presets { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
.dshsr-presets-label { flex:none; font-size:12px; color:var(--dsw-alias-label-secondary); }
.dshsr-chip { display:inline-flex; align-items:center; justify-content:center; min-height:28px; max-width:100%; padding:2px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:999px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:1.4; cursor:pointer; white-space:nowrap; }
.dshsr-chip:hover:not(:disabled) { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary); }
.dshsr-chip[aria-pressed="true"] { border-color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); color:var(--dsw-alias-brand-primary); font-weight:600; }
.dshsr-chip:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.dshsr-chip:disabled { opacity:.55; cursor:not-allowed; }
.dshsr-form-actions { display:flex; flex-wrap:wrap; justify-content:flex-start; gap:8px; min-width:0; }
.dshsr-method { display:flex; flex-direction:column; gap:10px; }
.dshsr-method-head { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:10px; min-width:0; }
.dshsr-method-main { flex:1 1 200px; min-width:0; display:flex; flex-direction:column; gap:4px; }
.dshsr-method-name { font-size:14px; line-height:21px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-actions { flex:none; display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.dshsr-meta-line { display:flex; flex-wrap:wrap; align-items:baseline; gap:6px; min-width:0; font-size:12.5px; line-height:19px; color:var(--dsw-alias-label-secondary); }
.dshsr-meta-label { flex:none; font-weight:500; color:var(--dsw-alias-label-secondary); }
.dshsr-path { min-width:0; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:12px; line-height:18px; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; word-break:break-word; }
.dshsr-code { min-width:0; font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:11.5px; line-height:18px; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; word-break:break-word; }
.dshsr-badge { display:inline-flex; align-items:center; gap:4px; max-width:100%; padding:1px 8px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:999px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:11.5px; line-height:18px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; vertical-align:middle; }
.dshsr-badge-success { color:var(--dsw-alias-state-success-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l2)); }
.dshsr-badge-warn { color:var(--dsw-alias-state-warn-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l2)); }
.dshsr-badge-error { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2)); }
.dshsr-banner { display:flex; flex-wrap:wrap; align-items:flex-start; gap:8px; min-width:0; padding:10px 12px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-layer-2); font-size:12.5px; line-height:19px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-banner[data-tone="error"] { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2)); }
.dshsr-banner[data-tone="warn"] { color:var(--dsw-alias-state-warn-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, var(--dsw-alias-border-l2)); }
.dshsr-banner[data-tone="success"] { color:var(--dsw-alias-state-success-primary); border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, var(--dsw-alias-border-l2)); }
.dshsr-banner-dot { flex:none; width:7px; height:7px; margin-top:6px; border-radius:50%; background:currentColor; }
.dshsr-banner-text { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
.dshsr-banner .dshsr-btn { flex:none; }
.dshsr-binding-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; min-width:0; }
.dshsr-binding { display:flex; flex-direction:column; gap:9px; }
.dshsr-binding[data-tone="error"] { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l2)); }
.dshsr-binding[data-tone="warn"] { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-border-l2)); }
.dshsr-binding-session { display:flex; flex-wrap:wrap; align-items:baseline; gap:6px; min-width:0; font-size:13px; line-height:20px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-binding-methods { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:8px; min-width:0; }
.dshsr-binding-method { display:flex; flex-direction:column; gap:4px; min-width:0; padding:8px 10px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-base); }
.dshsr-binding-method[data-tone="error"] { border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-border-l2)); }
.dshsr-binding-method[data-tone="warn"] { border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-border-l2)); }
.dshsr-binding-method-head { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px; min-width:0; }
.dshsr-binding-method-name { min-width:0; font-size:12.5px; line-height:19px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-binding-message { margin:0; padding:7px 9px; border-radius:8px; background:var(--dsw-alias-bg-layer-2); font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-binding-message[data-tone="error"] { color:var(--dsw-alias-state-error-primary); background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, var(--dsw-alias-bg-layer-2)); }
.dshsr-binding-message[data-tone="warn"] { color:var(--dsw-alias-state-warn-primary); background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, var(--dsw-alias-bg-layer-2)); }
.dshsr-groups { display:flex; flex-direction:column; gap:12px; min-width:0; }
.dshsr-group { padding:0; overflow:hidden; }
.dshsr-group-head { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; padding:12px 16px; border-bottom:0.5px solid var(--dsw-alias-border-l2); }
.dshsr-group-title { margin:0; min-width:0; font-size:13.5px; line-height:20px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-session-list { list-style:none; margin:0; padding:0; }
.dshsr-session { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:10px 16px; min-width:0; padding:14px 16px; }
.dshsr-session + .dshsr-session { border-top:0.5px solid var(--dsw-alias-border-l2); }
.dshsr-session-main { flex:1 1 260px; min-width:0; display:flex; flex-direction:column; gap:5px; }
.dshsr-session-title { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; font-size:13.5px; line-height:20px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-session-name { min-width:0; overflow-wrap:anywhere; }
.dshsr-session-actions { flex:none; display:flex; align-items:center; gap:8px; }
.dshsr-machine-paths { list-style:none; margin:2px 0 0; padding:0; display:flex; flex-direction:column; gap:2px; min-width:0; }
.dshsr-machine-path { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-empty { margin:0; padding:18px 16px; border:0.5px dashed var(--dsw-alias-border-l2); border-radius:12px; text-align:center; font-size:12.5px; line-height:19px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-loading { margin:0; font-size:12.5px; line-height:19px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-modal-root { position:fixed; inset:0; z-index:1100; display:flex; align-items:center; justify-content:center; padding:24px; pointer-events:auto; }
.dshsr-modal-mask { position:absolute; inset:0; background:var(--dsw-alias-bg-mask-1); backdrop-filter:var(--dsw-mask-blur); }
.dshsr-modal { position:relative; z-index:1; display:flex; flex-direction:column; gap:14px; width:min(420px, 100%); max-height:calc(100vh - 48px); overflow-y:auto; padding:20px; border:0; border-radius:16px; background:var(--dsw-alias-bg-overlay); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-elevation-prominent); }
.dshsr-modal:focus { outline:none; }
.dshsr-modal.dshsr-modal-wide { width:min(480px, 100%); }
.dshsr-modal-title { margin:0; font-size:16px; line-height:24px; font-weight:500; overflow-wrap:anywhere; }
.dshsr-modal-question { margin:0; font-size:14px; line-height:22px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-modal-text { margin:0; font-size:12.5px; line-height:19px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-modal-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; min-width:0; margin-top:4px; }
.dshsr-choice-list { display:flex; flex-direction:column; gap:8px; min-width:0; }
.dshsr-choice { display:flex; flex-direction:column; align-items:flex-start; gap:3px; width:100%; min-width:0; padding:10px 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; text-align:left; cursor:pointer; }
.dshsr-choice:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); border-color:var(--dsw-alias-brand-primary); }
.dshsr-choice:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.dshsr-choice:disabled { opacity:.55; cursor:not-allowed; }
.dshsr-choice-title { font-size:13px; line-height:19px; font-weight:600; overflow-wrap:anywhere; }
.dshsr-choice-path { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dshsr-toast { position:fixed; right:20px; bottom:20px; z-index:1200; width:min(420px, calc(100vw - 32px)); max-height:min(60vh, 420px); overflow-y:auto; display:flex; align-items:flex-start; gap:9px; padding:10px 12px; border:0; border-radius:12px; background:var(--dsw-alias-toast-bg, var(--dsw-alias-bg-overlay)); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-shadow-lv3); font-size:13px; line-height:19px; pointer-events:auto; }
.dshsr-toast-dot { flex:none; width:8px; height:8px; margin-top:5px; border-radius:50%; background:var(--dsw-alias-label-secondary); }
.dshsr-toast[data-tone="success"] .dshsr-toast-dot { background:var(--dsw-alias-state-success-primary); }
.dshsr-toast[data-tone="error"] .dshsr-toast-dot { background:var(--dsw-alias-state-error-primary); }
.dshsr-toast[data-tone="warn"] .dshsr-toast-dot { background:var(--dsw-alias-state-warn-primary); }
.dshsr-toast[data-tone="progress"] .dshsr-toast-dot { background:var(--dsw-alias-brand-primary); animation:dshsr-pulse 1s ease-in-out infinite; }
.dshsr-toast-text { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }
.dshsr-toast-close { flex:none; display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; margin:-2px -2px 0 0; padding:0; border:none; border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:16px; line-height:1; cursor:pointer; }
.dshsr-toast-close:hover { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); }
.dshsr-toast-close:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
@keyframes dshsr-pulse { 0%, 100% { opacity:.35; } 50% { opacity:1; } }
@media (max-width: 520px) {
  .dshsr-modal-root { padding:12px; }
  .dshsr-modal { max-height:calc(100vh - 24px); padding:16px; }
  .dshsr-modal-actions .dshsr-btn { flex:1 1 auto; }
  .dshsr-actions { width:100%; }
  .dshsr-actions .dshsr-btn { flex:1 1 auto; }
  .dshsr-session-actions { width:100%; }
  .dshsr-session-actions .dshsr-btn { flex:1 1 auto; }
  .dshsr-form-actions .dshsr-btn { flex:1 1 auto; }
  .dshsr-toast { right:12px; bottom:12px; }
}
@media (prefers-reduced-motion: reduce) {
  .dshsr-toast[data-tone="progress"] .dshsr-toast-dot { animation:none; }
}
`

    // ------------------------------------------------------------------ helpers

    function isRecord(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function toCount(value) {
      const number = Number(value)
      return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
    }

    function normalizeProblem(error, fallbackCode) {
      const fallback = fallbackCode || 'UNKNOWN'
      if (isRecord(error)) {
        const code = typeof error.code === 'string' && error.code !== '' ? error.code : fallback
        const message = typeof error.message === 'string' ? error.message : ''
        return { code, message }
      }
      if (error instanceof Error) {
        const code = typeof error.code === 'string' && error.code !== '' ? error.code : fallback
        return { code, message: typeof error.message === 'string' ? error.message : '' }
      }
      if (typeof error === 'string') return { code: fallback, message: error }
      return { code: fallback, message: '' }
    }

    function errorText(problem, t) {
      const normalized = normalizeProblem(problem)
      const key = 'error.' + normalized.code
      const translated = t(key)
      if (translated !== key) return translated
      if (normalized.message !== '' && normalized.message.trim() !== '') return normalized.message
      return t('error.UNKNOWN')
    }

    function isAbortLike(error) {
      return error !== null && typeof error === 'object'
        && (error.name === 'AbortError' || error.code === 'ABORT_ERR')
    }

    function parseInterval(value) {
      const text = String(value === undefined || value === null ? '' : value).trim()
      if (!/^\d+$/.test(text)) return null
      const number = Number(text)
      if (!Number.isSafeInteger(number) || number < MIN_INTERVAL || number > MAX_INTERVAL) return null
      return number
    }

    function workspaceDisplayName(workspaceName, isDefault, t) {
      if (isDefault === true || workspaceName === 'default-workspace') return t('settings.workspaceDefault')
      const name = typeof workspaceName === 'string' ? workspaceName.trim() : ''
      return name === '' ? t('settings.workspaceUnnamed') : name
    }

    function formatProblemItem(label, reason, t) {
      return label === '' ? reason : t('common.problemItem', { label, reason })
    }

    function joinProblems(problems, t) {
      if (problems.length === 0) return ''
      const shown = problems.slice(0, 3).join(t('common.problemSeparator'))
      if (problems.length <= 3) return shown
      return shown + t('common.moreProblems', { count: problems.length - 3 })
    }

    function syncResultReason(result, t) {
      if (isRecord(result.conflict)) {
        return errorText({ code: result.conflict.code, message: result.conflict.message }, t)
      }
      if (Array.isArray(result.errors) && result.errors.length > 0 && isRecord(result.errors[0])) {
        return errorText({ code: result.errors[0].code, message: result.errors[0].message }, t)
      }
      if (isRecord(result.error)) return errorText(result.error, t)
      return t('error.SYNC_FAILED')
    }

    function describeSyncResults(results, t) {
      const list = Array.isArray(results) ? results.filter(isRecord) : []
      let copied = 0
      let skipped = 0
      let attachmentFailed = 0
      let succeeded = 0
      let failed = 0
      const problems = []
      for (const result of list) {
        copied += toCount(result.copied)
        skipped += toCount(result.skipped)
        if (isRecord(result.attachment)) attachmentFailed += toCount(result.attachment.failed)
        const ok = result.ok !== false && result.status !== 'error' && result.status !== 'conflict'
        if (ok) {
          succeeded += 1
        } else {
          failed += 1
          const methodName = typeof result.methodName === 'string' ? result.methodName : ''
          problems.push(formatProblemItem(methodName, syncResultReason(result, t), t))
        }
      }
      return { copied, skipped, attachmentFailed, succeeded, failed, problems, ok: failed === 0 }
    }

    function buildSyncNotice(results, t) {
      const summary = describeSyncResults(results, t)
      const attachmentFailureNote = summary.attachmentFailed > 0
        ? t('menu.syncAttachmentFailureNote', { count: summary.attachmentFailed })
        : ''
      const problemText = joinProblems(summary.problems, t)
      if (summary.failed > 0) {
        // Only a total wipe-out is a hard failure. Mixed results (for example one
        // method succeeded and another conflicted) stay a warning and keep both the
        // per-method reasons and the attachment failure count.
        if (summary.succeeded === 0) {
          return {
            tone: 'error',
            text: t('menu.syncFailed', { reason: problemText + attachmentFailureNote }),
          }
        }
        return {
          tone: 'warn',
          text: t('menu.syncPartial', {
            copied: summary.copied,
            skipped: summary.skipped,
            attachment: attachmentFailureNote,
            problems: problemText,
          }),
        }
      }
      if (summary.attachmentFailed > 0) {
        return {
          tone: 'warn',
          text: t('menu.syncAttachmentWarning', {
            copied: summary.copied,
            skipped: summary.skipped,
            count: summary.attachmentFailed,
          }),
        }
      }
      return {
        tone: 'success',
        text: t('menu.syncSuccess', {
          summary: t('menu.syncSummary', { copied: summary.copied, skipped: summary.skipped }),
        }),
      }
    }

    function buildEnableNotice(result, name, t) {
      const sync = isRecord(result) && result.sync !== undefined ? result.sync : null
      const summary = describeSyncResults(sync === null ? [] : [sync], t)
      if (!summary.ok) {
        return {
          tone: 'error',
          text: t('menu.enableSyncWarning', { name, reason: joinProblems(summary.problems, t) }),
        }
      }
      if (summary.attachmentFailed > 0) {
        return { tone: 'warn', text: t('menu.enableAttachmentWarning', { name, count: summary.attachmentFailed }) }
      }
      return { tone: 'success', text: t('menu.enableSuccess', { name }) }
    }

    function buildDisableNotice(result, deleteData, t) {
      const list = isRecord(result) && Array.isArray(result.results) ? result.results.filter(isRecord) : []
      const problems = []
      let deleted = 0
      for (const item of list) {
        deleted += toCount(item.deleted)
        const label = typeof item.methodName === 'string'
          ? item.methodName
          : (typeof item.methodId === 'string' ? item.methodId : '')
        const failures = Array.isArray(item.failures) ? item.failures : []
        for (const failure of failures) {
          if (!isRecord(failure)) continue
          problems.push(formatProblemItem(label, errorText({ code: failure.code, message: failure.message }, t), t))
        }
        if (item.ok === false || isRecord(item.error)) {
          const reason = isRecord(item.error) ? errorText(item.error, t) : t('error.UNKNOWN')
          problems.push(formatProblemItem(label, reason, t))
        }
      }
      if (problems.length > 0) {
        return {
          tone: 'warn',
          text: t('menu.disablePartial', { count: problems.length, reason: joinProblems(problems, t) }),
        }
      }
      if (deleteData === true) {
        return { tone: 'success', text: t('menu.disableSuccessDeleted', { count: deleted }) }
      }
      return { tone: 'success', text: t('menu.disableSuccessKept') }
    }

    function emptyAddForm() {
      return { name: '', directory: '', intervalSeconds: String(DEFAULT_INTERVAL) }
    }

    function buildRemoteGroups(methods, sessionsByMethod) {
      const groups = new Map()
      for (const method of methods) {
        const entry = sessionsByMethod[method.id]
        if (!isRecord(entry) || !Array.isArray(entry.sessions)) continue
        for (const session of entry.sessions) {
          if (!isRecord(session) || typeof session.sessionId !== 'string' || session.sessionId === '') continue
          const isDefault = session.isDefaultWorkspace === true || session.workspaceName === 'default-workspace'
          const workspaceName = typeof session.workspaceName === 'string' ? session.workspaceName : ''
          const groupKey = isDefault ? 'default' : 'workspace:' + workspaceName
          let group = groups.get(groupKey)
          if (group === undefined) {
            group = { key: groupKey, workspaceName, isDefault, sessions: [] }
            groups.set(groupKey, group)
          }
          group.sessions.push({
            methodId: method.id,
            methodName: typeof method.name === 'string' && method.name !== '' ? method.name : method.id,
            sessionId: session.sessionId,
            title: typeof session.title === 'string' ? session.title : null,
            workspaceName,
            isDefaultWorkspace: isDefault,
            workspaceDirName: typeof session.workspaceDirName === 'string' ? session.workspaceDirName : '',
            sourceDevice: typeof session.sourceDevice === 'string' ? session.sourceDevice : '',
            updatedAt: typeof session.updatedAt === 'string' ? session.updatedAt : '',
            machinePaths: Array.isArray(session.machinePaths) ? session.machinePaths : [],
            localExists: session.localExists === true,
          })
        }
      }
      return Array.from(groups.values()).sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
        return String(a.workspaceName).localeCompare(String(b.workspaceName))
      }).map(group => ({
        ...group,
        sessions: group.sessions.slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))),
      }))
    }

    function formatDateTime(value) {
      if (typeof value !== 'string' || value.trim() === '') return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return value
      const pad = (part) => String(part).padStart(2, '0')
      return String(date.getFullYear()) + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function formatPathHints(pathHints, t) {
      if (!Array.isArray(pathHints)) return ''
      const parts = []
      for (const hint of pathHints) {
        if (typeof hint === 'string') {
          if (hint !== '') parts.push(hint)
          continue
        }
        if (!isRecord(hint)) continue
        const machine = typeof hint.machine === 'string' && hint.machine !== ''
          ? hint.machine
          : t('settings.unknownDevice')
        const workspacePath = typeof hint.workspacePath === 'string' ? hint.workspacePath : ''
        if (workspacePath === '' && !(typeof hint.machine === 'string' && hint.machine !== '')) continue
        parts.push(t('settings.sessionMachinePath', {
          machine,
          path: workspacePath === '' ? t('common.emptyValue') : workspacePath,
        }))
      }
      return parts.join(t('common.listSeparator'))
    }

    function syncStatusTone(status) {
      if (status === 'error') return 'error'
      if (status === 'conflict') return 'warn'
      if (status === 'ok') return 'success'
      return ''
    }

    function syncStatusLabel(status, t) {
      if (typeof status !== 'string' || status === '') return t('settings.syncStatus.never')
      const key = 'settings.syncStatus.' + status
      const translated = t(key)
      return translated === key ? status : translated
    }

    function buildBindingRows(bindings) {
      const rows = []
      if (!isRecord(bindings)) return rows
      for (const [sessionId, binding] of Object.entries(bindings)) {
        if (!isRecord(binding)) continue
        const methods = []
        if (isRecord(binding.perMethod)) {
          for (const item of Object.values(binding.perMethod)) {
            if (!isRecord(item)) continue
            const methodId = typeof item.methodId === 'string' ? item.methodId : ''
            methods.push({
              methodId,
              methodName: typeof item.methodName === 'string' && item.methodName !== '' ? item.methodName : methodId,
              lastSyncAt: typeof item.lastSyncAt === 'string' ? item.lastSyncAt : '',
              lastStatus: typeof item.lastStatus === 'string' ? item.lastStatus : '',
              lastMessage: typeof item.lastMessage === 'string' ? item.lastMessage : '',
            })
          }
        }
        if (methods.length === 0) {
          const methodIds = Array.isArray(binding.methodIds)
            ? binding.methodIds.filter(id => typeof id === 'string' && id !== '')
            : []
          methods.push({
            methodId: '',
            methodName: methodIds.join(', '),
            lastSyncAt: typeof binding.lastSyncAt === 'string' ? binding.lastSyncAt : '',
            lastStatus: typeof binding.lastStatus === 'string' ? binding.lastStatus : '',
            lastMessage: typeof binding.lastMessage === 'string' ? binding.lastMessage : '',
          })
        }
        rows.push({ sessionId, methods })
      }
      rows.sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)))
      return rows
    }

    function bindingTone(methods) {
      if (methods.some(method => method.lastStatus === 'error')) return 'error'
      if (methods.some(method => method.lastStatus === 'conflict')) return 'warn'
      return ''
    }

    function waitMs(delay) {
      return new Promise(resolve => setTimeout(resolve, delay))
    }

    async function openSessionWithRetry(openSession, sessionId, delays) {
      const schedule = Array.isArray(delays) && delays.length > 0 ? delays : OPEN_SESSION_RETRY_DELAYS_MS
      let lastError = null
      for (let index = 0; index < schedule.length; index += 1) {
        const delay = Number(schedule[index])
        if (Number.isFinite(delay) && delay > 0) await waitMs(delay)
        try {
          openSession(sessionId)
          return { ok: true, error: null }
        } catch (error) {
          lastError = error
        }
      }
      return { ok: false, error: lastError }
    }

    async function apiRequest(method, path, body, signal) {
      const init = {
        method,
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      }
      if (signal !== undefined) init.signal = signal
      if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      let response
      try {
        response = await fetch(API_BASE + path, init)
      } catch (error) {
        if (isAbortLike(error) || (signal !== undefined && signal.aborted === true)) throw error
        throw {
          code: 'NETWORK_ERROR',
          message: error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : '',
        }
      }
      let text = ''
      try {
        text = await response.text()
      } catch (error) {
        if (isAbortLike(error)) throw error
        throw { code: 'INVALID_RESPONSE', message: '' }
      }
      let payload = null
      if (text !== '') {
        try {
          payload = JSON.parse(text)
        } catch (error) {
          payload = null
        }
      }
      if (!response.ok || !isRecord(payload) || payload.ok === false) {
        const rawError = isRecord(payload) && isRecord(payload.error) ? payload.error : null
        const code = rawError !== null && typeof rawError.code === 'string' && rawError.code !== ''
          ? rawError.code
          : (response.status === 404 ? 'NOT_FOUND' : 'HTTP_ERROR')
        const message = rawError !== null && typeof rawError.message === 'string' && rawError.message !== ''
          ? rawError.message
          : (typeof response.statusText === 'string' ? response.statusText : '')
        throw { code, message, status: response.status }
      }
      return payload
    }

    // ------------------------------------------------------------------ overlay runtime

    function createOverlayRuntime() {
      let snapshot = { modal: null, toast: null }
      const listeners = new Set()
      let timer = null
      let sequence = 0

      function publish(next) {
        snapshot = next
        for (const listener of Array.from(listeners)) {
          try {
            listener()
          } catch (error) {
            console.warn('[session-roaming] overlay listener failed:', error)
          }
        }
      }

      function clearTimer() {
        if (timer === null) return
        clearTimeout(timer)
        timer = null
      }

      function showToast(message, tone) {
        clearTimer()
        const id = ++sequence
        const safeTone = tone === 'success' || tone === 'error' || tone === 'warn' || tone === 'progress' ? tone : 'info'
        publish({ ...snapshot, toast: { id, message: String(message), tone: safeTone } })
        if (safeTone === 'progress') return id
        const delay = safeTone === 'error' ? 9000 : safeTone === 'warn' ? 7000 : 5000
        timer = setTimeout(() => {
          timer = null
          if (snapshot.toast !== null && snapshot.toast.id === id) publish({ ...snapshot, toast: null })
        }, delay)
        if (timer !== null && typeof timer.unref === 'function') timer.unref()
        return id
      }

      function dismissToast(id) {
        if (snapshot.toast === null) return
        if (id !== undefined && snapshot.toast.id !== id) return
        clearTimer()
        publish({ ...snapshot, toast: null })
      }

      function showDisableModal(sessionId, displayTitle) {
        clearTimer()
        publish({
          ...snapshot,
          toast: null,
          modal: {
            id: ++sequence,
            kind: 'disable',
            sessionId: String(sessionId),
            displayTitle: typeof displayTitle === 'string' ? displayTitle : '',
          },
        })
      }

      function closeModal() {
        if (snapshot.modal === null) return
        publish({ ...snapshot, modal: null })
      }

      function dispose() {
        clearTimer()
        listeners.clear()
      }

      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        showToast,
        dismissToast,
        showDisableModal,
        closeModal,
        dispose,
      }
    }

    // ------------------------------------------------------------------ modal focus layer

    function focusElement(element) {
      if (element === null || element === undefined || typeof element.focus !== 'function') return
      try {
        element.focus({ preventScroll: true })
      } catch (error) {
        try { element.focus() } catch (ignored) { /* best effort */ }
      }
    }

    function useDialogLayer(dialogRef, open, onClose) {
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      useEffect(() => {
        if (open !== true) return undefined
        const dialog = dialogRef.current
        if (dialog === null || dialog === undefined || typeof document === 'undefined') return undefined
        const doc = dialog.ownerDocument || document
        const previous = doc.activeElement
        const queryFocusable = () => {
          const nodes = dialog.querySelectorAll(FOCUSABLE_SELECTOR)
          const result = []
          for (let index = 0; index < nodes.length; index += 1) {
            const node = nodes[index]
            if (node === null || node === undefined) continue
            if (node.disabled === true || node.hidden === true) continue
            if (typeof node.getAttribute === 'function' && node.getAttribute('aria-hidden') === 'true') continue
            result.push(node)
          }
          return result
        }
        const items = queryFocusable()
        const preferred = dialog.querySelector('[data-dshsr-autofocus]')
        focusElement(preferred !== null && preferred !== undefined ? preferred : (items[0] !== undefined ? items[0] : dialog))
        const onKeyDown = (event) => {
          if (event.defaultPrevented === true) return
          if (event.key === 'Escape' && event.shiftKey !== true && event.ctrlKey !== true && event.altKey !== true && event.metaKey !== true) {
            event.preventDefault()
            event.stopImmediatePropagation()
            const close = closeRef.current
            if (typeof close === 'function') close()
            return
          }
          if (event.key === 'Tab' && event.ctrlKey !== true && event.altKey !== true && event.metaKey !== true) {
            const focusables = queryFocusable()
            const first = focusables[0] !== undefined ? focusables[0] : dialog
            const last = focusables[focusables.length - 1] !== undefined ? focusables[focusables.length - 1] : dialog
            const active = doc.activeElement
            const inside = active === dialog || (active !== null && active !== undefined && typeof dialog.contains === 'function' && dialog.contains(active))
            const atFirst = active === first
            const atLast = active === last
            if (inside !== true || active === dialog || (event.shiftKey === true && atFirst) || (event.shiftKey !== true && atLast)) {
              event.preventDefault()
              focusElement(event.shiftKey === true ? last : first)
            }
            event.stopImmediatePropagation()
            return
          }
          // The dialog owns the keyboard: keep shortcuts and other modal layers behind it from reacting.
          event.stopImmediatePropagation()
        }
        doc.addEventListener('keydown', onKeyDown, true)
        return () => {
          doc.removeEventListener('keydown', onKeyDown, true)
          if (previous !== null && previous !== undefined && previous.isConnected !== false) focusElement(previous)
        }
      }, [dialogRef, open])
    }

    // ------------------------------------------------------------------ shared UI

    function renderBanner(tone, text, key) {
      return h('div', {
        key: key === undefined ? undefined : key,
        className: 'dshsr-banner',
        'data-tone': tone,
        role: tone === 'error' ? 'alert' : 'status',
      },
      h('span', { className: 'dshsr-banner-dot', 'aria-hidden': 'true' }),
      h('span', { className: 'dshsr-banner-text' }, text))
    }

    function Modal(props) {
      const dialogRef = useRef(null)
      useDialogLayer(dialogRef, props.open === true, props.onClose)
      if (props.open !== true) return null
      const className = props.className === undefined ? 'dshsr-modal' : 'dshsr-modal ' + props.className
      return h('div', { className: 'dshsr-modal-root', role: 'presentation' },
        h('div', {
          className: 'dshsr-modal-mask',
          'aria-hidden': 'true',
          onClick: () => {
            if (typeof props.onClose === 'function') props.onClose()
          },
        }),
        h('div', {
          ref: dialogRef,
          className,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': props.title,
          'aria-busy': props.busy === true ? 'true' : undefined,
          tabIndex: -1,
        }, props.children))
    }

    function DisableDialog(props) {
      const t = props.t
      const modal = props.modal
      const overlay = props.overlay
      const [busy, setBusy] = useState(false)
      const [problem, setProblem] = useState(null)
      const aliveRef = useRef(true)

      useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])

      const close = useCallback(() => {
        if (busy === true) return
        overlay.closeModal()
      }, [busy, overlay])

      const run = useCallback((deleteData) => {
        if (busy === true) return
        setBusy(true)
        setProblem(null)
        apiRequest('POST', '/sessions/' + encodeURIComponent(modal.sessionId) + '/disable', { deleteData })
          .then((result) => {
            if (aliveRef.current !== true) return
            setBusy(false)
            const notice = buildDisableNotice(result, deleteData, t)
            overlay.closeModal()
            overlay.showToast(notice.text, notice.tone)
          })
          .catch((error) => {
            if (aliveRef.current !== true) return
            setBusy(false)
            setProblem(normalizeProblem(error))
          })
      }, [busy, modal.sessionId, overlay, t])

      const sessionTitle = typeof modal.displayTitle === 'string' && modal.displayTitle !== '' ? modal.displayTitle : modal.sessionId
      return h(Modal, { open: true, onClose: close, title: t('disable.title'), busy },
        h('h2', { className: 'dshsr-modal-title' }, t('disable.title')),
        h('p', { className: 'dshsr-modal-question' }, t('disable.question')),
        h('p', { className: 'dshsr-modal-text' }, t('disable.desc')),
        h('p', { className: 'dshsr-modal-text' }, t('disable.session', { title: sessionTitle })),
        problem === null ? null : renderBanner('error', errorText(problem, t)),
        busy === true ? h('p', { className: 'dshsr-loading', role: 'status' }, t('disable.working')) : null,
        h('div', { className: 'dshsr-modal-actions' },
          h('button', {
            type: 'button',
            className: 'dshsr-btn',
            'data-dshsr-autofocus': 'true',
            disabled: busy,
            onClick: close,
          }, t('disable.cancel')),
          h('button', {
            type: 'button',
            className: 'dshsr-btn',
            disabled: busy,
            onClick: () => { run(false) },
          }, t('disable.no')),
          h('button', {
            type: 'button',
            className: 'dshsr-btn dshsr-btn-danger-solid',
            disabled: busy,
            onClick: () => { run(true) },
          }, t('disable.yes'))))
    }

    function OverlayHost(props) {
      const t = props.t
      const overlay = props.overlay
      const snapshot = useSyncExternalStore(overlay.subscribe, overlay.getSnapshot, overlay.getSnapshot)
      const modal = snapshot === undefined || snapshot === null ? null : snapshot.modal
      const toast = snapshot === undefined || snapshot === null ? null : snapshot.toast
      return h(Fragment, null,
        h('style', { key: 'dshsr-style' }, STYLES),
        modal !== null && modal.kind === 'disable'
          ? h(DisableDialog, { key: 'disable-' + String(modal.id), modal, overlay, t })
          : null,
        toast === null || toast === undefined
          ? null
          : h('div', {
            key: 'toast-' + String(toast.id),
            className: 'dshsr-toast',
            'data-tone': toast.tone,
            role: toast.tone === 'error' ? 'alert' : 'status',
            'aria-live': toast.tone === 'error' ? 'assertive' : 'polite',
            'aria-atomic': 'true',
          },
          h('span', { className: 'dshsr-toast-dot', 'aria-hidden': 'true' }),
          h('span', { className: 'dshsr-toast-text' }, toast.message),
          h('button', {
            type: 'button',
            className: 'dshsr-toast-close',
            'aria-label': t('toast.dismiss'),
            onClick: () => { overlay.dismissToast(toast.id) },
          }, t('common.closeSymbol'))))
    }

    // ------------------------------------------------------------------ settings page

    function SettingsSection(props) {
      const t = props.t
      const close = typeof props.close === 'function' ? props.close : undefined
      const pickDirectory = typeof props.pickDirectory === 'function'
        ? props.pickDirectory
        : () => Promise.reject({ code: 'UI_WORKSPACE_UNAVAILABLE', message: '' })
      const openSession = typeof props.openSession === 'function'
        ? props.openSession
        : () => { throw { code: 'UI_WORKSPACE_UNAVAILABLE', message: '' } }
      const notify = typeof props.notify === 'function' ? props.notify : null
      const openSessionRetryDelays = Array.isArray(props.openSessionRetryDelays)
        ? props.openSessionRetryDelays
        : OPEN_SESSION_RETRY_DELAYS_MS

      const [methods, setMethods] = useState([])
      const [sessionsByMethod, setSessionsByMethod] = useState({})
      const [bindings, setBindings] = useState({})
      const [stateWarnings, setStateWarnings] = useState([])
      const [loading, setLoading] = useState(true)
      const [refreshing, setRefreshing] = useState(false)
      const [loaded, setLoaded] = useState(false)
      const [pageError, setPageError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [addForm, setAddForm] = useState(emptyAddForm)
      const [adding, setAdding] = useState(false)
      const [pickingAdd, setPickingAdd] = useState(false)
      const [addError, setAddError] = useState(null)
      const [editingId, setEditingId] = useState(null)
      const [editForm, setEditForm] = useState(null)
      const [savingId, setSavingId] = useState(null)
      const [editError, setEditError] = useState(null)
      const [deleteTarget, setDeleteTarget] = useState(null)
      const [deleteBusy, setDeleteBusy] = useState(false)
      const [deleteError, setDeleteError] = useState(null)
      const [busyKey, setBusyKey] = useState(null)
      const [loadError, setLoadError] = useState(null)
      const [loadNotice, setLoadNotice] = useState(null)
      const [choice, setChoice] = useState(null)
      const [openFailure, setOpenFailure] = useState(null)
      const [openRetrying, setOpenRetrying] = useState(false)
      const loadSeqRef = useRef(0)
      const editButtonRefs = useRef(new Map())
      const editNameInputRef = useRef(null)
      const pendingEditFocusRef = useRef(null)

      const reload = useCallback(async (initial) => {
        const seq = ++loadSeqRef.current
        if (initial === true) setLoading(true)
        else setRefreshing(true)
        setPageError(null)
        try {
          const state = await apiRequest('GET', '/state')
          const list = Array.isArray(state.methods)
            ? state.methods.filter(method => isRecord(method) && typeof method.id === 'string' && method.id !== '')
            : []
          const warnings = Array.isArray(state.warnings)
            ? state.warnings.filter(item => typeof item === 'string' && item !== '')
            : []
          const entries = await Promise.all(list.map(async (method) => {
            try {
              const response = await apiRequest('GET', '/methods/' + encodeURIComponent(method.id) + '/sessions')
              return {
                id: method.id,
                sessions: Array.isArray(response.sessions) ? response.sessions : [],
                warnings: Array.isArray(response.warnings)
                  ? response.warnings.filter(item => typeof item === 'string' && item !== '')
                  : [],
                error: null,
              }
            } catch (error) {
              return { id: method.id, sessions: [], warnings: [], error: normalizeProblem(error) }
            }
          }))
          if (seq !== loadSeqRef.current) return
          const next = {}
          for (const entry of entries) {
            next[entry.id] = { sessions: entry.sessions, warnings: entry.warnings, error: entry.error }
          }
          setMethods(list)
          setSessionsByMethod(next)
          setBindings(isRecord(state.bindings) ? state.bindings : {})
          setStateWarnings(warnings)
          setLoaded(true)
        } catch (error) {
          if (seq !== loadSeqRef.current) return
          setPageError(normalizeProblem(error))
        } finally {
          if (seq === loadSeqRef.current) {
            setLoading(false)
            setRefreshing(false)
          }
        }
      }, [])

      useEffect(() => {
        void reload(true)
      }, [reload])

      useEffect(() => {
        if (editingId !== null) {
          const input = editNameInputRef.current
          if (input !== null && input !== undefined) focusElement(input)
          return
        }
        const pendingId = pendingEditFocusRef.current
        if (pendingId === null || pendingId === undefined) return
        pendingEditFocusRef.current = null
        const button = editButtonRefs.current.get(pendingId)
        if (button !== undefined) focusElement(button)
      }, [editingId])

      const loadBusy = busyKey !== null || choice !== null || openRetrying === true

      function notifyLoadSuccess(alreadyLocal, finalTitle, renamed, warnings) {
        if (notify === null) return
        const parts = [
          t(alreadyLocal ? 'settings.sessionAlreadyLocal' : 'settings.sessionLoadSuccess', { title: finalTitle }),
        ]
        if (alreadyLocal !== true && renamed === true) {
          parts.push(t('settings.sessionLoadRenamed', { title: finalTitle }))
        }
        if (warnings.length > 0) {
          const shownWarnings = warnings.slice(0, 3).join(t('common.listSeparator'))
          const warningText = warnings.length > 3
            ? shownWarnings + t('common.moreItems', { count: warnings.length - 3 })
            : shownWarnings
          parts.push(t('settings.sessionLoadWarnings', { count: warnings.length, warnings: warningText }))
        }
        notify(parts.join(' '), warnings.length > 0 ? 'warn' : 'success')
      }

      async function finishLoad(result, meta) {
        const alreadyLocal = result.kind === 'already-local'
        const finalSessionId = typeof result.sessionId === 'string' && result.sessionId !== ''
          ? result.sessionId
          : meta.sessionId
        const finalTitle = typeof result.title === 'string' && result.title !== ''
          ? result.title
          : (meta.title || t('settings.sessionUntitled'))
        const renamed = result.renamed === true
        const warnings = Array.isArray(result.warnings)
          ? result.warnings.filter(item => typeof item === 'string' && item !== '')
          : []
        // The freshly imported session directory may not be visible to the
        // client workspace model yet. Keep the settings page open and retry
        // before navigating; close only once openSession accepted the id.
        const opened = await openSessionWithRetry(openSession, finalSessionId, openSessionRetryDelays)
        if (opened.ok !== true) {
          setOpenFailure({
            sessionId: finalSessionId,
            title: finalTitle,
            alreadyLocal,
            renamed,
            warnings,
          })
          return
        }
        setOpenFailure(null)
        if (close !== undefined) {
          try { close() } catch (error) { /* leaving settings is best effort */ }
        }
        notifyLoadSuccess(alreadyLocal, finalTitle, renamed, warnings)
      }

      async function retryOpenSession() {
        if (openFailure === null || openRetrying === true) return
        const target = openFailure
        setOpenRetrying(true)
        setNotice(null)
        const opened = await openSessionWithRetry(openSession, target.sessionId, openSessionRetryDelays)
        setOpenRetrying(false)
        if (opened.ok !== true) return
        setOpenFailure(null)
        if (close !== undefined) {
          try { close() } catch (error) { /* leaving settings is best effort */ }
        }
        notifyLoadSuccess(target.alreadyLocal, target.title, target.renamed, target.warnings)
      }

      async function handleLoadResult(result, meta, depth) {
        if (!isRecord(result) || typeof result.kind !== 'string') {
          throw { code: 'INVALID_LOAD_RESULT', message: '' }
        }
        if (result.kind === 'loaded' || result.kind === 'already-local') {
          await finishLoad(result, meta)
          return
        }
        if (result.kind === 'needs-workspace-choice') {
          const candidates = Array.isArray(result.candidates) ? result.candidates.filter(isRecord) : []
          if (candidates.length === 0) throw { code: 'WORKSPACE_CHOICE_EMPTY', message: '' }
          setChoice({
            methodId: meta.methodId,
            workspaceDirName: meta.workspaceDirName,
            sessionId: meta.sessionId,
            title: meta.title,
            workspaceName: typeof result.workspaceName === 'string'
              ? result.workspaceName
              : (typeof meta.workspaceName === 'string' ? meta.workspaceName : ''),
            isDefaultWorkspace: result.isDefaultWorkspace === true || meta.isDefaultWorkspace === true,
            candidates,
            busy: false,
            error: null,
          })
          return
        }
        if (result.kind === 'needs-workspace-path') {
          if (depth >= 3) throw { code: 'INVALID_LOAD_RESULT', message: '' }
          const workspaceName = typeof result.workspaceName === 'string'
            ? result.workspaceName
            : (typeof meta.workspaceName === 'string' ? meta.workspaceName : '')
          const isDefault = result.isDefaultWorkspace === true || meta.isDefaultWorkspace === true
          const hints = formatPathHints(result.pathHints, t)
          setLoadNotice({
            key: hints === '' ? 'settings.sessionLoadPathPrompt' : 'settings.sessionLoadPathPromptWithHints',
            params: {
              title: meta.title,
              workspace: workspaceDisplayName(workspaceName, isDefault, t),
              hints,
            },
          })
          let path = null
          try {
            path = await pickDirectory()
          } catch (error) {
            throw normalizeProblem(error, 'PICKER_FAILED')
          }
          if (typeof path !== 'string' || path.trim() === '') {
            setLoadNotice(null)
            return
          }
          setLoadNotice(null)
          const retry = await apiRequest('POST', '/load', {
            methodId: meta.methodId,
            workspaceDirName: meta.workspaceDirName,
            sessionId: meta.sessionId,
            target: { path },
          })
          await handleLoadResult(retry, meta, depth + 1)
          return
        }
        throw { code: 'INVALID_LOAD_RESULT', message: '' }
      }

      async function handleLoad(meta) {
        if (loadBusy === true) return
        const rowKey = meta.methodId + ':' + meta.sessionId
        setBusyKey(rowKey)
        setNotice(null)
        setLoadError(null)
        setLoadNotice(null)
        setChoice(null)
        setOpenFailure(null)
        try {
          const result = await apiRequest('POST', '/load', {
            methodId: meta.methodId,
            workspaceDirName: meta.workspaceDirName,
            sessionId: meta.sessionId,
          })
          await handleLoadResult(result, meta, 0)
        } catch (error) {
          setLoadError(normalizeProblem(error))
        } finally {
          setBusyKey(null)
          setLoadNotice(null)
        }
      }

      async function chooseWorkspace(candidate) {
        if (choice === null || choice.busy === true) return
        if (!isRecord(candidate) || typeof candidate.workspaceId !== 'string' || candidate.workspaceId === '') return
        const current = choice
        const rowKey = current.methodId + ':' + current.sessionId
        setChoice({ ...current, busy: true, error: null })
        setNotice(null)
        setLoadError(null)
        setOpenFailure(null)
        setBusyKey(rowKey)
        try {
          let result
          try {
            result = await apiRequest('POST', '/load', {
              methodId: current.methodId,
              workspaceDirName: current.workspaceDirName,
              sessionId: current.sessionId,
              target: { workspaceId: candidate.workspaceId },
            })
          } catch (error) {
            setChoice(previous => previous === null ? previous : { ...previous, busy: false, error: normalizeProblem(error) })
            return
          }
          setChoice(null)
          const meta = {
            methodId: current.methodId,
            workspaceDirName: current.workspaceDirName,
            sessionId: current.sessionId,
            title: current.title,
            workspaceName: current.workspaceName,
            isDefaultWorkspace: current.isDefaultWorkspace,
          }
          try {
            await handleLoadResult(result, meta, 0)
          } catch (error) {
            setLoadError(normalizeProblem(error))
          }
        } finally {
          setBusyKey(null)
          setLoadNotice(null)
        }
      }

      function closeChoice() {
        if (choice !== null && choice.busy === true) return
        setChoice(null)
      }

      async function handleRefresh() {
        if (loading === true || refreshing === true || loadBusy === true) return
        setNotice(null)
        setLoadError(null)
        setLoadNotice(null)
        await reload(false)
      }

      async function pickAddDirectory() {
        if (pickingAdd === true || adding === true) return
        setPickingAdd(true)
        setAddError(null)
        try {
          const path = await pickDirectory()
          if (typeof path === 'string' && path.trim() !== '') {
            setAddForm(previous => ({ ...previous, directory: path }))
          }
        } catch (error) {
          setAddError(normalizeProblem(error, 'PICKER_FAILED'))
        } finally {
          setPickingAdd(false)
        }
      }

      async function handleAdd(event) {
        if (event !== undefined && event !== null && typeof event.preventDefault === 'function') event.preventDefault()
        if (adding === true) return
        const name = addForm.name.trim()
        const directory = addForm.directory.trim()
        const intervalSeconds = parseInterval(addForm.intervalSeconds)
        if (name === '') {
          setAddError({ code: 'VALIDATION_NAME', message: '' })
          return
        }
        if (directory === '') {
          setAddError({ code: 'VALIDATION_DIRECTORY', message: '' })
          return
        }
        if (intervalSeconds === null) {
          setAddError({ code: 'VALIDATION_INTERVAL', message: '' })
          return
        }
        setAdding(true)
        setAddError(null)
        setNotice(null)
        try {
          await apiRequest('POST', '/methods', { name, type: 'onedrive', directory, intervalSeconds })
          setAddForm(emptyAddForm())
          setNotice({ tone: 'success', key: 'settings.addSuccess', params: { name } })
          await reload(false)
        } catch (error) {
          setAddError(normalizeProblem(error))
        } finally {
          setAdding(false)
        }
      }

      function startEdit(method) {
        pendingEditFocusRef.current = null
        setEditingId(method.id)
        setEditForm({ name: method.name, intervalSeconds: String(method.intervalSeconds) })
        setEditError(null)
        setNotice(null)
      }

      function cancelEdit() {
        if (savingId !== null) return
        if (editingId !== null) pendingEditFocusRef.current = editingId
        setEditingId(null)
        setEditForm(null)
        setEditError(null)
      }

      async function handleSaveEdit(event, methodId) {
        if (event !== undefined && event !== null && typeof event.preventDefault === 'function') event.preventDefault()
        if (savingId !== null || editForm === null) return
        const name = editForm.name.trim()
        const intervalSeconds = parseInterval(editForm.intervalSeconds)
        if (name === '') {
          setEditError({ code: 'VALIDATION_NAME', message: '' })
          return
        }
        if (intervalSeconds === null) {
          setEditError({ code: 'VALIDATION_INTERVAL', message: '' })
          return
        }
        setSavingId(methodId)
        setEditError(null)
        setNotice(null)
        try {
          await apiRequest('PATCH', '/methods/' + encodeURIComponent(methodId), { name, intervalSeconds })
          pendingEditFocusRef.current = methodId
          setEditingId(null)
          setEditForm(null)
          setNotice({ tone: 'success', key: 'settings.updateSuccess', params: { name } })
          await reload(false)
        } catch (error) {
          setEditError(normalizeProblem(error))
        } finally {
          setSavingId(null)
        }
      }

      function openDelete(method) {
        setDeleteTarget(method)
        setDeleteError(null)
        setNotice(null)
      }

      function closeDelete() {
        if (deleteBusy === true) return
        setDeleteTarget(null)
        setDeleteError(null)
      }

      async function confirmDelete() {
        if (deleteTarget === null || deleteBusy === true) return
        const target = deleteTarget
        setDeleteBusy(true)
        setDeleteError(null)
        setNotice(null)
        try {
          await apiRequest('DELETE', '/methods/' + encodeURIComponent(target.id))
          setDeleteTarget(null)
          if (editingId === target.id) {
            setEditingId(null)
            setEditForm(null)
            setEditError(null)
          }
          setNotice({ tone: 'success', key: 'settings.deleteSuccess', params: { name: target.name } })
          await reload(false)
        } catch (error) {
          setDeleteError(normalizeProblem(error))
        } finally {
          setDeleteBusy(false)
        }
      }

      const groups = useMemo(() => buildRemoteGroups(methods, sessionsByMethod), [methods, sessionsByMethod])
      const mutationBusy = adding === true || pickingAdd === true || savingId !== null || deleteBusy === true
      const refreshDisabled = loading === true || refreshing === true || loadBusy === true || mutationBusy === true

      const renderPresets = (currentValue, onPick, disabled) => h('div', { className: 'dshsr-presets' },
        h('span', { className: 'dshsr-presets-label' }, t('settings.intervalPresetsLabel')),
        INTERVAL_PRESETS.map(value => h('button', {
          key: 'preset-' + String(value),
          type: 'button',
          className: 'dshsr-chip',
          'aria-pressed': String(currentValue).trim() === String(value) ? 'true' : 'false',
          disabled,
          onClick: () => { onPick(value) },
        }, t('settings.intervalPreset', { seconds: value }))))

      const renderEditForm = (method) => h('form', {
        key: 'edit-form-' + method.id,
        className: 'dshsr-form',
        noValidate: true,
        onSubmit: (event) => { handleSaveEdit(event, method.id) },
      },
      h('h4', { className: 'dshsr-form-title' }, t('settings.editMethodTitle', { name: method.name })),
      editError === null ? null : renderBanner('error', errorText(editError, t)),
      h('label', { className: 'dshsr-field' },
        h('span', { className: 'dshsr-label' }, t('settings.fieldName')),
        h('input', {
          ref: editNameInputRef,
          className: 'dshsr-input',
          type: 'text',
          value: editForm === null ? '' : editForm.name,
          disabled: savingId === method.id,
          'aria-label': t('settings.fieldName'),
          onChange: (event) => {
            setEditForm(previous => previous === null ? previous : { ...previous, name: event.target.value })
            setEditError(null)
          },
        })),
      h('div', { className: 'dshsr-field' },
        h('span', { className: 'dshsr-label' }, t('settings.fieldInterval')),
        h('div', { className: 'dshsr-row' },
          h('input', {
            className: 'dshsr-input dshsr-interval-input',
            type: 'number',
            min: MIN_INTERVAL,
            max: MAX_INTERVAL,
            step: 1,
            inputMode: 'numeric',
            value: editForm === null ? '' : editForm.intervalSeconds,
            disabled: savingId === method.id,
            'aria-label': t('settings.fieldInterval'),
            onChange: (event) => {
              setEditForm(previous => previous === null ? previous : { ...previous, intervalSeconds: event.target.value })
              setEditError(null)
            },
          }),
          h('span', { className: 'dshsr-unit' }, t('settings.intervalUnit')),
          renderPresets(editForm === null ? '' : editForm.intervalSeconds, (value) => {
            setEditForm(previous => previous === null ? previous : { ...previous, intervalSeconds: String(value) })
            setEditError(null)
          }, savingId === method.id)),
        h('span', { className: 'dshsr-hint' }, t('settings.intervalHint'))),
      h('div', { className: 'dshsr-meta-line' },
        h('span', { className: 'dshsr-meta-label' }, t('settings.fieldDirectory')),
        h('code', { className: 'dshsr-path' }, typeof method.directory === 'string' && method.directory !== '' ? method.directory : t('common.emptyValue'))),
      h('div', { className: 'dshsr-form-actions' },
        h('button', {
          type: 'button',
          className: 'dshsr-btn',
          disabled: savingId === method.id,
          onClick: cancelEdit,
        }, t('common.cancel')),
        h('button', {
          type: 'submit',
          className: 'dshsr-btn dshsr-btn-primary',
          disabled: savingId === method.id,
        }, savingId === method.id ? t('settings.saving') : t('settings.save'))))

      const renderMethodCard = (method) => {
        const editing = editingId === method.id && editForm !== null
        if (editing) {
          return h('li', { key: method.id, className: 'dshsr-card dshsr-method' }, renderEditForm(method))
        }
        return h('li', { key: method.id, className: 'dshsr-card dshsr-method' },
          h('div', { className: 'dshsr-method-head' },
            h('div', { className: 'dshsr-method-main' },
              h('div', { className: 'dshsr-method-name' }, method.name),
              h('div', { className: 'dshsr-meta-line' },
                h('span', { className: 'dshsr-badge' }, t('settings.typeOnedrive')))),
            h('div', { className: 'dshsr-actions' },
              h('button', {
                ref: (node) => {
                  if (node === null || node === undefined) editButtonRefs.current.delete(method.id)
                  else editButtonRefs.current.set(method.id, node)
                },
                type: 'button',
                className: 'dshsr-btn',
                disabled: savingId !== null || deleteBusy === true,
                onClick: () => { startEdit(method) },
              }, t('settings.edit')),
              h('button', {
                type: 'button',
                className: 'dshsr-btn dshsr-btn-danger',
                disabled: savingId !== null || deleteBusy === true,
                onClick: () => { openDelete(method) },
              }, t('settings.delete')))),
          h('div', { className: 'dshsr-meta-line' },
            h('span', { className: 'dshsr-meta-label' }, t('settings.fieldDirectory')),
            h('code', { className: 'dshsr-path' }, typeof method.directory === 'string' && method.directory !== '' ? method.directory : t('common.emptyValue'))),
          h('div', { className: 'dshsr-meta-line' }, t('settings.methodInterval', { seconds: method.intervalSeconds })))
      }

      const renderSessionRow = (session) => {
        const rowKey = session.methodId + ':' + session.sessionId
        const title = session.title !== null && session.title !== undefined && String(session.title).trim() !== ''
          ? String(session.title)
          : t('settings.sessionUntitled')
        const sourceDevice = session.sourceDevice !== '' ? session.sourceDevice : t('settings.unknownDevice')
        const pathNodes = []
        for (const pathInfo of session.machinePaths) {
          if (typeof pathInfo === 'string') {
            if (pathInfo !== '') {
              pathNodes.push(h('li', { key: 'path-' + String(pathNodes.length), className: 'dshsr-machine-path' }, pathInfo))
            }
            continue
          }
          if (!isRecord(pathInfo)) continue
          const machine = typeof pathInfo.machine === 'string' && pathInfo.machine !== ''
            ? pathInfo.machine
            : t('settings.unknownDevice')
          const workspacePath = typeof pathInfo.workspacePath === 'string' && pathInfo.workspacePath !== ''
            ? pathInfo.workspacePath
            : t('common.emptyValue')
          pathNodes.push(h('li', {
            key: 'path-' + String(pathNodes.length),
            className: 'dshsr-machine-path',
          }, t('settings.sessionMachinePath', { machine, path: workspacePath })))
        }
        const rowBusy = busyKey === rowKey
        const localExists = session.localExists === true
        const actionLabel = rowBusy
          ? t('settings.loadingAction')
          : (localExists ? t('settings.open') : t('settings.load'))
        const actionAriaLabel = t(localExists ? 'settings.openButtonAria' : 'settings.loadButtonAria', {
          title,
          method: session.methodName,
          sessionId: session.sessionId,
        })
        const meta = {
          methodId: session.methodId,
          workspaceDirName: session.workspaceDirName,
          sessionId: session.sessionId,
          title,
          workspaceName: session.workspaceName,
          isDefaultWorkspace: session.isDefaultWorkspace,
        }
        return h('li', { key: rowKey + ':' + title, className: 'dshsr-session' },
          h('div', { className: 'dshsr-session-main' },
            h('div', { className: 'dshsr-session-title' },
              h('span', { className: 'dshsr-session-name' }, title),
              localExists
                ? h('span', { className: 'dshsr-badge dshsr-badge-success' }, t('settings.sessionLocalExists'))
                : null,
              h('span', { className: 'dshsr-badge' }, t('settings.methodBadge', { name: session.methodName }))),
            h('div', { className: 'dshsr-meta-line' },
              h('span', { className: 'dshsr-meta-label' }, t('settings.sessionIdLabel')),
              h('code', { className: 'dshsr-code' }, session.sessionId)),
            h('div', { className: 'dshsr-meta-line' },
              h('span', { className: 'dshsr-meta-label' }, t('settings.sessionSourceLabel')),
              h('span', null, sourceDevice)),
            session.updatedAt === ''
              ? null
              : h('div', { className: 'dshsr-meta-line' },
                h('span', { className: 'dshsr-meta-label' }, t('settings.sessionUpdatedAtLabel')),
                h('time', {
                  dateTime: session.updatedAt,
                  title: session.updatedAt,
                }, formatDateTime(session.updatedAt))),
            pathNodes.length === 0
              ? null
              : h('div', { className: 'dshsr-meta-line' },
                h('span', { className: 'dshsr-meta-label' }, t('settings.sessionMachinePathsLabel')),
                h('ul', { className: 'dshsr-machine-paths' }, pathNodes))),
          h('div', { className: 'dshsr-session-actions' },
            h('button', {
              type: 'button',
              className: 'dshsr-btn dshsr-btn-primary',
              disabled: loadBusy === true || adding === true || savingId !== null || deleteBusy === true,
              'aria-label': actionAriaLabel,
              onClick: () => { handleLoad(meta) },
            }, actionLabel))
        )
      }

      const addFormNode = h('form', {
        className: 'dshsr-card dshsr-form',
        noValidate: true,
        onSubmit: handleAdd,
      },
      h('h4', { className: 'dshsr-form-title' }, t('settings.addMethodTitle')),
      addError === null ? null : renderBanner('error', errorText(addError, t)),
      h('label', { className: 'dshsr-field' },
        h('span', { className: 'dshsr-label' }, t('settings.fieldName')),
        h('input', {
          className: 'dshsr-input',
          type: 'text',
          value: addForm.name,
          placeholder: t('settings.fieldNamePlaceholder'),
          disabled: adding === true,
          'aria-label': t('settings.fieldName'),
          onChange: (event) => {
            const value = event.target.value
            setAddForm(previous => ({ ...previous, name: value }))
            setAddError(null)
          },
        })),
      h('div', { className: 'dshsr-field' },
        h('span', { className: 'dshsr-label' }, t('settings.fieldDirectory')),
        h('div', { className: 'dshsr-row' },
          h('input', {
            className: 'dshsr-input dshsr-grow',
            type: 'text',
            value: addForm.directory,
            placeholder: t('settings.fieldDirectoryPlaceholder'),
            readOnly: true,
            'aria-label': t('settings.fieldDirectory'),
            title: addForm.directory === '' ? undefined : addForm.directory,
          }),
          h('button', {
            type: 'button',
            className: 'dshsr-btn',
            disabled: adding === true || pickingAdd === true,
            onClick: pickAddDirectory,
          }, pickingAdd === true ? t('settings.picking') : t('settings.pickDirectory'))),
        h('span', { className: 'dshsr-hint' }, t('settings.directoryHint'))),
      h('div', { className: 'dshsr-field' },
        h('span', { className: 'dshsr-label' }, t('settings.fieldInterval')),
        h('div', { className: 'dshsr-row' },
          h('input', {
            className: 'dshsr-input dshsr-interval-input',
            type: 'number',
            min: MIN_INTERVAL,
            max: MAX_INTERVAL,
            step: 1,
            inputMode: 'numeric',
            value: addForm.intervalSeconds,
            disabled: adding === true,
            'aria-label': t('settings.fieldInterval'),
            onChange: (event) => {
              const value = event.target.value
              setAddForm(previous => ({ ...previous, intervalSeconds: value }))
              setAddError(null)
            },
          }),
          h('span', { className: 'dshsr-unit' }, t('settings.intervalUnit')),
          renderPresets(addForm.intervalSeconds, (value) => {
            setAddForm(previous => ({ ...previous, intervalSeconds: String(value) }))
            setAddError(null)
          }, adding === true)),
        h('span', { className: 'dshsr-hint' }, t('settings.intervalHint'))),
      h('div', { className: 'dshsr-form-actions' },
        h('button', {
          type: 'submit',
          className: 'dshsr-btn dshsr-btn-primary',
          disabled: adding === true || pickingAdd === true,
        }, adding === true ? t('settings.adding') : t('settings.addSubmit'))))

      const sessionAlerts = []
      let sessionReadFailed = false
      for (const method of methods) {
        const entry = sessionsByMethod[method.id]
        if (entry === undefined) continue
        if (entry.error !== null) {
          sessionReadFailed = true
          sessionAlerts.push(renderBanner(
            'error',
            t('settings.remoteMethodFailed', { name: method.name, reason: errorText(entry.error, t) }),
            'session-error-' + method.id,
          ))
        }
        if (entry.warnings.length > 0) {
          sessionAlerts.push(renderBanner(
            'warn',
            t('settings.remoteMethodWarnings', {
              name: method.name,
              warnings: entry.warnings.join(t('common.listSeparator')),
            }),
            'session-warning-' + method.id,
          ))
        }
      }

      const groupsNode = groups.length === 0
        ? (sessionReadFailed
          ? null
          : h('p', { className: 'dshsr-empty' }, t(methods.length === 0 ? 'settings.remoteNoMethods' : 'settings.remoteEmpty')))
        : h('div', { className: 'dshsr-groups' }, groups.map((group) => {
          const groupTitle = workspaceDisplayName(group.workspaceName, group.isDefault, t)
          return h('section', {
            key: group.key,
            className: 'dshsr-card dshsr-group',
            'aria-label': groupTitle,
          },
          h('div', { className: 'dshsr-group-head' },
            h('h4', { className: 'dshsr-group-title' }, groupTitle)),
          h('ul', { className: 'dshsr-session-list' }, group.sessions.map(renderSessionRow)))
        }))

      const bindingRows = buildBindingRows(bindings)
      const bindingsNode = loaded !== true
        ? null
        : h('section', { className: 'dshsr-section', 'aria-label': t('settings.bindingsTitle') },
          h('div', { className: 'dshsr-section-head' },
            h('h3', { className: 'dshsr-section-title' }, t('settings.bindingsTitle'))),
          bindingRows.length === 0
            ? h('p', { className: 'dshsr-empty' }, t('settings.bindingsEmpty'))
            : h('ul', { className: 'dshsr-binding-list' }, bindingRows.map((row) => {
              const tone = bindingTone(row.methods)
              return h('li', {
                key: 'binding-' + row.sessionId,
                className: 'dshsr-card dshsr-binding',
                'data-tone': tone === '' ? undefined : tone,
              },
              h('div', { className: 'dshsr-binding-session' },
                h('span', { className: 'dshsr-meta-label' }, t('settings.sessionIdLabel')),
                h('code', { className: 'dshsr-code' }, row.sessionId)),
              h('ul', { className: 'dshsr-binding-methods' }, row.methods.map((item, index) => {
                const itemTone = syncStatusTone(item.lastStatus)
                const badgeClass = 'dshsr-badge'
                  + (itemTone === 'success'
                    ? ' dshsr-badge-success'
                    : itemTone === 'warn'
                      ? ' dshsr-badge-warn'
                      : itemTone === 'error' ? ' dshsr-badge-error' : '')
                const messageRole = itemTone === 'error' ? 'alert' : (itemTone === 'warn' ? 'status' : undefined)
                return h('li', {
                  key: 'binding-method-' + (item.methodId === '' ? String(index) : item.methodId),
                  className: 'dshsr-binding-method',
                  'data-tone': itemTone === '' ? undefined : itemTone,
                },
                h('div', { className: 'dshsr-binding-method-head' },
                  h('span', { className: 'dshsr-binding-method-name' },
                    item.methodName === '' ? t('settings.unknownMethod') : item.methodName),
                  h('span', { className: badgeClass }, syncStatusLabel(item.lastStatus, t))),
                h('div', { className: 'dshsr-meta-line' },
                  h('span', { className: 'dshsr-meta-label' }, t('settings.bindingLastSync')),
                  item.lastSyncAt === ''
                    ? h('span', null, t('settings.syncStatus.never'))
                    : h('time', {
                      dateTime: item.lastSyncAt,
                      title: item.lastSyncAt,
                    }, formatDateTime(item.lastSyncAt))),
                item.lastMessage === ''
                  ? null
                  : h('p', {
                    className: 'dshsr-binding-message',
                    'data-tone': itemTone === '' ? undefined : itemTone,
                    role: messageRole,
                  }, item.lastMessage))
              })))
            })))

      const openFailureNode = openFailure === null
        ? null
        : h('div', {
          key: 'open-failure',
          className: 'dshsr-banner',
          'data-tone': 'error',
          role: 'alert',
        },
        h('span', { className: 'dshsr-banner-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'dshsr-banner-text' },
          t(openFailure.alreadyLocal ? 'settings.sessionOpenFailedAlreadyLocal' : 'settings.sessionOpenFailed', {
            title: openFailure.title,
            sessionId: openFailure.sessionId,
          })),
        h('button', {
          type: 'button',
          className: 'dshsr-btn',
          disabled: openRetrying === true,
          onClick: retryOpenSession,
        }, openRetrying === true ? t('settings.loadingAction') : t('settings.sessionOpenRetry')))

      const choiceModal = choice === null ? null : h(Modal, {
        key: 'workspace-choice-modal',
        open: true,
        onClose: closeChoice,
        title: t('settings.workspaceChoiceTitle'),
        className: 'dshsr-modal-wide',
        busy: choice.busy === true,
      },
      h('h2', { className: 'dshsr-modal-title' }, t('settings.workspaceChoiceTitle')),
      h('p', { className: 'dshsr-modal-text' }, t('settings.workspaceChoiceDesc', { title: choice.title })),
      choice.error === null ? null : renderBanner('error', errorText(choice.error, t)),
      h('div', { className: 'dshsr-choice-list' }, choice.candidates.map((candidate, index) => {
        const candidateTitle = typeof candidate.title === 'string' && candidate.title.trim() !== ''
          ? candidate.title
          : (typeof candidate.workspaceId === 'string' && candidate.workspaceId !== '' ? candidate.workspaceId : t('settings.workspaceUnnamed'))
        const candidatePath = typeof candidate.path === 'string' ? candidate.path : ''
        return h('button', {
          key: 'candidate-' + String(candidate.workspaceId === undefined ? index : candidate.workspaceId),
          type: 'button',
          className: 'dshsr-choice',
          disabled: choice.busy === true,
          'data-dshsr-autofocus': index === 0 ? 'true' : undefined,
          onClick: () => { chooseWorkspace(candidate) },
        },
        h('span', { className: 'dshsr-choice-title' }, candidateTitle),
        candidatePath === ''
          ? null
          : h('span', { className: 'dshsr-choice-path' }, t('settings.workspaceChoicePath', { path: candidatePath })))
      })),
      choice.busy === true ? h('p', { className: 'dshsr-loading', role: 'status' }, t('settings.loadingAction')) : null,
      h('div', { className: 'dshsr-modal-actions' },
        h('button', {
          type: 'button',
          className: 'dshsr-btn',
          disabled: choice.busy === true,
          onClick: closeChoice,
        }, t('common.cancel'))))

      const deleteModal = deleteTarget === null ? null : h(Modal, {
        key: 'delete-method-modal',
        open: true,
        onClose: closeDelete,
        title: t('settings.deleteTitle'),
        busy: deleteBusy === true,
      },
      h('h2', { className: 'dshsr-modal-title' }, t('settings.deleteTitle')),
      h('p', { className: 'dshsr-modal-text' }, t('settings.deleteConfirm', { name: deleteTarget.name })),
      deleteError === null ? null : renderBanner('error', errorText(deleteError, t)),
      deleteBusy === true ? h('p', { className: 'dshsr-loading', role: 'status' }, t('settings.deleting')) : null,
      h('div', { className: 'dshsr-modal-actions' },
        h('button', {
          type: 'button',
          className: 'dshsr-btn',
          'data-dshsr-autofocus': 'true',
          disabled: deleteBusy === true,
          onClick: closeDelete,
        }, t('common.cancel')),
        h('button', {
          type: 'button',
          className: 'dshsr-btn dshsr-btn-danger-solid',
          disabled: deleteBusy === true,
          onClick: confirmDelete,
        }, deleteBusy === true ? t('settings.deleting') : t('settings.delete'))))

      return h('section', { className: 'dshsr-root', 'aria-label': t('settings.title') },
        h('style', { key: 'dshsr-style' }, STYLES),
        h('div', { className: 'dshsr-page-head' },
          h('div', { className: 'dshsr-head' },
            h('h2', { className: 'dshsr-title' }, t('settings.title')),
            h('p', { className: 'dshsr-desc' }, t('settings.description')),
            h('p', { className: 'dshsr-note' }, t('settings.loadNote'))),
          h('div', { className: 'dshsr-page-actions' },
            h('button', {
              type: 'button',
              className: 'dshsr-btn',
              disabled: refreshDisabled,
              'aria-busy': refreshing === true ? 'true' : undefined,
              onClick: handleRefresh,
            }, refreshing === true ? t('settings.refreshing') : t('settings.refresh')))),
        loading === true && loaded !== true
          ? h('p', { className: 'dshsr-loading', role: 'status' }, t('settings.loading'))
          : null,
        pageError === null
          ? null
          : renderBanner('error', t('settings.loadFailed', { reason: errorText(pageError, t) }), 'page-error'),
        notice === null
          ? null
          : renderBanner(notice.tone, t(notice.key, notice.params), 'page-notice'),
        stateWarnings.length === 0
          ? null
          : renderBanner('warn', t('settings.hostWarnings', {
            warnings: stateWarnings.join(t('common.listSeparator')),
          }), 'host-warnings'),
        h('section', { className: 'dshsr-section', 'aria-label': t('settings.methodsTitle') },
          h('div', { className: 'dshsr-section-head' },
            h('h3', { className: 'dshsr-section-title' }, t('settings.methodsTitle'))),
          methods.length === 0
            ? (loaded === true && loading !== true
              ? h('p', { className: 'dshsr-empty' }, t('settings.methodsEmpty'))
              : null)
            : h('ul', { className: 'dshsr-list' }, methods.map(renderMethodCard)),
          addFormNode),
        bindingsNode,
        h('section', { className: 'dshsr-section', 'aria-label': t('settings.remoteTitle') },
          h('div', { className: 'dshsr-section-head' },
            h('h3', { className: 'dshsr-section-title' }, t('settings.remoteTitle'))),
          loadNotice === null
            ? null
            : renderBanner('info', t(loadNotice.key, loadNotice.params), 'load-notice'),
          loadError === null ? null : renderBanner('error', errorText(loadError, t), 'load-error'),
          openFailureNode,
          sessionAlerts,
          loaded === true ? groupsNode : null),
        choiceModal,
        deleteModal)
    }

    // ------------------------------------------------------------------ session menu

    async function enableMethod(target, method, t, overlay) {
      const name = typeof method.name === 'string' && method.name !== '' ? method.name : method.id
      overlay.showToast(t('menu.enableProgress', { name }), 'progress')
      try {
        const result = await apiRequest('POST', '/sessions/' + encodeURIComponent(target.sessionId) + '/enable', {
          methodId: method.id,
        })
        const notice = buildEnableNotice(result, name, t)
        overlay.showToast(notice.text, notice.tone)
      } catch (error) {
        overlay.showToast(t('menu.enableFailed', { reason: errorText(normalizeProblem(error), t) }), 'error')
      }
    }

    async function syncSession(target, t, overlay) {
      overlay.showToast(t('menu.syncProgress'), 'progress')
      try {
        const result = await apiRequest('POST', '/sessions/' + encodeURIComponent(target.sessionId) + '/sync', {})
        const notice = buildSyncNotice(isRecord(result) ? result.results : null, t)
        overlay.showToast(notice.text, notice.tone)
      } catch (error) {
        overlay.showToast(t('menu.syncFailed', { reason: errorText(normalizeProblem(error), t) }), 'error')
      }
    }

    async function retryReadState(t, overlay) {
      overlay.showToast(t('menu.stateRetryProgress'), 'progress')
      try {
        const state = await apiRequest('GET', '/state')
        const count = Array.isArray(state.methods) ? state.methods.length : 0
        overlay.showToast(t('menu.stateRetrySuccess', { count }), 'success')
      } catch (error) {
        overlay.showToast(t('menu.stateLoadFailed', { reason: errorText(normalizeProblem(error), t) }), 'error')
      }
    }

    async function resolveSessionMenu(target, signal, t, overlay) {
      const sessionId = isRecord(target) && typeof target.sessionId === 'string' ? target.sessionId : ''
      let state
      try {
        state = await apiRequest('GET', '/state', undefined, signal)
      } catch (error) {
        if ((signal !== undefined && signal.aborted === true) || isAbortLike(error)) return []
        return [{
          id: 'session-roaming',
          label: t('menu.root'),
          children: [
            {
              id: 'session-roaming-state-error',
              label: t('menu.stateLoadFailed', { reason: errorText(normalizeProblem(error), t) }),
              disabled: true,
            },
            {
              id: 'session-roaming-state-retry',
              label: t('menu.stateRetry'),
              failureLabel: t('menu.actionFailed'),
              run: () => retryReadState(t, overlay),
            },
          ],
        }]
      }
      if (sessionId === '') {
        return [{
          id: 'session-roaming',
          label: t('menu.root'),
          children: [{
            id: 'session-roaming-invalid-session',
            label: t('menu.stateLoadFailed', { reason: errorText({ code: 'INVALID_REQUEST', message: '' }, t) }),
            disabled: true,
          }],
        }]
      }
      const seenMethods = new Set()
      const methods = []
      if (Array.isArray(state.methods)) {
        for (const method of state.methods) {
          if (!isRecord(method) || typeof method.id !== 'string' || method.id === '') continue
          if (seenMethods.has(method.id)) continue
          seenMethods.add(method.id)
          methods.push(method)
        }
      }
      const bindings = isRecord(state.bindings) ? state.bindings : {}
      const binding = bindings[sessionId]
      const boundMethodIds = isRecord(binding) && Array.isArray(binding.methodIds) ? binding.methodIds : []
      const boundSet = new Set(boundMethodIds.filter(id => typeof id === 'string'))
      const hasBinding = boundSet.size > 0
      // DSH's Web Menu resolves nested submenu children as leaves and refuses to
      // select an action that still has children. Keep every entry under the
      // single Session roaming submenu as a leaf; never add a second children level.
      const children = methods.map((method) => {
        const name = typeof method.name === 'string' && method.name !== '' ? method.name : method.id
        const enabled = boundSet.has(method.id)
        const item = {
          id: 'session-roaming-enable-' + method.id,
          label: enabled ? t('menu.enabledMethod', { name }) : t('menu.enableMethod', { name }),
          disabled: enabled,
          failureLabel: t('menu.actionFailed'),
        }
        if (enabled !== true) {
          item.run = () => enableMethod({ sessionId }, method, t, overlay)
        }
        return item
      })
      const enabledNames = methods
        .filter(method => boundSet.has(method.id))
        .map(method => (typeof method.name === 'string' && method.name !== '' ? method.name : method.id))
      if (enabledNames.length > 0) {
        const names = enabledNames.join(t('common.listSeparator'))
        children.push({
          id: 'session-roaming-enabled-summary',
          label: t('menu.enabledSummary', { names }),
          run: () => { overlay.showToast(t('menu.enabledSummaryToast', { names }), 'info') },
        })
      }
      if (methods.length === 0) {
        children.push({
          id: 'session-roaming-no-methods',
          label: t('menu.noMethods'),
          disabled: true,
        })
        children.push({
          id: 'session-roaming-no-methods-help',
          label: t('menu.noMethodsHelp'),
          run: () => { overlay.showToast(t('menu.noMethodsHelpToast'), 'info') },
        })
      }
      if (hasBinding === true) {
        children.push({
          id: 'session-roaming-sync',
          label: t('menu.sync'),
          failureLabel: t('menu.actionFailed'),
          run: () => syncSession({ sessionId }, t, overlay),
        })
        children.push({
          id: 'session-roaming-disable',
          label: t('menu.disable'),
          danger: true,
          failureLabel: t('menu.actionFailed'),
          run: () => { overlay.showDisableModal(sessionId, isRecord(target) && typeof target.displayTitle === 'string' ? target.displayTitle : '') },
        })
      }
      return [{
        id: 'session-roaming',
        label: t('menu.root'),
        children,
      }]
    }

    // ------------------------------------------------------------------ plugin entry

    const inject = ['slots', 'contextMenus', 'locale', 'uiWorkspace']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      const overlay = createOverlayRuntime()
      const resolveUiWorkspace = () => {
        const ui = ctx.uiWorkspace !== undefined
          ? ctx.uiWorkspace
          : (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined)
        if (ui === undefined || ui === null || typeof ui.pickDirectory !== 'function' || typeof ui.openSession !== 'function') {
          throw { code: 'UI_WORKSPACE_UNAVAILABLE', message: '' }
        }
        return ui
      }
      const notify = (message, tone) => { overlay.showToast(message, tone) }

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-roaming: dictionaries')
      ctx.effect(() => () => { overlay.dispose() }, 'session-roaming: overlay runtime')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'session-roaming',
        order: 500,
        label: () => t('settings.title'),
        locale: NS,
        inject: () => ({
          pickDirectory: () => resolveUiWorkspace().pickDirectory(),
          openSession: (sessionId) => { resolveUiWorkspace().openSession(sessionId) },
          notify,
        }),
      }, SettingsSection))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-roaming',
        order: 500,
        locale: NS,
        inject: () => ({ overlay }),
      }, OverlayHost))

      ctx.effect(() => ctx.contextMenus.register({
        id: 'session-roaming',
        target: 'session',
        order: 500,
        resolve: (target, signal) => resolveSessionMenu(target, signal, t, overlay),
      }), 'session-roaming: session menu')
    }

    return { inject, apply }
  },
})
