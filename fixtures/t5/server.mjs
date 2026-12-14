// Minimal fixture server for T5 download verification.
// Static files live next to this script; /files/big.bin advertises 300 MiB but streams
// slowly so the 200 MiB default limit is exercised without a full transfer.
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 18270);
const bigBytes = 300 * 1024 * 1024;
const bigChunk = 64 * 1024;
const bigInterval = 200;
const bigStopAfter = 4 * 1024 * 1024;
// slow.bin: 1 MiB advertised, trickle-fed so a timeout budget can expire first.
const slowBytes = 1024 * 1024;
const slowChunk = 16;
const slowInterval = 200;
const slowStopAfter = 2 * 1024 * 1024;

const types = {
  '.html': 'text/html; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.csv': 'text/csv; charset=utf-8'
};

function serveFile(res, path) {
  let body;
  try { body = readFileSync(path); }
  catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': types[extname(path)] || 'application/octet-stream',
    'content-length': body.length,
    'cache-control': 'no-store'
  });
  res.end(body);
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === '/files/slow.bin') {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': slowBytes,
      'cache-control': 'no-store'
    });
    let sent = 0;
    let closed = false;
    res.on('close', () => { closed = true; console.log(`slow.bin closed after ${sent} bytes`); });
    const timer = setInterval(() => {
      if (closed || sent >= slowStopAfter) { clearInterval(timer); if (!closed) res.destroy(); return; }
      const chunk = Buffer.alloc(slowChunk, 0x5f);
      sent += chunk.length;
      res.write(chunk);
    }, slowInterval);
    return;
  }
  if (url.pathname === '/files/big.bin') {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': bigBytes,
      'cache-control': 'no-store'
    });
    let sent = 0;
    let closed = false;
    res.on('close', () => { closed = true; console.log(`big.bin closed after ${sent} bytes`); });
    const timer = setInterval(() => {
      if (closed || sent >= bigStopAfter) { clearInterval(timer); if (!closed) res.destroy(); return; }
      const chunk = Buffer.alloc(bigChunk, 0x2e);
      sent += chunk.length;
      res.write(chunk);
    }, bigInterval);
    return;
  }
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
  if (rel.includes('..')) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('denied');
    return;
  }
  serveFile(res, join(root, rel || 'dl.html'));
});

server.listen(port, '127.0.0.1', () => console.log(`fixture server on http://127.0.0.1:${port}/`));
