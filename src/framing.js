// Chrome native messaging and the local host socket share one wire format: a 32-bit length
// in native byte order followed by a UTF-8 JSON body. Keeping both on the same codec means the
// native host, the CLI and the tests exercise one framing implementation.
import { endianness } from 'node:os';

export const maxFrame = 64 * 1024 * 1024;
const little = endianness() === 'LE';

export function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.allocUnsafe(4);
  if (little) header.writeUInt32LE(body.length, 0);
  else header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body], header.length + body.length);
}

export function createFrameDecoder(onMessage, { max = maxFrame } = {}) {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    for (;;) {
      if (buffer.length < 4) return;
      const size = little ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
      if (size > max) throw new Error(`Frame too large: ${size} bytes`);
      if (buffer.length < 4 + size) return;
      const body = buffer.subarray(4, 4 + size);
      buffer = buffer.subarray(4 + size);
      onMessage(JSON.parse(body.toString('utf8')));
    }
  };
}
