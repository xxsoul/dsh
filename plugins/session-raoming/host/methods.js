/**
 * Runtime helpers shared by the config schema and the service. Kept free of
 * `@deepseek-ai/schemastery` so host logic and tests can load without the DSH
 * module resolver.
 */

export const SUPPORTED_METHOD_TYPES = Object.freeze(['onedrive'])

/** Read the live method list from either a volatile Config reference or plain config. */
export function readConfiguredMethods(config) {
  const value = config && config.methods
  const list = value && typeof value.get === 'function' ? value.get() : value
  if (!Array.isArray(list)) return []
  return list.map(method => ({ ...method }))
}
