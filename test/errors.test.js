import assert from 'node:assert/strict';
import test from 'node:test';
import { codes, fail, statusFor } from '../src/errors.js';
import { codes as extensionCodes, codeFor, TabError } from '../extension/errors.js';

test('the extension and host agree on every shared error code', () => {
  for (const [name, value] of Object.entries(extensionCodes)) {
    assert.equal(codes[name], value, `missing or mismatched host code: ${name}`);
  }
});

test('fail assigns a stable code from the status when none is given', () => {
  assert.equal(fail('bad').code, 'INVALID_REQUEST');
  assert.equal(fail('missing', 404).code, 'NOT_FOUND');
  assert.equal(fail('busy', 409).code, 'CONFLICT');
  assert.equal(fail('offline', 503).code, 'UNAVAILABLE');
  assert.equal(fail('explode', 500).code, 'INTERNAL_ERROR');
  assert.equal(fail('quota', 409, codes.QUOTA_EXCEEDED).code, 'QUOTA_EXCEEDED');
});

test('statusFor maps extension codes onto the response status', () => {
  assert.equal(statusFor('DOCUMENT_LOADING'), 409);
  assert.equal(statusFor('NO_SUCH_TAB'), 404);
  assert.equal(statusFor('EXTENSION_OFFLINE'), 503);
  assert.equal(statusFor('COMMAND_TIMEOUT'), 504);
  assert.equal(statusFor('DEBUGGER_DETACHED'), 409);
  assert.equal(statusFor('SUBMIT_UNCONFIRMED'), 409);
  assert.equal(statusFor('PERMISSION_REQUIRED'), 403);
  assert.equal(statusFor('CHALLENGE'), 409);
  assert.equal(statusFor('SOMETHING_NEW'), 409);
});

test('codeFor only classifies the messages that drive retry or control decisions', () => {
  assert.equal(codeFor(new TabError('HUMAN_CONTROL', 'Human has control')), 'HUMAN_CONTROL');
  assert.equal(codeFor(new Error('Document loading; request a fresh snapshot')), 'DOCUMENT_LOADING');
  assert.equal(codeFor(new Error('Document changed; take a fresh snapshot')), 'DOCUMENT_CHANGED');
  assert.equal(codeFor(new Error('Stale or disabled ref; take a fresh snapshot')), 'STALE_REF');
  assert.equal(codeFor(new Error('Tab left its session origin; human intervention required')), 'ORIGIN_MISMATCH');
  assert.equal(codeFor(new Error('Something unexpected')), 'ACTION_FAILED');
  // Chrome drops a debugger session with a rejection, not a protocol error; a login form that
  // loses the session has to report that code instead of a generic action failure.
  assert.equal(codeFor(new Error('Debugger is not attached to the tab with id: 42')), 'DEBUGGER_DETACHED');
});
