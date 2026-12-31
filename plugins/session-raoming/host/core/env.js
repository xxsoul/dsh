import os from 'node:os';
import path from 'node:path';

/**
 * Resolve the DSH home directory. `DSH_HOME` wins over the default `~/.dsh`.
 * The returned path is absolute; a relative `DSH_HOME` is resolved against the
 * current working directory of the host process.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveDshHome(env = process.env) {
  const configured = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (configured.length > 0) {
    return path.resolve(configured);
  }
  return path.resolve(os.homedir(), '.dsh');
}

/**
 * Directory holding the plugin's private local state.
 *
 * @param {string} dshHome
 * @returns {string}
 */
export function localStateDir(dshHome) {
  return path.join(dshHome, 'session-roaming');
}

/**
 * Path of the plugin's private local state file.
 *
 * @param {string} dshHome
 * @returns {string}
 */
export function localStatePath(dshHome) {
  return path.join(localStateDir(dshHome), 'state.json');
}

/**
 * Local DSH attachment store root (`<dshHome>/attachments/v1`).
 *
 * @param {string} dshHome
 * @returns {string}
 */
export function localAttachmentRoot(dshHome) {
  return path.join(dshHome, 'attachments', 'v1');
}
