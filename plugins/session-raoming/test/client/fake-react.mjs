/**
 * A tiny React-compatible renderer for the session-roaming client tests.
 *
 * It supports exactly the hook surface client.js uses (useState, useEffect,
 * useRef, useMemo, useCallback, useSyncExternalStore) and expands function
 * components into a plain host tree so tests can invoke event handlers without
 * a browser. DOM refs are intentionally not attached; the modal focus layer
 * treats a missing ref as "no DOM available" and becomes a no-op in tests.
 */

export function createFakeReact() {
  const Fragment = Symbol('fake.Fragment')

  let current = null
  let rootInstance = null
  let lastTree = null
  let dirty = false
  let rendering = false
  let scheduled = false
  let effectQueue = []

  function createElement(type, props, ...children) {
    const nextProps = { ...(props || {}) }
    const flat = []
    flatten(children, flat)
    if (flat.length > 0) nextProps.children = flat.length === 1 ? flat[0] : flat
    return {
      $$typeof: 'fake.element',
      type,
      props: nextProps,
      key: props && props.key !== undefined ? props.key : undefined,
      children: flat,
    }
  }

  function flatten(input, out) {
    for (const item of input) {
      if (Array.isArray(item)) flatten(item, out)
      else if (item === null || item === undefined || typeof item === 'boolean') continue
      else out.push(item)
    }
  }

  function depsChanged(previous, next) {
    if (previous === undefined || next === undefined) return true
    if (previous.length !== next.length) return true
    for (let index = 0; index < previous.length; index += 1) {
      if (!Object.is(previous[index], next[index])) return true
    }
    return false
  }

  function nextSlot(create) {
    if (current === null) throw new Error('hook called outside of a component render')
    const context = current
    const index = context.hookIndex
    context.hookIndex += 1
    let slot = context.instance.hooks[index]
    if (slot === undefined) {
      slot = create()
      context.instance.hooks[index] = slot
    }
    return slot
  }

  function scheduleUpdate() {
    dirty = true
    if (rendering || rootInstance === null || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      try {
        flushAll()
      } catch (error) {
        console.error('[fake-react] flush failed:', error)
      }
    })
  }

  function useState(initial) {
    const slot = nextSlot(() => ({
      kind: 'state',
      value: typeof initial === 'function' ? initial() : initial,
    }))
    if (slot.setter === undefined) {
      slot.setter = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        scheduleUpdate()
      }
    }
    return [slot.value, slot.setter]
  }

  function useRef(initial) {
    return nextSlot(() => ({ kind: 'ref', ref: { current: initial } })).ref
  }

  function useMemo(factory, deps) {
    const slot = nextSlot(() => ({ kind: 'memo', initialized: false, deps: undefined, value: undefined }))
    if (slot.initialized !== true || depsChanged(slot.deps, deps)) {
      slot.value = factory()
      slot.deps = deps
      slot.initialized = true
    }
    return slot.value
  }

  function useCallback(callback, deps) {
    const slot = nextSlot(() => ({ kind: 'callback', initialized: false, deps: undefined, value: undefined }))
    if (slot.initialized !== true || depsChanged(slot.deps, deps)) {
      slot.value = callback
      slot.deps = deps
      slot.initialized = true
    }
    return slot.value
  }

  function useEffect(create, deps) {
    if (current === null) throw new Error('useEffect called outside of a component render')
    const context = current
    const index = context.hookIndex
    context.hookIndex += 1
    let slot = context.instance.hooks[index]
    if (slot === undefined) {
      slot = { kind: 'effect', hasRun: false, deps: undefined, create, cleanup: undefined }
      context.instance.hooks[index] = slot
    }
    slot.create = create
    if (slot.hasRun !== true || depsChanged(slot.deps, deps)) {
      slot.pending = true
      slot.nextDeps = deps
      effectQueue.push({ instance: context.instance, slot })
    }
  }

  function useSyncExternalStore(subscribe, getSnapshot) {
    const value = getSnapshot()
    useEffect(() => {
      if (typeof subscribe !== 'function') return undefined
      return subscribe(() => { scheduleUpdate() })
    }, [subscribe])
    return value
  }

  const React = {
    Fragment,
    createElement,
    useState,
    useEffect,
    useMemo,
    useRef,
    useCallback,
    useSyncExternalStore,
  }

  function createInstance(type, path) {
    return {
      type,
      path,
      props: {},
      hooks: [],
      children: new Map(),
      mounted: true,
    }
  }

  function expandChild(node, scope) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return { type: '#text', text: String(node) }
    if (Array.isArray(node)) {
      const children = []
      for (let index = 0; index < node.length; index += 1) {
        const child = expandChild(node[index], { ...scope, path: scope.path + '/a', index })
        if (child !== null) children.push(child)
      }
      return { type: '#array', children }
    }
    if (typeof node !== 'object' || node.$$typeof !== 'fake.element') return null
    const element = node
    if (element.type === Fragment) {
      const children = []
      for (let index = 0; index < element.children.length; index += 1) {
        const child = expandChild(element.children[index], { ...scope, path: scope.path + '/f', index })
        if (child !== null) children.push(child)
      }
      return children.length === 1 ? children[0] : { type: '#array', children }
    }
    if (typeof element.type === 'function') {
      const token = element.key !== undefined ? 'k:' + String(element.key) : 'i:' + String(scope.index === undefined ? 0 : scope.index)
      const childPath = scope.path + '/' + token
      let child = scope.previousChildren.get(childPath)
      if (child === undefined || child.type !== element.type) {
        if (child !== undefined) unmountInstance(child)
        child = createInstance(element.type, childPath)
      }
      scope.nextChildren.set(childPath, child)
      return renderInstance(child, element.props)
    }
    const children = []
    for (let index = 0; index < element.children.length; index += 1) {
      const child = expandChild(element.children[index], { ...scope, path: scope.path + '/h', index })
      if (child !== null) children.push(child)
    }
    const host = { type: element.type, props: element.props, children }
    // Tests only need the focus side of a host node; the modal focus layer keeps
    // treating a missing dialog ref (role="dialog" is not attached) as no DOM.
    host.focus = () => {
      if (typeof globalThis.document === 'object' && globalThis.document !== null) {
        globalThis.document.activeElement = host
      }
    }
    if (element.props && element.props.role !== 'dialog') {
      attachRef(element.props.ref, host)
    }
    return host
  }

  function attachRef(ref, node) {
    if (typeof ref === 'function') {
      try {
        ref(node)
      } catch (error) {
        console.error('[fake-react] ref callback threw:', error)
      }
    } else if (ref !== null && typeof ref === 'object') {
      ref.current = node
    }
  }

  function renderInstance(instance, props) {
    const previousContext = current
    const previousChildren = instance.children
    const nextChildren = new Map()
    current = { instance, hookIndex: 0 }
    let expanded
    try {
      const output = instance.type(props)
      expanded = expandChild(output, {
        path: instance.path,
        index: 0,
        nextChildren,
        previousChildren,
      })
    } finally {
      current = previousContext
    }
    for (const [path, child] of previousChildren) {
      if (!nextChildren.has(path)) unmountInstance(child)
    }
    instance.children = nextChildren
    instance.props = props
    return expanded
  }

  function runEffect(item) {
    const { instance, slot } = item
    if (instance.mounted !== true) return
    if (slot.hasRun === true) {
      if (typeof slot.cleanup === 'function') {
        try {
          slot.cleanup()
        } catch (error) {
          console.error('[fake-react] effect cleanup threw:', error)
        }
      }
      slot.cleanup = undefined
    }
    let result
    try {
      result = slot.create()
    } catch (error) {
      console.error('[fake-react] effect threw:', error)
      slot.hasRun = true
      slot.deps = slot.nextDeps
      slot.pending = false
      return
    }
    slot.cleanup = typeof result === 'function' ? result : undefined
    slot.hasRun = true
    slot.deps = slot.nextDeps
    slot.pending = false
  }

  function flushAll() {
    if (rendering || rootInstance === null) return
    rendering = true
    try {
      let guard = 0
      while (guard < 100) {
        guard += 1
        if (dirty && rootInstance !== null) {
          dirty = false
          lastTree = renderInstance(rootInstance, rootInstance.props)
        }
        if (effectQueue.length === 0) break
        const queue = effectQueue
        effectQueue = []
        for (const item of queue) runEffect(item)
      }
    } finally {
      rendering = false
    }
  }

  function unmountInstance(instance) {
    if (instance === null || instance === undefined || instance.mounted !== true) return
    instance.mounted = false
    for (const hook of instance.hooks) {
      if (hook !== null && hook !== undefined && hook.kind === 'effect' && typeof hook.cleanup === 'function') {
        try {
          hook.cleanup()
        } catch (error) {
          console.error('[fake-react] effect cleanup threw:', error)
        }
        hook.cleanup = undefined
      }
    }
    effectQueue = effectQueue.filter(item => item.instance !== instance)
    for (const child of instance.children.values()) unmountInstance(child)
    instance.children = new Map()
    instance.hooks = []
  }

  function unmountRoot() {
    if (rootInstance !== null) unmountInstance(rootInstance)
    rootInstance = null
    lastTree = null
    dirty = false
    effectQueue = []
    scheduled = false
  }

  function mount(type, props) {
    unmountRoot()
    rootInstance = createInstance(type, 'root')
    rootInstance.props = props || {}
    dirty = true
    flushAll()
    return {
      get tree() { return lastTree },
      get root() { return rootInstance },
      update(nextProps) {
        if (rootInstance === null) return
        rootInstance.props = nextProps || {}
        dirty = true
        flushAll()
      },
      flush() {
        flushAll()
      },
      async settle(rounds = 12) {
        for (let index = 0; index < rounds; index += 1) {
          await Promise.resolve()
          flushAll()
          if (index < 3) await new Promise(resolve => setTimeout(resolve, 0))
        }
        flushAll()
      },
      unmount() {
        unmountRoot()
      },
    }
  }

  return { React, mount }
}
