import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const html = readFileSync(new URL('./fixtures/collection.html', import.meta.url));
const javascript = readFileSync(new URL('./fixtures/collection.js', import.meta.url));
const clamp = (value, fallback, min, max) => {
  const number = value === null ? NaN : Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.floor(number))) : fallback;
};

// Local acceptance server only. The page itself owns its XHRs, emits no telemetry, and refuses
// synthetic clicks; production collection never uses this server or calls site APIs directly.
export async function startCollectionFixture({ port = 0 } = {}) {
  const requests = [], timers = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const send = (status, value, type = 'application/json') => {
      response.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
      response.end(typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value);
    };
    if (url.pathname === '/') return send(200, html, 'text/html');
    if (url.pathname === '/collection.js') return send(200, javascript, 'text/javascript');
    if (url.pathname === '/stats') return send(200, { requests });
    const kind = url.pathname === '/api/detail' ? 'detail' : url.pathname === '/api/comments' ? 'comments' : null;
    if (!kind) return send(404, { error: 'Not found' });
    const id = clamp(url.searchParams.get('id'), 1, 1, 50);
    const minimum = clamp(url.searchParams.get('delayMin'), 300, 0, 5000);
    const maximum = Math.max(minimum, clamp(url.searchParams.get('delayMax'), 500, 0, 5000));
    const delayMs = minimum + ((id * 37 + (kind === 'comments' ? 83 : 0)) % (maximum - minimum + 1));
    const failing = id === Number(url.searchParams.get('failAt'));
    const failure = url.searchParams.get('failure') || '461';
    const record = { id, kind, url: url.href, delayMs, startedAt: Date.now() };
    requests.push(record);
    if (requests.length > 2000) requests.shift();
    const timer = setTimeout(() => {
      timers.delete(timer);
      const status = failing && failure === '461' ? 461 : 200;
      record.status = status;
      record.finishedAt = Date.now();
      if (status === 461) return send(461, { code: 461, message: '访问频繁' });
      if (failing) return send(200, { challenge: failure });
      if (kind === 'detail') return send(200, {
        id, title: `Fixture note ${id}`,
        paragraph: `First paragraph ${id}: a bounded summary of a sample note. ${id % 2 ? 'A pleasant result worth recommending.' : 'A disappointing result with room for improvement.'}`
      });
      return send(200, { id, comments: [id % 2 ? `Comment ${id}: helpful, thank you.` : `Comment ${id}: this needs improvement.`, `Comment ${id}: another first-page reply.`] });
    }, delayMs);
    timers.add(timer);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/`, requests,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fixture = await startCollectionFixture({ port: Number(process.env.PORT) || 0 });
  console.log(JSON.stringify({ url: fixture.url }));
  const stop = async () => { await fixture.close(); process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
