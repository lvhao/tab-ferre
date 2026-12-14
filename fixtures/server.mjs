import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const roots = {
  18180: new URL('./a/', import.meta.url).pathname,
  18181: new URL('./b/', import.meta.url).pathname
};
const types = {
  '.html': 'text/html; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8'
};

for (const [port, root] of Object.entries(roots)) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    let path = normalize(decodeURIComponent(url.pathname)).replace(/^\/+/, '');
    if (!path || path.endsWith('/')) path += 'index.html';
    const file = join(root, path);
    if (!file.startsWith(root)) { res.writeHead(403); res.end('forbidden'); return; }
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new Error('not a file');
      const body = await readFile(file);
      const headers = { 'content-type': types[extname(file)] || 'application/octet-stream', 'content-length': body.length };
      if (path.startsWith('files/')) headers['content-disposition'] = `attachment; filename="${path.split('/').pop()}"`;
      res.writeHead(200, headers);
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  server.listen(Number(port), '127.0.0.1', () => console.log(`fixture listening on 127.0.0.1:${port} root=${root}`));
}
