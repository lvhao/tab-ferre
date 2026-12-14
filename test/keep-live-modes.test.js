import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { chromeFixture } from './chrome-fixture.js';
import { elementActions, ManagedTabs, WAKE_ACTIONS } from '../extension/managed-tabs.js';
import { createFrameDecoder, encodeFrame } from '../src/framing.js';
import { root } from '../src/config.js';

const run = promisify(execFile);

async function setup(context, options = {}) {
  const host = chromeFixture({ downloads:false, ...options });
  const events = [], connection = { online:true };
  await host.chrome.storage.local.set({ config:{ port:17373 } });
  const tabs = new ManagedTabs(host.chrome, { notify:event => events.push(event), connected:() => connection.online }, options.managed || {});
  context.after(async () => {
    connection.online = false;
    for (const tab of host.tabs.values()) tab.cdp?.resumeAction?.();
    await tabs.handoffAll();
    await host.close();
  });
  return { host, events, connection, tabs };
}
const tabOf = host => [...host.tabs.values()][0];
const emu = host => host.emulation
  .filter(call => call.method !== 'Network.enable')
  .map(call =>
    call.method === 'Page.setWebLifecycleState' ? `lifecycle:${call.args.state}`
      : call.method === 'Emulation.setFocusEmulationEnabled' ? `focus:${call.args.enabled}`
        : call.method);
const modeOf = async (host, id = 'first') => {
  const { bindings = [] } = await host.chrome.storage.session.get('bindings');
  return bindings.find(item => item.id === id)?.keepLiveMode;
};
async function until(check) {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('Managed tab did not settle');
}

test('AC-3 live applies active then focus true once and records the mode', async context => {
  const { host, tabs } = await setup(context);
  const opened = await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'live' });
  assert.deepEqual({ keepLive:opened.keepLive, keepLiveMode:opened.keepLiveMode }, { keepLive:true, keepLiveMode:'live' });
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:true']);
  host.emulation.length = 0;
  assert.deepEqual(await tabs.execute('first', 'keep_live', { mode:'live' }),
    { keepLive:true, keepLiveMode:'live' });
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:true']);
  assert.equal(await modeOf(host), 'live');
});

test('AC-3 a failed live keep_live leaves the previous mode unchanged', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  host.chrome.debugger.attach = async () => { throw new Error('cannot attach'); };
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'live' }), /cannot attach/);
  assert.equal(await modeOf(host), 'throttled');
  assert.deepEqual(await emu(host), []);
});

test('AC-4 throttled applies active then focus false and frozen->throttled starts active', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  assert.deepEqual(await emu(host), []);
  host.emulation.length = 0;
  await tabs.execute('first', 'keep_live', { mode:'throttled' });
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:false']);
  host.emulation.length = 0;
  await tabs.execute('first', 'keep_live', { mode:'frozen' });
  assert.deepEqual(await emu(host), ['focus:false', 'lifecycle:frozen']);
  host.emulation.length = 0;
  await tabs.execute('first', 'keep_live', { mode:'throttled' });
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:false']);
  assert.equal(await modeOf(host), 'throttled');
});

test('AC-5 frozen checks active before any debugger call and attaches in order', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  assert.deepEqual(await emu(host), []);
  assert.equal(await modeOf(host), 'frozen');
  host.emulation.length = 0;
  const order = [];
  const originalGet = host.chrome.tabs.get;
  host.chrome.tabs.get = async id => { order.push('tabs.get'); return originalGet(id); };
  const originalAttach = host.chrome.debugger.attach;
  host.chrome.debugger.attach = async target => { order.push('attach'); return originalAttach(target); };
  const originalSend = host.chrome.debugger.sendCommand;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    order.push(method);
    return originalSend(target, method, args);
  };
  // detach first so the freeze path has to attach after the active check
  await host.chrome.debugger.detach({ tabId:tabOf(host).id });
  order.length = 0;
  await tabs.execute('first', 'keep_live', { mode:'frozen' });
  assert.equal(order[0], 'tabs.get');
  assert.ok(order.indexOf('attach') > 0);
  assert.ok(order.indexOf('attach') < order.indexOf('Page.enable'));
  assert.ok(order.indexOf('Page.enable') < order.indexOf('Network.enable'));
  assert.ok(order.indexOf('Network.enable') < order.indexOf('Emulation.setFocusEmulationEnabled'));
  assert.ok(order.indexOf('Emulation.setFocusEmulationEnabled') < order.indexOf('Page.setWebLifecycleState'));
});

test('AC-5 active tab refuses freezing with zero debugger calls and unchanged mode', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  tabOf(host).active = true;
  host.emulation.length = 0;
  host.commands.length = 0;
  let attachCalls = 0;
  host.chrome.debugger.attach = async () => { attachCalls += 1; throw new Error('must not attach'); };
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'frozen' }), error => {
    assert.equal(error.code, 'CONFLICT');
    assert.match(error.message, /Cannot freeze the active tab/);
    return true;
  });
  assert.equal(attachCalls, 0);
  assert.deepEqual(host.commands, []);
  assert.deepEqual(await emu(host), []);
  assert.equal(await modeOf(host), 'throttled');
});

test('AC-5 second active check failure rolls back and reports failure', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'live' });
  await new Promise(resolve => setTimeout(resolve, 20));
  host.emulation.length = 0;
  let gets = 0;
  const originalGet = host.chrome.tabs.get;
  host.chrome.tabs.get = async id => {
    gets += 1;
    const tab = await originalGet(id);
    return { ...tab, active:gets >= 3 };
  };
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'frozen' }), /Cannot freeze the active tab/);
  assert.ok(gets >= 2);
  assert.ok(!(await emu(host)).includes('lifecycle:frozen'));
  assert.equal(await modeOf(host), 'live');
  assert.deepEqual((await emu(host)).slice(-2), ['lifecycle:active', 'focus:true']);
});

test('AC-5 freeze step failure rolls back and failed rollback is flagged', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'live' });
  await new Promise(resolve => setTimeout(resolve, 20));
  host.emulation.length = 0;
  let failFrozen = true, failRollback = false;
  const originalSend = host.chrome.debugger.sendCommand;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    if (failFrozen && method === 'Page.setWebLifecycleState' && args?.state === 'frozen')
      throw new Error('freeze failed');
    if (failRollback && method === 'Page.setWebLifecycleState' && args?.state === 'active')
      throw new Error('rollback failed');
    return originalSend(target, method, args);
  };
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'frozen' }), /freeze failed/);
  assert.equal(await modeOf(host), 'live');
  assert.deepEqual((await emu(host)).slice(-2), ['lifecycle:active', 'focus:true']);
  host.emulation.length = 0;
  failRollback = true;
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'frozen' }), error => {
    assert.match(error.message, /; rollback to live failed/);
    assert.equal(error.details.rollbackFailed, true);
    return true;
  });
  assert.equal(await modeOf(host), 'live');
});

test('AC-6 element actions are all wake actions', () => {
  for (const action of elementActions) assert.ok(WAKE_ACTIONS.has(action), action);
  for (const action of ['drag', 'scrollintoview', 'snapshot', 'click', 'read', 'wait', 'back', 'console', 'errors'])
    assert.ok(WAKE_ACTIONS.has(action), action);
  for (const action of ['open', 'keep_live', 'list', 'inspect', 'close', 'ungroup', 'resume'])
    assert.equal(WAKE_ACTIONS.has(action), false, action);
});

test('AC-6 frozen command wakes before the first renderer message and freezes again', async context => {
  const { host, tabs } = await setup(context, { frozenSendMessage:true });
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  host.commands.length = 0;
  let firstMessage = null;
  const originalSendMessage = host.chrome.tabs.sendMessage;
  host.chrome.tabs.sendMessage = async (...args) => {
    if (!firstMessage) firstMessage = await emu(host);
    return originalSendMessage(...args);
  };
  const snapshot = await tabs.execute('first', 'snapshot');
  assert.ok(snapshot.nodes.length > 0);
  assert.deepEqual(firstMessage, ['lifecycle:active', 'focus:true']);
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:true', 'focus:false', 'lifecycle:frozen']);
  assert.equal(tabOf(host).frozen, true);
  // Second command wakes once and does not issue a duplicate wake.
  host.emulation.length = 0;
  firstMessage = null;
  await tabs.execute('first', 'snapshot');
  assert.deepEqual(firstMessage, ['lifecycle:active', 'focus:true']);
  assert.equal((await emu(host)).filter(item => item === 'lifecycle:active').length, 1);
});

test('AC-6 wake partial failure still restores the idle mode', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  const originalSend = host.chrome.debugger.sendCommand;
  let failFocus = true;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    if (failFocus && method === 'Emulation.setFocusEmulationEnabled' && args?.enabled === true) {
      failFocus = false;
      throw new Error('focus failed');
    }
    return originalSend(target, method, args);
  };
  await tabs.execute('first', 'snapshot');
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:false', 'lifecycle:frozen']);
});

test('AC-6 frozen console wakes before Runtime.enable and Log.enable', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  host.commands.length = 0;
  await tabs.execute('first', 'console');
  const methods = host.commands.map(call => call.method);
  const runtime = methods.indexOf('Runtime.enable');
  const log = methods.indexOf('Log.enable');
  assert.ok(runtime > 0 && log > 0);
  assert.ok(host.commands.findIndex(call => call.method === 'Page.setWebLifecycleState' && call.args.state === 'active') < runtime);
  assert.ok(host.commands.findIndex(call => call.method === 'Emulation.setFocusEmulationEnabled' && call.args.enabled === true) < runtime);
  assert.ok(host.commands.findIndex(call => call.method === 'Emulation.setFocusEmulationEnabled' && call.args.enabled === true) < log);
});

test('AC-6 frozen->frozen keep_live sends no active lifecycle and non-wake commands stay quiet', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  await tabs.execute('first', 'keep_live', { mode:'frozen' });
  assert.equal((await emu(host)).includes('lifecycle:active'), false);
  host.emulation.length = 0;
  await tabs.inventory();
  assert.equal(await modeOf(host), 'frozen');
  assert.deepEqual(await emu(host), []);
  await tabs.execute('first', 'keep_live', { mode:'frozen' });
  assert.equal((await emu(host)).includes('lifecycle:active'), false);
  assert.equal((await emu(host)).includes('focus:true'), false);
  assert.deepEqual(await emu(host), ['focus:false', 'lifecycle:frozen']);
});

test('AC-7 throttled commands wake once before the first renderer message and throttle after', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await emu(host), []);
  host.emulation.length = 0;
  let firstMessage = null;
  const originalSendMessage = host.chrome.tabs.sendMessage;
  host.chrome.tabs.sendMessage = async (...args) => {
    if (!firstMessage) firstMessage = await emu(host);
    return originalSendMessage(...args);
  };
  await tabs.execute('first', 'snapshot');
  assert.deepEqual(firstMessage, ['lifecycle:active', 'focus:true']);
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:true', 'lifecycle:active', 'focus:false']);
  assert.equal((await emu(host)).includes('lifecycle:frozen'), false);
  assert.equal((await emu(host)).filter(item => item === 'focus:true').length, 1);
});

test('AC-7 throttled wake failure is swallowed and the command still completes', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  const originalSend = host.chrome.debugger.sendCommand;
  let failed = false;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    if (!failed && method === 'Emulation.setFocusEmulationEnabled' && args?.enabled === true) {
      failed = true;
      throw new Error('focus failed');
    }
    return originalSend(target, method, args);
  };
  const snapshot = await tabs.execute('first', 'snapshot');
  assert.ok(snapshot.nodes.length > 0);
});

test('AC-8 open returns both fields and throttled without referrer uses no debugger', async context => {
  const { host, tabs } = await setup(context);
  const opened = await tabs.execute('first', 'open', { url:'https://fixture.test' });
  assert.equal(opened.keepLive, false);
  assert.equal(opened.keepLiveMode, 'throttled');
  await until(async () => (await modeOf(host)) === 'throttled');
  assert.deepEqual(host.commands, []);
  assert.equal(host.attached.size, 0);
  const live = await tabs.execute('second', 'open', { url:'https://fixture.test', keepLiveMode:'live' });
  assert.equal(live.keepLive, true);
  assert.equal(live.keepLiveMode, 'live');
  const frozen = await tabs.execute('third', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  assert.equal(frozen.keepLive, false);
  assert.equal(frozen.keepLiveMode, 'frozen');
});

test('AC-8 throttled open with referrer pre-attaches, navigates and applies throttled on load', async context => {
  const { host, tabs } = await setup(context);
  const opened = await tabs.execute('first', 'open', {
    url:'https://fixture.test/child', referrer:'https://fixture.test/', keepLiveMode:'throttled'
  });
  assert.equal(opened.keepLiveMode, 'throttled');
  const navigate = host.commands.find(call => call.method === 'Page.navigate');
  assert.equal(navigate.args.url, 'https://fixture.test/child');
  assert.equal(navigate.args.referrer, 'https://fixture.test/');
  await until(async () => (await emu(host)).includes('focus:false'));
  const sequence = await emu(host);
  assert.ok(sequence.includes('lifecycle:active'));
  assert.ok(sequence.lastIndexOf('focus:false') > sequence.indexOf('lifecycle:active'));
});

test('AC-8 frozen open pre-attaches but only freezes after the load event drains', async context => {
  const { host, tabs } = await setup(context);
  const opened = await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  assert.equal(opened.keepLiveMode, 'frozen');
  assert.equal(host.attached.size, 1);
  assert.equal(host.commands.some(call => call.method === 'Page.setWebLifecycleState'), false);
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  assert.deepEqual((await emu(host)).slice(-2), ['focus:false', 'lifecycle:frozen']);
});

test('AC-8 live/frozen pre-attach failure still returns the mode and does not attach later', async context => {
  const { host, tabs } = await setup(context);
  const originalAttach = host.chrome.debugger.attach;
  host.chrome.debugger.attach = async () => { throw new Error('attach failed'); };
  const opened = await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  assert.equal(opened.keepLiveMode, 'frozen');
  assert.equal(opened.keepLive, false);
  await until(async () => await modeOf(host) === 'frozen');
  assert.deepEqual(await emu(host), []);
  assert.deepEqual(host.commands, []);
  host.chrome.debugger.attach = originalAttach;
  await tabs.execute('first', 'snapshot');
  const sequence = await emu(host);
  assert.ok(sequence.includes('lifecycle:active'));
  assert.ok(sequence.includes('lifecycle:frozen'));
});

test('AC-8 open rejects conflicting keepLive fields and invalid modes', async context => {
  const { tabs } = await setup(context);
  await assert.rejects(tabs.execute('first', 'open', {
    url:'https://fixture.test', keepLive:true, keepLiveMode:'live'
  }), error => {
    assert.equal(error.code, 'INVALID_REQUEST');
    assert.match(error.message, /open accepts keepLive or keepLiveMode, not both/);
    return true;
  });
  await assert.rejects(tabs.execute('first', 'open', {
    url:'https://fixture.test', keepLiveMode:'asleep'
  }), /Invalid keepLiveMode/);
});

test('AC-9 bindings round-trip keepLiveMode and normalize legacy bindings', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  const saved = await host.chrome.storage.session.get('bindings');
  const first = saved.bindings.find(item => item.id === 'first');
  assert.equal(first.keepLiveMode, 'frozen');
  assert.equal(first.keepLive, false);
  await host.chrome.storage.session.set({
    bindings: [{ ...first, keepLiveMode:undefined, keepLive:true }]
  });
  const restored = new ManagedTabs(host.chrome, { notify:() => {}, connected:() => true }, {});
  context.after(() => restored.handoffAll());
  await restored.ready;
  await restored.execute('first', 'handoff');
  assert.equal(await modeOf(host), 'live');
});

test('AC-10 legacy enabled off disables focus emulation', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLive:true });
  host.emulation.length = 0;
  assert.deepEqual(await tabs.execute('first', 'keep_live', { enabled:false }),
    { keepLive:false, keepLiveMode:'throttled' });
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:false']);
});

test('AC-12 handoff and resume preserve the mode and resume skips frozen application', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  const handed = await tabs.execute('first', 'handoff');
  assert.equal(handed.mode, 'human');
  assert.equal(await modeOf(host), 'frozen');
  assert.equal((await emu(host)).includes('focus:true'), false);
  assert.equal((await emu(host)).includes('lifecycle:frozen'), false);
  host.emulation.length = 0;
  const resumed = await tabs.execute('first', 'resume', {});
  assert.equal(resumed.mode, 'agent');
  assert.equal(await modeOf(host), 'frozen');
  // resume did not pre-attach, so no lifecycle/focus was applied yet.
  assert.deepEqual(await emu(host), []);
  await tabs.execute('first', 'handoff');
  host.emulation.length = 0;
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'live' }), error => error.code === 'HUMAN_CONTROL');
  assert.deepEqual(await emu(host), []);
});

test('AC-12 human sessions reject keep_live with HUMAN_CONTROL and no CDP', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'live' });
  await tabs.execute('first', 'handoff');
  host.commands.length = 0;
  host.emulation.length = 0;
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'live' }), error => {
    assert.equal(error.code, 'HUMAN_CONTROL');
    return true;
  });
  assert.deepEqual(host.commands, []);
  assert.deepEqual(await emu(host), []);
});

test('AC-13 a failing command still restores the idle mode in finally', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  await assert.rejects(tabs.execute('first', 'click', { ref:'missing-ref' }));
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:true', 'focus:false', 'lifecycle:frozen']);
});

test('AC-13 frozen handoff and close do not re-freeze or focus', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  await tabs.execute('first', 'handoff');
  assert.equal((await emu(host)).includes('lifecycle:frozen'), false);
  assert.equal((await emu(host)).includes('focus:true'), false);
  host.emulation.length = 0;
  await tabs.execute('first', 'resume', {});
  assert.deepEqual(await emu(host), []);
  host.emulation.length = 0;
  await tabs.execute('first', 'close');
  assert.deepEqual(await emu(host), []);
});

test('AC-13 frozen close clears session state', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  const id = tabOf(host).id;
  host.emulation.length = 0;
  await tabs.execute('first', 'close');
  assert.deepEqual(await emu(host), []);
  const bindings = await host.chrome.storage.session.get('bindings');
  assert.equal(bindings.bindings.some(item => item.tab === id), false);
  assert.deepEqual(await tabs.inventory(), []);
});

test('AC-13 connection loss hands tabs off and clears applied state', async context => {
  const { host, tabs, connection } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  connection.online = false;
  await tabs.handoffAll();
  assert.deepEqual(await tabs.inventory(), [{ id:'first', mode:'human' }]);
  assert.equal((await emu(host)).includes('lifecycle:frozen'), false);
  assert.equal((await emu(host)).includes('focus:true'), false);
});

test('AC-14 frozen load events skip install and idle apply until a command wakes the tab', async context => {
  const { host, tabs } = await setup(context, { frozenSendMessage:true });
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  let injected = 0, messages = 0;
  const originalExecute = host.chrome.scripting.executeScript;
  host.chrome.scripting.executeScript = async (...args) => { injected += 1; return originalExecute(...args); };
  const originalSendMessage = host.chrome.tabs.sendMessage;
  host.chrome.tabs.sendMessage = async (...args) => { messages += 1; return originalSendMessage(...args); };
  await host.chrome.tabs.onUpdated.fire(tabOf(host).id, { status:'complete', url:tabOf(host).url });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(injected, 0);
  assert.equal(messages, 0);
  assert.deepEqual(await emu(host), []);
  const snapshot = await tabs.execute('first', 'snapshot');
  assert.ok(snapshot.nodes.length > 0);
  assert.ok(messages >= 1);
});

test('AC-14 non-frozen load events install and apply once without repeating identical CDP', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  await until(async () => await modeOf(host) === 'throttled');
  host.emulation.length = 0;
  let injected = 0;
  const originalExecute = host.chrome.scripting.executeScript;
  host.chrome.scripting.executeScript = async (...args) => { injected += 1; return originalExecute(...args); };
  await tabs.execute('first', 'keep_live', { mode:'throttled' });
  host.emulation.length = 0;
  await host.chrome.tabs.onUpdated.fire(tabOf(host).id, { status:'complete', url:tabOf(host).url });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(injected >= 1);
  assert.deepEqual(await emu(host), []);
  host.emulation.length = 0;
  await host.chrome.tabs.onUpdated.fire(tabOf(host).id, { status:'complete', url:tabOf(host).url });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await emu(host), []);
});

test('AC-1 CLI parses all keep-live modes and aliases to a single mode argument', async context => {
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-keep-live-cli-'));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\tab-ferre-keep-live-${process.pid}` : join(home, 'host.sock');
  const seen = [];
  const server = createServer(socket => {
    socket.on('data', createFrameDecoder(message => {
      seen.push(message);
      socket.write(encodeFrame({ id:message.id, value: message.action === 'open_many'
        ? { opened:[], failed:[] } : { keepLive:true, keepLiveMode:message.args?.mode || message.args?.keepLiveMode } }));
    }));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  context.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(home, { recursive:true, force:true }); });
  const env = { ...process.env, TAB_FERRE_HOME:home, TAB_FERRE_HOST_SOCKET:socketPath, TAB_FERRE_NO_LAUNCH:'1' };
  const cli = (...args) => run(process.execPath, [join(root, 'bin', 'tab-ferre.js'), ...args], { cwd:root, env });
  for (const [arg, mode] of [['live','live'], ['throttled','throttled'], ['frozen','frozen'],
    ['on','live'], ['off','throttled'], ['true','live'], ['false','throttled']]) {
    await cli('keep-live', 'sess', arg);
    assert.equal(seen.at(-1).action, 'keep_live');
    assert.equal(seen.at(-1).args.mode, mode, arg);
  }
  await cli('open-many', 'https://fixture.test/a', '--keep-live-mode', 'frozen');
  assert.equal(seen.at(-1).action, 'open_many');
  assert.equal(seen.at(-1).args.keepLiveMode, 'frozen');
  await cli('open-many', 'https://fixture.test/a', '--keep-live');
  assert.equal(seen.at(-1).args.keepLive, true);
});

test('AC-1 CLI rejects invalid values and conflicting flags before calling the host', async () => {
  const calls = [];
  const home = mkdtempSync(join(tmpdir(), 'tab-ferre-keep-live-cli-'));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\tab-ferre-keep-live-err-${process.pid}` : join(home, 'host.sock');
  const server = createServer(socket => {
    socket.on('data', createFrameDecoder(message => {
      calls.push(message);
      socket.write(encodeFrame({ id:message.id, value:{} }));
    }));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  try {
    const env = { ...process.env, TAB_FERRE_HOME:home, TAB_FERRE_HOST_SOCKET:socketPath, TAB_FERRE_NO_LAUNCH:'1' };
    const cli = (...args) => run(process.execPath, [join(root, 'bin', 'tab-ferre.js'), ...args], { cwd:root, env });
    await assert.rejects(cli('keep-live', 'sess', 'asleep'), error =>
      /Expected live, throttled, frozen, on or off/.test(error.stderr));
    await assert.rejects(cli('open-many', 'https://fixture.test/a', '--keep-live', '--keep-live-mode', 'frozen'),
      error => /cannot be combined/.test(error.stderr));
    await assert.rejects(cli('open-many', 'https://fixture.test/a', '--keep-live-mode', 'asleep'),
      error => /Expected live, throttled or frozen/.test(error.stderr));
    assert.deepEqual(calls, []);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive:true, force:true });
  }
});

test('AC-11 help, MCP and both reference languages document the three modes', async () => {
  const cliHelp = await run(process.execPath, [join(root, 'bin', 'tab-ferre.js'), 'help'], {
    cwd:root, env:{ ...process.env, TAB_FERRE_HOME:mkdtempSync(join(tmpdir(), 'tab-ferre-help-')) }
  });
  assert.match(cliHelp.stdout, /keep-live SESSION live\|throttled\|frozen \(on\/off aliases\)/);
  assert.match(cliHelp.stdout, /--keep-live \| --keep-live-mode MODE/);
  const { toolList, instructions } = await import('../src/mcp.js');
  const keep = toolList('full').find(item => item.name === 'tab_ferre_keep_live');
  assert.match(JSON.stringify(keep.inputSchema), /"keepLiveMode"|"mode"/);
  assert.match(JSON.stringify(keep.inputSchema), /"throttled"/);
  assert.match(JSON.stringify(keep.inputSchema), /"frozen"/);
  const full = JSON.stringify(toolList('full'));
  assert.match(full, /throttled/);
  assert.match(full, /frozen/);
  for (const file of ['docs/reference.md', 'docs/reference.zh-CN.md']) {
    const text = readFileSync(join(root, file), 'utf8');
    assert.match(text, /keep-live/);
    assert.match(text, /throttled/);
    assert.match(text, /frozen/);
    assert.match(text, /on`?\/`?true/);
    assert.match(text, /off`?\/`?false/);
  }
});

test('AC-6/13 a command ending on an active tab skips refreezing', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  host.emulation.length = 0;
  tabOf(host).active = true;
  await tabs.execute('first', 'snapshot');
  assert.deepEqual(await emu(host), ['lifecycle:active', 'focus:true']);
  assert.equal(await modeOf(host), 'frozen');
});

test('AC-13 keep_live timeout rolls back with raw CDP and keeps the stored mode', async context => {
  const { host, tabs } = await setup(context, { managed:{ timeouts:{ normal:200 } } });
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  host.emulation.length = 0;
  const original = host.chrome.debugger.sendCommand;
  host.chrome.debugger.sendCommand = async (target, method, args) => {
    const result = await original(target, method, args);
    if (method === 'Emulation.setFocusEmulationEnabled' && args?.enabled === true)
      return new Promise(() => {});
    return result;
  };
  await assert.rejects(tabs.execute('first', 'keep_live', { mode:'live' }), error => {
    assert.equal(error.code, 'COMMAND_TIMEOUT');
    return true;
  });
  assert.equal(await modeOf(host), 'throttled');
  assert.deepEqual(await emu(host),
    ['lifecycle:active', 'focus:true', 'lifecycle:active', 'focus:false']);
});

test('AC-13 tab removal clears session state and applied state', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'frozen' });
  await until(async () => (await emu(host)).at(-1) === 'lifecycle:frozen');
  const id = tabOf(host).id;
  host.emulation.length = 0;
  await host.chrome.tabs.remove(id);
  await until(async () => (await tabs.inventory()).length === 0);
  const bindings = await host.chrome.storage.session.get('bindings');
  assert.equal((bindings.bindings || []).some(item => item.tab === id), false);
  assert.deepEqual(await emu(host), []);
});

test('AC-14 load events and keep_live run in the command queue without interleaving', async context => {
  const { host, tabs } = await setup(context);
  await tabs.execute('first', 'open', { url:'https://fixture.test', keepLiveMode:'throttled' });
  await until(async () => await modeOf(host) === 'throttled');
  host.emulation.length = 0;
  let injected = 0;
  const originalExecute = host.chrome.scripting.executeScript;
  host.chrome.scripting.executeScript = async (...args) => { injected += 1; return originalExecute(...args); };
  const waiting = tabs.execute('first', 'wait', { condition:'time', value:80 });
  await until(async () => injected >= 1);
  const during = injected;
  await host.chrome.tabs.onUpdated.fire(tabOf(host).id, { status:'complete', url:tabOf(host).url });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(injected, during);
  await waiting;
  await until(async () => injected > during);
  assert.deepEqual(await emu(host),
    ['lifecycle:active', 'focus:true', 'lifecycle:active', 'focus:false']);
  host.emulation.length = 0;
  const pending = tabs.execute('first', 'wait', { condition:'time', value:60 });
  const changed = tabs.execute('first', 'keep_live', { mode:'live' });
  await Promise.all([pending, changed]);
  assert.deepEqual(await emu(host),
    ['lifecycle:active', 'focus:true', 'lifecycle:active', 'focus:false', 'lifecycle:active', 'focus:true']);
  assert.equal(await modeOf(host), 'live');
});
