import test from 'node:test';
import assert from 'node:assert/strict';
import { RoamingError, errorToPayload } from '../../host/core/errors.js';

test('RoamingError exposes a stable code, message and optional details', () => {
  const withDetails = new RoamingError('SOME_CODE', 'something failed', { file: 'a.txt' });
  assert.ok(withDetails instanceof Error);
  assert.ok(withDetails instanceof RoamingError);
  assert.equal(withDetails.name, 'RoamingError');
  assert.equal(withDetails.code, 'SOME_CODE');
  assert.equal(withDetails.message, 'something failed');
  assert.deepEqual(withDetails.details, { file: 'a.txt' });

  const withoutDetails = new RoamingError('PLAIN', 'plain failure');
  assert.equal(withoutDetails.code, 'PLAIN');
  assert.equal(withoutDetails.message, 'plain failure');
  assert.equal(Object.hasOwn(withoutDetails, 'details'), false);
});

test('errorToPayload maps RoamingError to code/message/details', () => {
  assert.deepEqual(errorToPayload(new RoamingError('LOCAL_STATE_INVALID', 'bad state')), {
    code: 'LOCAL_STATE_INVALID',
    message: 'bad state',
  });
  assert.deepEqual(
    errorToPayload(new RoamingError('REMOTE_METADATA_INVALID', 'bad meta', { field: 'kind' })),
    {
      code: 'REMOTE_METADATA_INVALID',
      message: 'bad meta',
      details: { field: 'kind' },
    },
  );
});

test('errorToPayload hides unexpected errors behind INTERNAL_ERROR', () => {
  assert.deepEqual(errorToPayload(new Error('boom')), {
    code: 'INTERNAL_ERROR',
    message: 'boom',
  });
  assert.deepEqual(errorToPayload('not an error'), {
    code: 'INTERNAL_ERROR',
    message: 'not an error',
  });
  const withOwnCode = new Error('plain');
  withOwnCode.code = 'EPERM';
  assert.deepEqual(errorToPayload(withOwnCode), {
    code: 'INTERNAL_ERROR',
    message: 'plain',
  });
});
