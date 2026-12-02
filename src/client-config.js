import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { parseDocument } from 'yaml';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';

const darwin = ctx => ctx.platform === 'darwin';
const win32 = ctx => ctx.platform === 'win32';
const appData = ctx => (ctx.env || process.env).APPDATA || join(ctx.home, 'AppData', 'Roaming');
const vscodeUser = ctx => darwin(ctx)
  ? join(ctx.home, 'Library', 'Application Support', 'Code', 'User')
  : win32(ctx) ? join(appData(ctx), 'Code', 'User') : join(ctx.home, '.config', 'Code', 'User');
const vscodeStorage = ctx => join(vscodeUser(ctx), 'globalStorage');
const traeUser = name => ctx => darwin(ctx)
  ? join(ctx.home, 'Library', 'Application Support', name, 'User')
  : win32(ctx) ? join(appData(ctx), name, 'User') : join(ctx.home, '.config', name, 'User');
const claudeDesktop = ctx => darwin(ctx)
  ? join(ctx.home, 'Library', 'Application Support', 'Claude')
  : win32(ctx) ? join(appData(ctx), 'Claude') : join(ctx.home, '.config', 'Claude');
const codebuddy = ctx => (ctx.env || process.env).CODEBUDDY_CONFIG_DIR || join(ctx.home, '.codebuddy');

const stdio = ctx => ({ command: ctx.node, args: [ctx.cli, 'mcp'] });

function target(path, options = {}) {
  return {
    path,
    format: options.format || 'json',
    key: options.key || ['mcpServers', 'tab-ferre'],
    entry: options.entry || stdio,
    detect: options.detect || (ctx => existsSync(path(ctx)) || existsSync(dirname(path(ctx))))
  };
}

// User-level configs only: setup runs outside a project, so project-scoped
// files (.vscode/mcp.json, .trae/mcp.json, .baidu-comate/mcp.json) are left to
// the user. A client is written only when its config or app directory exists.
export const clientConfigs = [
  { id: 'claude-desktop', label: 'Claude Desktop', targets: [target(ctx => join(claudeDesktop(ctx), 'claude_desktop_config.json'))] },
  { id: 'cursor', label: 'Cursor', targets: [target(ctx => join(ctx.home, '.cursor', 'mcp.json'))] },
  { id: 'windsurf', label: 'Windsurf', targets: [target(ctx => join(ctx.home, '.codeium', 'windsurf', 'mcp_config.json'))] },
  { id: 'gemini', label: 'Gemini CLI', targets: [target(ctx => join(ctx.home, '.gemini', 'settings.json'))] },
  { id: 'qwen', label: 'Qwen Code', targets: [target(ctx => join(ctx.home, '.qwen', 'settings.json'))] },
  { id: 'qoder', label: 'Qoder', targets: [target(ctx => join(ctx.home, '.qoder', 'settings.json'))] },
  { id: 'qoder-cn', label: 'Qoder CN', targets: [target(ctx => join(ctx.home, '.qoder-cn', 'settings.json'))] },
  { id: 'trae', label: 'Trae', targets: [target(ctx => join(traeUser('Trae')(ctx), 'mcp.json'))] },
  { id: 'trae-cn', label: 'Trae CN', targets: [target(ctx => join(traeUser('Trae CN')(ctx), 'mcp.json'))] },
  {
    id: 'codebuddy', label: 'CodeBuddy',
    targets: [target(ctx => join(codebuddy(ctx), '.mcp.json'), { format: 'json', detect: ctx => existsSync(codebuddy(ctx)) })]
  },
  {
    id: 'kiro', label: 'Kiro',
    targets: [target(ctx => join(ctx.home, '.kiro', 'settings', 'mcp.json'), { detect: ctx => existsSync(join(ctx.home, '.kiro')) })]
  },
  {
    id: 'junie', label: 'Junie',
    targets: [target(ctx => join(ctx.home, '.junie', 'mcp', 'mcp.json'), { detect: ctx => existsSync(join(ctx.home, '.junie')) })]
  },
  { id: 'droid', label: 'Factory Droid', targets: [target(ctx => join(ctx.home, '.factory', 'settings.json'))] },
  {
    id: 'cline', label: 'Cline', targets: [
      target(ctx => join(ctx.home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'), { detect: ctx => existsSync(join(ctx.home, '.cline')) }),
      target(ctx => join(vscodeStorage(ctx), 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'))
    ]
  },
  { id: 'roo', label: 'Roo Code', targets: [target(ctx => join(vscodeStorage(ctx), 'rooveterinaryinc.roo-cline', 'settings', 'mcp_settings.json'))] },
  { id: 'kilo', label: 'Kilo Code', targets: [target(ctx => join(vscodeStorage(ctx), 'kilocode.kilo-code', 'settings', 'mcp_settings.json'))] },
  {
    id: 'opencode', label: 'OpenCode',
    targets: [target(ctx => join(ctx.home, '.config', 'opencode', 'opencode.json'), {
      key: ['mcp', 'tab-ferre'], entry: ctx => ({ type: 'local', command: [ctx.node, ctx.cli, 'mcp'], enabled: true })
    })]
  },
  {
    id: 'vscode', label: 'VS Code', targets: [target(ctx => join(vscodeUser(ctx), 'mcp.json'), {
      format: 'jsonc', key: ['servers', 'tab-ferre'], entry: ctx => ({ type: 'stdio', command: ctx.node, args: [ctx.cli, 'mcp'] })
    })]
  },
  {
    id: 'zed', label: 'Zed', targets: [target(ctx => join(ctx.home, '.config', 'zed', 'settings.json'), {
      format: 'jsonc', key: ['context_servers', 'tab-ferre'], entry: stdio
    })]
  },
  {
    id: 'continue', label: 'Continue', targets: [target(ctx => join(ctx.home, '.continue', 'config.yaml'), {
      format: 'yaml-list', key: ['mcpServers'],
      entry: ctx => ({ name: 'tab-ferre', command: ctx.node, args: [ctx.cli, 'mcp'] })
    })]
  },
  {
    id: 'goose', label: 'Goose', targets: [target(ctx => join(ctx.home, '.config', 'goose', 'config.yaml'), {
      format: 'yaml-map', key: ['extensions', 'tab-ferre'],
      entry: ctx => ({ enabled: true, type: 'stdio', name: 'tab-ferre', cmd: ctx.node, args: [ctx.cli, 'mcp'], envs: {} })
    })]
  },
  {
    id: 'amp', label: 'Amp', targets: [target(ctx => join(ctx.home, '.config', 'amp', 'settings.json'), {
      key: ['amp', 'mcpServers', 'tab-ferre']
    })]
  }
];

function readText(path) {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
}

function writeText(path, text) {
  let mode = 0o600;
  try { mode = statSync(path).mode & 0o777; } catch {}
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

const getIn = (value, key) => key.reduce((current, part) => current == null ? undefined : current[part], value);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function updateJson(text, key, entry) {
  const errors = [];
  const value = text.trim() ? parseJsonc(text, errors, { allowTrailingComma: true }) : {};
  if (errors.length) throw new Error('existing config is not valid JSON');
  if (same(getIn(value, key), entry)) return { text, existing: true };
  const edits = modify(text || '{}', key, entry, { formattingOptions: { insertSpaces: true, tabSize: 2 } });
  return { text: applyEdits(text || '{}', edits) };
}

function updateYaml(text, key, entry, list) {
  const doc = parseDocument(text || '');
  if (doc.errors.length) throw new Error(`existing config is not valid YAML: ${doc.errors[0].message}`);
  const current = doc.getIn(key)?.toJSON?.() ?? (list ? [] : null);
  if (same(current, entry)) return { text, existing: true };
  if (list) {
    if (current != null && !Array.isArray(current))
      throw new Error('existing mcpServers is not a list');
    const items = Array.isArray(current) ? current : [];
    const index = items.findIndex(item => item && item.name === entry.name);
    doc.setIn(key, index >= 0
      ? [...items.slice(0, index), entry, ...items.slice(index + 1)]
      : [...items, entry]);
  } else {
    doc.setIn(key, entry);
  }
  return { text: doc.toString() };
}

function removeJson(text, key) {
  const errors = [];
  const value = text.trim() ? parseJsonc(text, errors, { allowTrailingComma: true }) : undefined;
  if (errors.length) throw new Error('existing config is not valid JSON');
  if (getIn(value, key) === undefined) return { text, removed: false };
  const edits = modify(text, key, undefined, { formattingOptions: { insertSpaces: true, tabSize: 2 } });
  return { text: applyEdits(text, edits), removed: true };
}

function removeYaml(text, key, list) {
  const doc = parseDocument(text || '');
  if (doc.errors.length) throw new Error(`existing config is not valid YAML: ${doc.errors[0].message}`);
  if (list) {
    const current = doc.getIn(key)?.toJSON?.();
    if (!Array.isArray(current)) return { text, removed: false };
    const items = current.filter(item => !item || item.name !== 'tab-ferre');
    if (items.length === current.length) return { text, removed: false };
    doc.setIn(key, items);
  } else {
    if (doc.getIn(key) === undefined) return { text, removed: false };
    doc.deleteIn(key);
  }
  return { text: doc.toString(), removed: true };
}

export function detectedConfigClients({ home, platform, env = process.env }) {
  const ctx = { home, platform, env };
  return clientConfigs.filter(client => client.targets.some(item => item.detect(ctx))).map(client => client.id);
}

export function installClientConfigs({ ids, home, platform, node, cli, env = process.env }) {
  const ctx = { home, platform, node, cli, env };
  const results = [];
  for (const id of ids) {
    const client = clientConfigs.find(item => item.id === id);
    if (!client) continue;
    const targets = client.targets.filter(item => item.detect(ctx));
    if (!targets.length) {
      results.push({ client: id, label: client.label, ok: false, code: 'CLIENT_NOT_FOUND' });
      continue;
    }
    const paths = [];
    try {
      let existing = true;
      for (const item of targets) {
        const path = item.path(ctx), entry = item.entry(ctx), text = readText(path);
        const update = item.format === 'yaml-list' ? updateYaml(text, item.key, entry, true)
          : item.format === 'yaml-map' ? updateYaml(text, item.key, entry, false)
            : updateJson(text, item.key, entry);
        if (!update.existing) {
          writeText(path, update.text.endsWith('\n') ? update.text : `${update.text}\n`);
          existing = false;
        }
        paths.push(path);
      }
      results.push({ client: id, label: client.label, ok: true, existing, path: paths[0], paths });
    } catch (error) {
      results.push({
        client: id, label: client.label, ok: false, code: 'CLIENT_CONFIGURATION_FAILED',
        message: String(error.message).slice(0, 500), path: targets[0].path(ctx)
      });
    }
  }
  return results;
}

export function removeClientConfigs({ ids = clientConfigs.map(client => client.id), home, platform, env = process.env } = {}) {
  const ctx = { home, platform, env };
  const results = [];
  for (const id of ids) {
    const client = clientConfigs.find(item => item.id === id);
    if (!client) continue;
    const targets = client.targets.filter(item => existsSync(item.path(ctx)));
    if (!targets.length) continue;
    const paths = [];
    try {
      for (const item of targets) {
        const path = item.path(ctx), text = readText(path);
        if (!text.trim()) continue;
        const update = item.format === 'yaml-list' ? removeYaml(text, item.key, true)
          : item.format === 'yaml-map' ? removeYaml(text, item.key, false)
            : removeJson(text, item.key);
        if (!update.removed) continue;
        writeText(path, update.text.endsWith('\n') ? update.text : `${update.text}\n`);
        paths.push(path);
      }
      if (paths.length)
        results.push({ client: id, label: client.label, ok: true, removed: true, path: paths[0], paths });
    } catch (error) {
      results.push({
        client: id, label: client.label, ok: false, code: 'CLIENT_CONFIGURATION_FAILED',
        message: String(error.message).slice(0, 500), path: targets[0].path(ctx)
      });
    }
  }
  return results;
}
