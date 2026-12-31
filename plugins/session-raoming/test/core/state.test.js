import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RoamingError } from '../../host/core/errors.js';
import { sm3Hex } from '../../host/core/sm3.js';
import { localStateDir, localStatePath } from '../../host/core/env.js';
import { pathExists } from '../../host/core/files.js';
import {
  emptyState,
  parseLocalState,
  readLocalState,
  serializeLocalState,
  writeLocalState,
} from '../../host/core/state.js';

const ENABLED_AT = '2026-01-01T00:00:00.000Z';

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-roaming-state-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

function makeBinding(overrides = {}) {
  return {
    workspaceId: 'workspace-1',
    workspaceName: 'dsh',
    workspaceDirName: sm3Hex('dsh'),
    isDefaultWorkspace: false,
    enabledAt: ENABLED_AT,
    ...overrides,
  };
}

function makeState() {
  return {
    version: 1,
    bindings: {
      'method-1': {
        'session-a': makeBinding(),
        'session-b': {
          ...makeBinding(),
          workspaceId: 'workspace-2',
          workspaceName: 'default-workspace',
          workspaceDirName: 'dsh-default-workspace',
          isDefaultWorkspace: true,
          lastSyncAt: '2026-01-02T00:00:00.000Z',
          lastStatus: 'ok',
          lastMessage: 'synced',
          baseline: {
            files: {
              'session.jsonl': {
                source: { size: 10, mtimeMs: 1000 },
                target: { size: 10, mtimeMs: 2000 },
              },
            },
          },
        },
      },
      'method-2': {
        'session-a': makeBinding({ workspaceId: 'workspace-3' }),
      },
    },
  };
}

function stateWith(mutator) {
  const state = makeState();
  mutator(state);
  return state;
}

function isInvalidState(error) {
  return error instanceof RoamingError && error.code === 'LOCAL_STATE_INVALID';
}

function expectInvalid(fn, label) {
  assert.throws(fn, isInvalidState, label);
}

test('emptyState returns a fresh version-1 state each time', () => {
  const first = emptyState();
  const second = emptyState();
  assert.deepEqual(first, { version: 1, bindings: {} });
  assert.notEqual(first, second);
  assert.notEqual(first.bindings, second.bindings);
  first.bindings['method-1'] = {};
  assert.deepEqual(second.bindings, {});
});

test('serializeLocalState uses 2-space JSON with a trailing newline', () => {
  const state = makeState();
  const text = serializeLocalState(state);
  assert.equal(text, `${JSON.stringify(state, null, 2)}\n`);
  assert.ok(text.endsWith('\n'));
  assert.ok(text.includes('\n  "version": 1'));
  assert.deepEqual(parseLocalState(text), state);
});

test('parseLocalState validates a full state and preserves unknown fields', () => {
  const state = makeState();
  state.extraTopLevel = { kept: true };
  state.bindings['method-1']['session-a'].extraBinding = 'kept';
  const parsed = parseLocalState(JSON.stringify(state));
  assert.deepEqual(parsed, state);
  assert.equal(parsed.extraTopLevel.kept, true);
  assert.equal(parsed.bindings['method-1']['session-a'].extraBinding, 'kept');
});

test('parseLocalState accepts optional fields and a null baseline', () => {
  const state = stateWith((value) => {
    const binding = value.bindings['method-1']['session-a'];
    delete binding.lastSyncAt;
    delete binding.lastStatus;
    delete binding.lastMessage;
    delete binding.baseline;
    binding.baseline = null;
    binding.lastStatus = 'conflict';
    binding.lastMessage = '';
  });
  assert.deepEqual(parseLocalState(JSON.stringify(state)), state);

  const onlyRequired = stateWith((value) => {
    value.bindings = { 'method-1': { 'session-a': makeBinding() } };
  });
  assert.deepEqual(parseLocalState(JSON.stringify(onlyRequired)), onlyRequired);
});

test('parseLocalState rejects malformed text and non-object top-level values', () => {
  for (const text of ['', '{', 'null', '[]', '"text"', '42', 'true']) {
    assert.throws(() => parseLocalState(text), isInvalidState, text);
  }
  expectInvalid(() => parseLocalState(undefined), 'undefined');
  expectInvalid(() => parseLocalState(42), 'number');
});

test('parseLocalState rejects unsupported versions and malformed structure', () => {
  const cases = [
    stateWith((state) => {
      state.version = 2;
    }),
    stateWith((state) => {
      state.version = '1';
    }),
    stateWith((state) => {
      delete state.version;
    }),
    stateWith((state) => {
      state.bindings = [];
    }),
    stateWith((state) => {
      state.bindings = null;
    }),
    stateWith((state) => {
      delete state.bindings;
    }),
    stateWith((state) => {
      state.bindings['method-1'] = [];
    }),
    stateWith((state) => {
      state.bindings['method-1'] = null;
    }),
    stateWith((state) => {
      state.bindings['method-1']['session-a'] = 'nope';
    }),
    stateWith((state) => {
      state.bindings['method-1']['../escape'] = makeBinding();
    }),
    stateWith((state) => {
      state.bindings['method-1'][''] = makeBinding();
    }),
    stateWith((state) => {
      state.bindings[''] = { 'session-a': makeBinding() };
    }),
  ];
  for (const state of cases) {
    expectInvalid(() => parseLocalState(JSON.stringify(state)), JSON.stringify(state));
  }
});

test('parseLocalState validates every binding field and workspace consistency', () => {
  const mutateBinding = (mutator) =>
    stateWith((state) => {
      mutator(state.bindings['method-1']['session-a']);
    });
  const cases = [
    mutateBinding((binding) => delete binding.workspaceId),
    mutateBinding((binding) => {
      binding.workspaceId = '';
    }),
    mutateBinding((binding) => {
      binding.workspaceId = 5;
    }),
    mutateBinding((binding) => delete binding.workspaceName),
    mutateBinding((binding) => {
      binding.workspaceName = '';
    }),
    mutateBinding((binding) => {
      binding.workspaceName = 5;
    }),
    mutateBinding((binding) => delete binding.isDefaultWorkspace),
    mutateBinding((binding) => {
      binding.isDefaultWorkspace = 'false';
    }),
    mutateBinding((binding) => delete binding.workspaceDirName),
    mutateBinding((binding) => {
      binding.workspaceDirName = 'not-a-dir';
    }),
    mutateBinding((binding) => {
      binding.workspaceDirName = sm3Hex('other');
    }),
    mutateBinding((binding) => {
      binding.workspaceDirName = 'dsh-default-workspace';
    }),
    mutateBinding((binding) => {
      binding.isDefaultWorkspace = true;
    }),
    mutateBinding((binding) => {
      binding.workspaceName = 'dsh-default-workspace';
      binding.workspaceDirName = sm3Hex('dsh-default-workspace');
    }),
    mutateBinding((binding) => delete binding.enabledAt),
    mutateBinding((binding) => {
      binding.enabledAt = 'not-a-date';
    }),
    mutateBinding((binding) => {
      binding.enabledAt = 5;
    }),
    mutateBinding((binding) => {
      binding.lastSyncAt = 'not-a-date';
    }),
    mutateBinding((binding) => {
      binding.lastSyncAt = 5;
    }),
    mutateBinding((binding) => {
      binding.lastStatus = 'weird';
    }),
    mutateBinding((binding) => {
      binding.lastStatus = 5;
    }),
    mutateBinding((binding) => {
      binding.lastMessage = 5;
    }),
    mutateBinding((binding) => {
      binding.baseline = [];
    }),
    mutateBinding((binding) => {
      binding.baseline = 'nope';
    }),
    mutateBinding((binding) => {
      binding.baseline = 5;
    }),
  ];
  for (const state of cases) {
    expectInvalid(() => parseLocalState(JSON.stringify(state)), JSON.stringify(state));
  }
});

test('readLocalState returns emptyState for a missing file and reads valid state', async (t) => {
  const home = await makeTempDir(t);
  assert.deepEqual(await readLocalState(home), emptyState());

  const state = makeState();
  const stateFile = localStatePath(home);
  await fs.mkdir(localStateDir(home), { recursive: true });
  await fs.writeFile(stateFile, serializeLocalState(state), 'utf8');
  assert.deepEqual(await readLocalState(home), state);

  // A BOM is tolerated.
  await fs.writeFile(stateFile, `\uFEFF${serializeLocalState(state)}`, 'utf8');
  assert.deepEqual(await readLocalState(home), state);
});

test('readLocalState throws LOCAL_STATE_INVALID for corrupt state', async (t) => {
  const home = await makeTempDir(t);
  const stateFile = localStatePath(home);
  await fs.mkdir(localStateDir(home), { recursive: true });
  await fs.writeFile(stateFile, '{not json', 'utf8');
  await assert.rejects(
    readLocalState(home),
    (error) => error instanceof RoamingError && error.code === 'LOCAL_STATE_INVALID',
  );
  await fs.writeFile(stateFile, JSON.stringify({ version: 1, bindings: { m: { 'bad/id': makeBinding() } } }), 'utf8');
  await assert.rejects(
    readLocalState(home),
    (error) => error instanceof RoamingError && error.code === 'LOCAL_STATE_INVALID',
  );
});

test('writeLocalState writes atomically and readLocalState reads it back', async (t) => {
  const home = await makeTempDir(t);
  const state = makeState();
  await writeLocalState(home, state);
  const stateFile = localStatePath(home);
  assert.deepEqual(await readLocalState(home), state);
  assert.equal(await fs.readFile(stateFile, 'utf8'), serializeLocalState(state));
  assert.deepEqual(await fs.readdir(localStateDir(home)), ['state.json']);

  const updated = stateWith((value) => {
    value.bindings['method-1']['session-a'].lastStatus = 'error';
    value.bindings['method-1']['session-a'].lastMessage = 'failed';
  });
  await writeLocalState(home, updated);
  assert.deepEqual(await readLocalState(home), updated);
  assert.deepEqual(await fs.readdir(localStateDir(home)), ['state.json']);
});

test('writeLocalState validates before writing', async (t) => {
  const home = await makeTempDir(t);
  const invalid = stateWith((value) => {
    value.version = 2;
  });
  await assert.rejects(
    writeLocalState(home, invalid),
    (error) => error instanceof RoamingError && error.code === 'LOCAL_STATE_INVALID',
  );
  assert.equal(await pathExists(localStatePath(home)), false);
  assert.equal(await pathExists(localStateDir(home)), false);

  const invalidBinding = stateWith((value) => {
    value.bindings['method-1']['session-a'].workspaceDirName = sm3Hex('other');
  });
  await assert.rejects(
    writeLocalState(home, invalidBinding),
    (error) => error instanceof RoamingError && error.code === 'LOCAL_STATE_INVALID',
  );
  assert.equal(await pathExists(localStatePath(home)), false);
});
