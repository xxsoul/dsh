import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_TITLE_MAX_BYTES,
  UNKNOWN_DEVICE_NAME,
  buildSuffixedTitle,
  findLocalTitleCollision,
  resolveSourceDevice,
} from '../../host/import/titles.js'
import { createFakeHost } from './helpers.js'

test('buildSuffixedTitle appends the roaming suffix with the device truncated to 8 code points', () => {
  assert.equal(buildSuffixedTitle('My title', 'MyDevice'), 'My title（从MyDevice漫游）')
  assert.equal(DEFAULT_TITLE_MAX_BYTES, 80)

  // 8 Unicode code points, including an emoji, are kept whole.
  assert.equal(buildSuffixedTitle('t', '机😀器ABCDEFGH'), 't（从机😀器ABCDE漫游）')

  // ASCII device names longer than 8 characters are truncated.
  assert.equal(buildSuffixedTitle('t', 'LongDeviceName123'), 't（从LongDevi漫游）')
})

test('buildSuffixedTitle trims the original title by code points and keeps the full suffix within 80 bytes', () => {
  const suffix = '（从MyDevice漫游）'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  assert.equal(suffixBytes, 23)

  const ascii = buildSuffixedTitle('a'.repeat(100), 'MyDevice')
  assert.equal(Buffer.byteLength(ascii, 'utf8'), 80)
  assert.equal(ascii, 'a'.repeat(57) + suffix)

  // Chinese title: 3-byte code points; 18 fit into the 57-byte prefix budget.
  const chineseTitle = '漫游测试'.repeat(20)
  const chinese = buildSuffixedTitle(chineseTitle, 'MyDevice')
  assert.ok(Buffer.byteLength(chinese, 'utf8') <= 80)
  assert.ok(chinese.endsWith(suffix))
  assert.equal(Buffer.byteLength(chinese, 'utf8'), 80)
  assert.equal(chinese, '漫游测试'.repeat(4) + '漫游测' + suffix)

  // 4-byte emoji are never split at the boundary.
  const emoji = buildSuffixedTitle('😀'.repeat(30), 'MyDevice')
  assert.ok(Buffer.byteLength(emoji, 'utf8') <= 80)
  assert.ok(emoji.endsWith(suffix))
  assert.equal(emoji.slice(0, -suffix.length), '😀'.repeat(14))
})

test('buildSuffixedTitle keeps short titles intact and uses 未知设备 for missing devices', () => {
  assert.equal(buildSuffixedTitle('短标题', 'device-1'), '短标题（从device-1漫游）')
  assert.equal(buildSuffixedTitle('短标题', ''), `短标题（从${UNKNOWN_DEVICE_NAME}漫游）`)
  assert.equal(buildSuffixedTitle('短标题', undefined), `短标题（从${UNKNOWN_DEVICE_NAME}漫游）`)
  assert.equal(buildSuffixedTitle('', 'dev'), '（从dev漫游）')
  assert.equal(resolveSourceDevice(''), UNKNOWN_DEVICE_NAME)
  assert.equal(resolveSourceDevice('abc'), 'abc')
})

test('buildSuffixedTitle never cuts the suffix when the budget cannot hold any prefix', () => {
  const suffix = '（从device-x漫游）'
  assert.equal(Buffer.byteLength(suffix, 'utf8'), 23)
  assert.equal(buildSuffixedTitle('abcdef', 'device-x', { maxBytes: 20 }), suffix)
  assert.equal(buildSuffixedTitle('abcdef', 'device-x', { maxBytes: 23 }), suffix)
  assert.equal(buildSuffixedTitle('abcdef', 'device-x', { maxBytes: 24 }), `a${suffix}`)
})

test('buildSuffixedTitle validates its arguments', () => {
  assert.throws(() => buildSuffixedTitle(42, 'dev'), TypeError)
  assert.throws(() => buildSuffixedTitle('t', 'dev', { maxBytes: 0 }), TypeError)
  assert.throws(() => buildSuffixedTitle('t', 'dev', { maxBytes: -5 }), TypeError)
  assert.throws(() => buildSuffixedTitle('t', 'dev', { maxBytes: 1.5 }), TypeError)
  assert.throws(() => buildSuffixedTitle('t', 'dev', { maxBytes: Number.NaN }), TypeError)
})

test('findLocalTitleCollision matches local ordinary sessions and ignores subagent/side origins', async () => {
  const calls = []
  const host = createFakeHost({
    localSessions: [
      { header: { id: 's1' } },
      { header: { id: 's2', origin: 'subagent' } },
      { header: { id: 's3', origin: 'side' } },
      { header: { id: 's4', origin: 'rewind' } },
      { header: { id: 's5' } },
    ],
    localTitles: {
      s1: 'alpha',
      s2: 'beta',
      s3: 'beta',
      s4: 'gamma',
      s5: '',
    },
    calls,
  })

  assert.equal(await findLocalTitleCollision(host.ctx, 'alpha'), true)
  assert.equal(await findLocalTitleCollision(host.ctx, 'gamma'), true)
  // Only subagent/side sessions carry 'beta': not a collision.
  assert.equal(await findLocalTitleCollision(host.ctx, 'beta'), false)
  assert.equal(await findLocalTitleCollision(host.ctx, 'missing'), false)
  // An empty or absent title never collides and performs no queries.
  const before = calls.length
  assert.equal(await findLocalTitleCollision(host.ctx, ''), false)
  assert.equal(await findLocalTitleCollision(host.ctx, undefined), false)
  assert.equal(calls.length, before)

  const titleQueries = calls.filter(call => call.type === 'readTitleSnapshots')
  for (const query of titleQueries) {
    assert.ok(!query.ids.includes('s2'), 'subagent session must not be title-queried')
    assert.ok(!query.ids.includes('s3'), 'side session must not be title-queried')
  }
  // Deduplicated ids in list order.
  assert.deepEqual(titleQueries[0].ids, ['s1', 's4', 's5'])
})

test('findLocalTitleCollision can reuse preloaded listSessions records', async () => {
  const calls = []
  const host = createFakeHost({
    localSessions: [{ header: { id: 's1' } }],
    localTitles: { s1: 'shared' },
    calls,
  })
  const records = await host.ctx.sessionQuery.listSessions()
  calls.length = 0
  assert.equal(await findLocalTitleCollision(host.ctx, 'shared', { records }), true)
  assert.equal(calls.filter(call => call.type === 'listSessions').length, 0)
  assert.equal(calls.filter(call => call.type === 'readTitleSnapshots').length, 1)
})

test('findLocalTitleCollision deduplicates repeated session ids and skips records without headers', async () => {
  const calls = []
  const host = createFakeHost({ calls })
  host.ctx.sessionQuery.listSessions = async () => [
    { header: { id: 'dup' } },
    { header: { id: 'dup' } },
    null,
    { header: {} },
  ]
  host.ctx.sessionQuery.readTitleSnapshots = async (ids) => {
    calls.push({ type: 'readTitleSnapshots', ids: [...ids] })
    return ids.map(sessionId => ({
      sessionId,
      status: 'fulfilled',
      value: { session: { id: sessionId }, title: { title: 't' } },
    }))
  }
  assert.equal(await findLocalTitleCollision(host.ctx, 't'), true)
  assert.deepEqual(calls.find(call => call.type === 'readTitleSnapshots').ids, ['dup'])
})

test('findLocalTitleCollision tolerates simplified title observations', async () => {
  const host = createFakeHost({ localSessions: [{ header: { id: 's1' } }] })
  host.ctx.sessionQuery.readTitleSnapshots = async ids => ids.map(sessionId => ({
    sessionId,
    title: 'plain-title',
  }))
  assert.equal(await findLocalTitleCollision(host.ctx, 'plain-title'), true)
  assert.equal(await findLocalTitleCollision(host.ctx, 'other'), false)
})

test('findLocalTitleCollision reports query failures instead of assuming no collision', async () => {
  const failingList = createFakeHost({ listSessionsError: new Error('boom') })
  await assert.rejects(
    () => findLocalTitleCollision(failingList.ctx, 't'),
    (error) => error.code === 'LOCAL_SESSION_QUERY_FAILED' && /boom/.test(error.message),
  )

  const failingTitles = createFakeHost({
    localSessions: [{ header: { id: 's1' } }],
    readTitlesError: new Error('titles boom'),
  })
  await assert.rejects(
    () => findLocalTitleCollision(failingTitles.ctx, 't'),
    (error) => error.code === 'LOCAL_SESSION_QUERY_FAILED' && /titles boom/.test(error.message),
  )

  const rejectedTitle = createFakeHost({
    localSessions: [{ header: { id: 's1' } }],
    titleFailures: ['s1'],
  })
  await assert.rejects(
    () => findLocalTitleCollision(rejectedTitle.ctx, 't'),
    (error) => error.code === 'LOCAL_SESSION_QUERY_FAILED'
      && error.details.sessionId === 's1'
      && /cannot read title/.test(error.details.reason),
  )

  await assert.rejects(
    () => findLocalTitleCollision({}, 't'),
    (error) => error.code === 'LOCAL_SESSION_QUERY_UNAVAILABLE',
  )
})

test('findLocalTitleCollision keeps cancellation errors intact', async () => {
  const controller = new AbortController()
  const abortError = new Error('aborted by caller')
  abortError.name = 'AbortError'
  const host = createFakeHost({ listSessionsError: abortError })
  controller.abort(abortError)
  await assert.rejects(
    () => findLocalTitleCollision(host.ctx, 't', { signal: controller.signal }),
    (error) => error === abortError,
  )
})
