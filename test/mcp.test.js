import assert from 'node:assert/strict';
import test from 'node:test';
import { allTools, callTool, instructions, toolList } from '../src/mcp.js';
import { inputs } from '../src/actions.js';

const id = 'a'.repeat(36);
const active = new Set(toolList('full').map(tool => tool.name));

function stub() {
  const calls = [];
  const invoke = async (action, session, args) => {
    calls.push({ action, session, args });
    return { ok: true };
  };
  return { calls, invoke };
}

const args = {
  open: { url: 'https://fixture.test', name: 'check' },
  round_end: {}, list: {}, inspect: { session: id },
  safety: {}, run: { session: id, steps: [{ action: 'snapshot' }] },
  read_many: { sessions: [id] }, close_many: { sessions: [id] },
  open_many: { urls: ['https://fixture.test/a'] },
  workflow: { name: 'check', steps: [{ type: 'pause', ms: 1 }] },
  workflow_status: { runId: id },
  snapshot: { session: id }, read: { session: id },
  extract: { session: id, root: '.x', fields: { title: { selector: '.x', kind: 'text' } } },
  get: { session: id, selector: '.x', kind: 'text' },
  is: { session: id, state: 'visible', ref: 'r1' },
  find: { session: id, by: 'role', value: 'button', action: 'click' },
  wait: { session: id, condition: 'load' },
  click: { session: id, ref: 'r1' }, tap: { session: id, ref: 'r1' },
  dblclick: { session: id, ref: 'r1' },
  fill: { session: id, ref: 'r1', text: 'x' }, type: { session: id, ref: 'r1', text: 'x' },
  secret_fill: { session: id, ref: 'r1', grantId: 'g_1' },
  login: { session: id },
  login_result: { session: id },
  press: { session: id, key: 'Enter' },
  keyboard: { session: id, mode: 'type', text: 'x' },
  hover: { session: id, ref: 'r1' }, focus: { session: id, ref: 'r1' },
  check: { session: id, ref: 'r1' }, uncheck: { session: id, ref: 'r1' },
  select: { session: id, ref: 'r1', value: 'a' },
  scroll: { session: id, dy: 100 },
  scrollintoview: { session: id, ref: 'r1' },
  drag: { session: id, source: 'a', target: 'b' },
  mouse: { session: id, action: 'move', x: 1, y: 1 },
  navigate: { session: id, url: 'https://fixture.test' },
  back: { session: id }, forward: { session: id }, reload: { session: id },
  frame: { session: id }, frame_main: { session: id },
  keep_live: { session: id, enabled: true },
  screenshot: { session: id }, pdf: { session: id },
  download: { session: id, ref: 'r1' },
  upload: { session: id, ref: 'r1', files: ['a.txt'] },
  dialog: { session: id, action: 'status' },
  console: { session: id }, errors: { session: id },
  set: { session: id, setting: 'offline', value: 'true' },
  handoff: { session: id }, interrupt: { session: id }, handoff_restore: { session: id, restoreToken: 'token' }, close: { session: id },
  skills: {}, run_skill: { session: id, skill: 'tab-ferre@1.0.0' },
  auth: { operation: 'status' }
};

test('AC-4.1 the tool list meets the full and core byte budgets', () => {
  const full = JSON.stringify(toolList('full')).length;
  const core = JSON.stringify(toolList('core')).length;
  // T5 adds two login tools (~750 bytes), T6 one restore tool (~230), the dialog fix
  // (~250), interrupt (~300), keep-live one wake-capable tool and upload one tool with a short schema
  // (~1.1KB); keep the ceiling close so list growth stays visible.
  assert.ok(full <= 23300, `full tool list is ${full} bytes (limit 23300)`);
  assert.ok(core <= 18400, `core tool list is ${core} bytes (limit 18400)`);
});

test('AC-4.2 summaries stay short and details carry the long text', () => {
  const exempt = new Set(['tab_ferre_open', 'tab_ferre_extract', 'tab_ferre_snapshot', 'tab_ferre_run', 'tab_ferre_workflow']);
  for (const item of allTools) {
    assert.ok(item.description.length <= (exempt.has(item.name) ? 800 : 300),
      `${item.name} summary is ${item.description.length} characters`);
    assert.ok(item.details.length >= item.description.length, `${item.name} details are too short`);
  }
});

test('AC-4.3 help lists tools, returns full details and never contacts the host', async () => {
  const { calls, invoke } = stub();
  const listing = await callTool(active, invoke, 'tab_ferre_help');
  const listed = JSON.parse(listing.content[0].text).tools;
  assert.equal(listed.length, allTools.length);
  assert.equal(allTools.length, 60);
  assert.ok(listed.some(item => item.name === 'tab_ferre_help'));
  assert.deepEqual(listed.map(item => item.name), allTools.map(item => item.name));
  assert.ok(listed.every(item => typeof item.summary === 'string' && !('inputSchema' in item)));

  const detail = JSON.parse((await callTool(active, invoke, 'tab_ferre_help', {
    tool: 'tab_ferre_snapshot'
  })).content[0].text);
  assert.equal(detail.name, 'tab_ferre_snapshot');
  assert.equal(detail.summary, allTools.find(item => item.name === 'tab_ferre_snapshot').description);
  assert.equal(detail.details, allTools.find(item => item.name === 'tab_ferre_snapshot').details);
  assert.ok(detail.details.length > detail.summary.length);
  assert.equal(detail.inputSchema.additionalProperties, false);
  assert.equal(detail.inputSchema.properties.session.minLength, 36);

  const unknown = await callTool(active, invoke, 'tab_ferre_help', { tool: 'nope' });
  assert.equal(unknown.isError, true);
  assert.equal(JSON.parse(unknown.content[0].text).code, 'unknown_tool');
  assert.equal(calls.length, 0);
});

test('AC-4.4 the compact list schema does not relax local validation', async () => {
  const { invoke } = stub();
  const call = (name, value) => callTool(active, invoke, name, value);
  assert.match(JSON.parse((await call('tab_ferre_screenshot', { session: id, quality: 0 })).content[0].text).error,
    /Invalid quality/);
  assert.match(JSON.parse((await call('tab_ferre_wait', { session: id, condition: 'invalid' })).content[0].text).error,
    /Invalid condition/);
  assert.match(JSON.parse((await call('tab_ferre_wait', { session: id, condition: 'time', value: '10', extra: true })).content[0].text).error,
    /Unexpected arguments/);
  assert.match(JSON.parse((await call('tab_ferre_read', {})).content[0].text).error, /session/);
  assert.equal((await call('tab_ferre_nope', {})).isError, true);
  assert.equal(JSON.parse((await call('tab_ferre_nope', {})).content[0].text).error, 'Unknown tool');
});

test('AC-4.5 every advertised tool is callable through the dispatcher', async () => {
  assert.equal(Object.keys(args).length, allTools.length - 1);
  for (const item of allTools) {
    if (item.name === 'tab_ferre_help' || item.name === 'tab_ferre_auth') continue;
    const { calls, invoke } = stub();
    const response = await callTool(active, invoke, item.name, args[item.name.replace('tab_ferre_', '')] || {});
    assert.ok(!response.isError, `${item.name} failed: ${response.content[0].text}`);
    if (item.name === 'tab_ferre_skills') continue;
    assert.ok(calls.length > 0, `${item.name} did not reach the host`);
    const expected = ['tab_ferre_run', 'tab_ferre_run_skill'].includes(item.name)
      ? 'snapshot' : item.name.replace('tab_ferre_', '');
    assert.equal(calls[0].action, expected);
  }
});

test('AC-4.6 the wire schema drops bounds but the full schema keeps them', () => {
  const wire = toolList('full').find(item => item.name === 'tab_ferre_open_many');
  const full = allTools.find(item => item.name === 'tab_ferre_open_many');
  assert.equal(wire.inputSchema.additionalProperties, undefined);
  assert.equal(wire.inputSchema.properties.urls.maxItems, undefined);
  assert.equal(full.inputSchema.additionalProperties, false);
  assert.equal(full.inputSchema.properties.urls.maxItems, 10);
  assert.equal(wire.inputSchema.properties.urls.items.maxLength, undefined);
  assert.equal(full.inputSchema.properties.urls.items.maxLength, 2048);
});

test('AC-4.7 the instructions stay short and no longer repeat the round naming text', () => {
  assert.ok(instructions.length <= 1000, `instructions are ${instructions.length} characters`);
  const open = allTools.find(item => item.name === 'tab_ferre_open');
  assert.equal(instructions.includes('Write what the person wants done, never an identifier'), false);
  assert.equal(open.description.includes('Write what the person wants done'), false);
  assert.equal(open.details.includes('Write what the person wants done'), true);
  assert.ok(instructions.includes('tab_ferre_help'));
});

test('AC-4.8 the full schema stays available for a rollback', () => {
  const previous = process.env.TAB_FERRE_MCP_FULL_SCHEMA;
  try {
    const compact = JSON.stringify(toolList('full')).length;
    process.env.TAB_FERRE_MCP_FULL_SCHEMA = '1';
    const expanded = toolList('full');
    assert.ok(JSON.stringify(expanded).length > compact);
    assert.deepEqual(new Set(expanded.map(item => item.name)), new Set(allTools.map(item => item.name)));
    assert.equal(expanded.find(item => item.name === 'tab_ferre_open_many').inputSchema.properties.urls.maxItems, 10);
  } finally {
    if (previous === undefined) delete process.env.TAB_FERRE_MCP_FULL_SCHEMA;
    else process.env.TAB_FERRE_MCP_FULL_SCHEMA = previous;
  }
});

test('the core profile keeps help and is a strict subset of full', () => {
  const core = toolList('core');
  const full = toolList('full');
  assert.equal(core[0].name, 'tab_ferre_help');
  assert.equal(full[0].name, 'tab_ferre_help');
  assert.equal(core.length, 46);
  assert.ok(core.some(item => item.name === 'tab_ferre_run'));
  assert.ok(core.some(item => item.name === 'tab_ferre_workflow'));
  assert.ok(core.some(item => item.name === 'tab_ferre_dialog'));
  assert.ok(!core.some(item => item.name === 'tab_ferre_pdf'));
  assert.ok(core.every(item => full.some(other => other.name === item.name)));
  assert.deepEqual(Object.keys(inputs).length, 45);
});

test('the core profile can accept and dismiss a dialog without the full profile', async () => {
  const core = new Set(toolList('core').map(tool => tool.name));
  for (const action of ['accept', 'dismiss']) {
    const { calls, invoke } = stub();
    const response = await callTool(core, invoke, 'tab_ferre_dialog', { session: id, action });
    assert.ok(!response.isError, `${action} failed: ${response.content[0].text}`);
    assert.deepEqual(calls, [{ action: 'dialog', session: id, args: { action } }]);
  }
});

test('CHALLENGE and HANDOFF_STALE details cross the MCP boundary redacted, never dropped', async () => {
  const failing = details => async () => {
    throw Object.assign(new Error('Challenge page detected'), { code: 'CHALLENGE', status: 409, details });
  };
  const body = JSON.parse((await callTool(active, failing({
    tier: 2, kinds: ['captcha'], origin: 'https://www.xiaohongshu.com/explore',
    detectedAt: '2026-12-11T00:00:00.000Z', restoreToken: 'body.signature', accessToken: 'tok'
  }), 'tab_ferre_snapshot', { session: id })).content[0].text);
  assert.equal(body.code, 'CHALLENGE');
  assert.deepEqual(body.details, {
    tier: 2, kinds: ['captcha'], origin: 'https://www.xiaohongshu.com/explore',
    detectedAt: '2026-12-11T00:00:00.000Z', restoreToken: 'redacted', accessToken: 'redacted'
  });
  const stale = JSON.parse((await callTool(active, async () => {
    throw Object.assign(new Error('Restore token is no longer valid'), {
      code: 'HANDOFF_STALE', status: 409, details: { reason: 'expired', tabId: 7 }
    });
  }, 'tab_ferre_handoff_restore', { session: id, restoreToken: 'body.signature' })).content[0].text);
  assert.equal(stale.code, 'HANDOFF_STALE');
  assert.deepEqual(stale.details, { reason: 'expired', tabId: 7 });
});

test('AC-11 list exposes control, needs_human filter and synchronized help schema', async () => {
  const { invoke } = stub();
  const listTool = allTools.find(item => item.name === 'tab_ferre_list');
  assert.ok(toolList('core').some(item => item.name === 'tab_ferre_list'));
  assert.equal(listTool.inputSchema.properties.needs_human.type, 'boolean');
  assert.match(listTool.description, /needs_human/);
  assert.match(listTool.description, /control/);
  assert.match(listTool.details, /needs_human/);
  assert.match(listTool.details, /control/);
  const calls = [];
  const invokeList = async (action, session, rest) => {
    calls.push({ action, session, args: rest });
    return [{ id: 's1', control: rest.needs_human ? 'human' : 'agent' }];
  };
  const call = value => callTool(active, invokeList, 'tab_ferre_list', value);
  assert.deepEqual(JSON.parse((await call({})).content[0].text), [{ id: 's1', control: 'agent' }]);
  assert.deepEqual(calls.at(-1), { action: 'list', session: undefined, args: {} });
  assert.deepEqual(JSON.parse((await call({ needs_human: true })).content[0].text), [{ id: 's1', control: 'human' }]);
  assert.deepEqual(calls.at(-1).args, { needs_human: true });
  assert.deepEqual(JSON.parse((await call({ needs_human: false })).content[0].text), [{ id: 's1', control: 'agent' }]);
  assert.deepEqual(calls.at(-1).args, { needs_human: false });
  const count = calls.length;
  const invalid = await call({ needs_human: 'true' });
  assert.equal(invalid.isError, true);
  assert.match(JSON.parse(invalid.content[0].text).error, /needs_human|boolean|Invalid/i);
  assert.equal(calls.length, count);
  const help = JSON.parse((await callTool(active, invoke, 'tab_ferre_help', { tool: 'tab_ferre_list' })).content[0].text);
  assert.equal(help.summary, listTool.description);
  assert.equal(help.details, listTool.details);
  assert.equal(help.inputSchema.properties.needs_human.type, 'boolean');
});
