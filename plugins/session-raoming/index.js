/**
 * Session roaming: Host half.
 *
 * Registers the volatile method configuration, the owned HTTP API, the periodic and
 * shutdown synchronisation, and the client-module half is served by DSH from
 * `./client.js`.
 */
import { Config } from './host/config.js'
import { createHttpHandler, API_PREFIX } from './host/http.js'
import { SessionRoamingService } from './host/service.js'

export const inject = [
  'webServer',
  'configEditor',
  'workspaceRegistry',
  'sessionPersistence',
  'sessionData',
  'agents',
  'sessions',
  'sessionTitle',
  'sessionQuery',
]

export { Config }

/**
 * @param {object} ctx - DSH Host context for this plugin row.
 * @param {ReturnType<typeof Config>} config - Validated plugin configuration.
 */
export async function apply(ctx, config) {
  const service = new SessionRoamingService(ctx, config)
  await service.init()

  // The client half owns a custom Settings page; suppress the generic generated form
  // for the same volatile Config when the optional settings service is present.
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings')
    if (settings !== undefined) {
      settingsCtx.effect(
        () => settings.configure({ auto: false }, ctx.fiber),
        'session-roaming: settings page policy',
      )
    }
  })

  ctx.on('loader/volatile-update', () => {
    service.reloadMethods()
  })

  ctx.effect(() => {
    service.startTimers()
    return async () => {
      await service.dispose()
    }
  }, 'session-roaming: lifecycle')

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: createHttpHandler(service),
    }),
    'session-roaming: http api',
  )
}
