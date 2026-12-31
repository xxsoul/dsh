import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hostDeviceName,
  roamingTitleSuffix,
  truncateDeviceName,
} from '../../host/core/device.js';

test('hostDeviceName is never empty', () => {
  const name = hostDeviceName();
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.equal(name, name.trim());
});

test('truncateDeviceName counts Unicode code points, not UTF-16 units', () => {
  assert.equal(truncateDeviceName('A😀B😀C', 4), 'A😀B😀');
  assert.equal(truncateDeviceName('A😀B😀C'), 'A😀B😀C');
  assert.equal(truncateDeviceName('😀'.repeat(9), 8), '😀'.repeat(8));
  assert.equal(truncateDeviceName('DESKTOP-1234567', 8), 'DESKTOP-');
  assert.equal(truncateDeviceName('设备名称一二三四五六七八', 8), '设备名称一二三四');
  assert.equal(truncateDeviceName('anything', 0), '');
  assert.equal(truncateDeviceName('', 8), '');
  assert.equal(truncateDeviceName(undefined, 8), '');
});

test('roamingTitleSuffix uses the first eight code points', () => {
  assert.equal(roamingTitleSuffix('DESKTOP-1234567'), '（从DESKTOP-漫游）');
  assert.equal(roamingTitleSuffix('ABCDEFGHIJ'), '（从ABCDEFGH漫游）');
  assert.equal(roamingTitleSuffix('😀😀😀😀😀😀😀😀😀'), '（从😀😀😀😀😀😀😀😀漫游）');
  assert.equal(roamingTitleSuffix(''), '（从漫游）');
});
