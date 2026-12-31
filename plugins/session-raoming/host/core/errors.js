/**
 * Expected failures of the session-roaming host code. Every error carries a
 * stable machine-readable `code`; callers (HTTP, service, load flow) branch on
 * that code instead of parsing messages.
 */
export class RoamingError extends Error {
  /**
   * @param {string} code Stable error code, e.g. `LOCAL_STATE_INVALID`.
   * @param {string} message Human-readable, already localized by the caller when needed.
   * @param {unknown} [details] Optional structured details for the client.
   */
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'RoamingError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
    if (typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(this, RoamingError);
    }
  }
}

/**
 * Convert an error to the stable JSON payload used by the HTTP API:
 * `{ code, message, details? }`. Non-roaming errors are reported as
 * `INTERNAL_ERROR` so their internals are not exposed as a stable code.
 *
 * @param {unknown} error
 * @returns {{ code: string, message: string, details?: unknown }}
 */
export function errorToPayload(error) {
  if (error instanceof RoamingError) {
    if (error.details === undefined) {
      return { code: error.code, message: error.message };
    }
    return { code: error.code, message: error.message, details: error.details };
  }
  const message = error && typeof error.message === 'string' ? error.message : String(error);
  return { code: 'INTERNAL_ERROR', message };
}
