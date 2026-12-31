import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  findCurrentSessionLog,
  foldSessionTitle,
  readSessionLog,
} from '../../host/import/session-log.js'
import {
  endSeed,
  event,
  serializeLog,
  sessionHeader,
  tempDir,
  titleEvent,
  turnEnd,
  turnStart,
  writeSessionLog,
} from './helpers.js'

/** Run readSessionLog and return the RoamingError. */
async function readError(sessionDir, options) {
  try {
    await readSessionLog(sessionDir, options)
  } catch (error) {
    return error
  }
  assert.fail('expected readSessionLog to reject')
}

test('findCurrentSessionLog picks the numerically highest generation and prefers zstd on a tie', async (t) => {
  const dir = await tempDir(t)
  const sessionDir = join(dir, 'session-x')
  await mkdir(sessionDir, { recursive: true })

  assert.equal(findCurrentSessionLog(sessionDir), undefined)
  assert.equal(findCurrentSessionLog(join(dir, 'missing')), undefined)

  await writeFile(join(sessionDir, 'session.v3.jsonl'), '', 'utf8')
  assert.deepEqual(findCurrentSessionLog(sessionDir), {
    file: join(sessionDir, 'session.v3.jsonl'),
    version: 3,
    compressed: false,
  })

  // Non-canonical names never participate: v0 tag, leading zero, uppercase,
  // temp files, and directories.
  await writeFile(join(sessionDir, 'session.v0.jsonl'), '', 'utf8')
  await writeFile(join(sessionDir, 'session.v04.jsonl'), '', 'utf8')
  // Uppercase extension is not canonical. (Uppercase `.V4` would alias the real
  // `session.v4.jsonl` on a case-insensitive Windows filesystem.)
  await writeFile(join(sessionDir, 'session.v7.JSONL'), '', 'utf8')
  await writeFile(join(sessionDir, 'session.v9.jsonl.tmp'), '', 'utf8')
  await mkdir(join(sessionDir, 'session.v8.jsonl'), { recursive: true })
  assert.equal(findCurrentSessionLog(sessionDir).version, 3)

  await writeFile(join(sessionDir, 'session.v4.jsonl'), '', 'utf8')
  assert.deepEqual(findCurrentSessionLog(sessionDir), {
    file: join(sessionDir, 'session.v4.jsonl'),
    version: 4,
    compressed: false,
  })

  await writeFile(join(sessionDir, 'session.v4.jsonl.zstd'), '', 'utf8')
  assert.deepEqual(findCurrentSessionLog(sessionDir), {
    file: join(sessionDir, 'session.v4.jsonl.zstd'),
    version: 4,
    compressed: true,
  })

  // A higher raw generation still beats a lower compressed one.
  await writeFile(join(sessionDir, 'session.v5.jsonl'), '', 'utf8')
  assert.deepEqual(findCurrentSessionLog(sessionDir), {
    file: join(sessionDir, 'session.v5.jsonl'),
    version: 5,
    compressed: false,
  })
})

test('findCurrentSessionLog treats session.jsonl as the v0 generation', async (t) => {
  const dir = await tempDir(t)
  await writeFile(join(dir, 'session.jsonl'), '', 'utf8')
  assert.deepEqual(findCurrentSessionLog(dir), {
    file: join(dir, 'session.jsonl'),
    version: 0,
    compressed: false,
  })
})

test('readSessionLog reads a plain v4 log with title, turn state and cut', async (t) => {
  const dir = await tempDir(t)
  const sessionDir = join(dir, 'session-raw')
  const header = sessionHeader('session-raw', { createdAt: 123456789, agentPreset: 'preset-a' })
  const events = [
    turnStart(0),
    turnEnd(1),
    titleEvent(2, 'first title'),
    event(3, 'user/message', { text: 'hi' }),
    titleEvent(4, '最新标题'),
  ]
  const file = await writeSessionLog(sessionDir, { header, events })

  const result = await readSessionLog(sessionDir, { expectedSessionId: 'session-raw' })
  assert.equal(result.file, file)
  assert.equal(result.compressed, false)
  assert.equal(result.version, 4)
  assert.deepEqual(result.header, header)
  assert.deepEqual(result.events, events)
  assert.equal(result.inheritedEventCount, 0)
  assert.equal(result.title, '最新标题')
  assert.equal(result.openTurn, false)
  assert.equal(result.isSeeded, false)
})

test('readSessionLog reads concatenated Zstandard frames', async (t) => {
  const dir = await tempDir(t)
  const sessionDir = join(dir, 'session-zstd')
  const header = sessionHeader('session-zstd')
  const events = [turnStart(0), turnEnd(1), titleEvent(2, '压缩标题')]
  const file = await writeSessionLog(sessionDir, { header, events, compressed: true })

  const result = await readSessionLog(sessionDir, { expectedSessionId: 'session-zstd' })
  assert.equal(result.file, file)
  assert.equal(result.compressed, true)
  assert.deepEqual(result.header, header)
  assert.deepEqual(result.events, events)
  assert.equal(result.title, '压缩标题')
  assert.equal(result.openTurn, false)
})

test('readSessionLog accepts a complete final record without a trailing newline', async (t) => {
  const dir = await tempDir(t)
  const sessionDir = join(dir, 'session-no-newline')
  await mkdir(sessionDir, { recursive: true })
  const header = sessionHeader('session-no-newline')
  const text = serializeLog(header, [titleEvent(0, 'no newline')]).replace(/\n$/, '')
  await writeFile(join(sessionDir, 'session.v4.jsonl'), text, 'utf8')
  const result = await readSessionLog(sessionDir)
  assert.equal(result.title, 'no newline')
})

test('openTurn is true only when the last turn boundary is an unclosed turn/start', async (t) => {
  const dir = await tempDir(t)
  const cases = [
    { events: [], expected: false },
    { events: [turnStart(0), turnEnd(1)], expected: false },
    { events: [turnStart(0)], expected: true },
    { events: [turnStart(0), turnEnd(1), turnStart(2)], expected: true },
    { events: [turnStart(0), turnStart(1), turnEnd(2)], expected: false },
    { events: [turnStart(0), event(1, 'user/message', {}), turnStart(2), turnEnd(3), event(4, 'session/title', { title: 't' })], expected: false },
  ]
  for (const [index, item] of cases.entries()) {
    const sessionId = `session-open-${index}`
    const sessionDir = join(dir, sessionId)
    await writeSessionLog(sessionDir, {
      header: sessionHeader(sessionId),
      events: item.events,
    })
    const result = await readSessionLog(sessionDir, { expectedSessionId: sessionId })
    assert.equal(result.openTurn, item.expected, `case ${index}`)
  }
})

test('seeded logs take inheritedEventCount from the LAST inherited end-seed marker', async (t) => {
  const dir = await tempDir(t)
  const sessionId = 'session-seeded'
  const sessionDir = join(dir, sessionId)
  const header = sessionHeader(sessionId, { isSeeded: true })
  const events = [
    turnStart(0),
    endSeed(1, true),
    turnEnd(2),
    event(3, 'user/message', {}),
    titleEvent(4, 'seeded title'),
  ]
  await writeSessionLog(sessionDir, { header, events })
  const result = await readSessionLog(sessionDir)
  assert.equal(result.isSeeded, true)
  assert.equal(result.inheritedEventCount, 1)

  // A copied ancestor marker earlier in the prefix does not become the cut.
  const sessionDir2 = join(dir, 'session-seeded-2')
  const header2 = sessionHeader('session-seeded-2', { isSeeded: true })
  const events2 = [
    endSeed(0, true),
    turnStart(1),
    endSeed(2, true),
    turnEnd(3),
    titleEvent(4, 't'),
    turnStart(5),
    turnEnd(6),
    endSeed(7, true),
    titleEvent(8, 'later'),
  ]
  await writeSessionLog(sessionDir2, { header: header2, events: events2 })
  const result2 = await readSessionLog(sessionDir2)
  assert.equal(result2.isSeeded, true)
  assert.equal(result2.inheritedEventCount, 7)
})

test('seed marker inconsistencies are SESSION_FORMAT_UNSUPPORTED', async (t) => {
  const dir = await tempDir(t)

  const seededId = 'session-seeded-no-marker'
  const seededDir = join(dir, seededId)
  await writeSessionLog(seededDir, {
    header: sessionHeader(seededId, { isSeeded: true }),
    events: [turnStart(0), turnEnd(1)],
  })
  const seededError = await readError(seededDir)
  assert.equal(seededError.code, 'SESSION_FORMAT_UNSUPPORTED')

  // A non-inherited end-seed marker does not satisfy a seeded header.
  const seededDir2 = join(dir, 'session-seeded-false-marker')
  await writeSessionLog(seededDir2, {
    header: sessionHeader('session-seeded-false-marker', { isSeeded: true }),
    events: [endSeed(0, false)],
  })
  assert.equal((await readError(seededDir2)).code, 'SESSION_FORMAT_UNSUPPORTED')

  const unseededId = 'session-unseeded-with-marker'
  const unseededDir = join(dir, unseededId)
  await writeSessionLog(unseededDir, {
    header: sessionHeader(unseededId, { isSeeded: false }),
    events: [endSeed(0, true)],
  })
  assert.equal((await readError(unseededDir)).code, 'SESSION_FORMAT_UNSUPPORTED')
})

test('unsupported generations and missing files use stable codes', async (t) => {
  const dir = await tempDir(t)

  const missingDir = join(dir, 'no-such-session')
  const missingError = await readError(missingDir)
  assert.equal(missingError.code, 'REMOTE_SESSION_FILE_MISSING')

  const emptyDir = join(dir, 'empty-session')
  await mkdir(emptyDir, { recursive: true })
  const emptyError = await readError(emptyDir)
  assert.equal(emptyError.code, 'REMOTE_SESSION_FILE_MISSING')

  const options = [
    { name: 'session.v5.jsonl', version: 5 },
    { name: 'session.v3.jsonl', version: 3 },
    { name: 'session.v1.jsonl', version: 1 },
    { name: 'session.jsonl', version: 0 },
  ]
  for (const option of options) {
    const sessionDir = join(dir, option.name.replace(/\./g, '-'))
    await writeSessionLog(sessionDir, {
      header: { ...sessionHeader('ignored'), version: option.version },
      events: [],
      version: option.version,
    })
    const error = await readError(sessionDir)
    assert.equal(error.code, 'SESSION_FORMAT_UNSUPPORTED', option.name)
    assert.equal(error.details.version, option.version)
  }
})

test('malformed logs and identity mismatches are REMOTE_SESSION_LOG_INVALID', async (t) => {
  const dir = await tempDir(t)
  const writeRaw = async (name, text) => {
    const sessionDir = join(dir, name)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.v4.jsonl'), text, 'utf8')
    return sessionDir
  }

  // Invalid JSON event row.
  {
    const text = serializeLog(sessionHeader('s1'), [turnStart(0)]) + '{not json}\n'
    const error = await readError(await writeRaw('bad-json', text))
    assert.equal(error.code, 'REMOTE_SESSION_LOG_INVALID')
    assert.equal(error.details.line, 3)
  }

  // Non-object event row.
  {
    const text = serializeLog(sessionHeader('s2'), []) + '[1,2,3]\n'
    const error = await readError(await writeRaw('non-object', text))
    assert.equal(error.code, 'REMOTE_SESSION_LOG_INVALID')
  }

  // Event seq gap.
  {
    const text = serializeLog(sessionHeader('s3'), [turnStart(0), turnEnd(2)])
    const error = await readError(await writeRaw('seq-gap', text))
    assert.equal(error.code, 'REMOTE_SESSION_LOG_INVALID')
    assert.deepEqual(
      { expectedSeq: error.details.expectedSeq, actualSeq: error.details.actualSeq },
      { expectedSeq: 1, actualSeq: 2 },
    )
  }

  // First line is not a session header.
  {
    const sessionDir = join(dir, 'wrong-type')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.v4.jsonl'), `${JSON.stringify({ type: 'not-session', version: 4 })}\n`, 'utf8')
    assert.equal((await readError(sessionDir)).code, 'REMOTE_SESSION_LOG_INVALID')
  }

  // Missing version.
  {
    const sessionDir = join(dir, 'no-version')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', id: 'x' })}\n`, 'utf8')
    assert.equal((await readError(sessionDir)).code, 'REMOTE_SESSION_LOG_INVALID')
  }

  // Header id does not match the expected id.
  {
    const sessionDir = await writeRaw('id-mismatch', serializeLog(sessionHeader('actual'), []))
    const error = await readError(sessionDir, { expectedSessionId: 'expected' })
    assert.equal(error.code, 'REMOTE_SESSION_LOG_INVALID')
    assert.equal(error.details.expectedSessionId, 'expected')
    assert.equal(error.details.actualSessionId, 'actual')
  }

  // Empty log and blank lines.
  {
    const sessionDir = join(dir, 'empty-file')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.v4.jsonl'), '\n', 'utf8')
    assert.equal((await readError(sessionDir)).code, 'REMOTE_SESSION_LOG_INVALID')
  }
  {
    const text = `${JSON.stringify(sessionHeader('blank'))}\n\n${JSON.stringify(turnStart(0))}\n`
    const error = await readError(await writeRaw('blank-line', text))
    assert.equal(error.code, 'REMOTE_SESSION_LOG_INVALID')
    assert.equal(error.details.line, 2)
  }

  // Event without a type.
  {
    const text = serializeLog(sessionHeader('no-type'), []) + `${JSON.stringify({ seq: 0, time: 1, data: {} })}\n`
    assert.equal((await readError(await writeRaw('no-type', text))).code, 'REMOTE_SESSION_LOG_INVALID')
  }
})

test('corrupt Zstandard data and non-safe-integer numbers are classified', async (t) => {
  const dir = await tempDir(t)

  // Garbage compressed bytes.
  const badZstdDir = join(dir, 'bad-zstd')
  await mkdir(badZstdDir, { recursive: true })
  await writeFile(join(badZstdDir, 'session.v4.jsonl.zstd'), Buffer.from('not a zstd frame'))
  assert.equal((await readError(badZstdDir)).code, 'REMOTE_SESSION_LOG_INVALID')

  // Truncated Zstandard frame.
  const truncatedDir = join(dir, 'truncated-zstd')
  await mkdir(truncatedDir, { recursive: true })
  const frame = zstdCompressSync(Buffer.from(serializeLog(sessionHeader('trunc'), []), 'utf8'))
  await writeFile(join(truncatedDir, 'session.v4.jsonl.zstd'), frame.subarray(0, Math.max(1, frame.length - 3)))
  assert.equal((await readError(truncatedDir)).code, 'REMOTE_SESSION_LOG_INVALID')

  // Seq beyond Number.MAX_SAFE_INTEGER.
  const hugeSeqDir = join(dir, 'huge-seq')
  await mkdir(hugeSeqDir, { recursive: true })
  const hugeSeqEvent = `{"type":"user/message","seq":1e20,"time":1,"data":{}}\n`
  await writeFile(join(hugeSeqDir, 'session.v4.jsonl'), serializeLog(sessionHeader('huge'), []) + hugeSeqEvent, 'utf8')
  assert.equal((await readError(hugeSeqDir)).code, 'SESSION_FORMAT_UNSUPPORTED')

  // Unsupported header version outside the safe integer range.
  const hugeVersionDir = join(dir, 'huge-version')
  await mkdir(hugeVersionDir, { recursive: true })
  await writeFile(
    join(hugeVersionDir, 'session.v4.jsonl'),
    `${JSON.stringify({ type: 'session', version: 1e20, id: 'x' })}\n`,
    'utf8',
  )
  assert.equal((await readError(hugeVersionDir)).code, 'SESSION_FORMAT_UNSUPPORTED')
})

test('a seeded header cut marker must be a real event seq and not a fractional number', async (t) => {
  const dir = await tempDir(t)
  const sessionDir = join(dir, 'fractional-seq')
  await mkdir(sessionDir, { recursive: true })
  const text = serializeLog(sessionHeader('frac'), []) + '{"type":"turn/start","seq":0.5,"time":1,"data":{}}\n'
  await writeFile(join(sessionDir, 'session.v4.jsonl'), text, 'utf8')
  assert.equal((await readError(sessionDir)).code, 'REMOTE_SESSION_LOG_INVALID')
})

test('foldSessionTitle returns the latest title and ignores other events', () => {
  const events = [
    event(0, 'user/message', {}),
    titleEvent(1, 'one'),
    event(2, 'session/title', { title: 'two' }),
    event(3, 'turn/start', {}),
  ]
  assert.equal(foldSessionTitle(events), 'two')
  assert.equal(foldSessionTitle([]), undefined)
  assert.equal(foldSessionTitle([event(0, 'session/title', {})]), undefined)
  assert.equal(foldSessionTitle([titleEvent(0, 'only')]), 'only')
  // A malformed latest title event yields no title rather than an older one.
  assert.equal(foldSessionTitle([titleEvent(0, 'old'), event(1, 'session/title', { title: '' })]), undefined)
})
