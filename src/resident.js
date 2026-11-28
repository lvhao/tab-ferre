import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { home } from './config.js';
import { runtimeDir } from './runtime.js';

export const label = 'com.tab-ferre.daemon';

const off = value => ['0', 'false', 'no', 'off'].includes(String(value ?? '').toLowerCase());
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function daemonEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    key.startsWith('TAB_FERRE_') && key !== 'TAB_FERRE_OWNER' && key !== 'TAB_FERRE_RESIDENT'));
}

export function plist({
  node = process.execPath,
  script = join(runtimeDir, 'bin', 'tab-ferre.js'),
  log = join(home, 'daemon.log'),
  env = daemonEnvironment()
} = {}) {
  const variables = Object.entries(env).filter(([, value]) => value !== undefined && value !== '');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escape(node)}</string>`,
    `    <string>${escape(script)}</string>`,
    '    <string>serve</string>',
    '  </array>',
    ...(variables.length ? [
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      ...variables.flatMap(([key, value]) => [`    <key>${escape(key)}</key>`, `    <string>${escape(value)}</string>`]),
      '  </dict>'
    ] : []),
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>ThrottleInterval</key><integer>10</integer>',
    // launchd sends SIGKILL after ExitTimeOut; keep it above TAB_FERRE_DRAIN_MS so an update drains.
    '  <key>ExitTimeOut</key><integer>45</integer>',
    '  <key>ProcessType</key><string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escape(log)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escape(log)}</string>`,
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

function runLaunchctl(args) {
  const result = spawnSync('launchctl', args, { encoding: 'utf8' });
  if (result.error) return { ok: false, output: result.error.message };
  return { ok: result.status === 0, output: (result.stderr || result.stdout || '').trim() };
}

export function createLauncher({
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
  env = process.env,
  stateHome = home,
  file = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`),
  run = runLaunchctl,
  render = () => plist({ log: join(stateHome, 'daemon.log'), env: daemonEnvironment(env) })
} = {}) {
  const supported = platform === 'darwin' && Number.isInteger(uid) && !off(env.TAB_FERRE_RESIDENT);
  const domain = `gui/${uid}`;
  const target = `${domain}/${label}`;
  const must = args => {
    const result = run(args);
    if (!result.ok) throw new Error(result.output || `launchctl ${args[0]} failed`);
    return result;
  };
  // bootout is asynchronous; bootstrapping the same label too early fails with a transient EIO.
  const boot = async () => {
    let output;
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = run(['bootstrap', domain, file]);
      if (result.ok) return;
      output = result.output;
      await wait(100);
    }
    throw new Error(output || 'launchctl bootstrap failed');
  };
  return {
    supported,
    file,
    installed: () => supported && existsSync(file),
    // Whether the file on disk already describes this environment; npm start skips the rewrite otherwise.
    matches: () => supported && existsSync(file) && readFileSync(file, 'utf8') === render(),
    async install() {
      if (!supported) throw new Error('Resident service is only supported on macOS');
      mkdirSync(dirname(file), { recursive: true });
      mkdirSync(stateHome, { recursive: true, mode: 0o700 });
      writeFileSync(file, render(), { mode: 0o600 });
      run(['bootout', target]);
      run(['enable', target]);
      await boot();
    },
    async start() {
      if (!supported || !existsSync(file)) return false;
      if (run(['print', target]).ok) must(['kickstart', target]);
      else {
        run(['enable', target]);
        await boot();
      }
      return true;
    },
    unload() {
      if (supported && existsSync(file)) run(['bootout', target]);
    },
    remove() {
      if (!supported) return;
      if (existsSync(file)) run(['bootout', target]);
      rmSync(file, { force: true });
    }
  };
}

export const launcher = createLauncher();
