import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { JSDOM } from 'jsdom';
import { chromeFixture } from './chrome-fixture.js';

const exec = promisify(execFile);
async function until(predicate) {
  for (let count = 0; count < 100; count++) { if (await predicate()) return; await delay(65); }
  throw new Error('Condition not met');
}
test('local daemon, real extension code against Chrome API fixture, CLI, Viewer RPC and two MCP clients', async context => {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-test-')), probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  const env = {
    ...process.env, TAB_FERRE_PORT: String(port), TAB_FERRE_HOME: home, TAB_FERRE_RESIDENT: 'off',
    TAB_FERRE_LEASE_MS: '1000', TAB_FERRE_HEARTBEAT_MS: '100', TAB_FERRE_SESSION_IDLE_MS: '1200',
    TAB_FERRE_ROUND_IDLE_MS: '1200',
    TAB_FERRE_MAX_TABS_PER_OWNER: '3', TAB_FERRE_COMMAND_TIMEOUT_MS: '2000'
  };
  const base = `http://127.0.0.1:${port}`;
  const cli = async (...args) => (await exec(process.execPath, ['bin/tab-ferre.js', ...args], { env })).stdout.trim();
  const cliAs = async (owner, ...args) =>
    (await exec(process.execPath, ['bin/tab-ferre.js', ...args], { env: { ...env, TAB_FERRE_OWNER: owner } })).stdout.trim();
  const clients = [];
  let fixture;
  context.after(async () => {
    for (const client of clients) await client.close();
    await fixture?.close(); await cli('stop').catch(() => {}); rmSync(home, { recursive: true, force: true });
  });
  let viewer, first, second, original, mcpSession;
  async function view(action, session, args) {
    return fetch(`${base}/rpc`, { method: 'POST', headers: { authorization: `Bearer ${viewer}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, session, args }) });
  }
  async function owned(owner, action, session, args = {}) {
    const { client } = JSON.parse(readFileSync(join(home, 'keys.json')));
    return fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${client}`, 'x-tab-ferre-owner': owner, 'content-type': 'application/json' },
      body: JSON.stringify({ action, session, args })
    });
  }
  await context.test('start, lock down local RPC and enroll the prepared extension', async () => {
    const status = JSON.parse(await cli('start')); assert.equal(status.extension, false);
    assert.equal(JSON.parse(await cli('start')).pid, status.pid);
    assert.equal(statSync(join(home, 'keys.json')).mode & 0o777, 0o600);
    assert.equal((await fetch(`${base}/rpc`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(base, { headers: { Origin: 'https://another.test' } })).status, 403);
    assert.match(await (await fetch(base)).text(), /会话观察台/);
    viewer = new URL(await cli('viewer')).hash.slice(1);
    await cli('setup');
    const dir = join(home,'chrome-extension');
    const ticket = JSON.parse(readFileSync(join(dir,'setup.json')));
    fixture = chromeFixture({ origin:ticket.origin, commandTimeouts:{ normal:3000, heavy:3000, wait:3000, observe:3000 }, fetchResource:async () => ({
      ok:true, json:async () => JSON.parse(readFileSync(join(dir,'setup.json')))
    }) });
    await until(async () => JSON.parse(await cli('status')).extension);
  });
  await context.test('concurrent first opens share a group without focusing either tab', async () => {
    const group = fixture.chrome.tabs.group;
    let release, announce;
    const entered = new Promise(resolve => { announce = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    fixture.chrome.tabs.group = async options => { announce(); await held; return group(options); };
    const pending = [cli('open','https://fixture.test/one')];
    try {
      await entered;
      pending.push(cli('open','https://fixture.test/two'));
      await until(() => fixture.tabs.size === 2);
      release();
      await Promise.all(pending);
      const tabs = [...fixture.tabs.values()];
      assert.equal(new Set(tabs.map(tab => tab.groupId)).size, 1);
      assert.ok(tabs.every(tab => !tab.active && tab.groupId >= 0));
      assert.deepEqual(fixture.focus, []);
    } finally {
      release(); fixture.chrome.tabs.group = group;
      for (const session of await Promise.all(pending)) await cli('close',JSON.parse(session).id);
    }
  });
  await context.test('open new sites without setup, background grouped tabs and stable refs', async () => {
    const added = JSON.parse(await cli('open', 'https://another.test')).id;
    await cli('close', added);
    await assert.rejects(cli('open', base), /Viewer/);
    const contains = fixture.chrome.permissions.contains;
    try {
      fixture.chrome.permissions.contains = async () => false;
      await assert.rejects(cli('open', 'https://restricted.test'), /网站访问权限/);
    } finally { fixture.chrome.permissions.contains = contains; }
    first = JSON.parse(await cli('open', 'https://fixture.test', 'First')).id;
    second = JSON.parse(await cli('open', 'https://fixture.test/second')).id;
    const tabs = [...fixture.tabs.values()];
    assert.ok(tabs.every(tab => tab.active === false && tab.groupId === tabs[0].groupId));
    assert.deepEqual(fixture.focus, []);
    original = JSON.parse(await cli('snapshot', first));
    assert.deepEqual(JSON.parse(await cli('snapshot', first)), original);
    const query = original.nodes.find(node => node.role === 'textbox');
    assert.equal(query.name, 'Query');
    await cli('fill', first, query.ref, 'A private query');
    await cli('click', first, original.nodes.find(node => node.role === 'button').ref);
    assert.match(await cli('snapshot', first), /A private query/);
    await assert.rejects(cli('click', second, query.ref), /Stale/);
    await assert.rejects(cli('navigate', first, 'https://other.test'), /outside/);
    assert.doesNotMatch(JSON.stringify(JSON.parse(await cli('inspect', first)).logs), /private query/);
    const third = JSON.parse(await cli('open', 'https://fixture.test/third')).id;
    await assert.rejects(cli('open', 'https://fixture.test/fourth'), /already has 3 active tabs/);
    await cli('close', third);
    const listed = JSON.parse(await cli('list'));
    assert.deepEqual(listed.map(item => item.id),
      [...listed].sort((left, right) => right.created - left.created).map(item => item.id));

    const closeOwner = 'd'.repeat(32);
    const closeFirst = JSON.parse(await cliAs(closeOwner, 'open', 'https://fixture.test/close-first')).id;
    const closeSecond = JSON.parse(await cliAs(closeOwner, 'open', 'https://fixture.test/close-second')).id;
    assert.deepEqual(JSON.parse(await cliAs(closeOwner, 'close')), { closed: 2, failed: 0 });
    for (const session of [closeFirst, closeSecond])
      assert.equal((await (await view('inspect', session)).json()).mode, 'closed');
  });
  await context.test('owner limits, close-all and expired leases reclaim tabs', async () => {
    const owner = 'a'.repeat(32), sessions = [];
    for (let index = 0; index < 3; index++) {
      assert.equal((await owned(owner, 'heartbeat', null)).status, 200);
      const response = await owned(owner, 'open', null, { url: `https://fixture.test/owned-${index}`, name: '' });
      assert.equal(response.status, 200);
      sessions.push(JSON.parse(await response.text()).id);
    }
    assert.equal((await owned(owner, 'heartbeat', null)).status, 200);
    const limited = await owned(owner, 'open', null, { url: 'https://fixture.test/owned-fourth', name: '' });
    assert.equal(limited.status, 409);
    assert.equal((await limited.json()).code, 'QUOTA_EXCEEDED');
    const released = await owned(owner, 'release', null);
    assert.equal(released.status, 200);
    assert.deepEqual(await released.json(), { closed: 3, failed: 0 });
    for (const session of sessions) assert.equal((await (await view('inspect', session)).json()).mode, 'closed');

    const abandoned = 'b'.repeat(32);
    assert.equal((await owned(abandoned, 'heartbeat', null)).status, 200);
    const response = await owned(abandoned, 'open', null, { url: 'https://fixture.test/abandoned', name: '' });
    const abandonedSession = JSON.parse(await response.text()).id;
    await until(async () => (await (await view('inspect', abandonedSession)).json()).mode === 'closed');
    assert.equal((await (await view('inspect', abandonedSession)).json()).logs.at(-1).action, 'auto-close');

    const idleOwner = 'c'.repeat(32);
    assert.equal((await owned(idleOwner, 'heartbeat', null)).status, 200);
    const idleResponse = await owned(idleOwner, 'open', null, { url: 'https://fixture.test/idle', name: '' });
    const idleSession = JSON.parse(await idleResponse.text()).id;
    for (let count = 0; count < 8; count++) {
      await delay(200);
      assert.equal((await owned(idleOwner, 'heartbeat', null)).status, 200);
    }
    await until(async () => (await (await view('inspect', idleSession)).json()).mode === 'closed');
    const idleLog = (await (await view('inspect', idleSession)).json()).logs.at(-1);
    assert.deepEqual([idleLog.action, idleLog.outcome], ['auto-close', 'round-idle']);
    await owned(idleOwner, 'release', null);
  });
  await context.test('new_round closes the previous round and starts a new group', async () => {
    const owner = 'e'.repeat(32);
    const firstRound = JSON.parse(await cliAs(owner, 'open', 'https://fixture.test/round-one', '第一轮', '--new-round'));
    const joined = JSON.parse(await cliAs(owner, 'open', 'https://fixture.test/round-two', '子任务'));
    assert.equal(joined.roundId, firstRound.roundId);
    assert.equal(joined.round, '第一轮');
    const secondRound = JSON.parse(await cliAs(owner, 'open', 'https://fixture.test/round-three', '第二轮', '--new-round'));
    assert.notEqual(secondRound.roundId, firstRound.roundId);
    assert.equal(secondRound.round, '第二轮');
    await until(async () => (await (await view('inspect', firstRound.id)).json()).mode === 'closed');
    await until(async () => (await (await view('inspect', joined.id)).json()).mode === 'closed');
    assert.equal((await (await view('inspect', secondRound.id)).json()).mode, 'agent');
    assert.ok(fixture.groups.some(group => group.title === '✨️ 第二轮'));
    assert.deepEqual(JSON.parse(await cliAs(owner, 'round-end')), { closed: 1, kept: 0, failed: 0 });
  });
  await context.test('round_end ungroups human-held tabs instead of closing them', async () => {
    const owner = 'f'.repeat(32);
    const opened = JSON.parse(await cliAs(owner, 'open', 'https://fixture.test/human-round', '人工接管', '--new-round'));
    await cliAs(owner, 'handoff', opened.id);
    await until(async () => (await (await view('inspect', opened.id)).json()).mode === 'human');
    assert.deepEqual(JSON.parse(await cliAs(owner, 'round-end')), { closed: 0, kept: 1, failed: 0 });
    const info = await (await view('inspect', opened.id)).json();
    assert.equal(info.mode, 'human');
    assert.equal(info.roundEnded, true);
    const tab = [...fixture.tabs.values()].find(item => item.url.endsWith('/human-round'));
    assert.equal(tab.groupId, -1);
    await view('resume', opened.id);
    await until(async () => (await (await view('inspect', opened.id)).json()).mode === 'agent');
    await cliAs(owner, 'close', opened.id);
  });
  await context.test('a tab closed outside TabFerre is marked external', async () => {
    const owner = 'g'.repeat(32);
    const opened = JSON.parse(await cliAs(owner, 'open', 'https://fixture.test/external-close', '外部关闭', '--new-round'));
    const tab = [...fixture.tabs.values()].find(item => item.url.endsWith('/external-close'));
    await fixture.chrome.tabs.remove(tab.id);
    await until(async () => (await (await view('inspect', opened.id)).json()).closedReason === 'external');
    assert.equal((await (await view('inspect', opened.id)).json()).mode, 'closed');
  });
  await context.test('core parity actions work through CLI and daemon', async () => {
    const tab = [...fixture.tabs.values()][0];
    tab.dom.window.document.querySelector('input').placeholder = 'Search query';
    tab.dom.window.document.querySelector('input').dataset.testid = 'query-field';
    const checkbox = tab.dom.window.document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('aria-label', 'Remember');
    tab.dom.window.document.body.append(checkbox);
    const link = tab.dom.window.document.createElement('a');
    link.href = '/child';
    link.textContent = 'Child page';
    tab.dom.window.document.body.append(link);
    const scoped = JSON.parse(await cli('snapshot', first, '--selector', 'button'));
    assert.ok(scoped.nodes.some(node => node.role === 'button'));
    assert.ok(!scoped.nodes.some(node => node.role === 'textbox'));
    const snap = JSON.parse(await cli('snapshot', first));
    const button = snap.nodes.find(node => node.role === 'button').ref;
    const input = snap.nodes.find(node => node.role === 'textbox').ref;
    assert.equal(JSON.parse(await cli('read', first)).readyState, 'complete');
    assert.equal(JSON.parse(await cli('get', first, 'url')).value, 'https://fixture.test/');
    assert.equal(JSON.parse(await cli('get', first, 'text', button)).value, 'Read');
    assert.equal(JSON.parse(await cli('get', first, 'text', '--selector', 'button')).value, 'Read');
    assert.equal(JSON.parse(await cli('get', first, 'count', 'button')).value, 1);
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    assert.equal(JSON.parse(await cli('is', first, 'visible', button)).value, true);
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    assert.equal(JSON.parse(await cli('wait', first, 'text', 'Research desk', '--timeout', '500')).ok, true);
    assert.equal(JSON.parse(await cli('wait', first, 'ref', button, '--state', 'visible', '--timeout', '500')).ok, true);
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    assert.equal(JSON.parse(await cli('find', first, 'label', 'Query', 'text')).value, '');
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    assert.equal(JSON.parse(await cli('find', first, 'placeholder', 'Search', 'text')).value, '');
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    assert.equal(JSON.parse(await cli('find', first, 'testid', 'query-field', 'focus')).ok, true);
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    await cli('keyboard', first, 'inserttext', 'typed');
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    await cli('type', first, input, ' more');
    assert.equal(tab.dom.window.document.querySelector('input').value, 'A private query more');
    const checked = JSON.parse(await cli('snapshot', first)).nodes.find(node => node.role === 'checkbox');
    await cli('check', first, checked.ref);
    assert.equal(tab.dom.window.document.querySelector('input[type=checkbox]').checked, true);
    await cli('uncheck', first, checked.ref);
    assert.equal(tab.dom.window.document.querySelector('input[type=checkbox]').checked, false);
    await cli('tap', first, button);
    const childLink = JSON.parse(await cli('snapshot', first)).nodes.find(node => node.role === 'link' && node.name === 'Child page');
    const child = JSON.parse(await cli('click', first, childLink.ref, '--new-tab'));
    assert.equal(child.newTabUrl, 'https://fixture.test/child');
    assert.equal(child.newTab.origin, 'https://fixture.test');
    assert.ok(fixture.commands.some(call =>
      call.method === 'Page.navigate' && call.args.referrer === 'https://fixture.test/'));
    await cli('close', child.newTab.id);
    await cli('press', first, 'Tab');
    await cli('mouse', first, 'move', '20', '30');
    await cli('mouse', first, 'wheel', '10', '2');
    await cli('scroll', first, '12', '3');
    assert.ok(fixture.inputs.some(call => call.method === 'Input.insertText'));
    assert.ok(fixture.inputs.some(call => call.method === 'Input.dispatchMouseEvent'));
    await cli('keep-live', first, 'on');
    assert.equal(JSON.parse(await cli('inspect', first)).keepLive, true);
    const keptLink = JSON.parse(await cli('snapshot', first)).nodes.find(node => node.role === 'link' && node.name === 'Child page');
    const keptChild = JSON.parse(await cli('click', first, keptLink.ref, '--new-tab'));
    assert.equal(JSON.parse(await cli('inspect', keptChild.newTab.id)).keepLive, true);
    await cli('close', keptChild.newTab.id);
    await cli('set', first, 'viewport', '800', '600', '2');
    await cli('set', first, 'media', 'dark', 'reduced-motion');
    await cli('set', first, 'geo', '12.3', '45.6');
    await cli('set', first, 'offline', 'on');
    await cli('set', first, 'headers', '{"X-Test":"yes"}');
    await cli('set', first, 'credentials', 'user', 'pass');
    const settings = JSON.parse(await cli('inspect', first)).settings;
    assert.equal(settings.viewport.width, 800);
    assert.equal(settings.media.features[0].value, 'dark');
    assert.equal(settings.geolocation.latitude, 45.6);
    assert.equal(settings.network.offline, true);
    assert.equal(settings.headers['X-Test'], 'yes');
    assert.equal(settings.headers.Authorization, '[redacted]');
    fixture.chrome.debugger.onEvent.fire({ tabId:tab.id }, 'Runtime.consoleAPICalled', { type:'log', args:[{ value:'hello' }] });
    fixture.chrome.debugger.onEvent.fire({ tabId:tab.id }, 'Runtime.exceptionThrown', {
      exceptionDetails:{ text:'boom', url:tab.url, lineNumber:1, columnNumber:2 }
    });
    assert.equal(JSON.parse(await cli('console', first)).console[0].args[0], 'hello');
    assert.equal(JSON.parse(await cli('errors', first)).errors[0].text, 'boom');
    await cli('console', first, '--clear');
    await cli('errors', first, '--clear');
    assert.deepEqual(JSON.parse(await cli('inspect', first)).console, []);
    assert.deepEqual(JSON.parse(await cli('inspect', first)).errors, []);
    fixture.chrome.debugger.onEvent.fire({ tabId:tab.id }, 'Page.javascriptDialogOpening', {
      type:'confirm', message:'Continue?'
    });
    assert.equal(JSON.parse(await cli('dialog', first, 'status')).dialog.message, 'Continue?');
    assert.equal(JSON.parse(await cli('dialog', first, 'accept')).accepted, true);
    const png = join(home, 'full.png'), pdf = join(home, 'page.pdf');
    await cli('screenshot', first, png, '--full', '--format', 'png', '--annotated');
    await cli('pdf', first, pdf);
    assert.equal(readFileSync(png).subarray(0, 8).toString('base64'), 'iVBORw0KGgo=');
    assert.ok(readFileSync(pdf).length > 0);
    await cli('keep-live', first, 'off');
    await cli('set', first, 'offline', 'off');
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'agent');
    assert.deepEqual(fixture.focus, []);
  });
  await context.test('real stdio MCP negotiation, owner isolation and pinned skill execution', async () => {
    for (let count = 0; count < 2; count++) {
      const client = new Client({ name: 'verification', version: '1' });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: ['bin/tab-ferre.js','mcp'], env }));
      clients.push(client);
    }
    const [agent, other] = clients;
    assert.ok((await agent.listTools()).tools.some(tool => tool.name === 'tab_ferre_snapshot'));
    const tool = (client, name, args) => client.callTool({ name: `tab_ferre_${name}`, arguments: args });
    const opened = JSON.parse((await tool(agent, 'open', {
      url: 'https://fixture.test', name: '查阅资料', new_round: true
    })).content[0].text);
    mcpSession = opened.id;
    assert.equal(opened.round, '查阅资料');
    assert.ok(opened.roundId);
    assert.ok(fixture.groups.some(group => group.title === '✨️ 查阅资料'));
    assert.deepEqual(JSON.parse((await tool(other, 'list', {})).content[0].text), []);
    assert.ok((await tool(other, 'snapshot', { session: mcpSession })).isError);
    assert.ok((await tool(agent, 'snapshot', { session: first })).isError);
    assert.ok(!(await tool(agent, 'run_skill', { skill: 'tab-ferre@1.0.0', session: mcpSession })).isError);
    assert.equal((await tool(agent, 'screenshot', { session: mcpSession })).content[0].type, 'image');
    assert.equal((await tool(agent, 'screenshot', { session:mcpSession, format:'png' })).content[0].mimeType, 'image/png');
    assert.equal(JSON.parse((await tool(agent, 'read', { session:mcpSession })).content[0].text).readyState, 'complete');
    assert.equal(JSON.parse((await tool(agent, 'get', { session:mcpSession, kind:'url' })).content[0].text).value,
      'https://fixture.test/');
    assert.equal(JSON.parse((await tool(agent, 'wait', {
      session:mcpSession, condition:'text', value:'Research desk', timeout:500
    })).content[0].text).ok, true);
    assert.equal(JSON.parse((await tool(agent, 'find', {
      session:mcpSession, by:'role', value:'button', action:'text'
    })).content[0].text).value, 'Read');
    assert.ok((await tool(agent, 'run_skill', { skill: '../outside.yaml', session: mcpSession })).isError);
    const sibling = JSON.parse((await tool(agent, 'open', {
      url: 'https://fixture.test/round-sibling', name: '子任务'
    })).content[0].text);
    assert.equal(sibling.roundId, opened.roundId);
    assert.equal(sibling.round, '查阅资料');
    const ended = JSON.parse((await tool(agent, 'round_end', {})).content[0].text);
    assert.equal(ended.failed, 0);
    assert.ok(ended.closed >= 2);
    assert.equal(JSON.parse((await tool(agent, 'list', {})).content[0].text)
      .filter(item => item.mode !== 'closed').length, 0);
    await agent.close();
    clients.splice(clients.indexOf(agent), 1);
    await until(async () => (await (await view('inspect', mcpSession)).json()).mode === 'closed');
  });
  await context.test('local YAML workflow resolves semantic refs and stops on ambiguity before acting', async () => {
    mkdirSync(join(home, 'skills'));
    const path = join(home, 'skills', 'sample.yaml');
    const manifest = `name: sample\nversion: 1.2.0\ndescription: test\nsteps:\n  - fill: {role: textbox, name: Query, text: SkillResult}\n  - click: {role: button, name: Read}\n  - snapshot: {}\n`;
    writeFileSync(path, manifest);
    assert.match(await cli('skill','run','sample@1.2.0',first), /SkillResult/);
    const doc = [...fixture.tabs.values()][0].dom.window.document;
    const duplicate = doc.createElement('button'); duplicate.textContent = 'Read'; doc.body.append(duplicate);
    await assert.rejects(cli('skill','run','sample@1.2.0',first), /step 2.*found 2/);
    duplicate.remove();
    writeFileSync(path, manifest.replace('name: Query', 'name: Missing'));
    await assert.rejects(cli('skill','run','sample@1.2.0',first), /step 1.*found 0/);
    writeFileSync(path, manifest.replace('- snapshot: {}', '- execute: {script: not-supported}'));
    await assert.rejects(cli('skill','run','sample@1.2.0',first), /Unsupported skill/);
  });
  await context.test('background recording, scoped replay, both control entries and stale refs', async () => {
    await until(async () => (await (await view('inspect', first)).json()).frames.length > 0);
    const detail = await (await view('inspect', first)).json();
    const bytes = await (await view('frame', first, { seq: detail.frames[0].seq })).arrayBuffer();
    assert.equal(Buffer.from(bytes).readUInt16BE(), 0xffd8);
    assert.ok(detail.ax.nodes.length);
    assert.equal((await view('click', first, { ref: 'bad' })).status, 403);
    assert.equal((await view('take', first)).status, 200);
    assert.equal(fixture.focus.length, 2);
    const count = (await (await view('inspect', first)).json()).frames.length;
    await assert.rejects(cli('snapshot', first), /not under agent control/);
    await cli('snapshot', second);
    await delay(1550);
    assert.equal((await (await view('inspect', first)).json()).frames.length, count);
    const tab = [...fixture.tabs.values()][0];
    assert.equal((await tab.dom.window.chrome.runtime.sendMessage({ type: 'switch', session: first, expected: 'human' })).mode, 'agent');
    await assert.rejects(cli('click', first, original.nodes.find(node => node.role === 'button').ref), /Stale/);
    assert.equal((await tab.dom.window.chrome.runtime.sendMessage({ type: 'switch', session: first, expected: 'agent' })).mode, 'human');
    assert.equal((await view('resume', first)).status, 200);
    await cli('navigate', first, 'https://fixture.test/new');
    const fresh = JSON.parse(await cli('snapshot', first));
    assert.notEqual(fresh.document, original.document);
    const node = fresh.nodes.find(item => item.role === 'button');
    tab.dom.window.document.querySelector('button').textContent = 'Changed';
    await assert.rejects(cli('click',first,node.ref), /Stale/);
  });
  await context.test('screenshots and recordings hide page controls and restore them even after capture fails', async () => {
    const sendCommand = fixture.chrome.debugger.sendCommand, sendMessage = fixture.chrome.tabs.sendMessage;
    let captures = 0, restored = 0, failCapture = false;
    fixture.chrome.debugger.sendCommand = async (target, method, args) => {
      const { window } = fixture.tabs.get(target.tabId).dom;
      assert.equal(window.getComputedStyle(window.document.documentElement.lastElementChild).visibility, 'hidden');
      if (method === 'Page.captureScreenshot') captures++;
      if (failCapture && method === 'Page.captureScreenshot') throw new Error('Capture failed');
      return sendCommand(target, method, args);
    };
    fixture.chrome.tabs.sendMessage = async (id, msg, options) => {
      const result = await sendMessage(id, msg, options);
      if (msg.action === 'capture-end') {
        const { window } = fixture.tabs.get(id).dom;
        assert.equal(window.document.documentElement.lastElementChild.style.visibility, '');
        restored++;
      }
      return result;
    };
    try {
      await cli('screenshot', first, join(home, 'clean.jpg'));
      const frames = (await (await view('inspect', first)).json()).frames.length;
      await until(async () => (await (await view('inspect', first)).json()).frames.length > frames);
      assert.ok(captures >= 2, 'both explicit screenshots and automatic recordings use the hidden state');
      failCapture = true;
      const before = restored;
      await assert.rejects(cli('screenshot', first, join(home, 'failed.jpg')), /Capture failed/);
      assert.ok(restored > before, 'a failed capture still restores the controls');
    } finally {
      fixture.chrome.debugger.sendCommand = sendCommand;
      fixture.chrome.tabs.sendMessage = sendMessage;
    }
  });
  await context.test('failed native snapshots restore the control dock and keep the session usable', async () => {
    const tab = [...fixture.tabs.values()][0], send = fixture.chrome.debugger.sendCommand;
    fixture.chrome.debugger.sendCommand = async (target, method, args) => {
      if (target.tabId === tab.id && method === 'Accessibility.getFullAXTree') throw new Error('Accessibility unavailable');
      return send(target,method,args);
    };
    try {
      await assert.rejects(cli('snapshot',first),/Accessibility unavailable/);
      assert.equal(tab.dom.window.document.documentElement.lastElementChild.style.visibility,'');
      assert.equal(JSON.parse(await cli('inspect',first)).mode,'agent');
    } finally { fixture.chrome.debugger.sendCommand = send; }
    assert.ok(JSON.parse(await cli('snapshot',first)).nodes.length);
  });
  await context.test('handoff drains an in-flight mutation before granting human control', async () => {
    const tab = [...fixture.tabs.values()][0];
    const ref = JSON.parse(await cli('snapshot',first)).nodes.find(item => item.role === 'textbox').ref;
    const held = tab.cdp.pauseAction('fill');
    try {
      const filling = cli('fill',first,ref,'Before handoff');
      await held.entered;
      await assert.rejects(cli('fill',first,ref,'Unexpected overlap'), /busy/);
      const taking = view('take',first);
      await cli('snapshot',second);
      held.release();
      await filling;
      assert.equal((await taking).status,200);
      assert.equal(tab.dom.window.document.querySelector('input').value,'Before handoff');
      await assert.rejects(cli('fill',first,ref,'After handoff'), /not under agent control/);
      await view('resume',first);
    } finally { held.release(); }
  });
  await context.test('external redirect pauses control and a different origin cannot be resumed', async () => {
    const tab = [...fixture.tabs.values()][0];
    await fixture.chrome.tabs.update(tab.id, { url: 'https://unapproved.test/callback' });
    await until(async () => (await (await view('inspect',first)).json()).mode === 'human');
    assert.equal((await view('resume',first)).status,409);
    await fixture.chrome.tabs.update(tab.id, { url: 'https://fixture.test/return' });
    assert.equal((await view('resume',first)).status,200);
  });
  await context.test('Viewer renders actual RPC history, scrubs frames, switches sessions and gives back control', async () => {
    const dom = new JSDOM(await (await fetch(base)).text(), { url: `${base}/#${viewer}`, runScripts: 'outside-only' });
    try {
      const win = dom.window, element = id => win.document.getElementById(id);
      win.fetch = (path, options) => fetch(new URL(path,base),options);
      win.URL.createObjectURL = () => 'blob:test-frame'; win.URL.revokeObjectURL = () => {};
      win.eval(await (await fetch(`${base}/app.js`)).text());
      await until(() => win.document.querySelector(`[data-id="${first}"]`));
      win.document.querySelector(`[data-id="${first}"]`).click();
      await until(() => element('name').textContent === 'First' && !element('picture').hidden && Number(element('scrub').max) > 0);
      assert.equal(element('control-bar').dataset.mode, 'agent');
      assert.equal(element('controller').textContent, 'Agent 正在操作');
      assert.ok(element('logs').textContent.includes('snapshot'));
      assert.ok(element('tree').textContent.includes('textbox'));
      assert.equal(win.location.hash,'');
      element('scrub').value = 0; element('scrub').dispatchEvent(new win.Event('input'));
      assert.equal(element('mode').textContent,'录制回放');
      element('play').click(); assert.equal(element('play').textContent,'暂停');
      element('play').click(); assert.equal(element('play').textContent,'回放');
      element('live').click(); assert.equal(element('mode').textContent,'实时观察');
      element('control').click();
      await until(() => element('control').textContent === '交还 Agent' && element('picture').hidden);
      assert.equal(element('control-bar').dataset.mode, 'human');
      assert.equal(element('controller').textContent, '你正在控制页面');
      assert.match(element('control-hint').textContent, /画面采集已暂停/);
      element('control').click();
      await until(() => element('mode').textContent === '实时观察');
      win.document.querySelector(`[data-id="${second}"]`).click();
      await until(() => element('name').textContent === 'fixture.test');
      win.fetch = async () => { throw new Error('Connection lost'); };
      await until(() => element('controller').textContent === '连接已断开');
      assert.equal(element('control-bar').dataset.mode, 'offline');
      assert.equal(element('control').disabled, true);
    } finally { dom.window.close(); }
  });
  await context.test('a timed-out bridge command keeps the extension connected', async () => {
    const tab = [...fixture.tabs.values()][0];
    const send = fixture.chrome.debugger.sendCommand;
    fixture.chrome.debugger.sendCommand = async (target,method,args) => {
      if (target.tabId === tab.id && method === 'Input.dispatchKeyEvent') return new Promise(() => {});
      return send(target,method,args);
    };
    try {
      await assert.rejects(cli('press',first,'Tab'),/Bridge timed out/);
      assert.equal(JSON.parse(await cli('status')).extension,true);
    } finally { fixture.chrome.debugger.sendCommand = send; }
    await delay(3200);
    assert.equal(JSON.parse(await cli('press',first,'Tab')).ok,true);
    assert.ok(JSON.parse(await cli('snapshot',first)).nodes.length);
  });
  await context.test('the extension reconnects after a restart even when handing tabs back hangs', async () => {
    const send = fixture.chrome.tabs.sendMessage;
    let hang = true;
    fixture.chrome.tabs.sendMessage = async (id,msg,options) => {
      if (hang && msg.action === 'control' && msg.args?.mode === 'human') return new Promise(() => {});
      return send(id,msg,options);
    };
    try {
      await cli('stop'); await delay(150); await cli('start');
      await until(async () => JSON.parse(await cli('status')).extension);
      assert.equal(JSON.parse(await cli('status')).extension,true);
    } finally {
      hang = false;
      fixture.chrome.tabs.sendMessage = send;
    }
  });
  await context.test('restart retains recordings and reconciles live sessions without reclaiming human control', async () => {
    await cli('stop'); await delay(150); await cli('start');
    await until(async () => JSON.parse(await cli('status')).extension);
    assert.equal(JSON.parse(await cli('inspect', first)).mode, 'human');
    assert.equal((await (await view('inspect', mcpSession)).json()).mode, 'closed');
    await view('resume', second); await cli('close', second);
    assert.equal(JSON.parse(await cli('inspect', second)).mode, 'closed');
    assert.ok(readFileSync(join(home,'sessions',first,'state.json')).length);
  });
  await context.test('an update interrupts the command in flight and replaces the daemon', async () => {
    const owner = 'e'.repeat(32);
    const session = JSON.parse(await cliAs(owner, 'open', 'https://fixture.test/update')).id;
    const tab = [...fixture.tabs.values()].find(item => item.url === 'https://fixture.test/update');
    const input = JSON.parse(await cliAs(owner, 'snapshot', session)).nodes.find(node => node.role === 'textbox').ref;
    const held = tab.cdp.pauseAction('fill');
    const filling = cliAs(owner, 'fill', session, input, 'Before update')
      .then(value => ({ value }), error => ({ error }));
    await held.entered;
    const stopped = await owned(owner, 'shutdown', null);
    assert.equal(stopped.status, 200);
    const body = await stopped.json();
    assert.equal(body.stopped, true);
    assert.equal(body.interrupted, 1);
    held.release();
    const outcome = await filling;
    assert.ok(outcome.error, 'an interrupted command must not report success');
    assert.match(outcome.error.message, /outcome unknown|Extension disconnected|Daemon connection failed/i);
    await until(async () => { try { await cli('status'); return false; } catch { return true; } });
    const restarted = JSON.parse(await cli('start'));
    assert.equal(restarted.online, true);
    await until(async () => JSON.parse(await cli('status')).extension);
  });
});
