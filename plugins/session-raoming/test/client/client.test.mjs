import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createFakeReact } from './fake-react.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..', '..')
const clientPath = path.join(pluginRoot, 'client.js')
const hostHttpPath = path.join(pluginRoot, 'host', 'http.js')
const clientSource = fs.readFileSync(clientPath, 'utf8')
const NS = 'sessionRoaming'
const API = '/session-roaming/api'

// ------------------------------------------------------------------ helpers

async function loadPlugin() {
  const captured = []
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  const previousWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) { captured.push(definition) },
    },
  }
  try {
    await import(pathToFileURL(clientPath).href + '?test=' + String(Date.now()) + '-' + String(Math.random()))
  } finally {
    if (hadWindow) globalThis.window = previousWindow
    else delete globalThis.window
  }
  assert.equal(captured.length, 1, 'client.js must call window.__ModuleLoader__.load once')
  const definition = captured[0]
  const fakeReact = createFakeReact()
  const requires = []
  const plugin = definition.factory((name) => {
    requires.push(name)
    if (name !== 'react') throw new Error('unexpected require: ' + name)
    return fakeReact.React
  })
  return { definition, plugin, requires, fakeReact }
}

function createFakeCtx() {
  const dictionaries = new Map()
  let activeLocale = 'zh'
  const bound = new Map()
  const cleanup = []
  const registrations = {
    localeRegistrations: [],
    slotInjections: [],
    slotRegistrations: [],
    contextMenus: [],
    effects: [],
  }
  const translateFor = (ns) => (key, params) => {
    const nsDicts = dictionaries.get(ns)
    const chain = activeLocale === 'zh' ? ['zh', 'en'] : [activeLocale, 'en']
    let template
    for (const localeId of chain) {
      const dict = nsDicts && nsDicts[localeId]
      if (dict && Object.prototype.hasOwnProperty.call(dict, key) && typeof dict[key] === 'string') {
        template = dict[key]
        break
      }
    }
    if (template === undefined) return key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
    ))
  }
  const locale = {
    register(ns, dicts) {
      dictionaries.set(ns, dicts)
      registrations.localeRegistrations.push({ ns, dicts })
      return () => {
        if (dictionaries.get(ns) === dicts) dictionaries.delete(ns)
      }
    },
    bind(ns) {
      if (!bound.has(ns)) bound.set(ns, translateFor(ns))
      return bound.get(ns)
    },
    getSnapshot() {
      return { active: activeLocale, revision: 1, locales: [] }
    },
    subscribe() { return () => {} },
  }
  const slots = {
    inject(key, callback) {
      registrations.slotInjections.push(key)
      const result = callback()
      const dispose = typeof result === 'function' ? result : () => {}
      cleanup.push(dispose)
      return dispose
    },
    register(options, component) {
      const entry = { options, component }
      registrations.slotRegistrations.push(entry)
      return () => {
        const index = registrations.slotRegistrations.indexOf(entry)
        if (index >= 0) registrations.slotRegistrations.splice(index, 1)
      }
    },
  }
  const contextMenus = {
    register(contribution) {
      registrations.contextMenus.push(contribution)
      return () => {
        const index = registrations.contextMenus.indexOf(contribution)
        if (index >= 0) registrations.contextMenus.splice(index, 1)
      }
    },
  }
  const uiWorkspace = {
    opened: [],
    pickDirectory: async () => null,
    openSession(sessionId) { uiWorkspace.opened.push(sessionId) },
  }
  const services = { slots, contextMenus, locale, uiWorkspace }
  const ctx = {
    locale,
    slots,
    contextMenus,
    uiWorkspace,
    get(name) { return services[name] },
    effect(callback, label) {
      const dispose = callback()
      registrations.effects.push({ label, dispose })
      const fn = typeof dispose === 'function' ? dispose : () => {}
      cleanup.push(fn)
      return fn
    },
  }
  return {
    ctx,
    registrations,
    dictionaries,
    uiWorkspace,
    getT(ns) { return locale.bind(ns) },
    setActive(localeId) { activeLocale = localeId },
    dispose() {
      for (const fn of cleanup.splice(0).reverse()) {
        try { fn() } catch (error) { /* ignore test cleanup */ }
      }
    },
  }
}

function findSlotRegistration(fakeCtx, name, id) {
  return fakeCtx.registrations.slotRegistrations.find(entry => (
    entry.options.name === name && entry.options.id === id
  ))
}

async function setupClient(uiWorkspaceOverrides) {
  const loaded = await loadPlugin()
  const fakeCtx = createFakeCtx()
  if (uiWorkspaceOverrides) Object.assign(fakeCtx.ctx.uiWorkspace, uiWorkspaceOverrides)
  loaded.plugin.apply(fakeCtx.ctx)
  const settingsReg = findSlotRegistration(fakeCtx, 'settings.section', 'session-roaming')
  const overlayReg = findSlotRegistration(fakeCtx, 'shell.overlay', 'session-roaming')
  const menuReg = fakeCtx.registrations.contextMenus[0]
  assert.ok(settingsReg, 'settings.section registration missing')
  assert.ok(overlayReg, 'shell.overlay registration missing')
  assert.ok(menuReg, 'session menu registration missing')
  const t = fakeCtx.getT(NS)
  const injected = settingsReg.options.inject()
  const overlay = overlayReg.options.inject().overlay
  return {
    ...loaded,
    fakeCtx,
    ctx: fakeCtx.ctx,
    registrations: fakeCtx.registrations,
    settingsReg,
    overlayReg,
    menuReg,
    t,
    injected,
    overlay,
  }
}

function installFetch(handler) {
  const calls = []
  const hadFetch = Object.prototype.hasOwnProperty.call(globalThis, 'fetch')
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    let body
    if (typeof init.body === 'string' && init.body !== '') body = JSON.parse(init.body)
    const call = {
      url: String(input),
      method: String(init.method || 'GET').toUpperCase(),
      init,
      body,
    }
    calls.push(call)
    const result = handler(call, calls.length - 1)
    if (result && result.networkError === true) throw new TypeError('fetch failed')
    if (result && result.abortError === true) {
      const error = new Error('aborted')
      error.name = 'AbortError'
      throw error
    }
    const status = result && typeof result.status === 'number' ? result.status : 200
    const payload = result && Object.prototype.hasOwnProperty.call(result, 'payload') ? result.payload : result
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      text: async () => JSON.stringify(payload),
    }
  }
  return {
    calls,
    restore() {
      if (hadFetch) globalThis.fetch = previousFetch
      else delete globalThis.fetch
    },
  }
}

function hostNodes(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const item of node) hostNodes(item, out)
    return out
  }
  if (node.type === '#array') {
    for (const item of node.children) hostNodes(item, out)
    return out
  }
  if (node.type === '#text') return out
  out.push(node)
  for (const child of node.children || []) hostNodes(child, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.type === '#text') return node.text
  if (node.type === '#array') return node.children.map(textOf).join('')
  return (node.children || []).map(textOf).join('')
}

function findAll(root, predicate) {
  return hostNodes(root).filter(predicate)
}

function findOne(root, predicate) {
  return findAll(root, predicate)[0]
}

function findButton(root, label) {
  return findOne(root, node => node.type === 'button' && textOf(node) === label)
}

function findDialog(root) {
  return findOne(root, node => node.type === 'div' && node.props && node.props.role === 'dialog')
}

function findForm(root, includesText) {
  return findAll(root, node => node.type === 'form').find(form => textOf(form).includes(includesText))
}

function findInput(root, ariaLabel) {
  return findOne(root, node => node.type === 'input' && node.props['aria-label'] === ariaLabel)
}

function setInput(input, value) {
  assert.ok(input, 'input not found')
  assert.equal(typeof input.props.onChange, 'function')
  input.props.onChange({ target: { value } })
}

function click(node) {
  assert.ok(node, 'button not found')
  assert.equal(typeof node.props.onClick, 'function')
  node.props.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: node })
}

function submit(form) {
  assert.ok(form, 'form not found')
  assert.equal(typeof form.props.onSubmit, 'function')
  form.props.onSubmit({ preventDefault() {} })
}

function actionById(actions, id) {
  for (const action of actions) {
    if (action.id === id) return action
    if (Array.isArray(action.children)) {
      const found = actionById(action.children, id)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function collectMenuActions(actions, depth = 0, out = []) {
  for (const action of actions) {
    out.push({ action, depth })
    if (Array.isArray(action.children)) collectMenuActions(action.children, depth + 1, out)
  }
  return out
}

function assertSingleLevelMenu(actions) {
  // DSH's Web Menu resolves submenu children as leaves and refuses to select an
  // action that still has children. Only the contributed root may have children.
  assert.ok(Array.isArray(actions) && actions.length > 0)
  const entries = collectMenuActions(actions)
  for (const { action, depth } of entries) {
    if (depth === 0) continue
    assert.equal(action.children, undefined, 'nested submenu action: ' + String(action.id))
  }
  const roots = entries.filter(entry => entry.depth === 0 && Array.isArray(entry.action.children))
  assert.ok(roots.length > 0, 'expected the contributed root submenu')
  for (const root of roots) {
    assert.ok(root.action.children.length > 0, 'root submenu must not be empty')
  }
}

function mountSettings(setup, closeImpl, options = {}) {
  const order = []
  setup.ctx.uiWorkspace.openSession = typeof options.openSession === 'function'
    ? options.openSession
    : (sessionId) => { order.push('open:' + sessionId) }
  const view = setup.fakeReact.mount(setup.settingsReg.component, {
    id: 'session-roaming',
    close: () => {
      order.push('close')
      if (typeof closeImpl === 'function') closeImpl()
    },
    t: setup.t,
    ...setup.injected,
    ...(Array.isArray(options.retryDelays) ? { openSessionRetryDelays: options.retryDelays } : {}),
  })
  return { view, order }
}

function findSessionRow(root, sessionId) {
  return findOne(root, node => node.type === 'li'
    && String(node.props.className || '').includes('dshsr-session')
    && textOf(node).includes(sessionId))
}

function makeStatePayload(methods, bindings = {}, warnings = []) {
  return { ok: true, methods, bindings, warnings }
}

function makeSessionsPayload(methodId, sessions, warnings = []) {
  return { ok: true, methodId, sessions, warnings }
}

const METHOD_ONE = {
  id: 'm1',
  name: 'Main',
  type: 'onedrive',
  directory: 'C:\\OneDrive\\Roaming',
  intervalSeconds: 300,
}

const SESSION_ONE = {
  sessionId: 's1',
  title: 'Alpha',
  workspaceName: 'Work',
  isDefaultWorkspace: false,
  workspaceDirName: 'workspace-dir-1',
  sourceDevice: 'dev-a',
  updatedAt: '2026-01-02T00:00:00.000Z',
  machinePaths: [{ machine: 'dev-a', workspacePath: 'C:\\Work' }],
  localExists: true,
}

// ------------------------------------------------------------------ static checks

test('client.js parses as plain JavaScript with no JSX, no DSH imports, and only require("react")', () => {
  assert.doesNotThrow(() => new vm.Script(clientSource, { filename: 'client.js' }))
  const requires = [...clientSource.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(match => match[1])
  assert.ok(requires.length >= 1, 'the factory must require react')
  assert.deepEqual([...new Set(requires)], ['react'])
  assert.doesNotMatch(clientSource, /^\s*import\s/m)
  assert.doesNotMatch(clientSource, /@deepseek-ai/)
  assert.doesNotMatch(clientSource, /\bcreatePortal\b/)
  assert.doesNotMatch(clientSource, /document\.body/)
  assert.doesNotMatch(clientSource, /appendChild\s*\(/)
  assert.doesNotMatch(clientSource, /[\u200B\uFEFF]/, 'no zero-width spaces or BOM')
  assert.match(clientSource, /window\.__ModuleLoader__\.load\(/)
  assert.match(clientSource, /React\.createElement/)
  assert.match(clientSource, /--dsw-alias-bg-base/)
  assert.match(clientSource, /--dsw-alias-label-primary/)
  assert.match(clientSource, /--dsw-alias-brand-primary/)
  assert.match(clientSource, /--dsw-alias-state-error-primary/)
  assert.doesNotMatch(clientSource, /rgba\(/, 'mask/shadow colors must use host tokens or color-mix')
  assert.match(clientSource, /--dsw-alias-bg-mask-1/)
  assert.match(clientSource, /--dsw-elevation-prominent/)
  assert.match(clientSource, /--dsw-shadow-lv3/)
  assert.doesNotMatch(clientSource, /settings\.workspaceChoiceLoadAria/)
  assert.doesNotMatch(clientSource, /settings\.sessionLoadFailed/)
})

test('zh and en dictionaries are complete and every literal t() key exists', async () => {
  const loaded = await loadPlugin()
  const fakeCtx = createFakeCtx()
  loaded.plugin.apply(fakeCtx.ctx)
  const registration = fakeCtx.registrations.localeRegistrations[0]
  assert.equal(registration.ns, NS)
  const { zh, en } = registration.dicts
  assert.ok(zh && en, 'both baseline dictionaries must be registered')
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  assert.ok(Object.keys(zh).length > 100)
  for (const key of Object.keys(zh)) {
    assert.equal(typeof zh[key], 'string', key)
    assert.equal(typeof en[key], 'string', key)
    assert.ok(zh[key].trim() !== '', 'empty zh value: ' + key)
    assert.ok(en[key].trim() !== '', 'empty en value: ' + key)
  }
  const literalKeys = new Set([...clientSource.matchAll(/\bt\(\s*'([^']+)'/g)].map(match => match[1]))
  assert.ok(literalKeys.size > 50)
  for (const key of literalKeys) {
    assert.ok(Object.prototype.hasOwnProperty.call(zh, key), 'zh missing key: ' + key)
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), 'en missing key: ' + key)
  }
  // Chinese copy belongs only to the zh dictionary.
  const zhStart = clientSource.indexOf('const zh = {')
  const enStart = clientSource.indexOf('const en = {')
  const stylesStart = clientSource.indexOf('const STYLES = `')
  assert.ok(zhStart > 0 && enStart > zhStart && stylesStart > enStart)
  const cjk = /[\u4e00-\u9fff]/
  assert.equal(cjk.test(clientSource.slice(0, zhStart)), false)
  assert.equal(cjk.test(clientSource.slice(enStart, stylesStart)), false)
  assert.equal(cjk.test(clientSource.slice(stylesStart)), false)
  // The service's stable error codes all have localized copy.
  if (fs.existsSync(hostHttpPath)) {
    const httpSource = fs.readFileSync(hostHttpPath, 'utf8')
    const mapStart = httpSource.indexOf('STATUS_BY_CODE')
    const mapEnd = httpSource.indexOf('}))', mapStart)
    assert.ok(mapStart > 0 && mapEnd > mapStart, 'STATUS_BY_CODE block not found')
    const codes = [...httpSource.slice(mapStart, mapEnd).matchAll(/^\s{2}([A-Z][A-Z0-9_]+):\s*\d+/gm)].map(match => match[1])
    assert.ok(codes.length > 10)
    for (const code of codes) {
      assert.ok(Object.prototype.hasOwnProperty.call(zh, 'error.' + code), 'zh missing error.' + code)
      assert.ok(Object.prototype.hasOwnProperty.call(en, 'error.' + code), 'en missing error.' + code)
    }
  }
  // Additional stable codes raised by the Host service and import workers.
  for (const code of [
    'WORKSPACE_TARGET_MISMATCH',
    'SESSION_DATA_MISSING',
    'SESSION_CREATE_FAILED',
    'SESSION_START_FAILED',
    'SESSION_TITLE_RENAME_FAILED',
    'SESSION_DISPOSE_FAILED',
    'WORKSPACE_ATTACH_FAILED',
    'LOAD_PLAN_INVALID',
    'HOST_SERVICE_UNAVAILABLE',
    'REMOTE_CHANGED',
    'REMOTE_DIVERGED',
    'REMOTE_NOT_OLDER',
    'LOCAL_STATE_INVALID',
    'SOURCE_DIR_MISSING',
    'SOURCE_DIR_UNREADABLE',
    'SOURCE_DIR_INVALID',
    'TARGET_DIR_INVALID',
    'TARGET_PATH_BLOCKED',
    'PATH_BLOCKED',
    'ROOT_INVALID',
    'ATTACHMENT_ABORTED',
    'ATTACHMENT_SOURCE_ROOT_INVALID',
    'ATTACHMENT_TARGET_ROOT_INVALID',
    'ATTACHMENT_ENUMERATE_FAILED',
    'ATTACHMENT_SOURCE_STAT_FAILED',
    'ATTACHMENT_TARGET_STAT_FAILED',
    'ATTACHMENT_SOURCE_CHANGED',
    'ATTACHMENT_TARGET_DIFFERS',
    'ATTACHMENT_TARGET_NOT_REGULAR',
    'ATTACHMENT_TARGET_RACE',
    'ATTACHMENT_COPY_FAILED',
    'ATTACHMENT_COPY_VERIFY_FAILED',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(zh, 'error.' + code), 'zh missing error.' + code)
    assert.ok(Object.prototype.hasOwnProperty.call(en, 'error.' + code), 'en missing error.' + code)
  }
  // Every stable code raised by the Host/import/sync sources must have copy.
  const hostSources = []
  const collectJs = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) collectJs(full)
      else if (entry.name.endsWith('.js')) hostSources.push(fs.readFileSync(full, 'utf8'))
    }
  }
  collectJs(path.join(pluginRoot, 'host'))
  for (const name of ['index.js']) {
    const file = path.join(pluginRoot, name)
    if (fs.existsSync(file)) hostSources.push(fs.readFileSync(file, 'utf8'))
  }
  const hostCodes = new Set()
  for (const source of hostSources) {
    for (const match of source.matchAll(/RoamingError\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) hostCodes.add(match[1])
    for (const match of source.matchAll(/\bcode:\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) hostCodes.add(match[1])
  }
  if (hostCodes.size > 0) {
    for (const code of hostCodes) {
      assert.ok(Object.prototype.hasOwnProperty.call(zh, 'error.' + code), 'zh missing error.' + code)
      assert.ok(Object.prototype.hasOwnProperty.call(en, 'error.' + code), 'en missing error.' + code)
    }
  }
})

// ------------------------------------------------------------------ loader and registrations

test('factory returns { inject, apply } and apply registers locale, settings.section, shell.overlay and the session menu', async () => {
  const loaded = await loadPlugin()
  assert.equal(loaded.definition.id, '@local/dsh-session-roaming')
  assert.equal(typeof loaded.definition.factory, 'function')
  assert.deepEqual(loaded.requires, ['react'])
  assert.deepEqual(loaded.plugin.inject, ['slots', 'contextMenus', 'locale', 'uiWorkspace'])
  assert.equal(typeof loaded.plugin.apply, 'function')

  const fakeCtx = createFakeCtx()
  assert.doesNotThrow(() => loaded.plugin.apply(fakeCtx.ctx))
  const { registrations } = fakeCtx
  assert.equal(registrations.localeRegistrations.length, 1)
  assert.equal(registrations.localeRegistrations[0].ns, NS)
  assert.deepEqual(registrations.slotInjections.sort(), ['settings.section', 'shell.overlay'])

  const settings = findSlotRegistration(fakeCtx, 'settings.section', 'session-roaming')
  assert.ok(settings)
  assert.equal(settings.options.locale, NS)
  assert.equal(typeof settings.options.label, 'function')
  assert.equal(settings.options.label(), registrations.localeRegistrations[0].dicts.zh['settings.title'])
  fakeCtx.setActive('en')
  assert.equal(settings.options.label(), registrations.localeRegistrations[0].dicts.en['settings.title'])
  assert.equal(typeof settings.component, 'function')
  const injected = settings.options.inject()
  assert.equal(typeof injected.pickDirectory, 'function')
  assert.equal(typeof injected.openSession, 'function')
  assert.equal(typeof injected.notify, 'function')

  const overlay = findSlotRegistration(fakeCtx, 'shell.overlay', 'session-roaming')
  assert.ok(overlay)
  assert.equal(overlay.options.locale, NS)
  assert.equal(typeof overlay.component, 'function')
  const overlayInjected = overlay.options.inject()
  assert.equal(typeof overlayInjected.overlay.getSnapshot, 'function')
  assert.equal(typeof overlayInjected.overlay.subscribe, 'function')
  assert.deepEqual(overlayInjected.overlay.getSnapshot(), { modal: null, toast: null })

  assert.equal(registrations.contextMenus.length, 1)
  const menu = registrations.contextMenus[0]
  assert.equal(menu.id, 'session-roaming')
  assert.equal(menu.target, 'session')
  assert.equal(menu.order, 500)
  assert.equal(typeof menu.resolve, 'function')
  assert.ok(registrations.effects.some(entry => /dictionaries/.test(entry.label)))
  assert.ok(registrations.effects.some(entry => /session menu/.test(entry.label)))
  fakeCtx.dispose()
})

// ------------------------------------------------------------------ context menu

test('session menu fetches fresh state, marks enabled methods, and hides sync/disable when unbound', async () => {
  const setup = await setupClient()
  const methods = [
    { id: 'm1', name: 'One', type: 'onedrive', directory: 'C:\\One', intervalSeconds: 300 },
    { id: 'm2', name: 'Two', type: 'onedrive', directory: 'C:\\Two', intervalSeconds: 300 },
  ]
  let currentState = makeStatePayload(methods, { s1: { methodIds: ['m1'] } })
  let failure = null
  const stub = installFetch((call) => {
    assert.equal(call.url, API + '/state')
    assert.equal(call.method, 'GET')
    if (failure !== null) return failure
    return { payload: currentState }
  })
  try {
    const t = setup.t
    const controller = new AbortController()
    const actions = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'My Session' }, controller.signal)
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0].init.credentials, 'same-origin')
    assert.equal(stub.calls[0].init.headers.Accept, 'application/json')
    const root = actions[0]
    assert.equal(root.id, 'session-roaming')
    assert.equal(root.label, t('menu.root'))
    assertSingleLevelMenu(actions)
    // The old nested "启用数据漫游" parent is gone; methods are flat leaves.
    assert.equal(actionById(actions, 'session-roaming-enable'), undefined)
    assert.equal(root.children.length, 5)
    const enabledOne = actionById(actions, 'session-roaming-enable-m1')
    assert.ok(enabledOne)
    assert.equal(enabledOne.label, t('menu.enabledMethod', { name: 'One' }))
    assert.equal(enabledOne.disabled, true)
    assert.equal(enabledOne.run, undefined)
    assert.equal(enabledOne.children, undefined)
    const enableTwo = actionById(actions, 'session-roaming-enable-m2')
    assert.ok(enableTwo)
    assert.equal(enableTwo.label, t('menu.enableMethod', { name: 'Two' }))
    assert.equal(enableTwo.disabled, false)
    assert.equal(typeof enableTwo.run, 'function')
    assert.equal(enableTwo.children, undefined)
    // Enabled methods remain visually disabled, with a focusable summary so keyboard
    // and screen-reader users can still perceive the state.
    const summary = actionById(actions, 'session-roaming-enabled-summary')
    assert.ok(summary)
    assert.equal(summary.label, t('menu.enabledSummary', { names: 'One' }))
    assert.equal(typeof summary.run, 'function')
    assert.equal(summary.children, undefined)
    summary.run()
    assert.equal(setup.overlay.getSnapshot().toast.tone, 'info')
    assert.equal(setup.overlay.getSnapshot().toast.message, t('menu.enabledSummaryToast', { names: 'One' }))
    assert.ok(actionById(actions, 'session-roaming-sync'))
    assert.equal(actionById(actions, 'session-roaming-sync').label, t('menu.sync'))
    assert.ok(actionById(actions, 'session-roaming-disable'))
    assert.equal(actionById(actions, 'session-roaming-disable').danger, true)

    // Unbound session: two flat enable leaves, with no summary/sync/disable.
    const unbound = await setup.menuReg.resolve({ sessionId: 's2', displayTitle: 'Other' }, controller.signal)
    assert.equal(stub.calls.length, 2)
    assertSingleLevelMenu(unbound)
    assert.equal(unbound[0].children.length, 2)
    assert.equal(actionById(unbound, 'session-roaming-sync'), undefined)
    assert.equal(actionById(unbound, 'session-roaming-disable'), undefined)
    assert.equal(actionById(unbound, 'session-roaming-enabled-summary'), undefined)
    const unboundTwo = actionById(unbound, 'session-roaming-enable-m2')
    assert.equal(unboundTwo.label, t('menu.enableMethod', { name: 'Two' }))
    assert.equal(unboundTwo.disabled, false)
    assert.equal(typeof unboundTwo.run, 'function')
    assert.equal(unboundTwo.children, undefined)

    // No configured methods: disabled explanation plus focusable help, both flat.
    currentState = makeStatePayload([], {})
    const empty = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'My Session' }, controller.signal)
    assertSingleLevelMenu(empty)
    assert.equal(empty[0].children.length, 2)
    assert.equal(empty[0].children[0].id, 'session-roaming-no-methods')
    assert.equal(empty[0].children[0].disabled, true)
    assert.equal(empty[0].children[0].label, t('menu.noMethods'))
    assert.equal(empty[0].children[0].children, undefined)
    assert.equal(empty[0].children[1].id, 'session-roaming-no-methods-help')
    assert.equal(empty[0].children[1].label, t('menu.noMethodsHelp'))
    assert.equal(typeof empty[0].children[1].run, 'function')
    assert.equal(empty[0].children[1].children, undefined)
    empty[0].children[1].run()
    assert.equal(setup.overlay.getSnapshot().toast.tone, 'info')
    assert.equal(setup.overlay.getSnapshot().toast.message, t('menu.noMethodsHelpToast'))
    assert.equal(actionById(empty, 'session-roaming-sync'), undefined)

    // State failure: disabled diagnostic child, never throws.
    failure = { status: 404, payload: { ok: false, error: { code: 'METHOD_NOT_FOUND', message: 'host' } } }
    const failed = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'My Session' }, controller.signal)
    assertSingleLevelMenu(failed)
    assert.equal(failed[0].label, t('menu.root'))
    assert.equal(failed[0].children[0].disabled, true)
    assert.equal(failed[0].children[0].label, t('menu.stateLoadFailed', { reason: t('error.METHOD_NOT_FOUND') }))
    assert.equal(failed[0].children[1].label, t('menu.stateRetry'))
    assert.equal(typeof failed[0].children[1].run, 'function')

    // Unknown codes fall back to the Host message.
    failure = { status: 500, payload: { ok: false, error: { code: 'SOMETHING_NEW', message: 'host fallback message' } } }
    const unknown = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'My Session' }, controller.signal)
    assert.equal(unknown[0].children[0].label, t('menu.stateLoadFailed', { reason: 'host fallback message' }))

    // The focusable retry action re-reads state and reports the result.
    failure = null
    currentState = makeStatePayload(methods, {})
    await failed[0].children[1].run()
    assert.equal(setup.overlay.getSnapshot().toast.tone, 'success')
    assert.equal(setup.overlay.getSnapshot().toast.message, t('menu.stateRetrySuccess', { count: 2 }))

    // Abort resolves to no actions.
    failure = { abortError: true }
    const aborted = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'My Session' }, controller.signal)
    assert.deepEqual(aborted, [])
  } finally {
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('session menu never nests submenus beyond one level', async () => {
  const setup = await setupClient()
  const methods = [
    { id: 'm1', name: 'One', type: 'onedrive', directory: 'C:\\One', intervalSeconds: 300 },
    { id: 'm2', name: 'Two', type: 'onedrive', directory: 'C:\\Two', intervalSeconds: 300 },
  ]
  let current = makeStatePayload(methods, { s1: { methodIds: ['m1'] } })
  let failure = null
  const stub = installFetch(() => (failure !== null ? failure : { payload: current }))
  try {
    const controller = new AbortController()
    const scenarios = [
      { state: makeStatePayload(methods, { s1: { methodIds: ['m1'] } }), sessionId: 's1' },
      { state: makeStatePayload(methods, { s1: { methodIds: ['m1', 'm2'] } }), sessionId: 's1' },
      { state: makeStatePayload(methods, {}), sessionId: 's2' },
      { state: makeStatePayload([], {}), sessionId: 's1' },
    ]
    for (const scenario of scenarios) {
      current = scenario.state
      const actions = await setup.menuReg.resolve({ sessionId: scenario.sessionId, displayTitle: 'T' }, controller.signal)
      assertSingleLevelMenu(actions)
      for (const action of actions) {
        for (const child of action.children) {
          assert.equal(child.children, undefined, 'submenu child must be a leaf: ' + String(child.id))
        }
      }
    }
    failure = { status: 500, payload: { ok: false, error: { code: 'INTERNAL', message: 'x' } } }
    const failed = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'T' }, controller.signal)
    assertSingleLevelMenu(failed)
    assert.equal(actionById(failed, 'session-roaming-state-retry').children, undefined)
  } finally {
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('enable and sync actions call the API and publish progress plus success/failure feedback', async () => {
  const setup = await setupClient()
  const methods = [
    { id: 'm1', name: 'One', type: 'onedrive', directory: 'C:\\One', intervalSeconds: 300 },
    { id: 'm2', name: 'Two', type: 'onedrive', directory: 'C:\\Two', intervalSeconds: 300 },
  ]
  let enableResult = null
  let syncResult = null
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload(methods, { s1: { methodIds: ['m1'] } }) }
    }
    if (call.method === 'POST' && call.url === API + '/sessions/s1/enable') return enableResult
    if (call.method === 'POST' && call.url === API + '/sessions/s1/sync') return syncResult
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  try {
    const t = setup.t
    const controller = new AbortController()
    const actions = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'My Session' }, controller.signal)
    const enableTwo = actionById(actions, 'session-roaming-enable-m2')
    assert.equal(typeof enableTwo.run, 'function')
    const sync = actionById(actions, 'session-roaming-sync')

    // Successful enable.
    enableResult = {
      payload: {
        ok: true,
        enabled: true,
        sync: {
          methodId: 'm2', methodName: 'Two', ok: true, status: 'ok', copied: 2, skipped: 1,
          attachment: { status: 'ok', copied: 0, skipped: 0, failed: 0 },
        },
      },
    }
    await enableTwo.run()
    const enableCall = stub.calls.find(call => call.method === 'POST' && call.url === API + '/sessions/s1/enable')
    assert.ok(enableCall)
    assert.deepEqual(enableCall.body, { methodId: 'm2' })
    assert.equal(enableCall.init.credentials, 'same-origin')
    assert.equal(enableCall.init.headers['Content-Type'], 'application/json')
    let toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'success')
    assert.equal(toast.message, t('menu.enableSuccess', { name: 'Two' }))

    // Enable with a conflicting first sync: HTTP success, but the sync failure is shown.
    enableResult = {
      payload: {
        ok: true,
        enabled: true,
        sync: {
          methodId: 'm2', methodName: 'Two', ok: false, status: 'conflict', copied: 0, skipped: 0,
          conflict: { code: 'REMOTE_CHANGED', file: 'session.v4.jsonl', message: 'host conflict text' },
        },
      },
    }
    await enableTwo.run()
    toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'error')
    assert.equal(toast.message, t('menu.enableSyncWarning', {
      name: 'Two',
      reason: t('common.problemItem', { label: 'Two', reason: t('error.REMOTE_CHANGED') }),
    }))

    // Successful sync summary.
    syncResult = {
      payload: {
        ok: true,
        results: [{
          methodId: 'm1', methodName: 'One', ok: true, status: 'ok', copied: 3, skipped: 1,
          attachment: { status: 'ok', copied: 0, skipped: 0, failed: 0 },
        }],
      },
    }
    await sync.run()
    const syncCall = stub.calls.find(call => call.method === 'POST' && call.url === API + '/sessions/s1/sync')
    assert.ok(syncCall)
    assert.deepEqual(syncCall.body, {})
    toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'success')
    assert.equal(toast.message, t('menu.syncSuccess', {
      summary: t('menu.syncSummary', { copied: 3, skipped: 1 }),
    }))

    // Sync with a failed method and an attachment warning.
    syncResult = {
      payload: {
        ok: true,
        results: [{
          methodId: 'm1', methodName: 'One', ok: false, status: 'error', copied: 0, skipped: 0,
          errors: [{ file: '', code: 'SESSION_STORE_UNSUPPORTED', message: 'host error' }],
        }],
      },
    }
    await sync.run()
    toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'error')
    assert.equal(toast.message, t('menu.syncFailed', {
      reason: t('common.problemItem', { label: 'One', reason: t('error.SESSION_STORE_UNSUPPORTED') }),
    }))

    syncResult = {
      payload: {
        ok: true,
        results: [{
          methodId: 'm1', methodName: 'One', ok: true, status: 'ok', copied: 1, skipped: 0,
          attachment: { status: 'partial', copied: 0, skipped: 0, failed: 2 },
        }],
      },
    }
    await sync.run()
    toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'warn')
    assert.equal(toast.message, t('menu.syncAttachmentWarning', { copied: 1, skipped: 0, count: 2 }))

    // Mixed results (one success + one conflict) are a warning, not a total failure;
    // the per-method conflict and attachment failure count both remain visible.
    syncResult = {
      payload: {
        ok: true,
        results: [
          {
            methodId: 'm1', methodName: 'One', ok: true, status: 'ok', copied: 2, skipped: 1,
            attachment: { status: 'partial', copied: 0, skipped: 0, failed: 1 },
          },
          {
            methodId: 'm2', methodName: 'Two', ok: false, status: 'conflict', copied: 0, skipped: 0,
            conflict: { code: 'REMOTE_CHANGED', file: 'session.v4.jsonl', message: 'host conflict text' },
          },
        ],
      },
    }
    await sync.run()
    toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'warn')
    assert.equal(toast.message, t('menu.syncPartial', {
      copied: 2,
      skipped: 1,
      attachment: t('menu.syncAttachmentFailureNote', { count: 1 }),
      problems: t('common.problemItem', { label: 'Two', reason: t('error.REMOTE_CHANGED') }),
    }))
    assert.ok(toast.message.includes(t('error.REMOTE_CHANGED')))
    assert.ok(toast.message.includes(t('menu.syncAttachmentFailureNote', { count: 1 })))
  } finally {
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

// ------------------------------------------------------------------ disable dialog

test('disable menu opens a React modal asking about deleting data and posts deleteData for yes/no, cancel does nothing', async () => {
  const setup = await setupClient()
  let disableResult = {
    payload: {
      ok: true,
      results: [{ methodId: 'm1', methodName: 'One', found: 0, deleted: 0, failures: [] }],
    },
  }
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE], { s1: { methodIds: ['m1'] } }) }
    }
    if (call.method === 'POST' && call.url === API + '/sessions/s1/disable') return disableResult
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const controller = new AbortController()
    const actions = await setup.menuReg.resolve({ sessionId: 's1', displayTitle: 'My Session' }, controller.signal)
    const disable = actionById(actions, 'session-roaming-disable')
    assert.equal(typeof disable.run, 'function')
    assert.equal(stub.calls.filter(call => call.method === 'POST').length, 0)

    disable.run()
    let snapshot = setup.overlay.getSnapshot()
    assert.equal(snapshot.modal.kind, 'disable')
    assert.equal(snapshot.modal.sessionId, 's1')
    assert.equal(snapshot.modal.displayTitle, 'My Session')
    assert.equal(stub.calls.filter(call => call.method === 'POST').length, 0)

    view = setup.fakeReact.mount(setup.overlayReg.component, { t, ...setup.overlayReg.options.inject() })
    await view.settle()
    let dialog = findDialog(view.tree)
    assert.ok(dialog)
    assert.equal(dialog.props['aria-modal'], 'true')
    assert.equal(dialog.props['aria-label'], t('disable.title'))
    const dialogText = textOf(dialog)
    assert.ok(dialogText.includes(t('disable.question')))
    assert.equal(t('disable.question'), '是否删除所有漫游数据？')
    assert.ok(dialogText.includes(t('disable.desc')))
    assert.ok(dialogText.includes(t('disable.session', { title: 'My Session' })))
    assert.equal(findButton(dialog, t('disable.cancel')).props['data-dshsr-autofocus'], 'true')
    assert.ok(findButton(dialog, t('disable.no')))
    assert.ok(findButton(dialog, t('disable.yes')))

    // Cancel: no API call, modal closed.
    click(findButton(dialog, t('disable.cancel')))
    await view.settle()
    assert.equal(setup.overlay.getSnapshot().modal, null)
    assert.equal(stub.calls.filter(call => call.method === 'POST').length, 0)

    // Reopen and answer No.
    disable.run()
    await view.settle()
    dialog = findDialog(view.tree)
    assert.ok(dialog)
    click(findButton(dialog, t('disable.no')))
    await view.settle()
    let post = stub.calls.filter(call => call.method === 'POST')
    assert.equal(post.length, 1)
    assert.equal(post[0].url, API + '/sessions/s1/disable')
    assert.deepEqual(post[0].body, { deleteData: false })
    snapshot = setup.overlay.getSnapshot()
    assert.equal(snapshot.modal, null)
    assert.equal(snapshot.toast.tone, 'success')
    assert.equal(snapshot.toast.message, t('menu.disableSuccessKept'))

    // Reopen and answer Yes with a partial deletion failure: explicit warning.
    disableResult = {
      payload: {
        ok: true,
        results: [{
          methodId: 'm1', methodName: 'One', found: 2, deleted: 1,
          failures: [{ workspaceDirName: 'workspace-dir-1', code: 'REMOTE_DELETE_FAILED', message: 'host failure' }],
        }],
      },
    }
    disable.run()
    await view.settle()
    dialog = findDialog(view.tree)
    click(findButton(dialog, t('disable.yes')))
    await view.settle()
    post = stub.calls.filter(call => call.method === 'POST')
    assert.equal(post[1].url, API + '/sessions/s1/disable')
    assert.deepEqual(post[1].body, { deleteData: true })
    snapshot = setup.overlay.getSnapshot()
    assert.equal(snapshot.modal, null)
    assert.equal(snapshot.toast.tone, 'warn')
    assert.equal(snapshot.toast.message, t('menu.disablePartial', {
      count: 1,
      reason: t('common.problemItem', { label: 'One', reason: t('error.REMOTE_DELETE_FAILED') }),
    }))

    // HTTP failure keeps the dialog open with a visible localized error.
    disableResult = {
      status: 409,
      payload: { ok: false, error: { code: 'SESSION_NOT_ENABLED', message: 'host says no' } },
    }
    disable.run()
    await view.settle()
    dialog = findDialog(view.tree)
    click(findButton(dialog, t('disable.yes')))
    await view.settle()
    dialog = findDialog(view.tree)
    assert.ok(dialog, 'dialog must stay open on failure')
    const alert = findOne(dialog, node => node.props && node.props.role === 'alert')
    assert.ok(alert)
    assert.equal(textOf(alert), t('error.SESSION_NOT_ENABLED'))
    assert.equal(setup.overlay.getSnapshot().toast, null)
    click(findButton(dialog, t('disable.cancel')))
    await view.settle()
    assert.equal(setup.overlay.getSnapshot().modal, null)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

// ------------------------------------------------------------------ settings page

test('settings page loads /state and per-method sessions, groups remote sessions by workspace, and refreshes', async () => {
  const setup = await setupClient()
  const methods = [
    METHOD_ONE,
    { id: 'm2', name: 'Backup', type: 'onedrive', directory: 'C:\\OneDrive\\Backup', intervalSeconds: 600 },
  ]
  const statePayload = makeStatePayload(methods, {}, ['state warning'])
  const m1Sessions = makeSessionsPayload('m1', [
    SESSION_ONE,
    {
      sessionId: 's2', title: null, workspaceName: 'Work', isDefaultWorkspace: false,
      workspaceDirName: 'workspace-dir-1', sourceDevice: '', updatedAt: '', machinePaths: [], localExists: false,
    },
  ], ['method warning'])
  const m2Sessions = makeSessionsPayload('m2', [
    {
      sessionId: 's3', title: 'Gamma', workspaceName: 'Work', isDefaultWorkspace: false,
      workspaceDirName: 'workspace-dir-1', sourceDevice: 'dev-b', updatedAt: '2026-01-01T00:00:00.000Z',
      machinePaths: [], localExists: false,
    },
    {
      sessionId: 's4', title: 'Default Session', workspaceName: 'default-workspace',
      isDefaultWorkspace: true, workspaceDirName: 'dsh-default-workspace', sourceDevice: 'dev-c',
      updatedAt: '2026-01-01T00:00:00.000Z',
      machinePaths: [{ machine: 'dev-c', workspacePath: 'C:\\Default' }], localExists: false,
    },
  ])
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') return { payload: statePayload }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') return { payload: m1Sessions }
    if (call.method === 'GET' && call.url === API + '/methods/m2/sessions') return { payload: m2Sessions }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    assert.deepEqual(stub.calls.map(call => call.method + ' ' + call.url), [
      'GET ' + API + '/state',
      'GET ' + API + '/methods/m1/sessions',
      'GET ' + API + '/methods/m2/sessions',
    ])
    assert.equal(stub.calls[0].init.credentials, 'same-origin')
    const text = textOf(view.tree)
    for (const expected of [
      t('settings.title'),
      t('settings.description'),
      t('settings.loadNote'),
      t('settings.methodsTitle'),
      t('settings.bindingsTitle'),
      t('settings.bindingsEmpty'),
      t('settings.remoteTitle'),
      t('settings.addMethodTitle'),
      'Main',
      'Backup',
      METHOD_ONE.directory,
      t('settings.methodInterval', { seconds: 300 }),
      t('settings.methodInterval', { seconds: 600 }),
      t('settings.sessionLocalExists'),
      t('settings.sessionUpdatedAtLabel'),
      t('settings.sessionUntitled'),
      t('settings.unknownDevice'),
      t('settings.workspaceDefault'),
      'Alpha',
      'Gamma',
      'Default Session',
      t('settings.sessionMachinePath', { machine: 'dev-a', path: 'C:\\Work' }),
      t('settings.sessionMachinePath', { machine: 'dev-c', path: 'C:\\Default' }),
      t('settings.methodBadge', { name: 'Main' }),
      t('settings.methodBadge', { name: 'Backup' }),
      t('settings.hostWarnings', { warnings: 'state warning' }),
      t('settings.remoteMethodWarnings', { name: 'Main', warnings: 'method warning' }),
    ]) {
      assert.ok(text.includes(expected), 'missing text: ' + expected)
    }
    const groups = findAll(view.tree, node => node.type === 'section'
      && String(node.props.className || '').includes('dshsr-group'))
    assert.equal(groups.length, 2)
    const rows = findAll(view.tree, node => node.type === 'li'
      && String(node.props.className || '') === 'dshsr-session')
    assert.equal(rows.length, 4)
    const alphaRow = findSessionRow(view.tree, 's1')
    assert.ok(alphaRow)
    const openButton = findButton(alphaRow, t('settings.open'))
    assert.ok(openButton)
    assert.equal(openButton.props['aria-label'], t('settings.openButtonAria', {
      title: 'Alpha',
      method: 'Main',
      sessionId: 's1',
    }))
    assert.equal(openButton.props.disabled, false)
    const updatedAt = findOne(alphaRow, node => node.type === 'time' && node.props.dateTime === SESSION_ONE.updatedAt)
    assert.ok(updatedAt, 'the remote row must expose updatedAt as a time element')
    assert.ok(textOf(alphaRow).includes(t('settings.sessionUpdatedAtLabel')))
    const remoteRow = findSessionRow(view.tree, 's2')
    assert.ok(remoteRow)
    const remoteLoadButton = findButton(remoteRow, t('settings.load'))
    assert.ok(remoteLoadButton)
    assert.equal(remoteLoadButton.props['aria-label'], t('settings.loadButtonAria', {
      title: t('settings.sessionUntitled'),
      method: 'Main',
      sessionId: 's2',
    }))
    assert.equal(findButton(remoteRow, t('settings.open')), undefined)

    // Refresh re-reads state and every method's remote sessions.
    click(findButton(view.tree, t('settings.refresh')))
    await view.settle()
    assert.equal(stub.calls.length, 6)
    assert.equal(findButton(view.tree, t('settings.refresh')).props.disabled, false)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('settings page renders local roaming status from state bindings perMethod', async () => {
  const setup = await setupClient()
  const methods = [
    METHOD_ONE,
    { id: 'm2', name: 'Backup', type: 'onedrive', directory: 'C:\\OneDrive\\Backup', intervalSeconds: 600 },
  ]
  const statePayload = makeStatePayload(methods, {
    s1: {
      methodIds: ['m1', 'm2'],
      lastSyncAt: '2026-01-02T10:00:00.000Z',
      lastStatus: 'ok',
      lastMessage: 'aggregate must not hide the other method conflict',
      perMethod: {
        m1: {
          methodId: 'm1', methodName: 'Main', workspaceId: 'w1', workspaceName: 'Work',
          enabledAt: '2026-01-01T00:00:00.000Z', lastSyncAt: '2026-01-02T10:00:00.000Z',
          lastStatus: 'ok', lastMessage: 'all good',
        },
        m2: {
          methodId: 'm2', methodName: 'Backup', workspaceId: 'w1', workspaceName: 'Work',
          enabledAt: '2026-01-01T00:00:00.000Z', lastSyncAt: '2026-01-02T11:00:00.000Z',
          lastStatus: 'conflict', lastMessage: 'remote conflict message',
        },
      },
    },
    s2: {
      methodIds: ['m1'],
      perMethod: {
        m1: {
          methodId: 'm1', methodName: 'Main', workspaceId: 'w2', workspaceName: 'Other',
          enabledAt: '2026-01-01T00:00:00.000Z', lastStatus: 'error', lastMessage: 'copy failed message',
        },
      },
    },
    s3: {
      methodIds: ['m2'],
      perMethod: {
        m2: {
          methodId: 'm2', methodName: 'Backup', workspaceId: 'w3', workspaceName: 'Third',
          enabledAt: '2026-01-01T00:00:00.000Z',
        },
      },
    },
  })
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') return { payload: statePayload }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', []) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m2/sessions') {
      return { payload: makeSessionsPayload('m2', []) }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    const text = textOf(view.tree)
    for (const expected of [
      t('settings.bindingsTitle'),
      's1', 's2', 's3',
      'Main', 'Backup',
      t('settings.syncStatus.ok'),
      t('settings.syncStatus.conflict'),
      t('settings.syncStatus.error'),
      t('settings.syncStatus.never'),
      'remote conflict message',
      'copy failed message',
      t('settings.bindingLastSync'),
    ]) {
      assert.ok(text.includes(expected), 'missing binding text: ' + expected)
    }
    assert.equal(text.includes(t('settings.bindingsEmpty')), false)
    assert.equal(text.includes('aggregate must not hide the other method conflict'), false)

    const bindingNodes = findAll(view.tree, node => node.type === 'li'
      && String(node.props.className || '') === 'dshsr-card dshsr-binding')
    assert.equal(bindingNodes.length, 3)
    const s1Node = bindingNodes.find(node => textOf(node).includes('s1'))
    const s2Node = bindingNodes.find(node => textOf(node).includes('s2'))
    const s3Node = bindingNodes.find(node => textOf(node).includes('s3'))
    assert.ok(s1Node && s2Node && s3Node)
    // The aggregate state is ok, but the per-method conflict still marks the card.
    assert.equal(s1Node.props['data-tone'], 'warn')
    assert.equal(s2Node.props['data-tone'], 'error')
    assert.equal(s3Node.props['data-tone'], undefined)
    assert.ok(textOf(s1Node).includes(t('settings.syncStatus.ok')))
    assert.ok(textOf(s1Node).includes(t('settings.syncStatus.conflict')))
    assert.ok(textOf(s1Node).includes('remote conflict message'))
    assert.ok(textOf(s2Node).includes(t('settings.syncStatus.error')))
    assert.ok(textOf(s2Node).includes('copy failed message'))
    assert.ok(textOf(s3Node).includes(t('settings.syncStatus.never')))
    assert.ok(findOne(s1Node, node => node.type === 'time'
      && node.props.dateTime === '2026-01-02T10:00:00.000Z'))
    assert.ok(findOne(s1Node, node => node.type === 'time'
      && node.props.dateTime === '2026-01-02T11:00:00.000Z'))
    assert.ok(findOne(s1Node, node => node.props && node.props.role === 'status'
      && textOf(node) === 'remote conflict message'))
    assert.ok(findOne(s2Node, node => node.props && node.props.role === 'alert'
      && textOf(node) === 'copy failed message'))
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('settings add form picks a directory, keeps state on cancel, validates, posts, and reloads', async () => {
  const setup = await setupClient()
  let methods = [METHOD_ONE]
  let pickCalls = 0
  let pickValue = 'C:\\Picked\\New'
  setup.ctx.uiWorkspace.pickDirectory = async () => {
    pickCalls += 1
    return pickValue
  }
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') return { payload: makeStatePayload(methods) }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') return { payload: makeSessionsPayload('m1', []) }
    if (call.method === 'GET' && call.url === API + '/methods/m2/sessions') return { payload: makeSessionsPayload('m2', []) }
    if (call.method === 'POST' && call.url === API + '/methods') {
      const method = {
        id: 'm2',
        name: call.body.name,
        type: call.body.type,
        directory: call.body.directory,
        intervalSeconds: call.body.intervalSeconds,
      }
      methods = [...methods, method]
      return { payload: { ok: true, method } }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    const refreshForm = async () => {
      await view.settle()
      return findForm(view.tree, t('settings.addMethodTitle'))
    }
    let form = await refreshForm()
    assert.ok(form)
    assert.ok(textOf(form).includes(t('settings.intervalUnit')))
    assert.ok(findButton(form, t('settings.intervalPreset', { seconds: 300 })))

    // Pick a directory.
    click(findButton(form, t('settings.pickDirectory')))
    form = await refreshForm()
    assert.equal(pickCalls, 1)
    assert.equal(findInput(form, t('settings.fieldDirectory')).props.value, 'C:\\Picked\\New')

    // Cancelling the directory picker leaves the current value untouched.
    pickValue = null
    click(findButton(form, t('settings.pickDirectory')))
    form = await refreshForm()
    assert.equal(pickCalls, 2)
    assert.equal(findInput(form, t('settings.fieldDirectory')).props.value, 'C:\\Picked\\New')

    // Name is required.
    submit(form)
    form = await refreshForm()
    assert.ok(textOf(form).includes(t('error.VALIDATION_NAME')))
    assert.equal(stub.calls.filter(call => call.method === 'POST').length, 0)

    // Interval must be an integer in 10..3600.
    setInput(findInput(form, t('settings.fieldName')), 'New One')
    setInput(findInput(form, t('settings.fieldInterval')), '5')
    form = await refreshForm()
    submit(form)
    form = await refreshForm()
    assert.ok(textOf(form).includes(t('error.VALIDATION_INTERVAL')))
    assert.equal(stub.calls.filter(call => call.method === 'POST').length, 0)

    // Preset selection and valid submit.
    setInput(findInput(form, t('settings.fieldInterval')), '60')
    form = await refreshForm()
    submit(form)
    form = await refreshForm()
    const posts = stub.calls.filter(call => call.method === 'POST' && call.url === API + '/methods')
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body, {
      name: 'New One',
      type: 'onedrive',
      directory: 'C:\\Picked\\New',
      intervalSeconds: 60,
    })
    assert.ok(textOf(view.tree).includes(t('settings.addSuccess', { name: 'New One' })))
    assert.equal(findAll(view.tree, node => node.type === 'li'
      && String(node.props.className || '').includes('dshsr-method')).length, 2)
    assert.equal(findInput(form, t('settings.fieldName')).props.value, '')
    assert.equal(findInput(form, t('settings.fieldInterval')).props.value, '300')
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('settings edit patches name/interval and delete surfaces METHOD_IN_USE before succeeding', async () => {
  const setup = await setupClient()
  let methods = [METHOD_ONE]
  let deleteFails = true
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') return { payload: makeStatePayload(methods) }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') return { payload: makeSessionsPayload('m1', []) }
    if (call.method === 'PATCH' && call.url === API + '/methods/m1') {
      methods = methods.map(method => method.id === 'm1'
        ? { ...method, name: call.body.name, intervalSeconds: call.body.intervalSeconds }
        : method)
      return { payload: { ok: true, method: methods[0] } }
    }
    if (call.method === 'DELETE' && call.url === API + '/methods/m1') {
      if (deleteFails) {
        return { status: 409, payload: { ok: false, error: { code: 'METHOD_IN_USE', message: 'host says in use' } } }
      }
      methods = methods.filter(method => method.id !== 'm1')
      return { payload: { ok: true } }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()

    click(findButton(view.tree, t('settings.edit')))
    await view.settle()
    let form = findForm(view.tree, t('settings.editMethodTitle', { name: 'Main' }))
    assert.ok(form)
    assert.equal(findInput(form, t('settings.fieldName')).props.value, 'Main')
    assert.equal(findInput(form, t('settings.fieldInterval')).props.value, '300')
    setInput(findInput(form, t('settings.fieldName')), 'Main Renamed')
    setInput(findInput(form, t('settings.fieldInterval')), '120')
    await view.settle()
    form = findForm(view.tree, t('settings.editMethodTitle', { name: 'Main' }))
    submit(form)
    await view.settle()
    const patch = stub.calls.find(call => call.method === 'PATCH')
    assert.equal(patch.url, API + '/methods/m1')
    assert.deepEqual(patch.body, { name: 'Main Renamed', intervalSeconds: 120 })
    assert.ok(textOf(view.tree).includes(t('settings.updateSuccess', { name: 'Main Renamed' })))
    assert.ok(textOf(view.tree).includes('Main Renamed'))
    assert.equal(findForm(view.tree, t('settings.editMethodTitle', { name: 'Main' })), undefined)

    // Delete failure (METHOD_IN_USE) stays visible in the dialog.
    const methodsAfterEdit = methods
    click(findButton(view.tree, t('settings.delete')))
    await view.settle()
    let dialog = findDialog(view.tree)
    assert.ok(dialog)
    assert.ok(textOf(dialog).includes(t('settings.deleteConfirm', { name: methodsAfterEdit[0].name })))
    assert.equal(findButton(dialog, t('settings.delete')).props['data-dshsr-autofocus'], undefined)
    assert.equal(findButton(dialog, t('common.cancel')).props['data-dshsr-autofocus'], 'true')
    click(findButton(dialog, t('settings.delete')))
    await view.settle()
    dialog = findDialog(view.tree)
    assert.ok(dialog)
    const alert = findOne(dialog, node => node.props && node.props.role === 'alert')
    assert.ok(alert)
    assert.ok(textOf(alert).includes(t('error.METHOD_IN_USE')))
    assert.ok(textOf(view.tree).includes('Main Renamed'))

    // Retry succeeds.
    deleteFails = false
    click(findButton(dialog, t('settings.delete')))
    await view.settle()
    assert.equal(findDialog(view.tree), undefined)
    assert.ok(textOf(view.tree).includes(t('settings.deleteSuccess', { name: 'Main Renamed' })))
    assert.ok(textOf(view.tree).includes(t('settings.methodsEmpty')))
    assert.equal(stub.calls.filter(call => call.method === 'DELETE').length, 2)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('inline edit focuses the name field and returns focus to the edit button', async () => {
  const setup = await setupClient()
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document')
  const previousDocument = globalThis.document
  globalThis.document = { activeElement: null }
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', []) }
    }
    if (call.method === 'PATCH' && call.url === API + '/methods/m1') {
      return { payload: { ok: true, method: METHOD_ONE } }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    click(findButton(view.tree, t('settings.edit')))
    await view.settle()
    let form = findForm(view.tree, t('settings.editMethodTitle', { name: 'Main' }))
    assert.ok(form)
    const nameInput = findInput(form, t('settings.fieldName'))
    assert.equal(globalThis.document.activeElement, nameInput)
    assert.equal(nameInput.props.ref.current, nameInput)

    click(findButton(form, t('common.cancel')))
    await view.settle()
    assert.equal(findForm(view.tree, t('settings.editMethodTitle', { name: 'Main' })), undefined)
    const editButton = findButton(view.tree, t('settings.edit'))
    assert.equal(globalThis.document.activeElement, editButton)

    // Saving also returns focus to an edit button. The following reload may replace
    // the host node, so assert what received focus rather than node identity.
    click(editButton)
    await view.settle()
    form = findForm(view.tree, t('settings.editMethodTitle', { name: 'Main' }))
    submit(form)
    await view.settle()
    assert.ok(globalThis.document.activeElement)
    assert.equal(globalThis.document.activeElement.type, 'button')
    assert.equal(textOf(globalThis.document.activeElement), t('settings.edit'))
  } finally {
    if (view) view.unmount()
    stub.restore()
    if (hadDocument) globalThis.document = previousDocument
    else delete globalThis.document
    setup.fakeCtx.dispose()
  }
})

test('settings load merges loaded/already-local results, opens the session before closing settings, and shows warnings', async () => {
  const setup = await setupClient()
  let loadPayload = {
    ok: true,
    kind: 'loaded',
    sessionId: 's1',
    workspaceId: 'w1',
    title: 'Alpha',
    originalTitle: 'Alpha',
    renamed: false,
    warnings: ['attachment warning'],
  }
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', [SESSION_ONE]) }
    }
    if (call.method === 'POST' && call.url === API + '/load') return { payload: loadPayload }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    assert.ok(textOf(view.tree).includes(t('settings.loadNote')))

    let row = findSessionRow(view.tree, 's1')
    click(findButton(row, t('settings.open')))
    view.flush()
    const busyRow = findSessionRow(view.tree, 's1')
    const busyButton = findButton(busyRow, t('settings.loadingAction'))
    assert.ok(busyButton, 'the row must show a busy label while loading')
    assert.equal(busyButton.props.disabled, true)
    await view.settle()
    assert.deepEqual(mounted.order, ['open:s1', 'close'])
    let loadCalls = stub.calls.filter(call => call.method === 'POST' && call.url === API + '/load')
    assert.equal(loadCalls.length, 1)
    assert.deepEqual(loadCalls[0].body, {
      methodId: 'm1',
      workspaceDirName: 'workspace-dir-1',
      sessionId: 's1',
    })
    let toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'warn')
    assert.ok(toast.message.includes(t('settings.sessionLoadSuccess', { title: 'Alpha' })))
    assert.ok(toast.message.includes(t('settings.sessionLoadWarnings', {
      count: 1,
      warnings: 'attachment warning',
    })))

    // already-local reuses the same open-then-close sequence and says so.
    loadPayload = { ok: true, kind: 'already-local', sessionId: 's1', workspaceId: 'w1', title: 'Alpha' }
    row = findSessionRow(view.tree, 's1')
    click(findButton(row, t('settings.open')))
    await view.settle()
    assert.deepEqual(mounted.order, ['open:s1', 'close', 'open:s1', 'close'])
    toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'success')
    assert.equal(toast.message, t('settings.sessionAlreadyLocal', { title: 'Alpha' }))

    // A title collision renames the imported session; both facts are reported.
    loadPayload = {
      ok: true,
      kind: 'loaded',
      sessionId: 's1',
      workspaceId: 'w1',
      title: 'Alpha（从dev-a漫游）',
      originalTitle: 'Alpha',
      renamed: true,
    }
    row = findSessionRow(view.tree, 's1')
    click(findButton(row, t('settings.open')))
    await view.settle()
    assert.deepEqual(mounted.order, ['open:s1', 'close', 'open:s1', 'close', 'open:s1', 'close'])
    toast = setup.overlay.getSnapshot().toast
    assert.equal(toast.tone, 'success')
    assert.equal(toast.message, [
      t('settings.sessionLoadSuccess', { title: 'Alpha（从dev-a漫游）' }),
      t('settings.sessionLoadRenamed', { title: 'Alpha（从dev-a漫游）' }),
    ].join(' '))
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('openSession retries the unknown-session race and closes settings only after success', async () => {
  const setup = await setupClient()
  const events = []
  let attempts = 0
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', [SESSION_ONE]) }
    }
    if (call.method === 'POST' && call.url === API + '/load') {
      return {
        payload: {
          ok: true,
          kind: 'loaded',
          sessionId: 's1',
          workspaceId: 'w1',
          title: 'Alpha',
          originalTitle: 'Alpha',
          renamed: false,
        },
      }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup, () => { events.push('close') }, {
      retryDelays: [0, 0, 0],
      openSession: (sessionId) => {
        attempts += 1
        events.push('attempt:' + String(attempts))
        if (attempts < 3) throw new Error('unknown session')
        events.push('open-ok:' + sessionId)
      },
    })
    view = mounted.view
    await view.settle()
    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    assert.equal(attempts, 3)
    assert.deepEqual(events, ['attempt:1', 'attempt:2', 'attempt:3', 'open-ok:s1', 'close'])
    assert.deepEqual(mounted.order, ['close'])
    assert.equal(setup.overlay.getSnapshot().toast.tone, 'success')
    assert.ok(setup.overlay.getSnapshot().toast.message.includes(
      t('settings.sessionLoadSuccess', { title: 'Alpha' }),
    ))
    assert.equal(textOf(view.tree).includes(t('settings.sessionOpenFailed', {
      title: 'Alpha',
      sessionId: 's1',
    })), false)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('openSession final failure keeps settings open with clear guidance and a working retry action', async () => {
  const setup = await setupClient()
  const events = []
  let attempts = 0
  let failOpen = true
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', [SESSION_ONE]) }
    }
    if (call.method === 'POST' && call.url === API + '/load') {
      return {
        payload: {
          ok: true,
          kind: 'loaded',
          sessionId: 's1',
          workspaceId: 'w1',
          title: 'Alpha',
          originalTitle: 'Alpha',
          renamed: false,
        },
      }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup, () => { events.push('close') }, {
      retryDelays: [0, 0, 0],
      openSession: (sessionId) => {
        attempts += 1
        events.push('attempt:' + String(attempts))
        if (failOpen) throw new Error('unknown session')
        events.push('open-ok:' + sessionId)
      },
    })
    view = mounted.view
    await view.settle()
    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    assert.equal(attempts, 3)
    assert.deepEqual(events, ['attempt:1', 'attempt:2', 'attempt:3'])
    assert.deepEqual(mounted.order, [])
    assert.equal(setup.overlay.getSnapshot().toast, null)
    const failureText = t('settings.sessionOpenFailed', { title: 'Alpha', sessionId: 's1' })
    const pageText = textOf(view.tree)
    assert.ok(pageText.includes(failureText))
    assert.equal(pageText.includes(t('error.UNKNOWN')), false)
    const banner = findOne(view.tree, node => node.type === 'div'
      && String(node.props.className || '').includes('dshsr-banner')
      && node.props.role === 'alert'
      && textOf(node).includes(failureText))
    assert.ok(banner)
    const retryButton = findButton(banner, t('settings.sessionOpenRetry'))
    assert.ok(retryButton)
    assert.equal(findButton(findSessionRow(view.tree, 's1'), t('settings.open')).props.disabled, false)

    failOpen = false
    click(retryButton)
    await view.settle()
    assert.equal(attempts, 4)
    assert.deepEqual(events, ['attempt:1', 'attempt:2', 'attempt:3', 'attempt:4', 'open-ok:s1', 'close'])
    assert.deepEqual(mounted.order, ['close'])
    assert.equal(setup.overlay.getSnapshot().toast.tone, 'success')
    assert.equal(textOf(view.tree).includes(failureText), false)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('openSession final failure for an already-local session uses local-session guidance', async () => {
  const setup = await setupClient()
  let attempts = 0
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', [SESSION_ONE]) }
    }
    if (call.method === 'POST' && call.url === API + '/load') {
      return { payload: { ok: true, kind: 'already-local', sessionId: 's1', workspaceId: 'w1', title: 'Alpha' } }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup, undefined, {
      retryDelays: [0, 0],
      openSession: () => {
        attempts += 1
        throw new Error('unknown session')
      },
    })
    view = mounted.view
    await view.settle()
    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    assert.equal(attempts, 2)
    assert.deepEqual(mounted.order, [])
    assert.equal(setup.overlay.getSnapshot().toast, null)
    const text = textOf(view.tree)
    assert.ok(text.includes(t('settings.sessionOpenFailedAlreadyLocal', { title: 'Alpha', sessionId: 's1' })))
    assert.ok(text.includes(t('settings.sessionOpenRetry')))
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('settings load offers workspace candidates and retries with target.workspaceId', async () => {
  const setup = await setupClient()
  const choicePayload = {
    ok: true,
    kind: 'needs-workspace-choice',
    workspaceName: 'Work',
    isDefaultWorkspace: false,
    candidates: [
      { workspaceId: 'wA', title: 'Work', path: 'C:\\A' },
      { workspaceId: 'wB', title: 'Work', path: 'C:\\B' },
    ],
  }
  const loadedPayload = {
    ok: true,
    kind: 'loaded',
    sessionId: 's1',
    workspaceId: 'wB',
    title: 'Alpha',
    originalTitle: 'Alpha',
    renamed: false,
  }
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', [SESSION_ONE]) }
    }
    if (call.method === 'POST' && call.url === API + '/load') {
      if (call.body.target && call.body.target.workspaceId) return { payload: loadedPayload }
      return { payload: choicePayload }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    const loadCalls = () => stub.calls.filter(call => call.method === 'POST' && call.url === API + '/load')

    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    let dialog = findDialog(view.tree)
    assert.ok(dialog)
    assert.equal(dialog.props['aria-label'], t('settings.workspaceChoiceTitle'))
    const dialogText = textOf(dialog)
    assert.ok(dialogText.includes(t('settings.workspaceChoiceDesc', { title: 'Alpha' })))
    assert.ok(dialogText.includes(t('settings.workspaceChoicePath', { path: 'C:\\A' })))
    assert.ok(dialogText.includes(t('settings.workspaceChoicePath', { path: 'C:\\B' })))
    assert.equal(loadCalls().length, 1)
    assert.equal(loadCalls()[0].body.target, undefined)

    // Candidates often share the same title. Their accessible names are the visible
    // content, so the different paths keep them distinguishable.
    const candidates = findAll(dialog, node => node.type === 'button'
      && String(node.props.className || '').includes('dshsr-choice'))
    assert.equal(candidates.length, 2)
    assert.equal(candidates[0].props['aria-label'], undefined)
    assert.equal(candidates[1].props['aria-label'], undefined)
    assert.ok(textOf(candidates[0]).includes('Work'))
    assert.ok(textOf(candidates[0]).includes('C:\\A'))
    assert.ok(textOf(candidates[1]).includes('Work'))
    assert.ok(textOf(candidates[1]).includes('C:\\B'))
    assert.notEqual(textOf(candidates[0]), textOf(candidates[1]))
    assert.equal(candidates[0].props['data-dshsr-autofocus'], 'true')

    const candidate = findOne(dialog, node => node.type === 'button'
      && String(node.props.className || '').includes('dshsr-choice')
      && textOf(node).includes('C:\\B'))
    assert.ok(candidate)
    click(candidate)
    await view.settle()
    assert.equal(loadCalls().length, 2)
    assert.deepEqual(loadCalls()[1].body, {
      methodId: 'm1',
      workspaceDirName: 'workspace-dir-1',
      sessionId: 's1',
      target: { workspaceId: 'wB' },
    })
    assert.equal(findDialog(view.tree), undefined)
    assert.deepEqual(mounted.order, ['open:s1', 'close'])
    assert.equal(setup.overlay.getSnapshot().toast.tone, 'success')

    // Cancelling the chooser leaves everything unchanged.
    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    dialog = findDialog(view.tree)
    assert.ok(dialog)
    assert.equal(loadCalls().length, 3)
    click(findButton(dialog, t('common.cancel')))
    await view.settle()
    assert.equal(findDialog(view.tree), undefined)
    assert.equal(loadCalls().length, 3)
    assert.deepEqual(mounted.order, ['open:s1', 'close'])
    assert.equal(findButton(findSessionRow(view.tree, 's1'), t('settings.open')).props.disabled, false)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('settings load prompts for a workspace directory, retries with target.path, and cancel leaves state unchanged', async () => {
  const setup = await setupClient()
  let pickCalls = 0
  let resolvePick = null
  setup.ctx.uiWorkspace.pickDirectory = () => {
    pickCalls += 1
    if (pickCalls === 1) {
      return new Promise((resolve) => { resolvePick = resolve })
    }
    return Promise.resolve(null)
  }
  const pathPayload = {
    ok: true,
    kind: 'needs-workspace-path',
    workspaceName: 'Work',
    isDefaultWorkspace: false,
    pathHints: [{ machine: 'dev-a', workspacePath: 'C:\\Work' }],
  }
  const loadedPayload = {
    ok: true,
    kind: 'loaded',
    sessionId: 's1',
    workspaceId: 'w-chosen',
    title: 'Alpha',
    originalTitle: 'Alpha',
    renamed: false,
  }
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', [SESSION_ONE]) }
    }
    if (call.method === 'POST' && call.url === API + '/load') {
      if (call.body.target && call.body.target.path) return { payload: loadedPayload }
      return { payload: pathPayload }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    const loadCalls = () => stub.calls.filter(call => call.method === 'POST' && call.url === API + '/load')

    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    assert.equal(pickCalls, 1)
    assert.equal(loadCalls().length, 1)
    assert.equal(typeof resolvePick, 'function')
    // While the picker is open, explain the workspace creation and show machine hints.
    const promptText = textOf(view.tree)
    assert.ok(promptText.includes(t('settings.sessionLoadPathPromptWithHints', {
      title: 'Alpha',
      workspace: 'Work',
      hints: t('settings.sessionMachinePath', { machine: 'dev-a', path: 'C:\\Work' }),
    })))
    assert.ok(promptText.includes('原工作区名称'))
    const busyButton = findButton(findSessionRow(view.tree, 's1'), t('settings.loadingAction'))
    assert.ok(busyButton)
    assert.equal(busyButton.props.disabled, true)

    resolvePick('C:\\Chosen')
    await view.settle()
    assert.equal(loadCalls().length, 2)
    assert.deepEqual(loadCalls()[1].body, {
      methodId: 'm1',
      workspaceDirName: 'workspace-dir-1',
      sessionId: 's1',
      target: { path: 'C:\\Chosen' },
    })
    assert.deepEqual(mounted.order, ['open:s1', 'close'])
    assert.equal(setup.overlay.getSnapshot().toast.tone, 'success')

    // Cancelling the directory picker aborts the retry and leaves the row usable.
    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    assert.equal(pickCalls, 2)
    assert.equal(loadCalls().length, 3)
    assert.deepEqual(mounted.order, ['open:s1', 'close'])
    assert.equal(findButton(findSessionRow(view.tree, 's1'), t('settings.open')).props.disabled, false)
    assert.equal(setup.overlay.getSnapshot().modal, null)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('settings load errors are visible and do not close the page or open a session', async () => {
  const setup = await setupClient()
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { payload: makeStatePayload([METHOD_ONE]) }
    }
    if (call.method === 'GET' && call.url === API + '/methods/m1/sessions') {
      return { payload: makeSessionsPayload('m1', [SESSION_ONE]) }
    }
    if (call.method === 'POST' && call.url === API + '/load') {
      return { status: 409, payload: { ok: false, error: { code: 'PATH_IN_USE', message: 'host message' } } }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    click(findButton(findSessionRow(view.tree, 's1'), t('settings.open')))
    await view.settle()
    assert.ok(textOf(view.tree).includes(t('error.PATH_IN_USE')))
    assert.deepEqual(mounted.order, [])
    assert.equal(setup.overlay.getSnapshot().toast, null)
    assert.equal(findButton(findSessionRow(view.tree, 's1'), t('settings.open')).props.disabled, false)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})

test('settings page shows a localized page error when /state fails', async () => {
  const setup = await setupClient()
  const stub = installFetch((call) => {
    if (call.method === 'GET' && call.url === API + '/state') {
      return { status: 500, payload: { ok: false, error: { code: 'STATE_PERSIST_FAILED', message: 'host says failed' } } }
    }
    return { status: 404, payload: { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'x' } } }
  })
  let view
  try {
    const t = setup.t
    const mounted = mountSettings(setup)
    view = mounted.view
    await view.settle()
    const text = textOf(view.tree)
    assert.ok(text.includes(t('settings.loadFailed', { reason: t('error.STATE_PERSIST_FAILED') })))
    // A failed /state read is an error state: never render an empty-state message
    // that would imply there are no methods or no remote sessions.
    assert.equal(text.includes(t('settings.methodsEmpty')), false)
    assert.equal(text.includes(t('settings.remoteNoMethods')), false)
    assert.equal(text.includes(t('settings.remoteEmpty')), false)
    assert.equal(text.includes(t('settings.bindingsEmpty')), false)
    assert.equal(text.includes(t('settings.bindingsTitle')), false)
    assert.equal(findButton(view.tree, t('settings.refresh')).props.disabled, false)
  } finally {
    if (view) view.unmount()
    stub.restore()
    setup.fakeCtx.dispose()
  }
})
