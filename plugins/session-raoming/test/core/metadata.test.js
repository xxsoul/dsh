import test from 'node:test';
import assert from 'node:assert/strict';
import { RoamingError } from '../../host/core/errors.js';
import { sm3Hex } from '../../host/core/sm3.js';
import {
  METADATA_KIND,
  METADATA_SCHEMA_VERSION,
  createSessionMetadata,
  parseSessionMetadata,
  serializeSessionMetadata,
  updateSessionMetadata,
} from '../../host/core/metadata.js';

const ENABLED_AT = '2026-01-01T00:00:00.000Z';
const NOW = '2026-01-02T03:04:05.000Z';

function makeMeta(overrides = {}) {
  return createSessionMetadata({
    sessionId: 'session-abc',
    workspaceName: 'dsh',
    isDefaultWorkspace: false,
    sourceDevice: 'DESKTOP-ABC',
    title: 'My session',
    enabledAt: ENABLED_AT,
    now: NOW,
    ...overrides,
  });
}

function isInvalidMetadata(error) {
  return error instanceof RoamingError && error.code === 'REMOTE_METADATA_INVALID';
}

function expectInvalidMetadata(fn) {
  assert.throws(fn, isInvalidMetadata);
}

test('metadata constants are stable', () => {
  assert.equal(METADATA_KIND, 'dsh-session-roaming');
  assert.equal(METADATA_SCHEMA_VERSION, 1);
});

test('createSessionMetadata creates the schema-version-1 shape', () => {
  const meta = makeMeta();
  assert.deepEqual(meta, {
    schemaVersion: 1,
    kind: 'dsh-session-roaming',
    sessionId: 'session-abc',
    workspace: {
      name: 'dsh',
      isDefault: false,
      dirName: sm3Hex('dsh'),
    },
    sourceDevice: 'DESKTOP-ABC',
    title: 'My session',
    enabledAt: ENABLED_AT,
    updatedAt: NOW,
  });
  assert.equal(Object.keys(meta.workspace).length, 3);
});

test('createSessionMetadata handles the default workspace, derived dir and defaults', () => {
  const defaultMeta = createSessionMetadata({
    sessionId: 'session-default',
    workspaceName: 'default-workspace',
    isDefaultWorkspace: true,
    sourceDevice: 'DESKTOP-XYZ',
    now: NOW,
  });
  assert.equal(defaultMeta.workspace.dirName, 'dsh-default-workspace');
  assert.equal(defaultMeta.title, '');
  assert.equal(defaultMeta.enabledAt, NOW);
  assert.equal(defaultMeta.updatedAt, NOW);

  const explicit = createSessionMetadata({
    sessionId: 'session-explicit',
    workspaceName: 'dsh',
    isDefaultWorkspace: false,
    workspaceDirName: sm3Hex('dsh'),
    sourceDevice: 'DESKTOP-XYZ',
    title: 'x',
    enabledAt: ENABLED_AT,
    now: new Date(NOW),
  });
  assert.equal(explicit.workspace.dirName, sm3Hex('dsh'));
  assert.equal(explicit.updatedAt, NOW);
});

test('createSessionMetadata rejects invalid input with REMOTE_METADATA_INVALID', () => {
  const bad = [
    { sessionId: '../escape' },
    { sessionId: '' },
    { sessionId: undefined },
    { workspaceName: '' },
    { workspaceName: 'dsh-default-workspace' },
    { workspaceName: 'DSH-DEFAULT-WORKSPACE' },
    { isDefaultWorkspace: 'false' },
    { sourceDevice: '' },
    { sourceDevice: '   ' },
    { sourceDevice: undefined },
    { title: null },
    { now: 'not-a-date' },
    { enabledAt: 'not-a-date' },
    { workspaceName: 'dsh', workspaceDirName: '0'.repeat(64) },
    { workspaceName: 'default-workspace', isDefaultWorkspace: true, workspaceDirName: sm3Hex('default-workspace') },
    { workspaceName: 'dsh', isDefaultWorkspace: true, workspaceDirName: sm3Hex('dsh') },
  ];
  for (const overrides of bad) {
    expectInvalidMetadata(() => makeMeta(overrides));
  }
});

test('serializeSessionMetadata emits 2-space JSON with a trailing newline', () => {
  const meta = makeMeta();
  const text = serializeSessionMetadata(meta);
  assert.equal(text, `${JSON.stringify(meta, null, 2)}\n`);
  assert.ok(text.endsWith('\n'));
  assert.ok(text.includes('\n  "schemaVersion": 1'));
  assert.ok(text.includes('\n  "kind": "dsh-session-roaming"'));
  assert.equal(serializeSessionMetadata(parseSessionMetadata(text)), text);
});

test('parseSessionMetadata round-trips normal and default-workspace metadata', () => {
  const meta = makeMeta();
  assert.deepEqual(parseSessionMetadata(serializeSessionMetadata(meta)), meta);

  const defaultMeta = createSessionMetadata({
    sessionId: 'session-default',
    workspaceName: 'default-workspace',
    isDefaultWorkspace: true,
    sourceDevice: 'DESKTOP-XYZ',
    title: '',
    enabledAt: ENABLED_AT,
    now: NOW,
  });
  assert.deepEqual(parseSessionMetadata(serializeSessionMetadata(defaultMeta)), defaultMeta);
});

test('parseSessionMetadata accepts BOM, Uint8Array and missing sourceDevice/title', () => {
  const meta = makeMeta();
  const text = serializeSessionMetadata(meta);
  assert.deepEqual(parseSessionMetadata(`\uFEFF${text}`), meta);
  assert.deepEqual(parseSessionMetadata(new TextEncoder().encode(text)), meta);
  assert.deepEqual(parseSessionMetadata(Buffer.from(text, 'utf8')), meta);

  const raw = { ...meta };
  delete raw.sourceDevice;
  delete raw.title;
  delete raw.enabledAt;
  delete raw.updatedAt;
  const parsed = parseSessionMetadata(JSON.stringify(raw));
  assert.equal(parsed.sourceDevice, '');
  assert.equal(parsed.title, '');
  assert.equal(Object.hasOwn(parsed, 'enabledAt'), false);
  assert.equal(Object.hasOwn(parsed, 'updatedAt'), false);
  assert.deepEqual(parsed.workspace, meta.workspace);

  // An explicitly empty sourceDevice is accepted as well and is the value the
  // load flow can replace with the CSV machine / 未知设备.
  assert.equal(parseSessionMetadata(JSON.stringify({ ...meta, sourceDevice: '' })).sourceDevice, '');
});

test('parseSessionMetadata drops unknown extra fields and normalizes output', () => {
  const meta = makeMeta();
  const raw = {
    ...meta,
    extra: 'ignored',
    workspace: { ...meta.workspace, extra: 'ignored' },
  };
  const parsed = parseSessionMetadata(JSON.stringify(raw));
  assert.deepEqual(parsed, meta);
  assert.equal(Object.hasOwn(parsed, 'extra'), false);
  assert.deepEqual(Object.keys(parsed.workspace).sort(), ['dirName', 'isDefault', 'name']);
});

test('parseSessionMetadata rejects malformed JSON and structural mismatches', () => {
  for (const text of ['', '{', 'null', '[]', '"text"', '42']) {
    assert.throws(() => parseSessionMetadata(text), isInvalidMetadata, text);
  }
  expectInvalidMetadata(() => parseSessionMetadata(undefined));
  expectInvalidMetadata(() => parseSessionMetadata(42));
});

test('parseSessionMetadata validates marker, version, id and workspace consistency', () => {
  const meta = makeMeta();
  const hash = sm3Hex('dsh');
  const rawCases = [
    { ...meta, kind: 'something-else' },
    { ...meta, kind: undefined },
    { ...meta, schemaVersion: 2 },
    { ...meta, schemaVersion: '1' },
    { ...meta, sessionId: '../escape' },
    { ...meta, sessionId: undefined },
    { ...meta, workspace: undefined },
    { ...meta, workspace: null },
    { ...meta, workspace: [] },
    { ...meta, workspace: { name: '', isDefault: false, dirName: hash } },
    { ...meta, workspace: { name: 'dsh', isDefault: 'no', dirName: hash } },
    { ...meta, workspace: { name: 'dsh', isDefault: false, dirName: 'not-a-dir' } },
    { ...meta, workspace: { name: 'dsh', isDefault: false, dirName: sm3Hex('other') } },
    { ...meta, workspace: { name: 'dsh', isDefault: false, dirName: 'dsh-default-workspace' } },
    {
      ...meta,
      workspace: { name: 'default-workspace', isDefault: true, dirName: sm3Hex('default-workspace') },
    },
    {
      ...meta,
      workspace: {
        name: 'dsh-default-workspace',
        isDefault: false,
        dirName: sm3Hex('dsh-default-workspace'),
      },
    },
    { ...meta, sourceDevice: 5 },
    { ...meta, sourceDevice: null },
    { ...meta, title: 5 },
    { ...meta, title: null },
    { ...meta, enabledAt: 'not-a-date' },
    { ...meta, enabledAt: 5 },
    { ...meta, updatedAt: 'not-a-date' },
    { ...meta, updatedAt: 5 },
  ];
  for (const raw of rawCases) {
    assert.throws(() => parseSessionMetadata(JSON.stringify(raw)), isInvalidMetadata, JSON.stringify(raw));
  }
});

test('updateSessionMetadata updates title/sourceDevice, stamps updatedAt and preserves enabledAt', () => {
  const meta = makeMeta();
  const snapshot = structuredClone(meta);
  const nextNow = '2026-02-03T04:05:06.000Z';
  const updated = updateSessionMetadata(meta, { title: 'New title' }, nextNow);
  assert.deepEqual(updated, {
    ...meta,
    title: 'New title',
    updatedAt: nextNow,
  });
  assert.equal(updated.enabledAt, ENABLED_AT);
  assert.deepEqual(meta, snapshot, 'the input metadata must not be mutated');

  const deviceUpdated = updateSessionMetadata(meta, { sourceDevice: 'OTHER-DEVICE' }, nextNow);
  assert.equal(deviceUpdated.sourceDevice, 'OTHER-DEVICE');
  assert.equal(deviceUpdated.title, meta.title);
  assert.equal(deviceUpdated.enabledAt, ENABLED_AT);
  assert.equal(deviceUpdated.updatedAt, nextNow);
});

test('updateSessionMetadata ignores attempts to change protected fields', () => {
  const meta = makeMeta();
  const nextNow = '2026-02-03T04:05:06.000Z';
  const updated = updateSessionMetadata(
    meta,
    {
      enabledAt: '1999-01-01T00:00:00.000Z',
      sessionId: 'session-other',
      updatedAt: '1999-01-01T00:00:00.000Z',
      kind: 'other',
      schemaVersion: 9,
      unknownField: true,
    },
    nextNow,
  );
  assert.equal(updated.enabledAt, ENABLED_AT);
  assert.equal(updated.sessionId, meta.sessionId);
  assert.equal(updated.kind, meta.kind);
  assert.equal(updated.schemaVersion, 1);
  assert.equal(updated.updatedAt, nextNow);
  assert.equal(Object.hasOwn(updated, 'unknownField'), false);
});

test('updateSessionMetadata supports workspace patches and re-derives dirName', () => {
  const meta = makeMeta();
  const nextNow = '2026-02-03T04:05:06.000Z';

  const topLevelRename = updateSessionMetadata(meta, { workspaceName: 'renamed' }, nextNow);
  assert.deepEqual(topLevelRename.workspace, {
    name: 'renamed',
    isDefault: false,
    dirName: sm3Hex('renamed'),
  });
  assert.equal(topLevelRename.enabledAt, ENABLED_AT);

  const nestedRename = updateSessionMetadata(meta, { workspace: { name: 'renamed' } }, nextNow);
  assert.deepEqual(nestedRename.workspace, topLevelRename.workspace);

  const becomeDefault = updateSessionMetadata(meta, { isDefaultWorkspace: true }, nextNow);
  assert.deepEqual(becomeDefault.workspace, {
    name: 'dsh',
    isDefault: true,
    dirName: 'dsh-default-workspace',
  });

  const explicit = updateSessionMetadata(
    meta,
    { workspace: { name: 'renamed', isDefault: false, dirName: sm3Hex('renamed') } },
    nextNow,
  );
  assert.deepEqual(explicit.workspace, topLevelRename.workspace);
});

test('updateSessionMetadata rejects inconsistent workspace patches and invalid input', () => {
  const meta = makeMeta();
  const nextNow = '2026-02-03T04:05:06.000Z';
  expectInvalidMetadata(() =>
    updateSessionMetadata(meta, { workspaceName: 'renamed', workspaceDirName: '0'.repeat(64) }, nextNow),
  );
  expectInvalidMetadata(() =>
    updateSessionMetadata(meta, { workspaceName: 'dsh-default-workspace' }, nextNow),
  );
  expectInvalidMetadata(() =>
    updateSessionMetadata(meta, { workspace: { isDefault: false, name: 'dsh-default-workspace' } }, nextNow),
  );
  expectInvalidMetadata(() => updateSessionMetadata(meta, 'not-an-object', nextNow));
  expectInvalidMetadata(() => updateSessionMetadata(meta, [], nextNow));
  expectInvalidMetadata(() => updateSessionMetadata(meta, { title: 5 }, nextNow));
  expectInvalidMetadata(() => updateSessionMetadata(meta, { sourceDevice: 5 }, nextNow));
  expectInvalidMetadata(() => updateSessionMetadata(meta, { workspace: 'not-an-object' }, nextNow));
  expectInvalidMetadata(() => updateSessionMetadata(meta, { workspace: { name: '' } }, nextNow));
  expectInvalidMetadata(() => updateSessionMetadata(meta, { workspace: { isDefault: 'yes' } }, nextNow));
  expectInvalidMetadata(() => updateSessionMetadata({}, { title: 'x' }, nextNow));
  expectInvalidMetadata(() => updateSessionMetadata(meta, { title: 'x' }, 'not-a-date'));
});

test('updateSessionMetadata accepts Date/number timestamps and preserves absent enabledAt', () => {
  const meta = makeMeta();
  const date = new Date('2026-03-04T05:06:07.000Z');
  assert.equal(updateSessionMetadata(meta, {}, date).updatedAt, date.toISOString());
  assert.equal(updateSessionMetadata(meta, {}, date.getTime()).updatedAt, date.toISOString());
  assert.equal(updateSessionMetadata(meta, {}, date.toISOString()).updatedAt, date.toISOString());

  const raw = { ...meta };
  delete raw.enabledAt;
  const parsed = parseSessionMetadata(JSON.stringify(raw));
  const updated = updateSessionMetadata(parsed, { title: 'still no enabledAt' }, '2026-04-05T06:07:08.000Z');
  assert.equal(Object.hasOwn(updated, 'enabledAt'), false);
  assert.equal(updated.updatedAt, '2026-04-05T06:07:08.000Z');
});

test('serializeSessionMetadata validates metadata', () => {
  expectInvalidMetadata(() => serializeSessionMetadata({ ...makeMeta(), kind: 'bad' }));
  expectInvalidMetadata(() => serializeSessionMetadata(undefined));
});
