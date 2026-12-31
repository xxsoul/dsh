import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKSPACE_PATHS_HEADER,
  formatWorkspacePathsCsv,
  parseWorkspacePathsCsv,
  upsertWorkspacePathCsv,
} from '../../host/core/csv.js';

test('WORKSPACE_PATHS_HEADER is exactly two columns', () => {
  assert.deepEqual([...WORKSPACE_PATHS_HEADER], ['machine', 'workspacePath']);
  assert.equal(Object.isFrozen(WORKSPACE_PATHS_HEADER), true);
});

test('parseWorkspacePathsCsv parses a header, BOM and CRLF', () => {
  const text = '\uFEFFmachine,workspacePath\r\nDESKTOP-A,C:\\Users\\a\\one\r\nDESKTOP-B,C:\\Users\\b\\two\r\n';
  assert.deepEqual(parseWorkspacePathsCsv(text), [
    { machine: 'DESKTOP-A', workspacePath: 'C:\\Users\\a\\one' },
    { machine: 'DESKTOP-B', workspacePath: 'C:\\Users\\b\\two' },
  ]);
});

test('parseWorkspacePathsCsv tolerates a missing header and blank lines', () => {
  const text = '\nDESKTOP-A,C:\\one\n\nDESKTOP-A,C:\\two\n';
  assert.deepEqual(parseWorkspacePathsCsv(text), [
    { machine: 'DESKTOP-A', workspacePath: 'C:\\one' },
    { machine: 'DESKTOP-A', workspacePath: 'C:\\two' },
  ]);
  // A header is also accepted when it is not the first physical line.
  assert.deepEqual(parseWorkspacePathsCsv('\n\nMachine,WorkspacePath\nA,C:\\x\n'), [
    { machine: 'A', workspacePath: 'C:\\x' },
  ]);
});

test('parseWorkspacePathsCsv handles quoted commas, quotes and line breaks', () => {
  const text =
    'machine,workspacePath\r\n' +
    '"DESKTOP-A","C:\\Users\\A, B"\r\n' +
    '"DESKTOP ""Q""","line1\nline2"\r\n' +
    '"  spaced  ","C:\\trailing "\r\n';
  assert.deepEqual(parseWorkspacePathsCsv(text), [
    { machine: 'DESKTOP-A', workspacePath: 'C:\\Users\\A, B' },
    { machine: 'DESKTOP "Q"', workspacePath: 'line1\nline2' },
    { machine: '  spaced  ', workspacePath: 'C:\\trailing ' },
  ]);
});

test('parseWorkspacePathsCsv ignores non-two-column and empty rows', () => {
  const text = [
    'machine,workspacePath,extra',
    'DESKTOP-A,C:\\x',
    'only-one-column',
    ',C:\\no-machine',
    'DESKTOP-B,',
    'DESKTOP-C,C:\\ok',
    '',
  ].join('\n');
  assert.deepEqual(parseWorkspacePathsCsv(text), [
    { machine: 'DESKTOP-A', workspacePath: 'C:\\x' },
    { machine: 'DESKTOP-C', workspacePath: 'C:\\ok' },
  ]);
  assert.deepEqual(parseWorkspacePathsCsv(''), []);
  assert.deepEqual(parseWorkspacePathsCsv(undefined), []);
});

test('formatWorkspacePathsCsv writes a header, quotes fields and uses \\n', () => {
  assert.equal(formatWorkspacePathsCsv([]), 'machine,workspacePath\n');
  assert.equal(
    formatWorkspacePathsCsv([{ machine: 'DESKTOP-A', workspacePath: 'C:\\Users\\A' }]),
    'machine,workspacePath\nDESKTOP-A,C:\\Users\\A\n',
  );
  assert.equal(
    formatWorkspacePathsCsv([
      { machine: 'A,B', workspacePath: 'C:\\a,"b"' },
      { machine: 'line\nbreak', workspacePath: 'C:\\x' },
      { machine: ' spaced ', workspacePath: 'C:\\y' },
    ]),
    'machine,workspacePath\n' +
      '"A,B","C:\\a,""b"""\n' +
      '"line\nbreak",C:\\x\n' +
      '" spaced ",C:\\y\n',
  );
});

test('formatWorkspacePathsCsv round-trips unicode, commas, quotes and newlines', () => {
  const rows = [
    { machine: 'DESKTOP-A', workspacePath: 'C:\\Users\\A\\one' },
    { machine: 'A,B', workspacePath: 'C:\\path with space, comma' },
    { machine: 'Q"U', workspacePath: 'line1\nline2' },
    { machine: '会话设备', workspacePath: 'C:\\用户\\会话' },
    { machine: 'DESKTOP-A', workspacePath: 'C:\\Users\\A\\one' },
  ];
  const text = formatWorkspacePathsCsv(rows);
  assert.ok(text.startsWith('machine,workspacePath\n'));
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(parseWorkspacePathsCsv(text), rows);
});

test('upsertWorkspacePathCsv appends and preserves existing rows', () => {
  const first = upsertWorkspacePathCsv('', { machine: 'DESKTOP-A', workspacePath: 'C:\\one' });
  assert.equal(first.changed, true);
  assert.deepEqual(first.rows, [{ machine: 'DESKTOP-A', workspacePath: 'C:\\one' }]);
  assert.equal(first.text, 'machine,workspacePath\nDESKTOP-A,C:\\one\n');

  const second = upsertWorkspacePathCsv(first.text, { machine: 'DESKTOP-A', workspacePath: 'C:\\two' });
  assert.equal(second.changed, true);
  assert.deepEqual(second.rows, [
    { machine: 'DESKTOP-A', workspacePath: 'C:\\one' },
    { machine: 'DESKTOP-A', workspacePath: 'C:\\two' },
  ]);
  assert.equal(
    second.text,
    'machine,workspacePath\nDESKTOP-A,C:\\one\nDESKTOP-A,C:\\two\n',
  );
});

test('upsertWorkspacePathCsv treats an exact duplicate pair as a no-op', () => {
  const original = '\uFEFFmachine,workspacePath\r\nDESKTOP-A,C:\\one\r\nDESKTOP-A,C:\\two\r\n';
  const result = upsertWorkspacePathCsv(original, {
    machine: 'DESKTOP-A',
    workspacePath: 'C:\\one',
  });
  assert.equal(result.changed, false);
  assert.equal(result.text, original);
  assert.deepEqual(result.rows, [
    { machine: 'DESKTOP-A', workspacePath: 'C:\\one' },
    { machine: 'DESKTOP-A', workspacePath: 'C:\\two' },
  ]);
});

test('upsertWorkspacePathCsv adds the header to headerless input and rejects empty rows', () => {
  const result = upsertWorkspacePathCsv('DESKTOP-A,C:\\one\n', {
    machine: 'DESKTOP-B',
    workspacePath: 'C:\\two',
  });
  assert.equal(result.changed, true);
  assert.equal(result.text, 'machine,workspacePath\nDESKTOP-A,C:\\one\nDESKTOP-B,C:\\two\n');
  assert.deepEqual(parseWorkspacePathsCsv(result.text), result.rows);

  for (const row of [
    { machine: '', workspacePath: 'C:\\x' },
    { machine: 'DESKTOP-A', workspacePath: '' },
    { machine: 'DESKTOP-A' },
    null,
  ]) {
    assert.throws(
      () => upsertWorkspacePathCsv('', row),
      (error) => error.name === 'RoamingError' && error.code === 'WORKSPACE_PATH_INVALID',
    );
  }
});

test('every formatted row exposes exactly machine and workspacePath', () => {
  const rows = [{ machine: 'A,B', workspacePath: 'C:\\x,y' }];
  const parsed = parseWorkspacePathsCsv(formatWorkspacePathsCsv(rows));
  assert.equal(parsed.length, 1);
  assert.deepEqual(Object.keys(parsed[0]), ['machine', 'workspacePath']);
  assert.equal(parsed[0].machine, 'A,B');
  assert.equal(parsed[0].workspacePath, 'C:\\x,y');
});
