/**
 * Plugin configuration schema.
 *
 * The entire method list is one volatile field: the Settings page edits it through
 * DSH's ConfigEditor, and the running plugin re-reads it without a remount.
 */
import Schema from '@deepseek-ai/schemastery'
import { SUPPORTED_METHOD_TYPES, readConfiguredMethods } from './methods.js'

const methodSchema = Schema.object({
  id: Schema.string().pattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/).required(),
  name: Schema.string().required(),
  type: Schema.string().pattern(/^onedrive$/).default('onedrive').required(),
  directory: Schema.string().required(),
  intervalSeconds: Schema.number().step(1).min(10).max(3600).default(300).required(),
})

export const Config = Schema.object({
  methods: Schema.array(methodSchema).default([]).volatile(),
})

export { SUPPORTED_METHOD_TYPES, readConfiguredMethods }
