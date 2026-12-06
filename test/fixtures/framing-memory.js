// Memory probes for the frame decoder, run as a child process with --expose-gc so the parent
// test file keeps its own heap clean. Prints one JSON line; the assertions live in the test.
import { createFrameDecoder, encodeFrame } from '../../src/framing.js';

const FRAME_BYTES = 32 * 1024 * 1024;
const usage = () => process.memoryUsage();
const rss = () => usage().rss;
const settle = () => {
  globalThis.gc();
  globalThis.gc();
  return usage();
};

// A frame whose wire size is just under FRAME_BYTES.
function bigFrame(fill) {
  const envelope = JSON.stringify({ payload: '' }).length;
  return encodeFrame({ payload: fill.repeat(FRAME_BYTES - envelope) });
}

function slice(frame, size) {
  const chunks = [];
  for (let index = 0; index < frame.length; index += size) chunks.push(frame.subarray(index, index + size));
  return chunks;
}

// AC1.4: a million one-byte writes of a 32 MB frame must neither fire the callback nor grow RSS
// by more than twice the frame. A decoder that concatenates per write blows past that immediately.
function halfFrame() {
  const frame = bigFrame('x');
  const byte = Buffer.allocUnsafe(1);
  let calls = 0;
  const decode = createFrameDecoder(() => { calls += 1; });
  const before = settle();
  for (let index = 0; index < 1_000_000; index += 1) {
    byte[0] = frame[index];
    decode(byte);
  }
  const delta = settle().rss - before.rss;
  return { frameBytes: frame.length, fed: 1_000_000, calls, rssDelta: delta };
}

// Resource matrix: three 32 MB frames back to back must not accumulate. The peak is measured after
// a warm-up run because a freed 32 MB block does not leave RSS on every allocator: on Linux the
// arena keeps it mapped, so an unwarmed peak counts the allocator's first-touch pages rather than
// what the decoder holds. The invariant is that run N+1 does not cost more than run N, and that
// once the caller drops its references the decoder still holds none of the frame.
function threeFrames() {
  let frame = bigFrame('y');
  let chunks = slice(frame, 64 * 1024);
  const frameBytes = frame.length;
  const chunkCount = chunks.length;
  let bytes = 0;
  let messages = 0;
  const decode = createFrameDecoder(message => {
    messages += 1;
    bytes += message.payload?.length ?? 0;
  });
  // Warm-up: the same stream once, so the next peak is the steady-state cost of one frame.
  for (const chunk of chunks) decode(chunk);
  settle();
  bytes = 0;
  messages = 0;
  const before = settle();
  let peak = before.rss;
  for (let run = 0; run < 3; run += 1) {
    for (const chunk of chunks) decode(chunk);
    peak = Math.max(peak, rss());
    settle();
  }
  frame = null;
  chunks = null;
  const settled = settle();
  // A trailing small frame proves the queue drained: a leftover reference would decode garbage.
  decode(encodeFrame({ done: true }));
  return {
    frameBytes,
    chunks: chunkCount,
    decoded: bytes,
    messages,
    peakDelta: peak - before.rss,
    heapDelta: settled.heapUsed - before.heapUsed,
    buffersDelta: settled.arrayBuffers - before.arrayBuffers,
  };
}

const mode = process.argv[2];
const result = mode === 'half-frame' ? halfFrame() : threeFrames();
process.stdout.write(`${JSON.stringify(result)}\n`);
