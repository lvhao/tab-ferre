// Chrome native messaging and the local host socket share one wire format: a 32-bit length
// in native byte order followed by a UTF-8 JSON body. Keeping both on the same codec means the
// native host, the CLI and the tests exercise one framing implementation.
import { endianness } from 'node:os';

export const maxFrame = 64 * 1024 * 1024;
const little = endianness() === 'LE';

// Writes below this size are coalesced into one growable block instead of one queue entry each:
// a byte-at-a-time stream must not turn a 32 MB frame into 32 M array slots and views.
const coalesce = 64 * 1024;

export function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.allocUnsafe(4);
  if (little) header.writeUInt32LE(body.length, 0);
  else header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body], header.length + body.length);
}

// Pending input as a queue of buffers plus a growable tail block. Appending is O(chunk) and never
// copies what is already queued; reading hands back a view whenever the range already sits inside
// one buffer, so a frame split across large writes costs one copy instead of one per write.
function createChunkQueue() {
  const chunks = []; // sealed buffers, oldest first; chunks[0] may be partly consumed
  const header = Buffer.allocUnsafe(4); // scratch for a header split across buffers
  let offset = 0; // consumed bytes at the front of chunks[0]
  let length = 0; // unconsumed bytes across chunks and tail
  let tail = null; // growable block holding the newest small writes
  let tailOffset = 0; // consumed bytes at the front of tail
  let tailEnd = 0; // end of the valid bytes in tail

  const sealTail = () => {
    if (tailEnd > tailOffset) chunks.push(tail.subarray(tailOffset, tailEnd));
    tail = null;
    tailOffset = 0;
    tailEnd = 0;
  };

  const dropConsumed = () => {
    while (chunks.length && offset >= chunks[0].length) {
      chunks.shift();
      offset = 0;
    }
  };

  // Four length bytes without consuming them, including the case where they straddle buffers.
  const peekSize = () => {
    const first = chunks[0];
    if (first && first.length - offset >= 4) return little ? first.readUInt32LE(offset) : first.readUInt32BE(offset);
    if (!first && tailEnd - tailOffset >= 4) {
      return little ? tail.readUInt32LE(tailOffset) : tail.readUInt32BE(tailOffset);
    }
    let filled = 0;
    for (let index = 0; filled < 4 && index < chunks.length; index += 1) {
      const chunk = chunks[index];
      const from = index === 0 ? offset : 0;
      const size = Math.min(4 - filled, chunk.length - from);
      chunk.copy(header, filled, from, from + size);
      filled += size;
    }
    if (filled < 4) tail.copy(header, filled, tailOffset, tailOffset + Math.min(4 - filled, tailEnd - tailOffset));
    return little ? header.readUInt32LE(0) : header.readUInt32BE(0);
  };

  // A range that spans buffers (or sits only in the tail) is assembled once into a fresh body.
  const assemble = size => {
    const body = Buffer.allocUnsafe(size);
    let filled = 0;
    while (filled < size && chunks.length) {
      const chunk = chunks[0];
      const step = Math.min(size - filled, chunk.length - offset);
      chunk.copy(body, filled, offset, offset + step);
      offset += step;
      filled += step;
      dropConsumed();
    }
    if (filled < size) {
      const step = Math.min(size - filled, tailEnd - tailOffset);
      tail.copy(body, filled, tailOffset, tailOffset + step);
      tailOffset += step;
      // The tail block is reused from byte zero once it is drained, so reset both markers.
      if (tailOffset >= tailEnd) tailOffset = tailEnd = 0;
    }
    return body;
  };

  return {
    get length() { return length; },

    push(chunk) {
      if (!chunk.length) return;
      length += chunk.length;
      if (chunk.length >= coalesce) {
        sealTail();
        chunks.push(chunk);
        return;
      }
      if (tail && tailEnd + chunk.length > tail.length) sealTail();
      if (!tail) tail = Buffer.allocUnsafe(coalesce);
      chunk.copy(tail, tailEnd);
      tailEnd += chunk.length;
    },

    peekSize,

    take(size) {
      length -= size;
      const first = chunks[0];
      if (first && first.length - offset >= size) {
        const view = first.subarray(offset, offset + size);
        offset += size;
        dropConsumed();
        return view;
      }
      return assemble(size);
    },
  };
}

export function createFrameDecoder(onMessage, { max = maxFrame } = {}) {
  const queue = createChunkQueue();
  return chunk => {
    queue.push(chunk);
    for (;;) {
      if (queue.length < 4) return;
      const size = queue.peekSize();
      // Reject before touching the body, so an oversized header buffers no payload and swallows
      // nothing that follows it.
      if (size > max) throw new Error(`Frame too large: ${size} bytes`);
      if (queue.length < 4 + size) return;
      queue.take(4);
      onMessage(JSON.parse(queue.take(size).toString('utf8')));
    }
  };
}
