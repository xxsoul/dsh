import os from 'node:os';

const FALLBACK_DEVICE_NAME = 'unknown-device';

/**
 * Name of this machine used as `sourceDevice` in roaming metadata and as the
 * source hint of imported sessions. Never empty.
 *
 * @returns {string}
 */
export function hostDeviceName() {
  let hostname = '';
  try {
    hostname = os.hostname();
  } catch {
    hostname = '';
  }
  const trimmed = typeof hostname === 'string' ? hostname.trim() : '';
  if (trimmed.length > 0) {
    return trimmed;
  }
  // Windows keeps the computer name in COMPUTERNAME and some sandboxes make
  // os.hostname() throw or return an empty string.
  const fallback = process.env.COMPUTERNAME || process.env.HOSTNAME || '';
  return fallback.trim() || FALLBACK_DEVICE_NAME;
}

/**
 * First `max` Unicode code points of a device name (not UTF-16 code units, so
 * surrogate pairs such as emoji are never split).
 *
 * @param {string} name
 * @param {number} [max]
 * @returns {string}
 */
export function truncateDeviceName(name, max = 8) {
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  const text = typeof name === 'string' ? name : name === undefined || name === null ? '' : String(name);
  return Array.from(text).slice(0, limit).join('');
}

/**
 * Suffix appended to imported session titles: `（从<device>漫游）`.
 *
 * @param {string} deviceName
 * @returns {string}
 */
export function roamingTitleSuffix(deviceName) {
  return `（从${truncateDeviceName(deviceName)}漫游）`;
}
