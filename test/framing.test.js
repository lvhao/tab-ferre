import assert from 'node:assert/strict';
import test from 'node:test';
import { createFrameDecoder, encodeFrame } from '../src/framing.js';

test('frames survive chunk boundaries and multiple messages per chunk', () => {
  const messages = [];
  const decode = createFrameDecoder(message => messages.push(message));
  const first = encodeFrame({ type: 'hello', value: '一' });
  const second = encodeFrame({ type: 'ready' });
  const joined = Buffer.concat([first, second]);
  for (const byte of joined) decode(Buffer.from([byte]));
  assert.deepEqual(messages, [{ type: 'hello', value: '一' }, { type: 'ready' }]);
});

test('a frame larger than the cap is rejected instead of buffered', () => {
  const decode = createFrameDecoder(() => {}, { max: 16 });
  const frame = encodeFrame({ text: 'x'.repeat(32) });
  assert.throws(() => decode(frame), /Frame too large/);
});
