/**
 * Authenticated, owner-only HTTP surface for the session-roaming browser UI.
 *
 * The browser reaches these routes through the same origin as the DSH page; Desktop's
 * private protocol forwards `/session-roaming/api/*` to the owned Host, where DSH's
 * normal carrier authentication admits the Peer before this handler runs.
 */
import { RoamingError } from './core/errors.js'

export const API_PREFIX = '/session-roaming/api'

const MAX_BODY_BYTES = 64 * 1024

const STATUS_BY_CODE = new Map(Object.entries({
  FORBIDDEN: 403,
  ROUTE_NOT_FOUND: 404,
  METHOD_NOT_FOUND: 404,
  WORKSPACE_NOT_FOUND: 404,
  REMOTE_SESSION_NOT_FOUND: 404,
  NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  METHOD_NAME_INVALID: 400,
  METHOD_TYPE_UNSUPPORTED: 400,
  INTERVAL_OUT_OF_RANGE: 400,
  METHOD_DIRECTORY_INVALID: 400,
  DIRECTORY_UNSAFE: 400,
  DIRECTORY_OVERLAPS_DSH_HOME: 400,
  METHOD_NAME_DUPLICATE: 409,
  METHOD_DIRECTORY_DUPLICATE: 409,
  METHOD_DIRECTORY_OVERLAP: 409,
  METHOD_IN_USE: 409,
  PATH_IN_USE: 409,
  WORKSPACE_NAME_RESERVED: 409,
  WORKSPACE_NAME_DUPLICATE: 409,
  SESSION_BUSY_SNAPSHOT: 409,
  REMOTE_SESSION_CHANGED: 409,
  REMOTE_METADATA_CONFLICT: 409,
  REMOTE_UNMANAGED_DATA: 409,
  WORKSPACE_CHANGED: 409,
  SESSION_NOT_ENABLED: 409,
  SESSION_NOT_IN_WORKSPACE: 409,
  METHOD_CONFIG_UNAVAILABLE: 501,
  METHOD_CONFIG_SAVE_FAILED: 500,
  STATE_PERSIST_FAILED: 500,
  LOCAL_STATE_INVALID: 500,
  LOCAL_SESSION_QUERY_FAILED: 500,
  LOCAL_SESSION_QUERY_UNAVAILABLE: 503,
  WORKSPACE_REGISTRY_UNAVAILABLE: 503,
  HOST_SERVICE_UNAVAILABLE: 503,
  WORKSPACE_PATH_INVALID: 400,
  WORKSPACE_NAME_INVALID: 400,
  WORKSPACE_TARGET_MISMATCH: 409,
  WORKSPACE_ENVIRONMENT_MISSING: 422,
  WORKSPACE_PATHS_CSV_INVALID: 422,
  WORKSPACE_PATHS_UPDATE_FAILED: 500,
  SESSION_ID_MISMATCH: 422,
  SESSION_DATA_MISSING: 422,
  SESSION_CREATE_FAILED: 500,
  SESSION_START_FAILED: 500,
  SESSION_TITLE_RENAME_FAILED: 500,
  SESSION_DISPOSE_FAILED: 500,
  WORKSPACE_ATTACH_FAILED: 500,
  LOAD_PLAN_NOT_READY: 409,
  LOAD_PLAN_INVALID: 400,
  SESSION_STORE_UNSUPPORTED: 422,
  SESSION_FORMAT_UNSUPPORTED: 422,
  REMOTE_SESSION_LOG_INVALID: 422,
  REMOTE_METADATA_INVALID: 422,
  REMOTE_SESSION_FILE_MISSING: 422,
  SERVICE_DISPOSED: 503,
}))

function sendJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function sendError(res, status, code, message, details) {
  sendJson(res, status, {
    ok: false,
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  })
}

function payloadOfError(error) {
  if (error instanceof RoamingError) {
    return {
      code: error.code,
      message: error.message,
      details: error.details,
    }
  }
  // Services such as sessionData/sessionTitle throw ordinary errors for import-time
  // refusals. Keep their stable code when they carry one; otherwise report a generic
  // import failure with the original message.
  if (error !== null && typeof error === 'object') {
    const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code)
      ? error.code
      : undefined
    const message = error instanceof Error ? error.message : String(error)
    if (code !== undefined) return { code, message }
    return { code: 'INTERNAL', message }
  }
  return { code: 'INTERNAL', message: String(error) }
}

async function readJsonBody(req) {
  const lengthHeader = req.headers['content-length']
  if (lengthHeader !== undefined) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new RoamingError('PAYLOAD_TOO_LARGE', '请求体过大')
    }
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_BODY_BYTES) {
      throw new RoamingError('PAYLOAD_TOO_LARGE', '请求体过大')
    }
    chunks.push(buffer)
  }
  if (bytes === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new RoamingError('INVALID_REQUEST', '请求体不是有效的 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RoamingError('INVALID_REQUEST', '请求体必须是 JSON 对象')
  }
  return parsed
}

function decodeSegments(path) {
  return path.split('/').filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment)
    } catch {
      throw new RoamingError('INVALID_REQUEST', '请求路径编码无效')
    }
  })
}

/**
 * @param {import('./service.js').SessionRoamingService} service
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, peer?: object) => Promise<void>}
 */
export function createHttpHandler(service) {
  return async function sessionRoamingHttp(req, res, peer) {
    try {
      if (peer?.principal?.kind !== 'owner') {
        sendError(res, 403, 'FORBIDDEN', '只有 DSH 所有者可以使用会话漫游功能')
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
        sendError(res, 404, 'ROUTE_NOT_FOUND', '接口不存在')
        return
      }
      const segments = decodeSegments(url.pathname.slice(API_PREFIX.length))
      const method = (req.method ?? 'GET').toUpperCase()

      if (segments.length === 1 && segments[0] === 'state') {
        if (method !== 'GET') {
          sendError(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法')
          return
        }
        sendJson(res, 200, { ok: true, ...service.getStateView() })
        return
      }

      if (segments.length === 1 && segments[0] === 'methods' && method === 'POST') {
        const body = await readJsonBody(req)
        const result = await service.createMethod(body)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (segments.length === 3 && segments[0] === 'methods' && segments[2] === 'sessions') {
        if (method !== 'GET') {
          sendError(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法')
          return
        }
        const result = await service.listRemoteSessions(segments[1])
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      if (segments.length === 2 && segments[0] === 'methods') {
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const result = await service.updateMethod(segments[1], body)
          sendJson(res, 200, { ok: true, ...result })
          return
        }
        if (method === 'DELETE') {
          await service.deleteMethod(segments[1])
          sendJson(res, 200, { ok: true })
          return
        }
        sendError(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法')
        return
      }

      if (segments.length === 3 && segments[0] === 'sessions' && method === 'POST') {
        const action = segments[2]
        const sessionId = segments[1]
        if (action === 'enable') {
          const body = await readJsonBody(req)
          const result = await service.enableSession(sessionId, body.methodId)
          sendJson(res, 200, { ok: true, ...result })
          return
        }
        if (action === 'sync') {
          await readJsonBody(req)
          const result = await service.syncSession(sessionId)
          sendJson(res, 200, { ok: true, ...result })
          return
        }
        if (action === 'disable') {
          const body = await readJsonBody(req)
          if (body.deleteData !== undefined && typeof body.deleteData !== 'boolean') {
            throw new RoamingError('INVALID_REQUEST', 'deleteData 必须是布尔值')
          }
          const result = await service.disableSession(sessionId, body.deleteData === true)
          sendJson(res, 200, { ok: true, ...result })
          return
        }
        sendError(res, 404, 'ROUTE_NOT_FOUND', '接口不存在')
        return
      }

      if (segments.length === 1 && segments[0] === 'load' && method === 'POST') {
        const body = await readJsonBody(req)
        const result = await service.loadSession(body)
        sendJson(res, 200, { ok: true, ...result })
        return
      }

      const knownPath = segments.length > 0 && (
        segments[0] === 'state'
        || segments[0] === 'methods'
        || segments[0] === 'sessions'
        || segments[0] === 'load'
      )
      if (knownPath) {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法')
      } else {
        sendError(res, 404, 'ROUTE_NOT_FOUND', '接口不存在')
      }
    } catch (error) {
      const payload = payloadOfError(error)
      let status = STATUS_BY_CODE.get(payload.code)
      if (status === undefined) {
        status = payload.code === 'PAYLOAD_TOO_LARGE' ? 413 : 500
      }
      if (status >= 500) {
        console.error('[session-roaming] request failed:', error)
      }
      if (!res.headersSent) {
        sendError(res, status, payload.code, payload.message, payload.details)
      }
    }
  }
}
