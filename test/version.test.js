import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The version gate: one protocol number for the host and the extension, a strict refusal of
// any mixed pair, and the one-way client fallback that lets a 0.3.0 installer stop a 0.2.0 host.

const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-version-'));
process.env.TAB_FERRE_HOME = directory;
process.env.TAB_FERRE_AGENT_HOME = directory;
process.env.TAB_FERRE_NATIVE_DIR = join(directory, 'NativeMessagingHosts');
// A stable socket path known before src/client.js imports it. Each test server listens here.
const socketPath = process.platform === 'win32'
  ? `\\\\.\\pipe\\tab-ferre-version-${process.pid}`
  : join(directory, 'host.sock');
process.env.TAB_FERRE_HOST_SOCKET = socketPath;
const root = join(import.meta.dirname, '..');
const { packageVersion, protocolVersion, legacyProtocolVersion } = await import('../src/config.js');
const { protocolVersion: extensionProtocolVersion } = await import('../extension/protocol.js');
const { NativeBridge } = await import('../src/native-bridge.js');
const { client } = await import('../src/client.js');
const { createServer } = await import('node:net');
const { createFrameDecoder, encodeFrame } = await import('../src/framing.js');
const { reserveHost, setup } = await import('../src/setup.js');
const { buildId } = await import('../src/runtime.js');
// setup stages a copy of this checkout, so the staged build equals the checkout fingerprint.
const expectedBuild = buildId({ source: root });

const owner = 'o'.repeat(43);
const packageInfo = () => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('AC-1: the package, manifest and lock agree on one version and one protocol', () => {
  const pkg = packageInfo();
  const manifest = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  assert.equal(packageVersion, '0.3.0');
  assert.equal(pkg.version, '0.3.0');
  assert.equal(manifest.version, '0.3.0');
  assert.equal(lock.version, '0.3.0');
  assert.equal(lock.packages[''].version, '0.3.0');
  assert.equal(pkg.tabFerre.protocol, 2);
});

test('AC-2: host and extension share protocol 2 and neither hides a literal', async () => {
  assert.equal(protocolVersion, 2);
  assert.equal(extensionProtocolVersion, protocolVersion);
  const connection = readFileSync(join(root, 'extension', 'connection.js'), 'utf8');
  // The extension must route every protocol comparison through extension/protocol.js.
  assert.doesNotMatch(connection, /protocol:\s*\d/);
  assert.doesNotMatch(connection, /protocol\s*\?\?\s*\d\s*\)?\s*!==\s*\d/);
  assert.match(connection, /from '\.\/protocol\.js'/);
  // No other extension file writes a protocol literal either.
  const { readdirSync } = await import('node:fs');
  for (const name of readdirSync(join(root, 'extension')).filter(item => item.endsWith('.js'))) {
    if (name === 'protocol.js') continue;
    const text = readFileSync(join(root, 'extension', name), 'utf8');
    assert.doesNotMatch(text, /protocol:\s*\d/, `extension/${name} must not hardcode a protocol`);
  }
  // Neither side may hardcode a protocol in a comparison or a property: `protocol: 2`,
  // `protocol !== 2`, `(message.protocol ?? 1) !== 1` are all forbidden outside the two sources.
  const hardcoded = [
    /protocol:\s*\d/,
    /protocol[^\n]*!==\s*\d/,
    /protocol[^\n]*===\s*\d/,
    /\?\?\s*\d\s*\)?\s*!==\s*\d/
  ];
  for (const name of readdirSync(join(root, 'src')).filter(item => item.endsWith('.js'))) {
    const text = readFileSync(join(root, 'src', name), 'utf8');
    for (const pattern of hardcoded)
      assert.doesNotMatch(text, pattern, `src/${name} must not hardcode a protocol`);
  }
});

test('AC-2: the only legacy `?? 1` defaults are the four named sites, each with a comment', async () => {
  const { readdirSync } = await import('node:fs');
  const legacy = [];
  for (const file of readdirSync(join(root, 'src')).filter(name => name.endsWith('.js'))) {
    const text = readFileSync(join(root, 'src', file), 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, index) => {
      if (!/\?\?\s*1\b/.test(line)) return;
      legacy.push(file);
      const nearby = lines.slice(Math.max(0, index - 4), index).join('\n');
      assert.match(nearby, /legacy|before negotiation|protocol 1|predates|implicitly/i,
        `src/${file}:${index + 1} explains why protocol 1 is the default`);
    });
  }
  // Exactly four sites: host, native-bridge and the two in update.js. Any new one fails here.
  legacy.sort();
  assert.deepEqual(legacy, ['host.js', 'native-bridge.js', 'update.js', 'update.js']);
});

test('AC-3/AC-7: a protocol-1 extension is refused with received, a protocol-2 extension connects', () => {
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message) });
  bridge.handle({ type: 'hello', version: '0.2.0', protocol: 1, sessions: [] });
  assert.equal(bridge.ws, null);
  assert.equal(bridge.error.code, 'VERSION_MISMATCH');
  assert.deepEqual(sent[0], {
    type: 'incompatible', code: 'VERSION_MISMATCH',
    message: 'Extension and host protocols differ; update TabFerre', protocol: 2, received: 1
  });

  bridge.handle({ type: 'hello', version: '0.3.0', protocol: 2, sessions: [] });
  assert.ok(bridge.ws);
  assert.deepEqual(sent.at(-1), { type: 'ready', protocol: 2 });
  assert.equal(bridge.info.protocol, 2);
});

test('AC-3: a hello without a protocol, a non-integer or a string is refused as legacy or null', () => {
  const cases = [
    { label: 'missing', hello: {}, received: null },
    { label: 'float', hello: { protocol: 2.5 }, received: null },
    { label: 'string', hello: { protocol: '2' }, received: null },
    { label: 'object', hello: { protocol: { expected: 2 } }, received: null }
  ];
  for (const { label, hello, received } of cases) {
    const sent = [];
    const bridge = new NativeBridge(() => {}, { send: message => sent.push(message) });
    bridge.handle({ type: 'hello', version: '0.2.0', sessions: [], ...hello });
    assert.equal(bridge.ws, null, label);
    assert.equal(bridge.error.code, 'VERSION_MISMATCH', label);
    assert.equal(sent[0].type, 'incompatible', label);
    assert.equal(sent[0].received, received, label);
    assert.equal(JSON.stringify(sent[0]).includes('<script>'), false, label);
  }
});

// A host stand-in over the real socket, so the client's wire protocol is exercised end to end.
async function hostStub(handler) {
  const seen = [];
  const server = createServer(socket => {
    socket.on('data', createFrameDecoder(message => { seen.push(message); handler(message, socket); }));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return { seen, close: () => new Promise(resolve => server.close(resolve)) };
}

test('AC-5: a protocol-1 client is refused everywhere except status, with integer details', async () => {
  // The host stand-in mirrors src/host.js's gate: status always answers, everything else is
  // refused unless the wire protocol is 2.
  const { seen, close } = await hostStub((message, socket) => {
    if (message.action === 'status')
      return socket.write(encodeFrame({ id: message.id, value: { hostVersion: '0.3.0', hostProtocol: 2 } }));
    if (message.protocol !== 2)
      return socket.write(encodeFrame({
        id: message.id, code: 'VERSION_MISMATCH', status: 503,
        error: 'Client and host protocols differ; ask the agent to update TabFerre',
        details: { expected: 2, received: message.protocol ?? 1 }
      }));
    socket.write(encodeFrame({ id: message.id, value: { ok: true } }));
  });
  try {
    const call = client(owner);
    // The public client always speaks the current protocol; force protocol 1 through the
    // one allowed override (`maintenance`) and confirm it is refused like any other action.
    await assert.rejects(call('maintenance', null, { operation: 'begin' }, { protocol: 1 }), error => {
      assert.equal(error.code, 'VERSION_MISMATCH');
      assert.equal(error.status, 503);
      assert.deepEqual(error.details, { expected: 2, received: 1 });
      return true;
    });
    // The public client always speaks protocol 2, and status stays available across the gate.
    const status = await call('status');
    assert.equal(status.hostProtocol, 2);
    assert.equal(seen.at(-1).protocol, 2);
  } finally { await close(); }
});

test('AC-5: the client refuses to override the protocol for any action other than maintenance', async () => {
  const { seen, close } = await hostStub((message, socket) => {
    socket.write(encodeFrame({ id: message.id, value: { ok: true } }));
  });
  try {
    const call = client(owner);
    await call('read', 'session', {}, { protocol: 1 });
    assert.equal(seen.at(-1).protocol, 2);
  } finally { await close(); }
});

test('AC-6: a 0.3.0 client sees VERSION_MISMATCH from a protocol-1-only host', async () => {
  // A 0.2.0 host refuses every protocol-2 frame with 503; the client surfaces the code and the
  // host's own version through the still-allowed status action.
  const { close } = await hostStub((message, socket) => {
    if (message.action === 'status')
      return socket.write(encodeFrame({ id: message.id, value: { online: true, extension: true } }));
    socket.write(encodeFrame({
      id: message.id, code: 'VERSION_MISMATCH', status: 503,
      error: 'Client and host protocols differ; ask the agent to update TabFerre'
    }));
  });
  try {
    const call = client(owner);
    await assert.rejects(call('read', 'session'), error => error.code === 'VERSION_MISMATCH' && error.status === 503);
    assert.equal((await call('status')).online, true);
  } finally { await close(); }
});

test('AC-6: reserveHost falls back to protocol 1 for maintenance and reports the protocol used', async () => {
  const calls = [];
  const call = async (action, session, args, options = {}) => {
    calls.push({ action, operation: args?.operation, protocol: options.protocol });
    if (options.protocol !== 1)
      throw Object.assign(new Error('protocol mismatch'), { code: 'VERSION_MISMATCH' });
    return { token: 'reserved-token' };
  };
  const reservation = await reserveHost(call);
  assert.deepEqual(reservation, { token: 'reserved-token', protocol: legacyProtocolVersion });
  assert.deepEqual(calls, [
    { action: 'maintenance', operation: 'begin', protocol: undefined },
    { action: 'maintenance', operation: 'begin', protocol: 1 }
  ]);
});

test('AC-6: a current host reserves at the current protocol without a fallback', async () => {
  const calls = [];
  const call = async (action, session, args, options = {}) => {
    calls.push(options.protocol);
    return { token: 't' };
  };
  assert.deepEqual(await reserveHost(call), { token: 't', protocol: 2 });
  assert.deepEqual(calls, [undefined]);
});

test('AC-6: a fallback that also fails becomes HOST_MIGRATION_REQUIRED, not a bare error', async () => {
  const call = async () => { throw Object.assign(new Error('protocol mismatch'), { code: 'VERSION_MISMATCH' }); };
  await assert.rejects(reserveHost(call), error =>
    error.code === 'HOST_MIGRATION_REQUIRED' && /while Chrome is closed/.test(error.message));
});

test('AC-6: no host at all still returns null on either attempt', async () => {
  const offline = async () => { throw Object.assign(new Error('offline'), { code: 'DAEMON_OFFLINE' }); };
  assert.equal(await reserveHost(offline), null);
});

// Each setup test starts from "never installed" so the native marker cannot make it look like
// the extension identity changed (which would take a different next-item branch).
function resetInstall() {
  for (const name of ['native.json', 'updates.json']) rmSync(join(directory, name), { force: true });
}

// setup with a stubbed host and stubbed integration writes: only the protocol bookkeeping and
// the returned next items are under test here.
// Integration writes are real but confined to TAB_FERRE_HOME (a temp directory); Chrome is
// never touched because `call` is the stub.
async function runSetup({ call }) {
  return setup({
    extension: 'unpacked', clients: 'none', call, buildTimeoutMs: 50,
    register: async () => [], verify: async () => {}, source: root
  });
}

test('AC-8: an upgrade whose extension is still 0.2.0 asks for a reload, not a reconnect', async () => {
  resetInstall();
  const calls = [];
  const stale = {
    online: true, hostVersion: '0.3.0', hostProtocol: 2,
    extension: false, extensionProtocol: null,
    extensionError: { code: 'VERSION_MISMATCH', message: 'Extension and host protocols differ; update TabFerre', received: 1 }
  };
  const call = async (action, session, args, options = {}) => {
    calls.push({ action, operation: args?.operation, protocol: options.protocol });
    if (action === 'status') {
      // Before commit the old host answers; after it the new build is up.
      const committed = calls.some(item => item.operation === 'commit');
      return { ...stale, build: committed ? expectedBuild : 'old-build' };
    }
    if (action === 'maintenance' && args?.operation === 'begin') {
      if (options.protocol !== 1) throw Object.assign(new Error('mismatch'), { code: 'VERSION_MISMATCH' });
      return { token: 'tok' };
    }
    if (action === 'maintenance') return { ok: true };
    return { ok: true };
  };
  const result = await runSetup({ call });
  const codes = result.next.map(item => item.code);
  assert.equal(result.state, 'needs_human');
  assert.ok(codes.includes('RELOAD_UNPACKED_EXTENSION'), JSON.stringify(codes));
  assert.equal(codes.includes('HOST_RECONNECTING'), false, JSON.stringify(codes));
  // begin retried once at protocol 1, and commit reused it — otherwise the old host would
  // refuse commit and the upgrade could never succeed.
  const maintenance = calls.filter(item => item.action === 'maintenance');
  assert.deepEqual(maintenance.map(item => item.operation), ['begin', 'begin', 'commit']);
  assert.deepEqual(maintenance.map(item => item.protocol), [undefined, 1, 1]);
});

test('AC-8: a store upgrade whose extension is stale asks to update the store extension', async () => {
  resetInstall();
  const call = async (action, session, args, options = {}) => {
    if (action === 'status') return {
      online: true, hostVersion: '0.3.0', hostProtocol: 2, build: expectedBuild,
      extension: false, extensionProtocol: null,
      extensionError: { code: 'VERSION_MISMATCH', message: 'Extension and host protocols differ; update TabFerre', received: 1 }
    };
    if (action === 'maintenance' && args?.operation === 'begin') {
      if (options.protocol !== 1) throw Object.assign(new Error('mismatch'), { code: 'VERSION_MISMATCH' });
      return { token: 'tok' };
    }
    return { ok: true };
  };
  const result = await setup({
    extension: 'store', id: 'a'.repeat(32), clients: 'none', call, buildTimeoutMs: 50,
    register: async () => [], verify: async () => {}, source: root
  });
  const codes = result.next.map(item => item.code);
  assert.equal(result.state, 'needs_human');
  assert.ok(codes.includes('UPDATE_STORE_EXTENSION'), JSON.stringify(codes));
  assert.equal(codes.includes('HOST_RECONNECTING'), false, JSON.stringify(codes));
});

test('AC-8: running setup again on a new host with a stale extension still asks for a reload', async () => {
  resetInstall();
  const calls = [];
  // The host is already 0.3.0: begin succeeds at the current protocol (no fallback), and the
  // extension is still 0.2.0, so `restarting` is true but `changingExtension` is false.
  const call = async (action, session, args, options = {}) => {
    calls.push({ action, operation: args?.operation, protocol: options.protocol });
    if (action === 'status') return {
      online: true, hostVersion: '0.3.0', hostProtocol: 2, build: expectedBuild,
      extension: false, extensionProtocol: null,
      extensionError: { code: 'VERSION_MISMATCH', message: 'Extension and host protocols differ', received: 1 }
    };
    if (action === 'maintenance' && args?.operation === 'begin') return { token: 'tok' };
    return { ok: true };
  };
  const result = await runSetup({ call });
  const codes = result.next.map(item => item.code);
  assert.equal(result.state, 'needs_human');
  assert.ok(codes.includes('RELOAD_UNPACKED_EXTENSION'), JSON.stringify(codes));
  assert.equal(codes.includes('HOST_RECONNECTING'), false, JSON.stringify(codes));
  // No fallback was needed: begin and commit both used the current protocol.
  const maintenance = calls.filter(item => item.action === 'maintenance');
  assert.deepEqual(maintenance.map(item => item.operation), ['begin', 'commit']);
  assert.deepEqual(maintenance.map(item => item.protocol), [undefined, 2]);
});

test('AC-8: a plain reconnect with no protocol error still reports HOST_RECONNECTING', async () => {
  resetInstall();
  const call = async (action, session, args, options = {}) => {
    if (action === 'status') return {
      online: true, hostVersion: '0.3.0', hostProtocol: 2, build: expectedBuild,
      extension: false, extensionProtocol: null, extensionError: { code: 'EXTENSION_OFFLINE', message: 'disconnected' }
    };
    if (action === 'maintenance' && args?.operation === 'begin') return { token: 'tok' };
    return { ok: true };
  };
  const result = await runSetup({ call });
  const codes = result.next.map(item => item.code);
  assert.ok(codes.includes('HOST_RECONNECTING'), JSON.stringify(codes));
});

test('cleanup: setup never leaves a reservation when the runtime fails to start', async () => {
  resetInstall();
  const calls = [];
  const call = async (action, session, args, options = {}) => {
    calls.push({ action, operation: args?.operation, protocol: options.protocol });
    if (action === 'status') return {
      online: true, hostVersion: '0.3.0', hostProtocol: 2, build: 'rolled-back',
      extension: false, extensionProtocol: null, extensionError: null
    };
    if (action === 'maintenance' && args?.operation === 'begin') {
      if (options.protocol !== 1) throw Object.assign(new Error('mismatch'), { code: 'VERSION_MISMATCH' });
      return { token: 'tok' };
    }
    return { ok: true };
  };
  // buildId(runtimeDir) never equals 'rolled-back', so the host is treated as failed to start.
  await assert.rejects(setup({
    extension: 'unpacked', clients: 'none', call, buildTimeoutMs: 20,
    register: async () => [], verify: async () => {}, source: root
  }), error => error.code === 'UPDATE_ROLLED_BACK');
  // commit succeeded, so no abort should be sent afterwards.
  const aborts = calls.filter(item => item.operation === 'abort');
  assert.deepEqual(aborts, []);
  // The failed upgrade keeps the previous runtime and leaves no staging directory behind.
  const { existsSync, readdirSync } = await import('node:fs');
  const { runtimeDir } = await import('../src/runtime.js');
  assert.equal(existsSync(`${runtimeDir}.previous`), true);
  assert.deepEqual(readdirSync(directory).filter(name => name.includes('.tmp')), []);
});

test('security: hostile version/protocol payloads never reach a reply as text', async () => {
  const hostile = 'https://e.org/?token=TOK#access_token=TOK2';
  const sent = [];
  const bridge = new NativeBridge(() => {}, { send: message => sent.push(message) });
  bridge.handle({ type: 'hello', version: hostile, protocol: hostile, sessions: [] });
  assert.equal(bridge.ws, null);
  assert.equal(sent[0].received, null);
  assert.equal(JSON.stringify(sent[0]).includes('TOK'), false);
  assert.equal(typeof sent[0].protocol, 'number');
  assert.equal(typeof sent[0].code, 'string');

  // A hostile version on an otherwise valid handshake is truncated into info, never an error.
  const valid = [];
  const good = new NativeBridge(() => {}, { send: message => valid.push(message) });
  good.handle({ type: 'hello', version: hostile, protocol: 2, sessions: [] });
  assert.equal(good.info.version.length <= 40, true);
  assert.equal(JSON.stringify(valid).includes('access_token'), false);
});

test('AC-9: diagnostics stay usable against a mismatched extension, and doctor exits 1', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  // The stub answers status with a refused extension and rejects every other action, mirroring
  // a 0.3.0 host with a 0.2.0 extension still loaded.
  const { close } = await hostStub((message, socket) => {
    if (message.action === 'status') return socket.write(encodeFrame({
      id: message.id, value: {
        online: true, hostVersion: '0.3.0', hostProtocol: 2, build: 'stub-build',
        extension: false, extensionVersion: null, extensionProtocol: null,
        extensionError: { code: 'VERSION_MISMATCH', message: 'Extension and host protocols differ', protocol: 2, received: 1 },
        activeSessions: 0, pending: 0, maintenance: false
      }
    }));
    socket.write(encodeFrame({
      id: message.id, code: 'VERSION_MISMATCH', status: 503,
      error: 'Client and host protocols differ; ask the agent to update TabFerre',
      details: { expected: 2, received: 1 }
    }));
  });
  const bin = join(root, 'bin', 'tab-ferre.js');
  // `uninstall` scans the *user's* home for MCP client registrations. Point HOME (and
  // USERPROFILE on Windows) at the temp directory so the test can never touch the real one.
  const env = { ...process.env, HOME: directory, USERPROFILE: directory };
  try {
    const version = JSON.parse((await run(process.execPath, [bin, 'version'], { env, timeout: 15000 })).stdout);
    assert.deepEqual({ name: version.name, version: version.version, protocol: version.protocol },
      { name: 'tab-ferre', version: '0.3.0', protocol: 2 });
    const status = JSON.parse((await run(process.execPath, [bin, 'status'], { env, timeout: 15000 })).stdout);
    assert.equal(status.hostProtocol, 2);
    assert.equal(status.extensionError.code, 'VERSION_MISMATCH');
    const runs = JSON.parse((await run(process.execPath, [bin, 'runs', 'list'], { env, timeout: 15000 })).stdout);
    assert.equal(runs.count, 0);
    await assert.rejects(run(process.execPath, [bin, 'doctor', '--json'], { env, timeout: 15000 }), error => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      const check = report.checks.find(item => item.name === 'extension-protocol');
      assert.equal(check.ok, false);
      assert.match(check.detail, /1/);
      assert.match(check.detail, /2/);
      return true;
    });
    // uninstall --json only needs status, so it must work too (and removes the temp state).
    const removed = JSON.parse((await run(process.execPath, [bin, 'uninstall', '--json', '--keep-state'], { env, timeout: 15000 })).stdout);
    assert.equal(removed.state, 'uninstalled');
  } finally { await close(); }
});

test('AC-10: a 0.2.0 state.json record loads and is reconciled to closed, with no runs', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { randomUUID } = await import('node:crypto');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const legacyHome = mkdtempSync(join(tmpdir(), 'tab-ferre-legacy-'));
  try {
    const id = randomUUID();
    const sessionDir = join(legacyHome, 'sessions', id);
    mkdirSync(sessionDir, { recursive: true });
    // The 0.2.0 field set: no roundEndedAt/axAt/closedReason, which the current summary treats
    // as optional. The record must load as-is and be closed by inventory reconciliation.
    writeFileSync(join(sessionDir, 'state.json'), JSON.stringify({
      id, origin: 'https://example.org', name: '旧轮次', roundId: randomUUID(), roundName: '旧轮次',
      owner: 'a'.repeat(32), mode: 'agent', created: 1, lastUsed: 1, leased: false, logs: [], keepLive: false, settings: {}
    }));
    // Import in a child so TAB_FERRE_HOME binds before src/config.js computes the state dir.
    const script = `
      const { Archive } = await import(${JSON.stringify(join(root, 'src', 'archive.js'))});
      const { createRunStore } = await import(${JSON.stringify(join(root, 'src', 'workflow.js'))});
      const { createWorkspace } = await import(${JSON.stringify(join(root, 'src', 'workspace.js'))});
      const { lifecyclePolicy } = await import(${JSON.stringify(join(root, 'src', 'lifecycle.js'))});
      const archive = new Archive();
      const store = createRunStore({ stateDir: process.env.TAB_FERRE_HOME });
      const loaded = archive.all().map(item => ({ id: item.id, mode: item.mode }));
      // Inventory reconciliation: the extension reports no matching tab, so the old record closes.
      // No file is rewritten by loading; reconciliation only mutates the in-memory record.
      const workspace = createWorkspace({
        archive, bridge: { ws: {}, call: async () => ({ ok: true }) }, policy: lifecyclePolicy()
      });
      workspace.bridgeEvent({ type: 'inventory', sessions: [] });
      console.log(JSON.stringify({
        loaded, reconciled: archive.get(${JSON.stringify(id)}).mode,
        reason: archive.get(${JSON.stringify(id)}).closedReason, runs: store.list()
      }));
    `;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TAB_FERRE_HOME: legacyHome }, timeout: 15000
    });
    const result = JSON.parse(stdout);
    assert.deepEqual(result.loaded, [{ id, mode: 'agent' }]);
    assert.equal(result.reconciled, 'closed');
    assert.equal(result.reason, 'external');
    assert.deepEqual(result.runs, []);
  } finally { rmSync(legacyHome, { recursive: true, force: true }); }
});
