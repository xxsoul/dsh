# Session roaming plugin: frozen implementation contract

This document is the shared contract for the parallel implementation. Code lives in
`plugins/session-raoming`. Runtime target: DSH `0.4.0-rc.2` (Desktop, Windows first).

## Product decisions already confirmed

- Multiple OneDrive methods. Each method has an id, display name, existing local
  directory and an integer `intervalSeconds` in `[10, 3600]`.
- A session may be enabled on more than one method.
- Data layout:

  ```text
  <method-root>/
    dsh-default-workspace/            # fixed for DSH's default workspace
      <session-id>/
        <session files...>
        workspace-paths.csv
        .dsh-roaming.json
    <sm3(workspaceTitle)>/            # 64 lowercase hex chars
      <session-id>/
        ...
    attachments/v1/                    # additive merge of the local attachment store
  ```

- `workspace-paths.csv`: UTF-8, RFC 4180, exactly two columns with header
  `machine,workspacePath`; a machine may have several rows. Every enable, sync and
  load upserts the current machine/path when it is known.
- `.dsh-roaming.json` is mandatory plugin metadata. Schema version 1:

  ```json
  {
    "schemaVersion": 1,
    "kind": "dsh-session-roaming",
    "sessionId": "session-...",
    "workspace": {
      "name": "dsh",
      "isDefault": false,
      "dirName": "<64 hex or dsh-default-workspace>"
    },
    "sourceDevice": "hostname at first enable",
    "title": "last observed title",
    "enabledAt": "ISO-8601",
    "updatedAt": "ISO-8601"
  }
  ```

- DSH's default workspace is the workspace whose stored title is `default-workspace`
  (displayed as "默认工作区"). Its roaming directory is fixed to
  `dsh-default-workspace`. A non-default workspace titled `dsh-default-workspace`
  (case-insensitive) is rejected with a request to rename.
- DSH permits duplicate workspace titles. Enabling a workspace whose title is not
  unique across local workspaces is rejected. Loading a session whose remote workspace
  title matches several local workspaces offers those workspaces as a choice.
- Entitlement: only owner Peers may call the HTTP API. File operations used for sync
  are additive and atomic; only the explicit "disable and delete roaming data" path
  recursively removes a validated session directory.
- Exit behavior: on Host disposal, run one bounded best-effort sync (default 3500 ms)
  including attachments. No prompt and no progress UI.
- File sync source is the local JSONL session store (the default DSH backend). The
  source backend must expose a `location.path`; otherwise return
  `SESSION_STORE_UNSUPPORTED`. Loading uses DSH's public sessionData/agents services and
  the v4 JSONL log, zstd-compressed or plain.
- Attachments are best effort: push/pull the content-addressed local attachment store
  (`<DSH_HOME>/attachments/v1`: `objects`, `files`, `file-objects`). Never fail a
  session sync/load only because an attachment could not be copied; report warnings.
- Loading:
  - A local session with the same session id is not overwritten; return
    `kind: "already-local"` and open it.
  - Othewise import while preserving the remote session id if free, with the target
    workspace's main directory as header `cwd`; `workspace-root/change` event `cwd`
    values that are not native absolute paths on this host (for example Windows drive
    paths on macOS/Linux) are rewritten to that directory before seeding.
  - Reject an open-turn snapshot (`SESSION_BUSY_SNAPSHOT`) and unsupported formats.
  - A loaded session is not automatically enabled for roaming.
  - If any local ordinary session already has the same title, append
    `（从<device>漫游）` to the imported session's title, where `<device>` is the first
    8 Unicode code points of `.dsh-roaming.json`'s `sourceDevice` (fallback: first
    machine in `workspace-paths.csv`; final fallback `未知设备`). Keep the suffix
    visible within DSH's 80-byte title budget by trimming the original title first.
  - Title collision scope: all local sessions except `origin === "subagent" || "side"`.
  - After a successful import attach the session to the workspace and upsert the local
    machine/path in the CSV. Do not rewrite the remote title with the local suffix.

## File ownership

| Owner | Write scope |
|---|---|
| Lead | `package.json`, `cordis.patch.yml`, `index.js`, `host/service.js`, `host/http.js`, `host/config.js`, `README.md`, `docs/**`, `locale/**`, `icon.svg`, `test/integration/**` |
| W1 core | `host/core/**`, `host/sync/**`, `test/core/**`, `test/sync/**` |
| W2 import | `host/import/**`, `test/import/**` |
| W3 client | `client.js`, `test/client/**` |

Do not edit outside your scope. Tests run with `node --test` using Node >= 24. No
third-party dependencies except the DSH-provided `@deepseek-ai/schemastery` import in
the Host entry (Lead-owned). Client code may only `require('react')`.

## Host core contract (W1)

Use JSDoc and plain ESM. Expected failures throw `RoamingError` from
`host/core/errors.js` with a stable `code`; unexpected errors may propagate.

### `host/core/errors.js`

```js
export class RoamingError extends Error {
  constructor(code, message, details = undefined) { ... }
}
export function errorToPayload(error) // { code, message, details? }
```

### `host/core/env.js`

```js
export function resolveDshHome(env = process.env) // absolute path; DSH_HOME or ~/.dsh
export function localStateDir(dshHome)             // <dshHome>/session-roaming
export function localStatePath(dshHome)            // .../state.json
export function localAttachmentRoot(dshHome)       // <dshHome>/attachments/v1
```

### `host/core/device.js`

```js
export function hostDeviceName()                    // os.hostname(); never empty
export function truncateDeviceName(name, max = 8)   // first max Unicode code points
export function roamingTitleSuffix(deviceName)      // `（从${truncated}漫游）`
```

### `host/core/sm3.js`

```js
export function sm3Hex(input) // string (UTF-8) or Uint8Array -> 64 lowercase hex chars
```

Implement SM3 in pure JS (Electron's Node rejects `createHash('sm3')`). Verify with
official vectors and a UTF-8 string.

### `host/core/layout.js`

Exports constants:

`DEFAULT_WORKSPACE_TITLE = 'default-workspace'`, `DEFAULT_WORKSPACE_DIR =
'dsh-default-workspace'`, `SESSION_META_FILE = '.dsh-roaming.json'`,
`WORKSPACE_PATHS_FILE = 'workspace-paths.csv'`, `ATTACHMENTS_DIR = 'attachments'`,
`ATTACHMENTS_VERSION_DIR = 'v1'`, `ATTACHMENT_AREAS = ['objects', 'files', 'file-objects']`.

Functions:

```js
export function isDefaultWorkspaceTitle(title)      // title === DEFAULT_WORKSPACE_TITLE
export function isReservedWorkspaceName(title)      // case-insensitive equality with DEFAULT_WORKSPACE_DIR
export function workspaceDirName(title, isDefault)  // reserved dir or sm3Hex(title); throws for non-default reserved
export function isWorkspaceDirName(name)            // reserved or 64 lowercase hex
export function isValidSessionDirName(id)           // one safe Windows/POSIX path segment
export function workspaceDataDir(methodRoot, workspaceDir)
export function sessionDataDir(methodRoot, workspaceDir, sessionId)
export function attachmentDataDir(methodRoot)       // <methodRoot>/attachments/v1
export function isPathInside(parent, child)         // canonical path containment, no startsWith hack
```

### `host/core/files.js`

```js
export async function ensureDir(dir)
export async function atomicWriteFile(file, data)   // same-dir temp, fsync, rename; cleans temp on failure
export async function readTextIfExists(file)        // undefined on ENOENT
export async function readJsonIfExists(file)        // undefined on ENOENT
export async function pathExists(file)
export async function sha256File(file)
export async function removeTree(target)
export async function statSafe(file)                // lstat-like Stats or undefined
```

### `host/core/csv.js`

```js
export const WORKSPACE_PATHS_HEADER // ['machine', 'workspacePath']
export function parseWorkspacePathsCsv(text)          // [{ machine, workspacePath }], tolerant of BOM/CRLF/no header
export function formatWorkspacePathsCsv(rows)         // header + quoted fields as needed, '\n' line endings
export function upsertWorkspacePathCsv(text, row)     // { text, changed, rows }; exact duplicate pair is a no-op
```

Exactly two columns, never extra metadata columns.

### `host/core/metadata.js`

```js
export const METADATA_KIND = 'dsh-session-roaming'
export const METADATA_SCHEMA_VERSION = 1
export function createSessionMetadata({ sessionId, workspaceName, isDefaultWorkspace,
  workspaceDirName, sourceDevice, title, enabledAt, now })
export function parseSessionMetadata(text)            // validates marker, version, id, workspace name/hash consistency
export function updateSessionMetadata(meta, patch, now) // allowed patch: title, sourceDevice, workspace info; preserves enabledAt
export function serializeSessionMetadata(meta)        // 2-space JSON + '\n'
```

`parseSessionMetadata` throws `REMOTE_METADATA_INVALID` on any mismatch.

### `host/core/state.js`

State file shape:

```js
{
  version: 1,
  bindings: {
    [methodId]: {
      [sessionId]: {
        workspaceId, workspaceName, workspaceDirName, isDefaultWorkspace,
        enabledAt,                 // ISO
        lastSyncAt?, lastStatus?: 'ok'|'conflict'|'error'|'skipped', lastMessage?,
        baseline?: object          // opaque object owned by host/sync/session-files.js
      }
    }
  }
}
```

```js
export function emptyState()
export function serializeLocalState(state)
export function parseLocalState(text)                 // throws LOCAL_STATE_INVALID
export async function readLocalState(dshHome)          // missing -> emptyState, corrupt -> RoamingError LOCAL_STATE_INVALID
export async function writeLocalState(dshHome, state)  // atomic
```

### `host/sync/session-files.js`

```js
export async function syncSessionFiles({
  sourceDir, targetDir, previousBaseline = null, signal, now = Date.now()
})
```

Returns:

```js
{
  status: 'ok' | 'conflict' | 'error',
  copied: string[], skipped: string[], unchanged: number,
  conflict?: { code, file, message },
  errors: [{ file, code, message }],
  baseline: { files: { [relativePath]: { source: { size, mtimeMs }, target: { size, mtimeMs } } } } | null
}
```

Rules:

- Recursively mirror regular files under `sourceDir` into `targetDir`; never delete
  target files; ignore symlinks/special files; ignore the plugin-owned
  `SESSION_META_FILE` and `WORKSPACE_PATHS_FILE` at any level and any temp name
  starting `.dsh-roaming.tmp-`.
- Never leave a partial target: copy to a same-directory temp, verify, fsync, rename.
  Remove own temp on failure.
- Skip a file whose source fingerprint (size + mtimeMs) changes between before-stat and
  after-copy. Such a file is reported in `skipped`, not error. Keep its old baseline.
- Do not copy unchanged content (compare size+hash when needed).
- Conflict protection using baseline:
  - target unchanged since baseline (stat match) => overwrite with source when different.
  - target changed since baseline and source unchanged => conflict `REMOTE_CHANGED`;
    do not overwrite.
  - both changed and different => conflict `REMOTE_DIVERGED`; do not overwrite.
  - identical bytes are always accepted.
  - no baseline and target exists with different bytes: conflict `REMOTE_NOT_OLDER` when
    target size >= source size, otherwise copy (appended logs).
- Current baseline should retain only files still present and tracked.
- This module is filesystem-pure: no DSH imports, no state file writes.

### `host/sync/attachments.js`

```js
export async function syncAttachmentStore({
  sourceRoot, targetRoot, direction, signal
}) // direction: 'push' (local -> roaming) or 'pull' (roaming -> local)
```

Returns:

```js
{ status: 'ok'|'partial'|'error', copied: number, skipped: number,
  failed: number, bytes: number, errors: [{ file, code, message }] }
```

Both roots are the `v1` directory. Merge only `objects`, `files`, `file-objects`
recursively. Additive: never delete or overwrite a different existing target file
(same-size existing target is skipped; differing target is reported and skipped, not
replaced). Skip `tmp`, symlinks and special files. Missing roots are an empty success.
Use atomic copies, bound concurrency (e.g. 4), respect `signal`. Never throw for one
failed object; collect errors. Attachment failures must not fail session sync.

## DSH import contract (W2)

### `host/import/session-log.js`

```js
export function findCurrentSessionLog(sessionDir) // => { file, version, compressed } | undefined
export async function readSessionLog(sessionDir, { expectedSessionId } = {}) // => parsed result
export function foldSessionTitle(events)          // latest session/title data.title, or undefined
```

Parsed result:

```js
{
  file, compressed, version,            // only supported version is 4
  header, events, inheritedEventCount,  // validated enough for sessionData.create
  title,                                // foldSessionTitle(events)
  openTurn,                             // last turn/start not closed by turn/end
  isSeeded
}
```

Rules:

- Choose the numerically highest `session.vN.jsonl[.zstd]`; prefer `.zstd` if both.
- zstd: `node:zlib.zstdDecompressSync`; plain: UTF-8. Validate first line is
  `{ type: 'session', version: 4 }`, id matches expected, event seqs are contiguous from
  0, and parsed JSON objects are valid.
- A `session/end-seed { inherited: true }` marker defines
  `inheritedEventCount = marker.seq`; a seeded header without a marker, or numbers
  beyond `Number.isSafeInteger`, is `SESSION_FORMAT_UNSUPPORTED`.
- Unsupported version / malformed JSON / zstd / missing file => `RoamingError` with
  stable codes (`SESSION_FORMAT_UNSUPPORTED`, `REMOTE_SESSION_FILE_MISSING`,
  `REMOTE_SESSION_LOG_INVALID`).
- Does not modify files and does not call DSH services.

### `host/import/titles.js`

```js
export function buildSuffixedTitle(title, sourceDevice, { maxBytes = 80 } = {})
export async function findLocalTitleCollision(ctx, title) // boolean
```

`buildSuffixedTitle` appends `（从${truncateDeviceName(sourceDevice)}漫游）`; it trims
the original title by Unicode code points so the whole UTF-8 string fits `maxBytes`
without cutting the suffix.

`findLocalTitleCollision` reads local ordinary sessions' titles through DSH services:
`ctx.sessionQuery.listSessions()` + `ctx.sessionQuery.readTitleSnapshots(ids)`. Exclude
`header.origin === 'subagent'` and `'side'`. Return true if any equals `title`.

### `host/import/workspaces.js`

```js
export function workspacePath(ctx, workspace)  // environments.mainDirectory(defaultEnvironmentId)
export function workspaceToInfo(ctx, workspace)
// { workspaceId, title, path, isDefaultWorkspace, workspaceDirName, sessionIds }

export function validateWorkspaceForRoaming(ctx, workspace)
// => same info; throws WORKSPACE_NAME_RESERVED / WORKSPACE_NAME_DUPLICATE

export function findWorkspaceCandidates(ctx, workspaceName, isDefaultWorkspace)
export async function createWorkspaceForLoad(ctx, { path, desiredTitle })
// validates path is an absolute existing directory, rejects an existing path-workspace
// with a different title (PATH_IN_USE with details), calls workspaceRegistry.create,
// and verifies the resulting title. Returns the workspace info.
```

`isDefaultWorkspace` is determined from the remote metadata; for a default remote
workspace only local workspaces titled `default-workspace` match, otherwise local title
must equal the remote title. Reserved-name validation is for non-default workspaces.
Workspace title comparisons are exact strings.

### `host/import/load.js`

```js
export async function planLoadRoamedSession({
  ctx, methodRoot, workspaceDirName, sessionId, target, signal
})
export async function importPlannedSession({ ctx, plan, signal })
```

`target` is `undefined`, `{ workspaceId }`, or `{ path }`. Both functions accept the
same host `ctx` and throw `RoamingError` with stable codes. They don't know HTTP or
local bindings state.

`planLoadRoamedSession` returns one of:

```js
{ kind: 'already-local', sessionId, workspaceId: string | null, title: string | null }
{ kind: 'needs-workspace-choice', workspaceName, isDefaultWorkspace,
  candidates: [{ workspaceId, title, path }] }
{ kind: 'needs-workspace-path', workspaceName, isDefaultWorkspace,
  pathHints: [{ machine, workspacePath }] } // current machine rows from CSV
{ kind: 'ready', sessionId, workspace: info, title: string | null,
  finalTitle: string | null, renamed: boolean, sourceDevice, logFile }
```

Steps:

1. Read/validate `.dsh-roaming.json` and the current v4 log. Verify header.id and
   metadata.sessionId match `sessionId`; reject open turns with `SESSION_BUSY_SNAPSHOT`.
2. If the local store already has `sessionId`, return `already-local` (no writes).
3. Resolve target workspace:
   - no target: one matching local workspace => use it; several => choice; none => path.
   - `workspaceId`: must exist and match the remote name/default rule.
   - `path`: use `createWorkspaceForLoad`.
4. Read the current machine's path hints from the CSV for the path-needed result.
5. Determine title collision with `findLocalTitleCollision`; only if true, set
   `renamed=true` and `finalTitle=buildSuffixedTitle(title, sourceDevice)`. Source
   device comes from metadata; if absent, use the first CSV machine; final fallback
   `未知设备`. Never rename when there is no title or no collision.
6. No workspace is created in a needs-* return; the selected workspace is created only
   when a concrete target is supplied.

`importPlannedSession` steps:

1. Refuse unless `plan.kind === 'ready'`; re-read and revalidate the remote log to
   avoid importing a file that changed after planning.
2. Build header metadata: preserve `createdAt`, `agentPreset`; set `cwd` to the target
   workspace main directory; preserve `isSeeded` and the inherited cut. Adapt the
   validated event seed: every `workspace-root/change` whose `cwd` is not a native
   absolute path for this host is rewritten to the target workspace main directory
   (`adaptWorkingDirectoryEvents`); other event data, including an optional execution
   host, is preserved and the parsed source rows are never mutated. Use
   `ctx.sessionData.create(sessionId, meta, { seed, inheritedEventCount, signal })`,
   then `ctx.agents.createFromData(data, { signal })`.
3. Before disposing the live handle, if `plan.renamed` call
   `ctx.sessionTitle.rename(handle.agent.session, plan.finalTitle)`.
4. Dispose the handle, attach the session to the target workspace
   (`workspace.attachSession(sessionId)`), upsert the local machine/workspace path in
   the session's CSV, and best-effort refresh metadata title/updatedAt to the source
   title. Return:

   ```js
   { kind: 'loaded', sessionId, workspaceId, title, originalTitle, renamed }
   ```

   A failure after the session has been created must surface as an error; do not claim
   success. This function does not enable roaming and does not handle attachments.

## Host service and HTTP (Lead)

- Config: `methods` volatile array; each method `{ id, name, type: 'onedrive', directory,
  intervalSeconds }`; agents created in Lead code. Config changes via `configEditor`.
- Timers per method (plain `setInterval` owned by an effect), serialize sync per method.
- On Host disposal: one bounded best-effort push for every configured method with at
  least one binding, including attachments (about 3500 ms budget).
- Attachments push during method sync and exit sync; attachments pull before import in
  the load flow. Push/pull failures become warnings.
- On `enable`, resolve workspace, validate its name/default/duplicate rules, derive the
  target directory, create/adopt `.dsh-roaming.json`+CSV (never overwrite foreign
  files), add binding, then sync immediately.
- On `disable` with `deleteData: true`: for every configured method, remove a session
  directory only after `.dsh-roaming.json` validation and path-containment checks, then
  remove all bindings for the session. Without deletion, remove bindings only.
- On manual sync: all methods bound to the session, in config order.
- Local state updates are serialized by a promise chain.
- HTTP route: prefix `/session-roaming/api`, authenticated by DSH default, owner-only.
  JSON only. Responses `{ ok: true, ... }` or HTTP 4xx/5xx
  `{ ok: false, error: { code, message, details? } }`.

```text
GET    /state
       -> { methods: MethodView[], bindings: { [sessionId]: { methodIds: string[],
              lastSyncAt?: ISO, lastStatus?: string, lastMessage?: string,
              perMethod: { [methodId]: { methodId, methodName, workspaceId,
                workspaceName, enabledAt, lastSyncAt?, lastStatus?,
                lastMessage? } } } } }
POST   /methods                 { name, type, directory, intervalSeconds }
       -> { method: MethodView }
PATCH  /methods/:methodId       { name?, intervalSeconds? } -> { method }
DELETE /methods/:methodId       -> { ok: true }
GET    /methods/:methodId/sessions
       -> { methodId, sessions: RemoteSessionView[], warnings: string[] }
POST   /sessions/:sessionId/enable  { methodId } -> { sync: SyncResultView }
POST   /sessions/:sessionId/sync    {} -> { results: SyncResultView[] }
POST   /sessions/:sessionId/disable { deleteData: boolean }
       -> { results: DisableResultView[] }
POST   /load                    { methodId, workspaceDirName, sessionId, target? }
       -> planLoadRoamedSession result with ok: true, except ready:
          import first, then { ok: true, kind: 'loaded', sessionId, workspaceId,
          title, originalTitle, renamed, warnings }
```

`RemoteSessionView`: `{ sessionId, title, workspaceName, isDefaultWorkspace,
workspaceDirName, sourceDevice, updatedAt, machinePaths, localExists }`.
`SyncResultView`: `{ methodId, methodName, ok, status, copied, skipped, conflict?,
errors?, attachment: { status, copied, failed, errors? } }`.
Additional fields are allowed if needed; don't remove these.

## Client contract (W3)

- Client module registers into `window.__ModuleLoader__.load({ id:
  '@local/dsh-session-roaming', factory(require) { ... } })`; only `require('react')`.
- Services: use Cordis inject `['slots', 'contextMenus', 'locale', 'uiWorkspace']` (or
  optional `ctx.get` for `uiWorkspace` if you prefer; menu/settings must work in the
  shipped Web/Desktop composition where ui-workspace is mounted).
- Register dictionaries `zh` and `en` through `ctx.locale.register(NS, { zh, en })`.
- Register a `settings.section` entry `id: 'session-roaming'` (label localized
  "会话漫游"/"Session roaming") through `ctx.slots.inject`; `label` thunk so locale
  changes update. It appears in Settings and automatically on the plugin's Plugins page.
- Register a context menu contribution for target `'session'` via
  `ctx.effect(() => ctx.contextMenus.register({ id: 'session-roaming', target: 'session',
  order: 500, resolve }))`. Resolve reads fresh `/state`; actions:
- "会话漫游" submenu containing only leaf actions (DSH's context-menu Menu supports one
  submenu level; a child action that itself has children is unreachable):
  - one "启用数据漫游：<methodName>" row per not-yet-enabled method that runs POST
    enable; enabled methods are marked "✓ 已启用：<methodName>" and do not offer a
    second enable action. With no methods, show a disabled explanatory row plus a
    focusable "how to add" guidance row.
  - "立即同步数据" (only when the session has at least one binding): POST sync; show
      success/failure feedback.
    - "关闭会话漫游" (only when bound): open a modal asking "是否删除所有漫游数据？"
      with 是/否/取消. 是 -> POST disable `{ deleteData: true }`, 否 -> `{ deleteData:
      false }`, 取消 -> no call. Modal is global via `shell.overlay` and must be
      accessible (role dialog, focus trap, Escape cancels, focus restore).
- Register `shell.overlay` global UI for the disable confirmation and operation
  feedback/progress. No DOM outside React, no document.body appends, no imports of
  Harness client packages or primitives.
- Settings page (same component both surfaces):
  - load `/state` and per-method `/methods/:id/sessions`;
  - add OneDrive method: name, directory via `ctx.uiWorkspace.pickDirectory()`,
    intervalSeconds input/select validated 10..3600, POST; update interval/name via
    PATCH; remove via DELETE (show METHOD_IN_USE error);
  - list remote sessions grouped by workspace with title, session id, source device,
    machine paths, local-exists marker, and a Load button;
  - Load: POST `/load`; handle `needs-workspace-choice` with a chooser of candidates;
    handle `needs-workspace-path` by calling `ctx.uiWorkspace.pickDirectory()` and
    retrying with `{ target: { path } }`; cancel leaves state unchanged. On loaded /
    already-local call the section's `close()` prop and
    `ctx.uiWorkspace.openSession(sessionId)`. Show errors (`PATH_IN_USE`, etc.) and
    loading states. Loading does not auto-enable roaming; UI should say so.
  - use theme tokens (`--dsw-alias-*`), host-like rows/cards/dialogs, accessible labels,
    focus/escape handling, no JSX (React.createElement). Avoid layout shift and
    horizontal overflow at narrow widths.
- Copy is localized in zh/en; visible strings go through the dictionary. Client's
  Chinese labels: "会话漫游", "启用数据漫游", "立即同步数据", "关闭会话漫游",
  "是否删除所有漫游数据？", "是", "否", "取消", "加载", "添加漫游方式".

## Verification expected from workers

- W1: `node --test test/core test/sync` with SM3 vectors, CSV quoting/2-column
  invariant, metadata validation, state atomicity/corruption, sync copy/skip/conflict
  cases, temp cleanup, attachment merge/pull preservation.
- W2: `node --test test/import` covering raw+zstd v4 log parsing, unsupported versions,
  open turns, seeded cut, title suffix/truncation, duplicate-title detection,
  workspace rules, plan/import with fake ctx + real temp dirs where possible.
- W3: static syntax and a minimal loader/factory smoke test; no browser automation
  available. Report any UI behavior that needs live verification.
