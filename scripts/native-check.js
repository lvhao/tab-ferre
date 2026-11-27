import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { client } from '../src/client.js';
import { secret } from '../src/config.js';
import { ensureRunning } from '../src/service.js';

const bootstrap = client(), first = client(secret()), other = client(secret());
const port = 17374, address = `127.0.0.1:${port}`, site = `http://${address}`;
const nonce = randomUUID(), stamp = randomUUID(), storageMark = randomUUID();
const gate = `/${nonce}`, visibility = new Map(), steps = [];
const started = Date.now();
let ordinary, sawFocus = false, sampling = true;
function pass(name) { steps.push(name); console.log(`✓ ${name}`); }
async function eventually(check, description, seconds = 40) {
  let last;
  for (let count = 0; count < seconds * 4; count++) {
    try { const value = await check(); if (value) return value; }
    catch (error) { last = error.message; }
    await wait(250);
  }
  throw new Error(`${description} 超时${last ? `：${last}` : ''}`);
}
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  const path = req.url;
  if (req.headers.host !== address || (req.headers.origin && req.headers.origin !== site) || !path.startsWith(gate)) { res.writeHead(403); return res.end(); }
  const html = content => {
    res.setHeader('Content-Type','text/html;charset=utf-8');
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>TabFerre 原生验收</title><main>${content}</main></html>`);
  };
  if (req.method === 'POST' && path === `${gate}/login` && req.headers.origin === site) {
    res.setHeader('Set-Cookie', `tab-ferre_check=${stamp}; Path=${gate}/; HttpOnly; SameSite=Lax; Max-Age=600`);
    return html(`<h1>测试登录已建立</h1><p>现在切回终端或编辑器。等待终端提示后再打开 Viewer，不要切换 Chrome 标签。</p><script>
      const key='tab-ferre.check.${nonce}'; localStorage.setItem(key,'${storageMark}');
      let sequence=0,gains=0,finished=false;
      const timer=setInterval(report,1000);
      function stop(){finished=true;clearInterval(timer);localStorage.removeItem(key)}
      function report(){if(!finished)fetch('${gate}/ordinary',{method:'POST',headers:{'x-sequence':String(++sequence),'x-gains':String(gains),'x-focused':String(document.hasFocus())}}).then(response=>{if(response.status!==204)stop()}).catch(stop)}
      window.addEventListener('focus',()=>{gains++;report()});window.addEventListener('blur',report);
      window.addEventListener('pagehide',stop);report();
    </script>`);
  }
  if (req.method === 'GET' && path === gate) return html(`<h1>原生 Chrome 验收</h1><p>只使用临时测试 Cookie；不会读取你的账号。</p><form method="POST" action="${gate}/login"><button>建立测试登录，开始验收</button></form>`);
  if (req.headers.cookie?.split('; ').includes(`tab-ferre_check=${stamp}`)) {
    if (req.method === 'POST' && path === `${gate}/ordinary` && req.headers.origin === site) {
      const sequence = Number(req.headers['x-sequence']), gains = Number(req.headers['x-gains']), focused = req.headers['x-focused'] === 'true';
      if (Number.isSafeInteger(sequence) && Number.isSafeInteger(gains) && sequence > (ordinary?.sequence || 0)) {
        sawFocus ||= focused;
        ordinary = { sequence, gains, focused };
      }
      res.writeHead(sampling ? 204 : 205); return res.end();
    }
    if (req.method === 'POST' && path === `${gate}/seen` && req.headers.origin === site) {
      const id = req.headers['x-tab'], state = req.headers['x-visibility'];
      if (['first','second'].includes(id) && ['hidden','visible'].includes(state)) visibility.get(id)?.push(state);
      res.writeHead(204); return res.end();
    }
    const id = path.slice(gate.length + 1);
    if (req.method === 'GET' && ['first','second'].includes(id)) {
      return html(`<h1>已登录：${id}</h1><p id="storage"></p><label>检索词<input></label><button id="search">检索</button><p id="result">未检索</p><script>
      document.querySelector('#storage').textContent=localStorage.getItem('tab-ferre.check.${nonce}')==='${storageMark}'?'已复用本地存储':'未复用本地存储';
      function report(){fetch('${gate}/seen',{method:'POST',headers:{'x-tab':'${id}','x-visibility':document.visibilityState}})}
      document.addEventListener('visibilitychange',report);report();
      document.querySelector('#search').onclick=()=>document.querySelector('#result').textContent=document.querySelector('input').value;</script>`);
    }
  }
  res.writeHead(404); res.end('Test login missing or route not found');
});
const owned = [];
async function check() {
  let status = await ensureRunning(bootstrap);
  for (let attempt = 0; !status.extension && attempt < 12; attempt++) {
    await wait(250);
    status = await bootstrap('status');
  }
  assert.ok(status.extension, '原生扩展未连接；请运行 npm start，加载输出的本机扩展目录。');
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  console.log(`用日常 Chrome 的普通标签打开：\n${site}${gate}\n点击网页的「建立测试登录」。看到成功页后切回终端或编辑器。五分钟内完成即可。`);
  await eventually(() => sawFocus && ordinary && !ordinary.focused, '等待普通标签完成登录并让出输入焦点', 300);
  const initialGains = ordinary.gains;
  for (const [call, name] of [[first,'first'],[other,'second']]) {
    visibility.set(name, []);
    const session = await call('open', null, { url: `${site}${gate}/${name}`, name: `验收 ${name}` });
    owned.push([call, session.id]);
    await eventually(async () => {
      const { nodes } = await call('snapshot',session.id);
      return nodes.some(node => node.role === 'heading' && node.name === `已登录：${name}`) && nodes.some(node => node.name === '已复用本地存储');
    }, '原生登录与本地存储复用');
  }
  pass('两个独立沙箱标签均复用了普通标签的 HttpOnly 测试登录和 localStorage 标记');
  const id = owned[0][1], second = owned[1][1];
  await assert.rejects(other('snapshot',id), /Unknown session/);
  const snap = await first('snapshot',id);
  await first('fill',id,{ ref:snap.nodes.find(node => node.role === 'textbox').ref, text:'验收完成' });
  await first('click',id,{ ref:snap.nodes.find(node => node.role === 'button').ref });
  assert.ok((await first('snapshot',id)).nodes.some(node => node.name === '验收完成'));
  const shot = await first('screenshot',id);
  assert.ok(shot.data.length > 100 && Buffer.from(shot.data,'base64').readUInt16BE() === 0xffd8);
  for (const [call, ownedId] of owned) await eventually(async () => (await call('inspect',ownedId)).frames.length >= 2, '独立录屏');
  const lastHeartbeat = ordinary.sequence;
  await eventually(() => ordinary.sequence > lastHeartbeat, '等待普通页面回报最终焦点状态', 90);
  assert.ok(!ordinary.focused && ordinary.gains === initialGains, '后台操作期间普通 Chrome 页面重新获得了输入焦点');
  for (const seen of visibility.values()) assert.ok(seen.includes('hidden') && !seen.includes('visible'), '后台阶段标签曾可见或没有可见性证据');
  sampling = false;
  pass('跨会话访问被拒绝；检索、截图和独立录屏期间两个沙箱标签保持隐藏，普通页面未重新获得输入焦点');
  console.log('现在打开 Viewer，在「验收 first」点击「人工接管」。保持接管，等待下一条提示。');
  await eventually(async () => (await first('inspect',id)).mode === 'human', '等待 Viewer 接管', 180);
  await assert.rejects(first('click',id,{ ref:snap.nodes.find(node => node.role === 'button').ref }), /not under agent control/);
  const count = (await first('inspect',id)).frameCount;
  await wait(2000);
  assert.equal((await first('inspect',id)).frameCount, count);
  await other('snapshot',second);
  pass('接管期间原 Agent 不可写、该标签停录，另一标签仍可用');
  console.log('点击页面边缘浮动入口中的「交还 Agent」，随后在 Viewer 试播已录帧。');
  await eventually(async () => (await first('inspect',id)).mode === 'agent', '等待页面交还', 180);
  assert.ok((await first('snapshot',id)).nodes.length);
  pass('页面交还后 Agent 可继续查询');
  console.log(JSON.stringify({ passed: steps, elapsedMs: Date.now() - started }, null, 2));
}
try { await check(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  for (const [call, id] of owned) {
    try { await call('close',id); } catch { console.error(`未关闭 ${id}；请人工检查标签。`); }
  }
  server.close(); server.closeAllConnections();
}
