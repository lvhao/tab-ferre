import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { client } from './client.js';
import { onDemand } from './service.js';
import { descriptions, inputs, newRoundSpec, roundNameSpec, schema, validateAction, validateSchema } from './actions.js';
import { listSkills, runSkill } from './skills.js';
import { maxSteps, runSteps } from './batch.js';
import { closeManyProperties, openManyProperties, readManyProperties } from './many.js';
import { workflowProperties } from './workflow.js';
import { packageVersion, secret } from './config.js';
import { lifecyclePolicy } from './lifecycle.js';
import { redactDeep, redactText } from './redact.js';

const session = { type: 'string', minLength: 36, maxLength: 36 };
const inspectSections = {
  type: 'array', minItems: 1, maxItems: 4, optional: true,
  items: { type: 'string', enum: ['logs', 'ax', 'console', 'errors'] }
};
const tool = (name, description, properties) => ({
  name: `tab_ferre_${name}`, description, inputSchema: schema(properties)
});
const runTool = {
  name: 'tab_ferre_run',
  description: 'Run up to 20 sequential actions in one session, stopping at the first failure and returning the partial results. Use it for fill/click/wait sequences; screenshot and pdf remain separate tools. A for_each step processes a list in one call: {"action":"for_each","args":{"role":"button","name":"职位*","selector":".job-list","frames":"top","limit":10,"skip":0,"steps":[{"action":"click"},{"action":"get","args":{"kind":"text","selector":".job-detail-box"}}]}}. It snapshots once, matches role/name (exact=false is a case-insensitive substring, * is a wildcard), and runs steps per item with the item ref injected into any selector action that omits ref. Add a wait step after click when the detail pane loads asynchronously; on high-risk sites use a 300-800ms wait between items and never disable humanization. Each inner action still uses the normal humanized path.',
  inputSchema: schema({
    session,
    steps: {
      type: 'array', minItems: 1, maxItems: maxSteps,
      items: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: {
          action: { type: 'string', minLength: 1, maxLength: 40 },
          args: { type: 'object', additionalProperties: true }
        }
      }
    },
    snapshot: { type: 'boolean', optional: true }
  })
};
const actionTools = Object.entries(inputs).map(([name, properties]) => tool(name, descriptions[name], { session, ...properties }));
const allTools = [
  tool('open', 'Open a background tab for the current user request. A round is one user request: on the first open pass name = a short task description (24 characters or fewer) of the user\'s overall intent and new_round=true; every further open in the same request joins the same round and Chrome tab group automatically. Write what the person wants done, never an identifier: no site host, account or project name, session id, test string, or bare token such as "example.com", "msg-12-12" or "dalas". Good names read like "比三款降噪耳机价格" or "book a dentist appointment". Do not use a subtask name. When the request is fully handled, call tab_ferre_round_end once before your final response.', {
    url: inputs.navigate.url, name: roundNameSpec, new_round: { ...newRoundSpec, optional: true }
  }),
  tool('round_end', 'Finish the current round: close every agent-controlled tab opened for this user request and remove its Chrome tab group. Call this once when the user\'s request is fully handled, before your final response. Tabs the user has taken over are ungrouped and left open. Safe to call again.', {}),
  tool('list', 'List only the tabs and rounds owned by this MCP connection.', {}),
  tool('inspect', 'Read session state, action history and the last snapshot. Pass sections to omit heavy fields.', { session, sections: inspectSections }),
  tool('safety', 'Read TabFerre\'s navigation safety state: pacing profile and limits, the 24-hour challenge cooldown, stop-all and the last-minute navigation count. action=clear removes a cooldown and requires confirm=true; only use it after the human explicitly confirms, never automatically after a challenge.', {
    action: { type: 'string', enum: ['status', 'clear'], optional: true },
    confirm: { type: 'boolean', optional: true }
  }),
  runTool,
  tool('read_many', 'Read up to 10 sessions in one call, in parallel and in input order. Each result is capped at maxChars (default 2000) and the batch at 100000 characters; challenge pages stop the batch immediately. One failing, loading or human-controlled tab does not stop the others.', readManyProperties),
  tool('close_many', 'Close up to 10 sessions in one call, in parallel. Human-controlled tabs are skipped by default; tabs that are already closed are reported as skipped. Returns closed/skipped/failed counts and one result per input session.', closeManyProperties),
  tool('open_many', 'Open up to 10 same-origin tabs in one call with optional referrer and keep-live. Optional ramp batch sizes and batchPauseMs stagger the first waves. Round and browser quotas are checked before any tab opens; the host-wide batch budget (10 active tabs, shared with concurrent calls) is reserved before each open, and URLs that do not fit are returned as skipped=quota with partial=true instead of over-opening. On any open failure the call stops and closes the tabs it opened (cleanup=close_opened). High-risk sites require a same-origin referrer.', openManyProperties),
  tool('workflow', 'Run one bounded declarative pipeline (max 32 fixed steps, no JS or expressions) in its own dedicated round and return a digest with per-phase timings, counts, concurrency, peak tabs, navigations, detailNavigations, errors and partial reason. Step types: open, scroll, extract, open_batch, read_batch, close_batch, pause, assert. Variables are literal $names produced by earlier as fields; the run budget, optional per-step deadlines and the built-in safety governor are enforced. open_batch treats each batch as all-or-nothing: a failed open stops the rest of that batch and close_opened closes what it opened, while later batches still run; batchSize is optional and defaults to one full batch but is lowered to the round\'s remaining free tab slots (so a feed tab in the same round does not fail the batch on quota), and concurrency only sets the wave size inside a batch. Digests contain snippets only; full bodies are written to a local 7-day artifact with redacted URLs. Pass async:true to receive a runId immediately and fetch the digest later with tab_ferre_workflow_status; prefer async for long pipelines such as the 50-detail benchmark.', workflowProperties),
  tool('workflow_status', 'Fetch the stored digest for a workflow runId, including runs started with async:true. Pass cancel:true to abort a running workflow; the digest then reports CANCELLED. Useful when a host tool timeout returns before a long workflow completes.', {
    runId: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    cancel: { type: 'boolean', optional: true }
  }),
  ...actionTools,
  tool('skills', 'List installed, versioned YAML skills.', {}),
  tool('run_skill', 'Run one installed name@version skill in your session.', {
    session, skill: { type: 'string', minLength: 1, maxLength: 100 }
  })
];
// Core keeps the everyday navigation, observation, form and round tools. Niche surfaces
// (pointer primitives, iframe frames, keep-live, emulation, dialogs, diagnostics, PDF) stay in `full`.
const coreNames = new Set(['open','round_end','list','inspect','run','snapshot','read','get','is','wait','find','click','dblclick','fill','type','press','hover','focus','check','uncheck','select','scroll','scrollintoview','navigate','back','forward','reload','screenshot','handoff','close','skills','run_skill']
  .map(name => `tab_ferre_${name}`));
coreNames.add('tab_ferre_extract');
// Multi-tab work stays one tool call, so the batch primitives belong to the core surface.
for (const name of ['read_many', 'close_many', 'open_many', 'workflow', 'workflow_status']) coreNames.add(`tab_ferre_${name}`);
export function toolList(profile = 'full') {
  return profile === 'core' ? allTools.filter(item => coreNames.has(item.name)) : allTools;
}

const instructions = `TabFerre manages background tabs in rounds. A round is one user request. On the first tab of each request, call tab_ferre_open with name set to a short task description of the user's overall intent and new_round=true; further opens in the same request join the same round automatically. Name the round with the task, not an identifier: no site host, account name, session id, test string or bare token such as "example.com", "msg-12-12" or "dalas". When the request is fully handled, before your final response, call tab_ferre_round_end once to close the round's tabs and remove its Chrome group. Never use a subtask name as the round name, and do not call round_end between subtasks. For a short sequence of actions, tab_ferre_run executes them in one call and stops at the first failure. For list work, never spend one turn per item: use a for_each step inside tab_ferre_run (role/name + per-item steps) to process a whole page of results in one call, with skip/limit to continue. Never call tab_ferre_screenshot after each action: use snapshot/read/get for observation, and screenshot only when the user asks to see the page or the target is visual-only and the AX tree cannot represent it. On heavy pages pass selector and frames=top to snapshot, then use run/for_each. On high-risk sites keep humanized input, add a short wait between list items, and hand off for sign-in or CAPTCHA.`;

export async function mcp() {
  const profile = process.env.TAB_FERRE_MCP_PROFILE || 'full';
  if (!['core', 'full'].includes(profile))
    console.error(`tab-ferre: unknown TAB_FERRE_MCP_PROFILE "${profile}", using full`);
  const tools = toolList(profile === 'core' ? 'core' : 'full');
  const server = new Server({ name: 'tab-ferre', version: packageVersion }, {
    capabilities: { tools: {} }, instructions
  });
  const owner = secret(), raw = client(owner), call = onDemand(raw), policy = lifecyclePolicy();
  let registration, heartbeat, released;
  async function ensureLease() {
    if (registration) return registration;
    registration = call('heartbeat').then(() => {
      heartbeat = setInterval(() => { raw('heartbeat').catch(() => {}); }, policy.heartbeatMs);
      heartbeat.unref();
    }, error => {
      registration = undefined;
      throw error;
    });
    return registration;
  }
  async function release() {
    if (released) return released;
    clearInterval(heartbeat);
    released = registration ? raw('release').catch(() => {}) : Promise.resolve();
    return released;
  }
  const invoke = async (action, session, args) => {
    await ensureLease();
    return call(action, session, args);
  };
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      const target = tools.find(item => item.name === request.params.name);
      if (!target) throw new Error('Unknown tool');
      const { session, ...args } = validateSchema(target.inputSchema, request.params.arguments || {});
      const action = target.name.slice('tab_ferre_'.length);
      if (Object.hasOwn(inputs, action)) validateAction(action, args);
      const result = action === 'run' ? await runSteps(invoke, session, args.steps, { snapshot: Boolean(args.snapshot) }) :
        action === 'skills' ? listSkills() :
          action === 'run_skill' ? await runSkill(invoke, session, args.skill) :
            await invoke(action, session, args);
      if (action === 'screenshot') {
        const mimeType = (result.format || 'jpeg') === 'png' ? 'image/png' : 'image/jpeg';
        return { content: [{ type: 'image', mimeType, data: result.data }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      // Defense in depth: the host already redacts its replies, but the MCP layer can also
      // fail locally (schema validation, run/for_each stitching). `code` keeps its meaning;
      // `details` keeps its slot with opaque values redacted.
      return {
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: redactText(error?.message), code: error?.code || 'ACTION_FAILED',
            ...(error?.details !== undefined ? { details: redactDeep(error.details) } : {})
          })
        }]
      };
    }
  });
  const transport = new StdioServerTransport();
  transport.onclose = () => { void release(); };
  let terminating = false;
  async function terminate() {
    if (terminating) return;
    terminating = true;
    await Promise.race([
      release(),
      new Promise(resolve => setTimeout(resolve, 3000).unref())
    ]);
    process.exit(0);
  }
  process.stdin.once('end', () => { void terminate(); });
  process.once('SIGINT', () => { void terminate(); });
  process.once('SIGTERM', () => { void terminate(); });
  await server.connect(transport);
}
