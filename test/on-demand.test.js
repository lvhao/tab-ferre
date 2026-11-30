import assert from 'node:assert/strict';
import test from 'node:test';
import { onDemand } from '../src/service.js';

const offline = () => Object.assign(new Error('Chrome host offline'), { code: 'DAEMON_OFFLINE' });

test('non-open commands never launch Chrome', async () => {
  const call = async () => { throw offline(); };
  await assert.rejects(onDemand(call)('status'), error => error.code === 'CHROME_OFFLINE');
});

test('open waits for a reconnecting extension before retrying', async () => {
  let opens = 0;
  const call = async action => {
    if (action === 'status') return { extension: true };
    opens += 1;
    if (opens === 1) throw Object.assign(new Error('Extension offline'), { code: 'EXTENSION_OFFLINE' });
    return { id: 'session', mode: 'agent' };
  };
  const value = await onDemand(call)('open', null, { url: 'https://example.org' });
  assert.equal(value.id, 'session');
  assert.equal(value.launchedChrome, false);
});

test('open surfaces the launch error when Chrome cannot be started', async () => {
  const previous = process.env.TAB_FERRE_NO_LAUNCH;
  process.env.TAB_FERRE_NO_LAUNCH = '1';
  try {
    const call = async () => { throw offline(); };
    await assert.rejects(onDemand(call)('open'), error => error.code === 'CHROME_OFFLINE');
  } finally {
    if (previous === undefined) delete process.env.TAB_FERRE_NO_LAUNCH;
    else process.env.TAB_FERRE_NO_LAUNCH = previous;
  }
});
