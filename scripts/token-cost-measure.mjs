#!/usr/bin/env node
// Measures per-action TabFerre CLI cost for reports/tab-ferre/token-cost-2026-12-14.md.
//
//   node scripts/token-cost-fixtures.mjs 18290 &          # fixtures
//   TAB_FERRE_OWNER=... node scripts/token-cost-measure.mjs [--reps 3] [--out /tmp/dir]
//
// The harness drives the installed CLI exactly as an agent would, records stdout bytes
// (pretty JSON, what the CLI prints), minified JSON bytes (what MCP returns) and wall-clock
// time per call, and keeps every raw payload for byte-breakdown analysis.

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const node = process.env.NODE || process.execPath;
const cli = process.env.TAB_FERRE_CLI || 'bin/tab-ferre.js';
const owner = process.env.TAB_FERRE_OWNER || 'rd-token-cost-20261214';
const port = Number(process.env.TAB_FERRE_FIXTURE_PORT || 18290);
const base = `http://127.0.0.1:${port}`;

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
};
const reps = Number(arg('reps', '3'));
const outDir = arg('out', `/tmp/tab-ferre-token-cost-${Date.now()}`);
mkdirSync(outDir, { recursive: true });

const records = [];
let current = null;

function exec(args) {
  return new Promise(resolve => {
    const started = process.hrtime.bigint();
    const child = spawn(node, [cli, ...args], {
      env: { ...process.env, TAB_FERRE_OWNER: owner },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdout = [], stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('close', code => {
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      const out = Buffer.concat(stdout);
      const err = Buffer.concat(stderr);
      let parsed = null, parseError = null;
      try { parsed = JSON.parse(out.toString('utf8')); } catch (error) { parseError = String(error.message); }
      resolve({ code, elapsedMs, stdoutBytes: out.length, stderrText: err.toString('utf8'), parsed, parseError });
    });
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function call(label, args) {
  let result = await exec(args), waitedMs = 0;
  for (let attempt = 1; attempt < 3; attempt++) {
    const retryIn = Number((result.stderrText.match(/retry in (\d+) ms/) || [])[1] || 0);
    if (result.code === 0 || !retryIn) break;
    console.log(`${current} ${label}: RATE_LIMITED, waiting ${retryIn}ms`);
    await sleep(retryIn + 250);
    waitedMs += retryIn + 250;
    result = await exec(args);
  }
  const text = result.parsed === null ? '' : JSON.stringify(result.parsed);
  const record = {
    scenario: current,
    label,
    args,
    exitCode: result.code,
    elapsedMs: Math.round(result.elapsedMs),
    stdoutBytes: result.stdoutBytes,
    minifiedBytes: result.parsed === null ? null : Buffer.byteLength(text),
    parseError: result.parseError,
    stderr: result.stderrText.trim().slice(0, 500),
    result: result.parsed
  };
  records.push(record);
  writeFileSync(join(outDir, `${String(records.length).padStart(3, '0')}-${current}-${label}.json`),
    JSON.stringify(record, null, 2));
  const status = result.code === 0 ? '' : ` exit=${result.code}`;
  console.log(`${current.padEnd(8)} ${label.padEnd(10)} ${String(record.stdoutBytes).padStart(7)}B ` +
    `${String(record.minifiedBytes ?? '-').padStart(7)}B ${String(record.elapsedMs).padStart(5)}ms${status}`);
  if (result.code !== 0) throw new Error(`${label} failed: ${record.stderr || record.parseError}`);
  return record;
}

const findNode = (snapshot, predicate) => {
  const nodes = snapshot?.nodes || [];
  return nodes.find(predicate);
};

const nodeByRole = (snapshot, role, nameIncludes) =>
  findNode(snapshot, node => node.role === role && (!nameIncludes || node.name.includes(nameIncludes)));

async function closeSession(session) {
  try {
    await call('close', ['close', session]);
  } catch {
    try { await call('round-end', ['round-end']); } catch {}
  }
}

async function updateFormRefs() {
  const snapshot = await call('snapshot', ['snapshot', formSession]);
  const refs = {
    snapshotId: snapshot.result.snapshotId,
    name: nodeByRole(snapshot.result, 'textbox', '姓名').ref,
    email: nodeByRole(snapshot.result, 'textbox', '邮箱').ref,
    phone: nodeByRole(snapshot.result, 'textbox', '手机号').ref,
    save: nodeByRole(snapshot.result, 'button', '保存草稿').ref
  };
  return { snapshot, refs };
}

let formSession, listSession, complexSession;

async function scenarioA(rep) {
  current = `A-form-r${rep}`;
  const open = await call('open', ['open', `${base}/form`, 'token cost form', '--new-round']);
  formSession = open.result.id;
  const { refs } = await updateFormRefs();
  await call('fill-name', ['fill', formSession, refs.name, `测量姓名${rep}`]);
  await call('fill-email', ['fill', formSession, refs.email, `measure${rep}@example.com`]);
  await call('fill-phone', ['fill', formSession, refs.phone, `1380000000${rep}`]);
  await call('snapshot2', ['snapshot', formSession]);
  await call('click-save', ['click', formSession, refs.save]);
  await call('snapshot3', ['snapshot', formSession]);
  await closeSession(formSession);
}

async function scenarioABatch(rep) {
  current = `Abatch-r${rep}`;
  const open = await call('open', ['open', `${base}/form`, 'token cost form batch', '--new-round']);
  formSession = open.result.id;
  const { refs } = await updateFormRefs();
  const steps = [
    { action: 'fill', args: { ref: refs.name, text: `批量姓名${rep}` } },
    { action: 'fill', args: { ref: refs.email, text: `batch${rep}@example.com` } },
    { action: 'fill', args: { ref: refs.phone, text: `1390000000${rep}` } },
    { action: 'click', args: { ref: refs.save } },
    { action: 'snapshot', args: {} }
  ];
  const stepsFile = join(outDir, `steps-${rep}.json`);
  writeFileSync(stepsFile, JSON.stringify(steps));
  await call('run', ['run', formSession, stepsFile]);
  await closeSession(formSession);
}

async function scenarioB(rep) {
  current = `B-list-r${rep}`;
  const open = await call('open', ['open', `${base}/list`, 'token cost list', '--new-round']);
  listSession = open.result.id;
  const snapshot = await call('snapshot', ['snapshot', listSession]);
  const mark = findNode(snapshot.result, node => node.role === 'button' && node.name === '标记已处理');
  await call('read', ['read', listSession]);
  await call('click-mark', ['click', listSession, mark.ref]);
  await call('snapshot-since', ['snapshot', listSession, '--since', snapshot.result.snapshotId]);
  await closeSession(listSession);
}

async function scenarioBFull(rep) {
  current = `Bfull-r${rep}`;
  const open = await call('open', ['open', `${base}/list`, 'token cost list full', '--new-round']);
  listSession = open.result.id;
  const snapshot = await call('snapshot', ['snapshot', listSession]);
  const mark = findNode(snapshot.result, node => node.role === 'button' && node.name === '标记已处理');
  await call('click-mark', ['click', listSession, mark.ref]);
  await call('snapshot-post', ['snapshot', listSession]);
  await closeSession(listSession);
}

async function scenarioC(rep) {
  current = `C-complex-r${rep}`;
  const open = await call('open', ['open', `${base}/complex`, 'token cost complex', '--new-round']);
  complexSession = open.result.id;
  await call('snapshot', ['snapshot', complexSession]);
  await call('snapshot-compact', ['snapshot', complexSession, '--compact']);
  await call('snapshot-depth8', ['snapshot', complexSession, '--depth', '8']);
  await call('snapshot-depth3', ['snapshot', complexSession, '--depth', '3']);
  await call('snapshot-depth2', ['snapshot', complexSession, '--depth', '2']);
  await call('snapshot-depth1', ['snapshot', complexSession, '--depth', '1']);
  const full = await call('snapshot-full2', ['snapshot', complexSession]);
  const refresh = nodeByRole(full.result, 'button', '刷新数据');
  await call('click-refresh', ['click', complexSession, refresh.ref]);
  await call('snapshot-since', ['snapshot', complexSession, '--since', full.result.snapshotId]);
  await call('snapshot-selector', ['snapshot', complexSession, '--selector', 'section#sec-0']);
  await call('snapshot-interactive', ['snapshot', complexSession, '--interactive']);
  await call('inspect-logs', ['inspect', complexSession, '--sections', 'logs,console,errors']);
  await closeSession(complexSession);
}

async function baseline() {
  current = 'baseline';
  await call('safety', ['safety', 'status']);
}

const scenarios = arg('only', '').split(',').filter(Boolean);
const run = async (name, fn) => {
  if (scenarios.length && !scenarios.includes(name)) return;
  for (let rep = 1; rep <= reps; rep++) {
    try {
      await fn(rep);
    } catch (error) {
      console.error(`scenario ${name} rep ${rep} aborted: ${error.message}`);
    }
  }
};

await baseline();
await run('A', scenarioA);
await run('Abatch', scenarioABatch);
await run('B', scenarioB);
await run('Bfull', scenarioBFull);
await run('C', scenarioC);

const summaryPath = join(outDir, 'records.json');
writeFileSync(summaryPath, JSON.stringify(records, null, 2));
console.log(`\n${records.length} calls, raw payloads in ${outDir}`);
