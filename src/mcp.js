import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { client } from './client.js';
import { onDemand } from './service.js';
import { descriptions, inputs, newRoundSpec, roundNameSpec, schema, validateAction, validateSchema } from './actions.js';
import { listSkills, runSkill } from './skills.js';
import { secret } from './config.js';
import { lifecyclePolicy } from './lifecycle.js';

const session = { type: 'string', minLength: 36, maxLength: 36 };
const inspectSections = {
  type: 'array', minItems: 1, maxItems: 5, optional: true,
  items: { type: 'string', enum: ['logs', 'ax', 'frames', 'console', 'errors'] }
};
const tool = (name, description, properties) => ({
  name: `tab_ferre_${name}`, description, inputSchema: schema(properties)
});
const tools = [
  tool('open', 'Open a background tab for the current user request. A round is one user request: on the first open pass name = a short summary (24 characters or fewer) of the user\'s overall intent and new_round=true; every further open in the same request joins the same round and Chrome tab group automatically. Do not use a subtask name. When the request is fully handled, call tab_ferre_round_end once before your final response.', {
    url: inputs.navigate.url, name: roundNameSpec, new_round: { ...newRoundSpec, optional: true }
  }),
  tool('round_end', 'Finish the current round: close every agent-controlled tab opened for this user request and remove its Chrome tab group. Call this once when the user\'s request is fully handled, before your final response. Tabs the user has taken over are ungrouped and left open. Safe to call again.', {}),
  tool('list', 'List only the tabs and rounds owned by this MCP connection.', {}),
  tool('inspect', 'Read session state, action history, last snapshot and recording index. Pass sections to omit heavy fields.', { session, sections: inspectSections }),
  ...Object.entries(inputs).map(([name, properties]) => tool(name, descriptions[name], { session, ...properties })),
  tool('skills', 'List installed, versioned YAML skills.', {}),
  tool('run_skill', 'Run one installed name@version skill in your session.', {
    session, skill: { type: 'string', minLength: 1, maxLength: 100 }
  })
];

const instructions = `TabFerre manages background tabs in rounds. A round is one user request. On the first tab of each request, call tab_ferre_open with name set to a short summary of the user's overall intent and new_round=true; further opens in the same request join the same round automatically. When the request is fully handled, before your final response, call tab_ferre_round_end once to close the round's tabs and remove its Chrome group. Never use a subtask name as the round name, and do not call round_end between subtasks.`;

export async function mcp() {
  const server = new Server({ name: 'tab-ferre', version: '0.1.0' }, {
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
      const result = action === 'skills' ? listSkills() :
        action === 'run_skill' ? await runSkill(invoke, session, args.skill) :
          await invoke(action, session, args);
      if (action === 'screenshot') {
        const mimeType = (result.format || 'jpeg') === 'png' ? 'image/png' : 'image/jpeg';
        return { content: [{ type: 'image', mimeType, data: result.data }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: error.message, code: error.code || 'ACTION_FAILED' }) }]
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
