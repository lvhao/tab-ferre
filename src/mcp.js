import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { client } from './client.js';
import { onDemand } from './service.js';
import { descriptions, details, inputs, newRoundSpec, roundNameSpec, schema, validateAction, validateSchema } from './actions.js';
import { listSkills, runSkill } from './skills.js';
import { maxSteps, runSteps } from './batch.js';
import { closeManyProperties, openManyProperties, readManyProperties } from './many.js';
import { workflowProperties } from './workflow.js';
import { createAuthStore } from './auth/store.js';
import { packageVersion, secret } from './config.js';
import { lifecyclePolicy } from './lifecycle.js';
import { redactDeep, redactText } from './redact.js';

const session = { type: 'string', minLength: 36, maxLength: 36 };
const inspectSections = {
  type: 'array', minItems: 1, maxItems: 4, optional: true,
  items: { type: 'string', enum: ['logs', 'ax', 'console', 'errors'] }
};
// The tool list only needs enough schema for a model to form arguments. Length, count and
// range bounds stay in `inputSchema`, which the host still uses for every call, so a compact
// list never relaxes validation. `TAB_FERRE_MCP_FULL_SCHEMA=1` puts every bound back on the
// wire for clients that need it.
const wireKeys = ['type', 'enum', 'pattern', 'required'];
export function wireSchema(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const wire = {};
  for (const key of wireKeys) if (spec[key] !== undefined) wire[key] = spec[key];
  if (spec.properties)
    wire.properties = Object.fromEntries(
      Object.entries(spec.properties).map(([name, child]) => [name, wireSchema(child)]));
  if (spec.items) wire.items = wireSchema(spec.items);
  return wire;
}
const tool = (name, description, properties, detail) => {
  const inputSchema = schema(properties);
  return {
    name: `tab_ferre_${name}`, description, details: detail, inputSchema,
    listSchema: wireSchema(inputSchema)
  };
};
const runTool = tool('run',
  'Run up to 20 sequential actions in one session, stopping at the first failure with partial results. A for_each step snapshots once, matches role/name (exact=false is case-insensitive, * wildcard), then runs steps per item with its ref injected.',
  {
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
  },
  'Run up to 20 sequential actions in one session, stopping at the first failure and returning the partial results. Use it for fill/click/wait sequences; screenshot and pdf remain separate tools. A for_each step processes a list in one call: {"action":"for_each","args":{"role":"button","name":"职位*","selector":".job-list","frames":"top","limit":10,"skip":0,"steps":[{"action":"click"},{"action":"get","args":{"kind":"text","selector":".job-detail-box"}}]}}. It snapshots once, matches role/name (exact=false is a case-insensitive substring, * is a wildcard), and runs steps per item with the item ref injected into any selector action that omits ref. Add a wait step after click when the detail pane loads asynchronously; on high-risk sites use a 300-800ms wait between items and never disable humanization. Each inner action still uses the normal humanized path.'
);
const actionTools = Object.entries(inputs).map(([name, properties]) =>
  tool(name, descriptions[name], { session, ...properties }, details[name]));
const helpTool = tool('help',
  'List every tool with a one-line summary, or pass tool for its full details and full validation schema. Does not open a tab or contact the host.',
  { tool: { type: 'string', optional: true, maxLength: 100 } },
  'Without arguments, returns {tools:[{name,summary}]} for every tool in the active profile. With tool set to a full name (tab_ferre_snapshot) or an action name (snapshot), returns {name, summary, details, inputSchema}; inputSchema is the full validation schema, including the minLength/maxLength/minimum/maximum/minItems/maxItems/additionalProperties bounds that the compact tool list omits. Help is answered locally: it never contacts the host, opens a tab or extends the MCP lease.'
);
// `help` goes first because some clients truncate long tool lists; the discovery tool must
// survive that truncation. The rest keeps the existing order.
export const allTools = [
  helpTool,
  tool('open',
    'Open a background tab for the current user request. On the first open pass name = a short task description (max 24 characters) of the user\'s overall intent and new_round=true; later opens join the same round and Chrome group. A round is one user request, never a subtask.',
    { url: inputs.navigate.url, name: roundNameSpec, new_round: { ...newRoundSpec, optional: true } },
    'Open a background tab for the current user request. A round is one user request: on the first open pass name = a short task description (24 characters or fewer) of the user\'s overall intent and new_round=true; every further open in the same request joins the same round and Chrome tab group automatically. Write what the person wants done, never an identifier: no site host, account or project name, session id, test string, or bare token such as "example.com", "msg-12-12" or "dalas". Good names read like "比三款降噪耳机价格" or "book a dentist appointment". Do not use a subtask name. When the request is fully handled, call tab_ferre_round_end once before your final response.'
  ),
  tool('round_end',
    'Finish the current round: close every agent-controlled tab opened for this user request and remove its Chrome tab group. Call this once when the request is fully handled, before your final response. Human-owned tabs are ungrouped and left open.',
    {},
    'Finish the current round: close every agent-controlled tab opened for this user request and remove its Chrome tab group. Call this once when the user\'s request is fully handled, before your final response. Tabs the user has taken over are ungrouped and left open. Safe to call again.'
  ),
  tool('list',
    'List owned tabs; control field, needs_human filter.',
    { needs_human: { type: 'boolean', optional: true } },
    'List only the tabs and rounds owned by this MCP connection. Each entry has control: agent, human (taken over by the person, including after handoff or a challenge) or none. Pass needs_human:true to keep only human-controlled tabs.'),
  tool('inspect',
    'Read session state, action history and the last snapshot. Pass sections to omit heavy fields.',
    { session, sections: inspectSections },
    'Read session state, action history and the last snapshot. Pass sections to omit heavy fields.'
  ),
  tool('safety',
    'Read navigation safety state: pacing profile and limits, stop-all and the last-minute navigation count.',
    {},
    'Read TabFerre\'s navigation safety state: pacing profile and limits, stop-all and the last-minute navigation count. A challenge stops the owner until the round ends; there is no persisted cooldown to clear.'
  ),
  runTool,
  tool('read_many',
    'Read up to 10 sessions in one call, in parallel and in input order. Each result is capped at maxChars (default 2000) and the batch at 100000 characters; challenge pages stop the batch immediately. One failing, loading or human-controlled tab does not stop the others.',
    readManyProperties,
    'Read up to 10 sessions in one call, in parallel and in input order. Each result is capped at maxChars (default 2000) and the batch at 100000 characters; challenge pages stop the batch immediately. One failing, loading or human-controlled tab does not stop the others.'
  ),
  tool('close_many',
    'Close up to 10 sessions in one call, in parallel. Human-controlled tabs are skipped by default; tabs that are already closed are reported as skipped. Returns closed/skipped/failed counts and one result per input session.',
    closeManyProperties,
    'Close up to 10 sessions in one call, in parallel. Human-controlled tabs are skipped by default; tabs that are already closed are reported as skipped. Returns closed/skipped/failed counts and one result per input session.'
  ),
  tool('open_many',
    'Open up to 10 same-origin tabs with referrer, keep-live mode (live, throttled default, frozen; on/off aliases) and ramp. Quotas first; failure closes opened tabs.',
    openManyProperties,
    'Open up to 10 same-origin tabs with optional referrer and keep-live mode: live, throttled (default) or frozen; legacy keepLive true/false maps to live/throttled, not both. frozen tabs wake before page commands; off/false disables focus emulation. Optional ramp batches stagger the first waves. Round and browser quotas are checked before any tab opens; the batch budget (10 active tabs) is reserved before each open, and URLs that do not fit return skipped=quota with partial=true. On any open failure the call stops and closes opened tabs (cleanup=close_opened). High-risk sites require a same-origin referrer.'
  ),
  tool('workflow',
    'Run one bounded declarative pipeline (max 32 steps, no JS) in its own round; open/open_batch take keepLiveMode live|throttled|frozen or legacy keepLive. Pass async=true and fetch with workflow_status.',
    workflowProperties,
    'Run one bounded declarative pipeline (max 32 fixed steps, no JS or expressions) in its own dedicated round and return a digest with per-phase timings, counts, concurrency, peak tabs, navigations, detailNavigations, errors and partial reason. Step types: open, scroll, extract, open_batch, read_batch, close_batch, pause, assert. Variables are literal $names produced by earlier as fields; the run budget, optional per-step deadlines and the built-in safety governor are enforced. open_batch treats each batch as all-or-nothing: a failed open stops the rest of that batch and close_opened closes what it opened, while later batches still run; batchSize is optional and defaults to one full batch but is lowered to the round\'s remaining free tab slots (so a feed tab in the same round does not fail the batch on quota), and concurrency only sets the wave size inside a batch. Digests contain snippets only; full bodies are written to a local 7-day artifact with redacted URLs. open/open_batch accept keepLiveMode live|throttled|frozen (default throttled) or legacy keepLive true/false, not both; frozen wakes before commands and off/false disables focus emulation. Pass async:true to receive a runId immediately and fetch the digest later with tab_ferre_workflow_status; prefer async for long pipelines such as the 50-detail benchmark.'
  ),
  tool('workflow_status',
    'Fetch the stored digest for a workflow runId, including runs started with async:true. Pass cancel:true to abort a running workflow; the digest then reports CANCELLED. Useful when a host tool timeout returns before a long workflow completes.',
    { runId: { type: 'string', pattern: '^[0-9a-f-]{36}$' }, cancel: { type: 'boolean', optional: true } },
    'Fetch the stored digest for a workflow runId, including runs started with async:true. Pass cancel:true to abort a running workflow; the digest then reports CANCELLED. Useful when a host tool timeout returns before a long workflow completes.'
  ),
  ...actionTools,
  tool('skills', 'List installed, versioned YAML skills.', {}, 'List installed, versioned YAML skills.'),
  tool('run_skill',
    'Run one installed name@version skill in your session.',
    { session, skill: { type: 'string', minLength: 1, maxLength: 100 } },
    'Run one installed name@version skill in your session.'
  ),
  tool('auth',
    'Manage the local credential vault. status reports the backend; grant encrypts a password under a keychain-held master key; list returns metadata only; revoke removes a grant by id or origin. Secrets are never returned and never stored in plaintext.',
    {
      operation: { type: 'string', enum: ['status', 'grant', 'list', 'revoke'] },
      origin: { type: 'string', optional: true, maxLength: 2048 },
      username: { type: 'string', optional: true, maxLength: 256 },
      secret: { type: 'string', optional: true, maxLength: 4096 },
      label: { type: 'string', optional: true, maxLength: 64 },
      ttlSeconds: { type: 'integer', optional: true },
      grantId: { type: 'string', optional: true, maxLength: 64 }
    },
    'Manage the local credential vault at $TAB_FERRE_HOME/auth (directory 0700, files 0600). grant takes an exact http(s) origin (scheme, host and port; no path, query, fragment or userinfo), username, secret, optional label and ttlSeconds (60-3600, default 900), encrypts the secret with AES-256-GCM and stores the 32-byte master key in the system keychain (macOS security, Linux secret-tool). One effective grant per origin and 20 overall; the same origin+username replaces the previous grant. list returns metadata only, sorted by expiresAt. revoke takes grantId or origin. status reports backend, vaultReady, grantCount and auditPath, and returns vaultReady=false instead of throwing when the backend is unavailable. The secret is never returned; errors use AUTH_BACKEND_UNAVAILABLE, AUTH_PERMISSIONS, AUTH_LIMIT, AUTH_GRANT_MISSING, AUTH_GRANT_EXPIRED and INVALID_ARGS. Windows is not supported in v1.'
  )
];
// Core keeps the everyday navigation, observation, form and round tools, plus `dialog`: a
// pending confirm/prompt blocks the tab, so a core-only client needs an escape hatch.
// Niche surfaces (pointer primitives, iframe frames, keep-live, emulation, diagnostics, PDF)
// stay in `full`.
const coreNames = new Set(['help','open','round_end','list','inspect','run','snapshot','read','get','is','wait','find','click','dblclick','fill','secret_fill','login','login_result','type','press','hover','focus','check','uncheck','select','scroll','scrollintoview','navigate','back','forward','reload','screenshot','handoff','handoff_restore','dialog','close','skills','run_skill','auth']
  .map(name => `tab_ferre_${name}`));
coreNames.add('tab_ferre_extract');
// Multi-tab work stays one tool call, so the batch primitives belong to the core surface.
for (const name of ['read_many', 'close_many', 'open_many', 'workflow', 'workflow_status']) coreNames.add(`tab_ferre_${name}`);
export function toolList(profile = 'full') {
  const tools = profile === 'core' ? allTools.filter(item => coreNames.has(item.name)) : allTools;
  const full = process.env.TAB_FERRE_MCP_FULL_SCHEMA === '1';
  return tools.map(({ name, description, inputSchema, listSchema }) => ({
    name, description, inputSchema: full ? inputSchema : listSchema
  }));
}

export const instructions = `TabFerre manages background tabs in rounds. A round is one user request. On the first tab of each request, call tab_ferre_open with name = a short task description of the user's overall intent and new_round=true; further opens join the same round. Name the round by the task, never by a site host, account name, session id, test string or bare token. When the request is fully handled, call tab_ferre_round_end once before the final response; never end a round between subtasks. For a short sequence of actions use tab_ferre_run; for list work use its for_each step (role/name + per-item steps) with skip/limit instead of one turn per item. Observe with snapshot/read/get after each action; the snapshot is then a delta. On heavy pages pass selector and frames=top. On high-risk sites keep humanized input, add a short wait between list items, and hand off for sign-in or CAPTCHA. Challenge details.tier: 1 rate limit, 2 handoff, 3 stop. Call tab_ferre_help when a tool's options are unclear.`;

function helpResult(requested, active) {
  if (requested === undefined) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          tools: allTools.filter(item => active.has(item.name))
            .map(({ name, description }) => ({ name, summary: description }))
        })
      }]
    };
  }
  const wanted = requested.startsWith('tab_ferre_') ? requested : `tab_ferre_${requested}`;
  const target = active.has(wanted) && allTools.find(item => item.name === wanted);
  if (!target) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${requested}`, code: 'unknown_tool' }) }]
    };
  }
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ name: target.name, summary: target.description, details: target.details, inputSchema: target.inputSchema })
    }]
  };
}

let sharedAuthStore;
function sharedAuth() {
  return sharedAuthStore ||= createAuthStore();
}

// The vault is local state, not a browser action: it runs in the MCP process so a busy tab
// can never block a grant or a revoke, and the host never receives the secret.
async function authCall(store, args) {
  switch (args.operation) {
    case 'status': return store.status();
    case 'list': return store.list();
    case 'grant': return store.grant(args);
    case 'revoke': return store.revoke(args);
    default: throw new Error(`Unknown auth operation: ${args.operation}`);
  }
}

// One tool call, separated from the transport so tests can drive it with a stub host. `active`
// is the profile's tool-name set; `invoke` is the lease-wrapped host call. Validation always
// uses the full schema, never the compact list schema.
export async function callTool(active, invoke, name, args = {}, context = {}) {
  try {
    if (!active.has(name)) throw new Error('Unknown tool');
    const target = allTools.find(item => item.name === name);
    const action = name.slice('tab_ferre_'.length);
    const { session, ...rest } = validateSchema(target.inputSchema, args);
    if (action === 'help') return helpResult(rest.tool, active);
    if (action === 'auth') return {
      content: [{ type: 'text', text: JSON.stringify(await authCall(context.auth || sharedAuth(), rest)) }]
    };
    if (Object.hasOwn(inputs, action)) validateAction(action, rest);
    const result = action === 'run' ? await runSteps(invoke, session, rest.steps, { snapshot: Boolean(rest.snapshot) }) :
      action === 'skills' ? listSkills() :
        action === 'run_skill' ? await runSkill(invoke, session, rest.skill) :
          await invoke(action, session, rest);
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
          ...(error?.details !== undefined ? { details: redactDeep(error.details) } : {}),
          ...(typeof error?.dispatched === 'boolean' ? { dispatched: error.dispatched } : {}),
          ...(Number.isInteger(error?.attempt) ? { attempt: error.attempt } : {}),
          ...(error?.retried === true ? { retried: true } : {})
        })
      }]
    };
  }
}

export async function mcp() {
  const profile = process.env.TAB_FERRE_MCP_PROFILE || 'full';
  if (!['core', 'full'].includes(profile))
    console.error(`tab-ferre: unknown TAB_FERRE_MCP_PROFILE "${profile}", using full`);
  const tools = toolList(profile === 'core' ? 'core' : 'full');
  const active = new Set(tools.map(item => item.name));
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
  server.setRequestHandler(CallToolRequestSchema, request =>
    callTool(active, invoke, request.params.name, request.params.arguments || {}));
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
