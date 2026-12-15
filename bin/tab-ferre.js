#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { home, packageName, packageVersion, protocolVersion, root } from '../src/config.js';
import { client } from '../src/client.js';
import { ensureSocketHost, onDemand } from '../src/service.js';
import { installedDir } from '../src/installation.js';
import { dependenciesInstalled, installDependencies } from '../src/runtime.js';
import { validateAction } from '../src/actions.js';
import { serializeResult } from '../src/cli-output.js';
import { runSteps } from '../src/batch.js';
import { doctor } from '../src/doctor.js';
import { setupReport, updateReport, doctorReport, uninstallReport } from '../src/report.js';
import { createRunStore, runRetentionMs } from '../src/workflow.js';

const [command = 'help', ...args] = process.argv.slice(2);
const help = `TabFerre — An agent plugin to operate multiple browser tabs
A lightweight MCP plugin that ferries agent commands to concurrent browser tabs.

  tab-ferre setup [--json] [--client auto|none|id[,id]]
                  [--extension auto|store|unpacked] [--extension-id ID] [--auto-update[=false]]
                  [--open-extension-page]
  tab-ferre update [--json] | start | status | doctor [--json]
  tab-ferre uninstall [--json] [--keep-state]
  setup, update and doctor print a human summary; pass --json for the structured result.
  tab-ferre guide | install-guide [--zh-CN] | extension-path | version
  tab-ferre open URL [TASK] [--new-round] | list [--needs-human] | inspect SESSION [--sections LIST]
                  TASK describes the user's intent for the Chrome group; never a host, account, session id or bare token
  tab-ferre snapshot SESSION [--interactive] [--compact] [--depth N] [--selector CSS] [--frames all|top] [--include href,src] [--since ID] [--full]
  tab-ferre read SESSION | get SESSION KIND [REF|SELECTOR] [--attr NAME]
  tab-ferre extract SESSION ROOT --fields JSON [--limit N] [--frames all|top] [--required LIST]
  tab-ferre is SESSION visible|enabled|checked REF
  tab-ferre find SESSION BY VALUE ACTION [TEXT] [--exact] [--name NAME] [--confirm-token TOKEN]
  tab-ferre wait SESSION time|text|url|load|ref [VALUE] [--state STATE] [--timeout MS]
  tab-ferre click SESSION REF [--button left|right|middle] [--modifiers LIST] [--new-tab] [--humanize=false] [--settle=false] [--settle-timeout MS] [--confirm-token TOKEN]
  tab-ferre tap|dblclick SESSION REF [--confirm-token TOKEN] | type SESSION REF TEXT [--humanize[=false]] | fill SESSION REF TEXT [--humanize]  (all accept --settle=false [--settle-timeout MS])
  tab-ferre press SESSION KEY | keyboard SESSION type|inserttext TEXT [--humanize=false] [--settle=false]
  tab-ferre hover|check|uncheck SESSION REF [--humanize=false] | focus|scrollintoview SESSION REF
  tab-ferre select SESSION REF VALUE... [--settle=false] | scroll SESSION DY [DX] [--humanize=false]
  tab-ferre drag SESSION SOURCE TARGET [--humanize=false] [--settle=false] | mouse SESSION ACTION [ARGS]
  tab-ferre navigate SESSION URL [--settle=false] [--settle-timeout MS] | back|forward|reload SESSION [--settle=false]
  tab-ferre frame SESSION [REF] | frame-main SESSION
  tab-ferre keep-live SESSION live|throttled|frozen (on/off aliases)
  tab-ferre screenshot SESSION OUTPUT [--full] [--format jpeg|png] [--quality N] [--annotated]
  tab-ferre pdf SESSION OUTPUT
  tab-ferre dialog SESSION status|accept|dismiss [TEXT]
  tab-ferre console|errors SESSION [--clear]
  tab-ferre set SESSION viewport|device|geo|offline|media|headers|credentials ARGS...
  tab-ferre handoff SESSION | interrupt SESSION | handoff-restore SESSION TOKEN | close [SESSION] | round-end
  tab-ferre safety status
  tab-ferre run SESSION FILE|- [--snapshot]
  tab-ferre read-many SESSION... [--concurrency N] [--max-chars N] [--no-text] [--fail-fast]
  tab-ferre close-many SESSION... [--concurrency N] [--no-keep-human]
  tab-ferre workflow FILE|- | workflow-status RUN_ID [--cancel]
  tab-ferre runs list | runs show RUN_ID | runs clear
                  list/show/clear the local 7-day workflow artifacts under ~/.tab-ferre/runs
  tab-ferre open-many URL... [--name TASK] [--new-round] [--referrer URL] [--keep-live | --keep-live-mode MODE]
                  [--concurrency N] [--ramp 3,6,9] [--batch-pause-ms N] [--keep-opened]
  tab-ferre skill list | skill run NAME@VERSION SESSION
  tab-ferre mcp

An MCP process owns its own sessions. CLI uses a local identity;
set TAB_FERRE_OWNER to a separate random 32-byte key for each CLI agent.
Only explicit human controls in the page dock can resume a tab.`;

function options(argv, booleans = []) {
  const positional = [], values = {}, switches = new Set(booleans);
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (!item.startsWith('--')) { positional.push(item); continue; }
    const split = item.indexOf('='), key = split < 0 ? item.slice(2) : item.slice(2, split);
    if (!key) throw new Error('Invalid option');
    if (switches.has(key)) {
      if (split >= 0) values[key] = item.slice(split + 1) !== 'false';
      else values[key] = true;
      continue;
    }
    const value = split >= 0 ? item.slice(split + 1) : argv[++index];
    if (value === undefined || (split < 0 && value.startsWith('--'))) throw new Error(`Missing --${key}`);
    values[key] = value;
  }
  return { positional, values };
}

function number(value, name) {
  const result = Number(value);
  if (!Number.isFinite(result)) throw new Error(`${name} must be a number`);
  return result;
}

function integer(value, name) {
  const result = number(value, name);
  if (!Number.isInteger(result)) throw new Error(`${name} must be an integer`);
  return result;
}

function required(positional, count) {
  if (positional.length < count) throw new Error(`Expected ${count} positional arguments`);
}

// Actions that can navigate settle by default; `--settle=false` returns as soon as the input is
// sent and `--settle-timeout MS` bounds the wait for the new document to become quiet.
function settling(values) {
  return {
    ...(values.settle !== undefined ? { settle: values.settle } : {}),
    ...(values['settle-timeout'] !== undefined
      ? { settleTimeout: integer(values['settle-timeout'], 'settle-timeout') } : {})
  };
}

async function stdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function action(call, name, session, args = {}) {
  return call(name, session, validateAction(name, args));
}

function screenshotOptions(values, output) {
  const format = values.format || (extname(output).toLowerCase() === '.png' ? 'png' : 'jpeg');
  return {
    ...(values.full ? { full: true } : {}),
    ...(format ? { format } : {}),
    ...(values.quality !== undefined ? { quality: integer(values.quality, 'quality') } : {}),
    ...(values.annotated ? { annotated: true } : {})
  };
}

async function main() {
  if (['help', '--help', '-h'].includes(command)) return help;
  if (command === 'verify-runtime') {
    // Import the optional execution paths too: an incomplete dependency copy must
    // fail before it can replace the working installation.
    await import('../src/mcp.js');
    await import('../src/host.js');
  }
  if (['version', '--version', 'verify-runtime'].includes(command))
    return { name: packageName, version: packageVersion, protocol: protocolVersion };
  if (command === 'install-guide') {
    const chinese = args.includes('--zh-CN') || args.includes('--zh');
    return readFileSync(join(root, chinese ? 'INSTALL.zh-CN.md' : 'INSTALL.md'), 'utf8');
  }
  if (command === 'guide') {
    const path = join(root, 'skill', 'GUIDE.md');
    if (!existsSync(path)) throw new Error('Guide not found; run npx tab-ferre setup');
    return readFileSync(path, 'utf8');
  }
  if (command === 'extension-path') {
    if (!existsSync(join(installedDir, 'manifest.json'))) throw new Error('Run tab-ferre setup to prepare the extension');
    return installedDir;
  }
  if (command === 'mcp') { await (await import('../src/mcp.js')).mcp(); return; }
  if (command === 'native-host') { await (await import('../src/host.js')).nativeHost(); return; }
  // Run artifacts are local files, so listing/showing/clearing them works without a host.
  if (command === 'runs') {
    const { positional } = options(args, ['json']);
    if (positional.length < 1 || positional.length > 2 || !['list', 'show', 'clear'].includes(positional[0]))
      throw new Error('Expected runs list|show RUN_ID|clear');
    const store = createRunStore({ stateDir: home });
    if (positional[0] === 'list') {
      const values = store.list();
      return {
        ok: true, directory: store.directory, retentionDays: Math.round(runRetentionMs / 86_400_000),
        count: values.length, runs: values
      };
    }
    if (positional[0] === 'show') {
      if (positional.length !== 2) throw new Error('Expected RUN_ID');
      const value = store.read(positional[1]);
      if (!value)
        throw Object.assign(new Error(`Unknown or expired run: ${positional[1]}`), { code: 'NOT_FOUND' });
      return value;
    }
    if (positional.length !== 1) throw new Error('runs clear takes no arguments');
    return { ok: true, directory: store.directory, deleted: store.clear() };
  }
  const raw = client(process.env.TAB_FERRE_OWNER), call = onDemand(raw);
  if (command === 'start') return ensureSocketHost(raw);
  if (command === 'setup') {
    const { positional, values } = options(args, ['json', 'auto-update', 'open-extension-page']);
    if (positional.length || Object.keys(values).some(key => !['json', 'client', 'extension', 'extension-id', 'auto-update', 'open-extension-page'].includes(key)))
      throw new Error('Invalid setup options; run tab-ferre help');
    if (!dependenciesInstalled()) installDependencies();
    const result = await (await import('../src/setup.js')).setup({
      clients: values.client, extension: values.extension, id: values['extension-id'], autoUpdate: values['auto-update'],
      openExtensionPage: values['open-extension-page'], call: raw
    });
    return values.json ? result : setupReport(result);
  }
  if (command === 'update') {
    const { positional, values } = options(args, ['json', 'automatic']);
    if (positional.length || Object.keys(values).some(key => !['json', 'automatic'].includes(key)))
      throw new Error('Invalid update options; run tab-ferre help');
    const result = await (await import('../src/update.js')).update({ automatic: Boolean(values.automatic) });
    return values.json ? result : updateReport(result);
  }
  if (command === 'uninstall') {
    const { positional, values } = options(args, ['json', 'keep-state']);
    if (positional.length || Object.keys(values).some(key => !['json', 'keep-state'].includes(key)))
      throw new Error('Invalid uninstall options; run tab-ferre help');
    const result = await (await import('../src/uninstall.js')).uninstall({
      keepState: Boolean(values['keep-state']), call: raw
    });
    return values.json ? result : uninstallReport(result);
  }
  if (command === 'status') {
    try { return await raw(command); }
    catch (error) {
      if (error.code === 'DAEMON_OFFLINE')
        throw Object.assign(new Error('Chrome host offline'), { code: 'CHROME_OFFLINE', status: 503 });
      throw error;
    }
  }
  if (command === 'doctor') {
    const { positional, values } = options(args, ['json']);
    if (positional.length) throw new Error('Expected no arguments');
    const result = await doctor({ call: raw });
    if (!result.ok) process.exitCode = 1;
    return values.json ? result : doctorReport(result);
  }
  if (command === 'list') {
    const { positional, values } = options(args, ['needs-human']);
    if (positional.length || Object.keys(values).some(key => key !== 'needs-human'))
      throw new Error('Invalid list options; run tab-ferre help');
    const filter = values['needs-human'] === undefined ? undefined : { needs_human: Boolean(values['needs-human']) };
    return call(command, undefined, filter);
  }
  if (command === 'run') {
    const { positional, values } = options(args, ['snapshot']);
    if (positional.length !== 2) throw new Error('Expected SESSION FILE|-');
    const [session, file] = positional;
    const text = file === '-' ? await stdin() : readFileSync(file, 'utf8');
    let steps;
    try { steps = JSON.parse(text); } catch { throw new Error('Steps must be a JSON array'); }
    return runSteps(call, session, steps, { snapshot: Boolean(values.snapshot) });
  }
  if (command === 'read-many') {
    const { positional, values } = options(args, ['no-text', 'fail-fast']);
    if (!positional.length) throw new Error('Expected SESSION...');
    return call('read_many', null, {
      sessions: positional,
      ...(values.concurrency !== undefined ? { concurrency: integer(values.concurrency, 'concurrency') } : {}),
      ...(values['max-chars'] !== undefined ? { maxChars: integer(values['max-chars'], 'maxChars') } : {}),
      ...(values['no-text'] ? { includeText: false } : {}),
      ...(values['fail-fast'] ? { failFast: true } : {})
    });
  }
  if (command === 'close-many') {
    const { positional, values } = options(args, ['no-keep-human']);
    if (!positional.length) throw new Error('Expected SESSION...');
    return call('close_many', null, {
      sessions: positional,
      ...(values.concurrency !== undefined ? { concurrency: integer(values.concurrency, 'concurrency') } : {}),
      ...(values['no-keep-human'] ? { keepHuman: false } : {})
    });
  }
  if (command === 'open-many') {
    const { positional, values } = options(args, ['new-round', 'keep-live', 'keep-opened']);
    if (!positional.length) throw new Error('Expected URL...');
    if (values['keep-live'] && values['keep-live-mode'] !== undefined)
      throw new Error('--keep-live and --keep-live-mode cannot be combined');
    if (values['keep-live-mode'] !== undefined &&
        !['live', 'throttled', 'frozen'].includes(values['keep-live-mode']))
      throw new Error('Expected live, throttled or frozen');
    const ramp = values.ramp === undefined
      ? undefined
      : values.ramp.split(',').filter(Boolean).map(item => integer(item, 'ramp'));
    return call('open_many', null, {
      urls: positional,
      ...(values.name !== undefined ? { name: values.name } : {}),
      ...(values['new-round'] ? { newRound: true } : {}),
      ...(values.referrer !== undefined ? { referrer: values.referrer } : {}),
      ...(values['keep-live'] ? { keepLive: true } : {}),
      ...(values['keep-live-mode'] !== undefined ? { keepLiveMode: values['keep-live-mode'] } : {}),
      ...(values.concurrency !== undefined ? { concurrency: integer(values.concurrency, 'concurrency') } : {}),
      ...(ramp && ramp.length ? { ramp } : {}),
      ...(values['batch-pause-ms'] !== undefined
        ? { batchPauseMs: integer(values['batch-pause-ms'], 'batchPauseMs') } : {}),
      ...(values['keep-opened'] ? { cleanup: 'keep_opened' } : {})
    });
  }
  if (command === 'workflow' || command === 'workflow-status') {
    if (command === 'workflow-status') {
      const { positional, values } = options(args, ['cancel']);
      if (positional.length !== 1) throw new Error('Expected RUN_ID');
      return call('workflow_status', null, {
        runId: positional[0], ...(values.cancel ? { cancel: true } : {})
      });
    }
    if (args.length !== 1) throw new Error('Expected FILE|-');
    const text = args[0] === '-' ? await stdin() : readFileSync(args[0], 'utf8');
    let definition;
    try { definition = JSON.parse(text); } catch { throw new Error('Workflow must be a JSON object'); }
    return call('workflow', null, definition);
  }
  if (command === 'close' && args.length === 0) return call('release');
  if (command === 'round-end') return call('round_end');
  if (command === 'safety') {
    const { positional } = options(args, []);
    if (positional.length !== 1 || positional[0] !== 'status')
      throw new Error('Expected safety status');
    return call('safety', null, { action: 'status' });
  }
  if (command === 'skill' && args[0] === 'list') return (await import('../src/skills.js')).listSkills();
  if (command === 'skill' && args[0] === 'run' && args.length === 3)
    return (await import('../src/skills.js')).runSkill(call, args[2], args[1]);
  if (command === 'open') {
    const newRound = args.includes('--new-round');
    const positional = args.filter(item => item !== '--new-round');
    if (positional.length >= 1 && positional.length <= 2)
      return call('open', null, { url: positional[0], name: positional[1] || '', new_round: newRound });
  }
  if (command === 'inspect') {
    const { positional, values } = options(args);
    if (positional.length !== 1) throw new Error('Expected SESSION');
    return call(command, positional[0], values.sections ? { sections: values.sections.split(',').filter(Boolean) } : {});
  }

  if (command === 'snapshot') {
    const { positional, values } = options(args, ['interactive', 'compact', 'full']);
    if (positional.length !== 1) throw new Error('Expected SESSION');
    return action(call, command, positional[0], {
      ...(values.interactive ? { interactive: true } : {}),
      ...(values.compact ? { compact: true } : {}),
      ...(values.depth !== undefined ? { depth: integer(values.depth, 'depth') } : {}),
      ...(values.selector !== undefined ? { selector: values.selector } : {}),
      ...(values.frames !== undefined ? { frames: values.frames } : {}),
      ...(values.include !== undefined ? { include: values.include.split(',').filter(Boolean) } : {}),
      ...(values.since !== undefined ? { since: values.since } : {}),
      ...(values.full ? { full: true } : {})
    });
  }
  if (command === 'read') {
    required(args, 1);
    if (args.length !== 1) throw new Error('Expected SESSION');
    return action(call, command, args[0]);
  }
  if (command === 'extract') {
    const { positional, values } = options(args);
    if (positional.length !== 2) throw new Error('Expected SESSION ROOT');
    if (values.fields === undefined) throw new Error('Expected --fields JSON');
    let fields;
    try { fields = JSON.parse(values.fields); } catch { throw new Error('--fields must be a JSON object'); }
    return action(call, command, positional[0], {
      root: positional[1],
      fields,
      ...(values.limit !== undefined ? { limit: integer(values.limit, 'limit') } : {}),
      ...(values.frames !== undefined ? { frames: values.frames } : {}),
      ...(values.required !== undefined ? { required: values.required.split(',').filter(Boolean) } : {})
    });
  }
  if (command === 'get') {
    const { positional, values } = options(args);
    required(positional, 2);
    const [session, kind, operand, attribute] = positional;
    const parsed = {
      kind,
      ...(values.attr || attribute ? { attribute: values.attr || attribute } : {}),
      ...(values.selector !== undefined ? { selector: values.selector } : {})
    };
    if (kind === 'count' && operand !== undefined) parsed.selector = operand;
    else if (!['title', 'url'].includes(kind) && operand !== undefined && !parsed.selector) parsed.ref = operand;
    return action(call, command, session, parsed);
  }
  if (command === 'is') {
    required(args, 3);
    if (args.length !== 3) throw new Error('Expected SESSION STATE REF');
    return action(call, command, args[0], { state: args[1], ref: args[2] });
  }
  if (command === 'find') {
    const { positional, values } = options(args, ['exact']);
    required(positional, 3);
    const [session, by, value, findAction, text] = positional;
    return action(call, command, session, {
      by, value, action: findAction,
      ...(text !== undefined ? { text } : {}),
      ...(values.exact ? { exact: true } : {}),
      ...(values.name !== undefined ? { name: values.name } : {}),
      ...(values['confirm-token'] !== undefined ? { confirmToken: values['confirm-token'] } : {})
    });
  }
  if (command === 'wait') {
    const { positional, values } = options(args);
    required(positional, 2);
    const [session, condition, value] = positional;
    return action(call, command, session, {
      condition,
      ...(value !== undefined ? { value } : {}),
      ...(values.state !== undefined ? { state: values.state } : {}),
      ...(values.timeout !== undefined ? { timeout: integer(values.timeout, 'timeout') } : {})
    });
  }
  if (command === 'click') {
    const { positional, values } = options(args, ['new-tab', 'humanize', 'settle']);
    if (positional.length !== 2) throw new Error('Expected SESSION REF');
    return action(call, command, positional[0], {
      ref: positional[1],
      ...(values.button ? { button: values.button } : {}),
      ...(values.modifiers ? { modifiers: values.modifiers } : {}),
      ...(values['new-tab'] ? { new_tab: true } : {}),
      ...(values.humanize !== undefined ? { humanize: values.humanize } : {}),
      ...(values['confirm-token'] !== undefined ? { confirmToken: values['confirm-token'] } : {}),
      ...settling(values)
    });
  }
  if (['tap', 'dblclick', 'hover', 'check', 'uncheck'].includes(command)) {
    const { positional, values } = options(args, ['humanize', 'settle']);
    if (positional.length !== 2) throw new Error('Expected SESSION REF');
    return action(call, command, positional[0], {
      ref: positional[1],
      ...(values.humanize !== undefined ? { humanize: values.humanize } : {}),
      ...(['tap', 'dblclick'].includes(command) && values['confirm-token'] !== undefined
        ? { confirmToken: values['confirm-token'] } : {}),
      ...(command === 'hover' ? {} : settling(values))
    });
  }
  if (command === 'focus' || command === 'scrollintoview') {
    if (args.length !== 2) throw new Error('Expected SESSION REF');
    return action(call, command, args[0], { ref: args[1] });
  }
  if (['fill', 'type'].includes(command)) {
    const { positional, values } = options(args, ['humanize', 'settle']);
    if (positional.length !== 3) throw new Error('Expected SESSION REF TEXT');
    return action(call, command, positional[0], {
      ref: positional[1], text: positional[2],
      ...(values.humanize !== undefined ? { humanize: values.humanize } : {}),
      ...settling(values)
    });
  }
  if (command === 'press') {
    const { positional, values } = options(args, ['settle']);
    if (positional.length !== 2) throw new Error('Expected SESSION KEY');
    return action(call, command, positional[0], { key: positional[1], ...settling(values) });
  }
  if (command === 'keyboard') {
    const { positional, values } = options(args, ['humanize', 'settle']);
    if (positional.length !== 3) throw new Error('Expected SESSION MODE TEXT');
    return action(call, command, positional[0], {
      mode: positional[1], text: positional[2],
      ...(values.humanize !== undefined ? { humanize: values.humanize } : {}),
      ...settling(values)
    });
  }
  if (command === 'select') {
    const { positional, values } = options(args, ['settle']);
    required(positional, 3);
    const [session, element, ...selected] = positional;
    return action(call, command, session, selected.length === 1
      ? { ref: element, value: selected[0], ...settling(values) }
      : { ref: element, values: selected, ...settling(values) });
  }
  if (command === 'scroll') {
    const { positional, values } = options(args, ['humanize']);
    required(positional, 2);
    if (positional.length > 3) throw new Error('Expected SESSION DY [DX]');
    return action(call, command, positional[0], {
      ...(positional[1] !== undefined ? { dy: integer(positional[1], 'dy') } : {}),
      ...(positional[2] !== undefined ? { dx: integer(positional[2], 'dx') } : {}),
      ...(values.humanize !== undefined ? { humanize: values.humanize } : {})
    });
  }
  if (command === 'drag') {
    const { positional, values } = options(args, ['humanize', 'settle']);
    if (positional.length !== 3) throw new Error('Expected SESSION SOURCE TARGET');
    return action(call, command, positional[0], {
      source: positional[1], target: positional[2],
      ...(values.humanize !== undefined ? { humanize: values.humanize } : {}),
      ...settling(values)
    });
  }
  if (command === 'mouse') {
    required(args, 2);
    const [session, mouseAction, ...values] = args;
    if (mouseAction === 'move') return action(call, command, session, {
      action: mouseAction, x: number(values[0], 'x'), y: number(values[1], 'y')
    });
    if (mouseAction === 'down' || mouseAction === 'up') return action(call, command, session, {
      action: mouseAction, ...(values[0] ? { button: values[0] } : {})
    });
    if (mouseAction === 'wheel') return action(call, command, session, {
      action: mouseAction, ...(values[0] !== undefined ? { dy: number(values[0], 'dy') } : {}),
      ...(values[1] !== undefined ? { dx: number(values[1], 'dx') } : {})
    });
    throw new Error('Unknown mouse action');
  }
  if (command === 'navigate') {
    const { positional, values } = options(args, ['settle']);
    if (positional.length !== 2) throw new Error('Expected SESSION URL');
    return action(call, command, positional[0], { url: positional[1], ...settling(values) });
  }
  if (['back', 'forward', 'reload', 'frame-main'].includes(command)) {
    const { positional, values } = options(args, command === 'frame-main' ? [] : ['settle']);
    if (positional.length !== 1) throw new Error('Expected SESSION');
    return action(call, command === 'frame-main' ? 'frame_main' : command, positional[0], settling(values));
  }
  if (command === 'frame') {
    if (args.length < 1 || args.length > 2) throw new Error('Expected SESSION [REF]');
    return action(call, command, args[0], args[1] ? { ref: args[1] } : {});
  }
  if (command === 'keep-live') {
    if (args.length !== 2) throw new Error('Expected SESSION live|throttled|frozen');
    const aliases = { on: 'live', true: 'live', off: 'throttled', false: 'throttled' };
    const mode = aliases[args[1]] ?? (['live', 'throttled', 'frozen'].includes(args[1]) ? args[1] : null);
    if (!mode) throw new Error('Expected live, throttled, frozen, on or off');
    return action(call, 'keep_live', args[0], { mode });
  }
  if (command === 'screenshot') {
    const { positional, values } = options(args, ['full', 'annotated']);
    if (positional.length !== 2) throw new Error('Expected SESSION OUTPUT');
    const [session, output] = positional;
    const result = await action(call, command, session, screenshotOptions(values, output));
    writeFileSync(output, Buffer.from(result.data, 'base64'), { mode: 0o600, flag: 'wx' });
    return output;
  }
  if (command === 'pdf') {
    if (args.length !== 2) throw new Error('Expected SESSION OUTPUT');
    const result = await action(call, command, args[0]);
    writeFileSync(args[1], Buffer.from(result.data, 'base64'), { mode: 0o600, flag: 'wx' });
    return args[1];
  }
  if (command === 'dialog') {
    required(args, 2);
    if (args.length > 3) throw new Error('Expected SESSION ACTION [TEXT]');
    return action(call, command, args[0], { action: args[1], ...(args[2] !== undefined ? { text: args[2] } : {}) });
  }
  if (command === 'console' || command === 'errors') {
    const { positional, values } = options(args, ['clear']);
    if (positional.length !== 1) throw new Error('Expected SESSION');
    return action(call, command, positional[0], values.clear ? { clear: true } : {});
  }
  if (command === 'set') {
    required(args, 3);
    const [session, setting, ...values] = args;
    let parsed;
    if (setting === 'viewport') parsed = {
      setting, width: integer(values[0], 'width'), height: integer(values[1], 'height'),
      ...(values[2] !== undefined ? { scale: number(values[2], 'scale') } : {})
    };
    else if (setting === 'geo') parsed = { setting, x: number(values[0], 'longitude'), y: number(values[1], 'latitude') };
    else if (setting === 'credentials') parsed = { setting, username: values[0], password: values[1] };
    else if (setting === 'media') parsed = {
      setting, media: values[0], ...(values.includes('reduced-motion') ? { reduced_motion: true } : {})
    };
    else if (setting === 'headers') parsed = { setting, headers: values.join(' ') };
    else parsed = { setting, value: values.join(' ') };
    return action(call, command, session, parsed);
  }
  if (command === 'handoff' || command === 'interrupt' || command === 'close') {
    if (args.length !== 1) throw new Error('Expected SESSION');
    return action(call, command, args[0]);
  }
  if (command === 'handoff-restore') {
    if (args.length !== 2) throw new Error('Expected SESSION TOKEN');
    return action(call, 'handoff_restore', args[0], { restoreToken: args[1] });
  }
  throw new Error('Invalid command or arguments. Run tab-ferre help.');
}

try {
  const result = await main();
  if (result !== undefined) console.log(serializeResult(result, process.stdout));
} catch (error) {
  if (args.includes('--json') || args.includes('--json=true'))
    console.log(JSON.stringify({
      ok: false, state: 'failed', code: error.code || 'INSTALL_FAILED', error: error.message,
      ...(error.details !== undefined ? { details: error.details } : {})
    }));
  else {
    const retry = [
      Number.isInteger(error.attempt) ? `attempt ${error.attempt}` : '',
      error.dispatched === true ? 'dispatched' : ''
    ].filter(Boolean).join(', ');
    console.error(`tab-ferre: ${error.code ? `[${error.code}] ` : ''}${error.message}${retry ? ` (${retry})` : ''}`);
    // Keep the structured safety fields visible without changing the one-line error format.
    if (error.details !== undefined)
      console.error(JSON.stringify({ code: error.code || 'ACTION_FAILED', details: error.details }));
  }
  process.exitCode = 1;
}
