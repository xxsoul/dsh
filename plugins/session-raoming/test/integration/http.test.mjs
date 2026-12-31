import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'

import { createHttpHandler, API_PREFIX } from '../../host/http.js'
import { RoamingError } from '../../host/core/errors.js'

async function withServer(service, peer, run) {
  const handler = createHttpHandler(service)
  const server = createServer((req, res) => {
    void handler(req, res, peer)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await run(`http://127.0.0.1:${port}${API_PREFIX}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

function fakeService() {
  const calls = []
  const method = {
    id: 'method-1',
    name: 'OneDrive',
    type: 'onedrive',
    directory: 'C:\\OneDrive\\DSH',
    intervalSeconds: 300,
  }
  return {
    calls,
    getStateView: () => ({
      methods: [method],
      bindings: { 'session-a': { methodIds: ['method-1'], lastStatus: 'ok' } },
    }),
    createMethod: async (body) => {
      calls.push(['createMethod', body])
      return { method }
    },
    updateMethod: async (id, body) => {
      calls.push(['updateMethod', id, body])
      return { method: { ...method, ...body } }
    },
    deleteMethod: async (id) => {
      calls.push(['deleteMethod', id])
      return {}
    },
    listRemoteSessions: async (id) => ({
      methodId: id,
      sessions: [{
        sessionId: 'session-a',
        title: 'Demo',
        workspaceName: 'dsh',
        isDefaultWorkspace: false,
        workspaceDirName: 'a'.repeat(64),
        sourceDevice: 'device-1',
        updatedAt: '2026-01-01T00:00:00.000Z',
        machinePaths: [{ machine: 'device-1', workspacePath: 'C:\\work' }],
        localExists: false,
      }],
      warnings: [],
    }),
    enableSession: async (sessionId, methodId) => {
      calls.push(['enableSession', sessionId, methodId])
      return { enabled: true, sync: { methodId, methodName: 'OneDrive', ok: true, status: 'ok', copied: 1, skipped: 0, unchanged: 0 } }
    },
    syncSession: async (sessionId) => {
      calls.push(['syncSession', sessionId])
      if (sessionId === 'session-denied') {
        throw new RoamingError('SESSION_NOT_ENABLED', '该会话尚未启用数据漫游')
      }
      return { results: [] }
    },
    disableSession: async (sessionId, deleteData) => {
      calls.push(['disableSession', sessionId, deleteData])
      return { results: [] }
    },
    loadSession: async (body) => {
      calls.push(['loadSession', body])
      if (body.workspaceDirName === 'missing') {
        return {
          kind: 'needs-workspace-path',
          workspaceName: 'dsh',
          isDefaultWorkspace: false,
          pathHints: [],
        }
      }
      return { kind: 'loaded', sessionId: body.sessionId, workspaceId: 'ws-1', title: 'Demo', originalTitle: 'Demo', renamed: false, warnings: [] }
    },
  }
}

test('owner routes dispatch through the service and keep DSH JSON envelopes', async () => {
  const service = fakeService()
  await withServer(service, { principal: { kind: 'owner' } }, async (base) => {
    const state = await fetch(`${base}/state`).then(response => response.json())
    assert.equal(state.ok, true)
    assert.equal(state.methods[0].id, 'method-1')

    const created = await fetch(`${base}/methods`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OneDrive', type: 'onedrive', directory: 'C:\\OneDrive\\DSH', intervalSeconds: 300 }),
    }).then(response => response.json())
    assert.equal(created.ok, true)
    assert.equal(created.method.id, 'method-1')

    const patched = await fetch(`${base}/methods/method-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ intervalSeconds: 60 }),
    }).then(response => response.json())
    assert.equal(patched.method.intervalSeconds, 60)

    const remote = await fetch(`${base}/methods/method-1/sessions`).then(response => response.json())
    assert.equal(remote.sessions.length, 1)
    assert.equal(remote.sessions[0].sessionId, 'session-a')

    const enabled = await fetch(`${base}/sessions/session-a/enable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ methodId: 'method-1' }),
    }).then(response => response.json())
    assert.equal(enabled.ok, true)
    assert.equal(enabled.sync.ok, true)

    const synced = await fetch(`${base}/sessions/session-a/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }).then(response => response.json())
    assert.equal(synced.ok, true)
    assert.deepEqual(synced.results, [])

    const disabled = await fetch(`${base}/sessions/session-a/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deleteData: true }),
    }).then(response => response.json())
    assert.equal(disabled.ok, true)

    const loadNeedsPath = await fetch(`${base}/load`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ methodId: 'method-1', workspaceDirName: 'missing', sessionId: 'session-a' }),
    }).then(response => response.json())
    assert.equal(loadNeedsPath.kind, 'needs-workspace-path')

    const loaded = await fetch(`${base}/load`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        methodId: 'method-1',
        workspaceDirName: 'a'.repeat(64),
        sessionId: 'session-a',
        target: { path: 'C:\\work' },
      }),
    }).then(response => response.json())
    assert.equal(loaded.kind, 'loaded')
    assert.equal(loaded.workspaceId, 'ws-1')

    await fetch(`${base}/methods/method-1`, { method: 'DELETE' })
    assert.deepEqual(
      service.calls.filter(call => call[0] !== 'enableSession' && call[0] !== 'syncSession' && call[0] !== 'disableSession' && call[0] !== 'loadSession'),
      [
        ['createMethod', { name: 'OneDrive', type: 'onedrive', directory: 'C:\\OneDrive\\DSH', intervalSeconds: 300 }],
        ['updateMethod', 'method-1', { intervalSeconds: 60 }],
        ['deleteMethod', 'method-1'],
      ],
    )
    assert.deepEqual(service.calls.find(call => call[0] === 'disableSession'), ['disableSession', 'session-a', true])
    assert.deepEqual(service.calls.find(call => call[0] === 'enableSession'), ['enableSession', 'session-a', 'method-1'])
  })
})

test('HTTP surface rejects non-owners, unknown routes, wrong methods and bad bodies', async () => {
  const service = fakeService()
  await withServer(service, { principal: { kind: 'guest' } }, async (base) => {
    const denied = await fetch(`${base}/state`)
    assert.equal(denied.status, 403)
    const payload = await denied.json()
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'FORBIDDEN')
  })

  await withServer(service, { principal: { kind: 'owner' } }, async (base) => {
    const missing = await fetch(`${base}/nope`)
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error.code, 'ROUTE_NOT_FOUND')

    const wrongMethod = await fetch(`${base}/state`, { method: 'POST' })
    assert.equal(wrongMethod.status, 405)

    const invalidJson = await fetch(`${base}/methods`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    assert.equal(invalidJson.status, 400)
    assert.equal((await invalidJson.json()).error.code, 'INVALID_REQUEST')

    const badArray = await fetch(`${base}/methods`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    })
    assert.equal(badArray.status, 400)

    const businessError = await fetch(`${base}/sessions/session-denied/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(businessError.status, 409)
    assert.equal((await businessError.json()).error.code, 'SESSION_NOT_ENABLED')

    const invalidDelete = await fetch(`${base}/sessions/session-a/disable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deleteData: 'yes' }),
    })
    assert.equal(invalidDelete.status, 400)
    assert.equal((await invalidDelete.json()).error.code, 'INVALID_REQUEST')
  })
})
