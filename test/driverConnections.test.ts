// driver: the driver process's connection handlers and error mapping.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ResponseError } from 'vscode-jsonrpc';
import { toResponseError } from '../src/driver/process/connections';
import { DRIVER_ERROR_CODE } from '../src/driver/process/protocol';

describe('toResponseError', () => {
  it('keeps a string driver code', () => {
    const e = Object.assign(new Error('password authentication failed'), { code: '28P01' });
    const r = toResponseError(e);
    assert.ok(r instanceof ResponseError);
    assert.equal(r.code, DRIVER_ERROR_CODE);
    assert.equal(r.message, 'password authentication failed');
    assert.deepEqual(r.data, { code: '28P01' });
  });

  it('drops a non-string code', () => {
    assert.deepEqual(toResponseError(Object.assign(new Error('x'), { code: 1045 })).data, {});
  });

  it('handles values that are not errors', () => {
    assert.equal(toResponseError('plain string').message, 'plain string');
    assert.equal(toResponseError(undefined).message, 'undefined');
    assert.deepEqual(toResponseError(null).data, {});
  });
});
