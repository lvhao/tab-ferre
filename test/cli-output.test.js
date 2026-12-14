import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { root } from '../src/config.js';
import { serializeResult } from '../src/cli-output.js';

// Agents read the CLI through pipes; a person reads it at a terminal. The compact form is
// 30-37% fewer bytes for the same result and nothing downstream needs the indentation.
test('serializeResult writes compact JSON when stdout is not a TTY', () => {
  const value = { name: 'tab-ferre', version: '0.3.0', protocol: 2, nested: { list: [1, 2] } };
  assert.equal(serializeResult(value, { isTTY: false }), JSON.stringify(value));
  assert.equal(serializeResult(value, { isTTY: false }).includes('\n'), false);
  assert.equal(serializeResult(value, { isTTY: undefined }), JSON.stringify(value), 'no stream info means a pipe');
});

test('serializeResult keeps the indented form for a TTY', () => {
  const value = { name: 'tab-ferre', version: '0.3.0', protocol: 2 };
  assert.equal(serializeResult(value, { isTTY: true }), JSON.stringify(value, null, 2));
  assert.match(serializeResult(value, { isTTY: true }), /^\{\n {2}"name": "tab-ferre"/);
});

test('serializeResult prints strings (guide, install-guide) unchanged', () => {
  assert.equal(serializeResult('plain text', { isTTY: false }), 'plain text');
  assert.equal(serializeResult('plain text', { isTTY: true }), 'plain text');
});

test('the CLI emits one compact JSON line on a pipe', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath, [join(root, 'bin', 'tab-ferre.js'), 'version'], { cwd: root });
  assert.equal(stdout.trimEnd().includes('\n'), false, 'no line breaks from indentation');
  assert.equal(JSON.parse(stdout).name, 'tab-ferre');
  assert.equal(typeof JSON.parse(stdout).protocol, 'number');
});
