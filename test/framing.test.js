import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { endianness } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFrameDecoder, encodeFrame, maxFrame } from '../src/framing.js';

// The decoder queues chunks instead of concatenating per write. These tests pin both the wire
// semantics (identical messages, unchanged errors) and the reasons for the rewrite (decode cost
// and memory), because a decoder that is merely correct can still be the slow one.

const fixture = join(import.meta.dirname, 'fixtures', 'framing-memory.js');

function collect() {
  const messages = [];
  return { messages, decode: createFrameDecoder(message => messages.push(message)) };
}

function slice(buffer, size) {
  const chunks = [];
  for (let index = 0; index < buffer.length; index += size) chunks.push(buffer.subarray(index, index + size));
  return chunks;
}

function memoryProbe(mode) {
  const stdout = execFileSync(process.execPath, ['--expose-gc', fixture, mode], {
    encoding: 'utf8',
    // Fixtures write only through stdout; a temp dir under /tmp keeps node's own scratch inside
    // the sandbox instead of the macOS per-user tmp path.
    env: { ...process.env, TMPDIR: '/tmp' },
    timeout: 120_000,
  });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

test('frames survive chunk boundaries and multiple messages per chunk', () => {
  const { messages, decode } = collect();
  const first = encodeFrame({ type: 'hello', value: '一' });
  const second = encodeFrame({ type: 'ready' });
  const joined = Buffer.concat([first, second]);
  for (const byte of joined) decode(Buffer.from([byte]));
  assert.deepEqual(messages, [{ type: 'hello', value: '一' }, { type: 'ready' }]);
});

test('AC1.1: any chunking of the stream decodes to the encoded value', () => {
  const values = [
    { type: 'one' },
    { type: 'two', nested: { list: [1, 2, 3], text: '中文 ✓' } },
    { type: 'three', empty: null, flag: false },
  ];
  const stream = Buffer.concat(values.map(encodeFrame));
  for (const size of [1, 2, 3, 7, 4096, 64 * 1024, stream.length]) {
    const { messages, decode } = collect();
    for (const chunk of slice(stream, size)) decode(chunk);
    assert.deepEqual(messages, values, `chunk size ${size}`);
  }
});

test('a header split across three chunks still yields its frame', () => {
  const frame = encodeFrame({ type: 'split-header', body: 'x'.repeat(64) });
  const { messages, decode } = collect();
  decode(frame.subarray(0, 1));
  decode(frame.subarray(1, 3));
  decode(frame.subarray(3, 5));
  decode(frame.subarray(5));
  assert.deepEqual(messages, [{ type: 'split-header', body: 'x'.repeat(64) }]);
});

test('a frame larger than the cap is rejected instead of buffered', () => {
  const decode = createFrameDecoder(() => {}, { max: 16 });
  const frame = encodeFrame({ text: 'x'.repeat(32) });
  assert.throws(() => decode(frame), /Frame too large/);
});

test('AC1.3: an oversized header reports its size, buffers no body and consumes nothing', () => {
  const size = 4096;
  const header = Buffer.alloc(4);
  header.writeUInt32LE(size, 0);
  const messages = [];
  const decode = createFrameDecoder(message => messages.push(message), { max: 1024 });
  assert.throws(() => decode(header), new Error(`Frame too large: ${size} bytes`));
  // The header is still at the front of the queue: replaying the same bytes fails identically
  // instead of sliding onto the payload that followed it.
  assert.throws(() => decode(Buffer.alloc(size)), new Error(`Frame too large: ${size} bytes`));
  assert.deepEqual(messages, []);
});

test('the default cap rejects a frame above maxFrame and accepts one below it', () => {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(maxFrame + 1, 0);
  const decode = createFrameDecoder(() => {});
  assert.throws(() => decode(header), new Error(`Frame too large: ${maxFrame + 1} bytes`));

  const { messages, decode: accept } = collect();
  accept(encodeFrame({ type: 'under-cap' }));
  assert.deepEqual(messages, [{ type: 'under-cap' }]);
});

test('an invalid JSON body throws without swallowing the frames that follow', () => {
  const body = Buffer.from('{not json', 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  const { messages, decode } = collect();
  // One write carrying the bad frame and a good one: the bad frame is consumed before it throws,
  // so the good frame behind it must still be decodable on the next write.
  const good = encodeFrame({ after: 'bad' });
  assert.throws(() => decode(Buffer.concat([header, body, good])), SyntaxError);
  assert.deepEqual(messages, []);
  decode(Buffer.alloc(0));
  assert.deepEqual(messages, [{ after: 'bad' }]);
});

test('two decoders fed interleaved chunks stay independent', () => {
  const left = collect();
  const right = collect();
  const leftFrame = encodeFrame({ side: 'left', value: 1 });
  const rightFrame = encodeFrame({ side: 'right', value: 2 });
  for (let index = 0; index < Math.max(leftFrame.length, rightFrame.length); index += 3) {
    if (index < leftFrame.length) left.decode(leftFrame.subarray(index, index + 3));
    if (index < rightFrame.length) right.decode(rightFrame.subarray(index, index + 3));
  }
  assert.deepEqual(left.messages, [{ side: 'left', value: 1 }]);
  assert.deepEqual(right.messages, [{ side: 'right', value: 2 }]);
});

test('a large write followed by small writes keeps order across the coalescing block', () => {
  // The queue mixes as-is large buffers with a coalesced tail; a frame that starts in the large
  // buffer and ends in the tail exercises the copy path in both directions.
  const first = encodeFrame({ type: 'large', body: 'a'.repeat(80 * 1024) });
  const second = encodeFrame({ type: 'tail', body: 'b'.repeat(200) });
  const stream = Buffer.concat([first, second]);
  const { messages, decode } = collect();
  decode(stream.subarray(0, 70 * 1024));
  for (const chunk of slice(stream.subarray(70 * 1024), 100)) decode(chunk);
  assert.deepEqual(messages, [
    { type: 'large', body: 'a'.repeat(80 * 1024) },
    { type: 'tail', body: 'b'.repeat(200) },
  ]);
});

test('AC1.2: decoding 32 MB in 64 KB chunks is at least five times cheaper than concatenating', () => {
  // The previous implementation (`buffer = Buffer.concat([buffer, chunk])` per write) is kept here
  // as the baseline the acceptance criterion names; both decoders see the identical stream.
  const little = endianness() === 'LE';
  const baseline = onMessage => {
    let buffer = Buffer.alloc(0);
    return chunk => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        if (buffer.length < 4) return;
        const size = little ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
        if (buffer.length < 4 + size) return;
        const body = buffer.subarray(4, 4 + size);
        buffer = buffer.subarray(4 + size);
        onMessage(JSON.parse(body.toString('utf8')));
      }
    };
  };
  const envelope = JSON.stringify({ payload: '' }).length;
  const frame = encodeFrame({ payload: 'x'.repeat(32 * 1024 * 1024 - envelope) });
  const chunks = slice(frame, 64 * 1024);
  assert.equal(chunks.length, 513);

  const time = makeDecoder => {
    let seen = 0;
    const sink = makeDecoder(() => { seen += 1; });
    const started = process.hrtime.bigint();
    for (const chunk of chunks) sink(chunk);
    assert.equal(seen, 1);
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  const slow = time(baseline);
  const fast = time(createFrameDecoder);
  // A 5x margin is the criterion; a loaded machine can slow both runs, so compare them.
  assert.ok(fast * 5 <= slow, `new decoder ${fast.toFixed(1)}ms vs baseline ${slow.toFixed(1)}ms`);
});

test('AC1.4: a million one-byte writes of a half frame neither fire nor grow RSS past 2x the frame', () => {
  const result = memoryProbe('half-frame');
  assert.equal(result.calls, 0, 'an incomplete frame must not call back');
  assert.equal(result.fed, 1_000_000);
  assert.ok(
    result.rssDelta <= result.frameBytes * 2,
    `RSS grew ${(result.rssDelta / 1048576).toFixed(1)}MB for a ${(result.frameBytes / 1048576).toFixed(1)}MB frame`,
  );
});

test('resource: three 32 MB frames decode in bounded memory and release every chunk', () => {
  const result = memoryProbe('three-frames');
  const payloadBytes = JSON.stringify({ payload: '' }).length;
  assert.equal(result.messages, 4, 'three big frames plus the trailing probe frame');
  // Every body is the same JSON envelope, so the decoded byte count is exactly three bodies.
  assert.equal(result.decoded, 3 * (result.frameBytes - 4 - payloadBytes), 'every body decoded exactly once');
  // Live buffer bytes: a frame the decoder failed to release would keep 32 MB alive here, on every
  // platform, regardless of what the allocator does with the freed pages.
  assert.ok(
    result.peakLive <= result.frameBytes * 2,
    `live buffers peaked at ${(result.peakLive / 1048576).toFixed(1)}MB for a ${(result.frameBytes / 1048576).toFixed(1)}MB frame`,
  );
  // Resident memory must not grow with the run count. An absolute RSS bound would measure the
  // allocator instead (Linux keeps freed 32 MB blocks mapped), so compare the last run to the first.
  assert.ok(
    result.rssGrowth <= result.frameBytes / 2,
    `RSS grew ${(result.rssGrowth / 1048576).toFixed(1)}MB from the first run to the third`,
  );
  // Only the 64 KB coalescing block may outlive the frames; a retained queue entry would keep a
  // whole 32 MB buffer alive and show up here.
  assert.ok(result.buffersDelta <= 1024 * 1024, `buffers retained ${(result.buffersDelta / 1024).toFixed(0)}KB`);
  assert.ok(result.heapDelta <= 1024 * 1024, `heap retained ${(result.heapDelta / 1024).toFixed(0)}KB`);
});
