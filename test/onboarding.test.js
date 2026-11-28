import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';
import { chromeFixture } from './chrome-fixture.js';

const exec = promisify(execFile);
async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) { if (await check()) return; await wait(50); }
  throw new Error('Timed out waiting for onboarding');
}
function refused(port, origin, code) {
  return new Promise((resolve, reject) => {
    const peer = new WebSocket(`ws://127.0.0.1:${port}/bridge`, { origin });
    peer.on('open', () => peer.send(JSON.stringify({ type: 'enroll', code })));
    peer.on('error', reject);
    peer.on('close', resolve);
  });
}
test('one command prepares the extension, persists enrollment before connecting, and wakes on demand', async context => {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-setup-')), probe = createServer();
  await new Promise(resolve => probe.listen(0,'127.0.0.1',resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const env = { ...process.env, TAB_FERRE_HOME: home, TAB_FERRE_PORT: String(port), TAB_FERRE_RESIDENT: 'off' };
  const node = async (...args) => (await exec(process.execPath,args,{ env })).stdout;
  const cli = (...args) => node('bin/tab-ferre.js',...args);
  const dir = join(home, 'chrome-extension'), file = name => join(dir,name);
  let fixture, mcp;
  context.after(async () => {
    await mcp?.close(); await fixture?.close(); await cli('stop').catch(() => {});
    rmSync(home,{ recursive:true,force:true });
  });
  const output = await node('scripts/start.js');
  assert.ok(output.includes(dir));
  const ticket = JSON.parse(readFileSync(file('setup.json'))), manifest = JSON.parse(readFileSync(file('manifest.json')));
  assert.equal(ticket.port,port); assert.ok(ticket.code && !output.includes(ticket.code));
  assert.ok(!output.includes('允许当前站点'));
  assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*']);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(statSync(dir).mode & 0o777,0o700);
  assert.equal(statSync(file('setup.json')).mode & 0o777,0o600);
  for (const name of ['worker.js','connection.js','errors.js','managed-tabs.js','native-page.js'])
    assert.equal(readFileSync(file(name),'utf8'),readFileSync(new URL(`../extension/${name}`,import.meta.url),'utf8'));
  const id = [...createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest().subarray(0,16)]
    .map(byte => String.fromCharCode(97 + (byte >> 4),97 + (byte & 15))).join('');
  const origin = `chrome-extension://${id}`;
  assert.equal(await refused(port,`chrome-extension://${'a'.repeat(32)}`,ticket.code),1008);
  assert.equal(await refused(port,origin,'wrong'),1008);
  fixture = chromeFixture({ origin, configWriteDelay:50, fetchResource: async url => {
    assert.equal(url,`${origin}/setup.json`);
    return { ok:true,json:async () => JSON.parse(readFileSync(file('setup.json'))) };
  } });
  await until(async () => JSON.parse(await cli('status')).extension);
  assert.equal(JSON.parse(readFileSync(file('setup.json'))).code,undefined);
  const paired = JSON.parse(readFileSync(join(home,'extension.json')));
  assert.equal(paired.origin,origin);
  const pid = JSON.parse(await cli('status')).pid;
  const again = await node('scripts/start.js');
  assert.ok(again.includes('无需重新配对'));
  assert.equal(JSON.parse(await cli('status')).pid,pid);
  assert.equal(JSON.parse(readFileSync(file('manifest.json'))).key,manifest.key);
  const renewed = JSON.parse(readFileSync(file('setup.json')));
  assert.equal(await refused(port,origin,renewed.code),1008);
  assert.equal(JSON.parse(readFileSync(join(home,'extension.json'))).key,paired.key);
  await cli('stop');
  await until(async () => { try { await cli('status'); return false; } catch { return true; } });
  mcp = new Client({ name:'onboarding-check',version:'1' });
  await mcp.connect(new StdioClientTransport({ command:process.execPath, args:['bin/tab-ferre.js','mcp'], env }));
  const result = await mcp.callTool({ name:'tab_ferre_open',arguments:{ url:'https://fixture.test', name:'接入检查', new_round:true } });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(JSON.parse(result.content[0].text).mode,'agent');
  for (const url of ['https://another.test', 'http://127.0.0.1:17374']) {
    const opened = await mcp.callTool({ name:'tab_ferre_open', arguments:{ url, name:'接入检查' } });
    assert.ok(!opened.isError, opened.content[0].text);
    const session = JSON.parse(opened.content[0].text).id;
    assert.ok(!(await mcp.callTool({ name:'tab_ferre_snapshot', arguments:{ session } })).isError);
    assert.ok(!(await mcp.callTool({ name:'tab_ferre_close', arguments:{ session } })).isError);
  }
  assert.ok(!(await mcp.callTool({ name:'tab_ferre_round_end', arguments:{} })).isError);
  assert.notEqual(JSON.parse(await cli('status')).pid,pid);
  await fixture.close(); fixture = null;
  await until(async () => !JSON.parse(await cli('status')).extension);
  assert.equal(await refused(port,origin,ticket.code),1008);
  await cli('stop');
  await until(async () => { try { await cli('status'); return false; } catch { return true; } });
  assert.deepEqual(JSON.parse(await cli('list')),[]);
});

test('popup shows connection status without setup fields or site authorization', async () => {
  const read = name => readFileSync(new URL(`../extension/${name}`,import.meta.url),'utf8');
  const dom = new JSDOM(read('options.html'),{ runScripts:'outside-only' });
  try {
    const win = dom.window;
    let state = { connected:true }, refresh;
    win.chrome = { runtime:{ sendMessage:async () => state } };
    win.setInterval = callback => { refresh = callback; };
    win.eval(read('options.js'));
    await until(() => win.document.getElementById('state').textContent === '已连接本机服务');
    assert.equal(win.document.querySelectorAll('input, form, details').length, 0);
    assert.doesNotMatch(win.document.body.textContent, /配对码|Daemon 端口|授权站点/);
    state = { connected:false, hint:'请运行 npm start，再重新加载扩展。' };
    await refresh();
    assert.equal(win.document.getElementById('state').textContent, state.hint);
    win.chrome.runtime.sendMessage = async () => { throw new Error('Extension context invalidated'); };
    await refresh();
    assert.match(win.document.getElementById('state').textContent, /重新打开/);
  } finally { dom.window.close(); }
});
