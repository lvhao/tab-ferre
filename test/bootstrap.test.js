import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findExecutable } from '../src/agent-clients.js';

const bootstrap = fileURLToPath(new URL('../bin/bootstrap.sh', import.meta.url));

function fixture({ corrupt = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'tab-ferre-bootstrap-'));
  const bin = join(directory, 'tools'), dist = join(directory, 'dist');
  mkdirSync(bin);
  mkdirSync(dist);
  const writeCommand = (path, text) => writeFileSync(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  const checksumTool = findExecutable('sha256sum') ? 'sha256sum' : 'shasum';
  // GNU tar shells out to gzip on Linux; macOS bsdtar has gzip built in.
  for (const name of ['mkdir', 'mktemp', 'rm', 'rmdir', 'awk', 'cp', 'tar', 'gzip', 'mv', checksumTool]) {
    const path = findExecutable(name);
    symlinkSync(path, join(bin, name));
  }
  writeCommand(join(bin, 'uname'), 'case "$1" in -s) echo Darwin;; -m) echo arm64;; esac');
  const release = 'node-v24.99.0-darwin-arm64', tree = join(directory, release);
  mkdirSync(join(tree, 'bin'), { recursive: true });
  mkdirSync(join(tree, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
  writeFileSync(join(tree, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'), '// fixture');
  writeCommand(join(tree, 'bin', 'node'), 'if [ "$1" = "-e" ]; then exit 0; fi\nprintf "%s\\n" "$@" > "$TAB_FERRE_BOOT_LOG"');
  const archive = `${release}.tar.gz`, archivePath = join(dist, archive);
  execFileSync(join(bin, 'tar'), ['-czf', archivePath, '-C', directory, release]);
  const checksum = corrupt ? '0'.repeat(64) : createHash('sha256').update(readFileSync(archivePath)).digest('hex');
  writeFileSync(join(dist, 'SHASUMS256.txt'), `${checksum}  ${archive}\n`);
  writeCommand(join(bin, 'curl'), `
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://*) url=$1;;
    -o) shift; output=$1;;
  esac
  shift
done
cp "$TAB_FERRE_TEST_DIST/\${url##*/}" "$output"`);
  return {
    directory,
    env: { ...process.env, PATH: bin, TAB_FERRE_HOME: join(directory, 'state'),
      TAB_FERRE_TEST_DIST: dist, TAB_FERRE_BOOT_LOG: join(directory, 'run.log') }
  };
}

test('an agent bootstraps a private Node and continues installation without system Node or sudo', { skip: process.platform === 'win32' }, () => {
  const { directory, env } = fixture();
  try {
    execFileSync('/bin/sh', [bootstrap, '--client', 'none'], { env, timeout: 10000 });
    const args = readFileSync(env.TAB_FERRE_BOOT_LOG, 'utf8').trim().split('\n');
    assert.equal(args[0], join(directory, 'state', 'node', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'));
    assert.deepEqual(args.slice(-4), ['setup', '--json', '--client', 'none']);
    assert.equal(existsSync(join(directory, 'state', 'node-install.lock')), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('an invalid Node checksum prevents installation and clears the bootstrap lock', { skip: process.platform === 'win32' }, () => {
  const { directory, env } = fixture({ corrupt: true });
  try {
    assert.throws(() => execFileSync('/bin/sh', [bootstrap], { env, timeout: 10000, stdio: 'pipe' }),
      error => /checksum mismatch/.test(error.stderr.toString()));
    assert.equal(existsSync(join(directory, 'state', 'node')), false);
    assert.equal(existsSync(env.TAB_FERRE_BOOT_LOG), false);
    assert.equal(existsSync(join(directory, 'state', 'node-install.lock')), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Windows bootstrap entry points are shipped', () => {
  const cmd = readFileSync(fileURLToPath(new URL('../bin/bootstrap.cmd', import.meta.url)), 'utf8');
  const ps1 = readFileSync(fileURLToPath(new URL('../bin/bootstrap.ps1', import.meta.url)), 'utf8');
  assert.match(cmd, /bootstrap\.ps1/);
  assert.match(ps1, /tab-ferre@latest setup/);
  assert.match(ps1, /Get-FileHash/);
  assert.match(ps1, /node-v24/);
});
