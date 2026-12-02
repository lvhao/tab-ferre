import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const home = mkdtempSync(join(tmpdir(), 'tab-ferre-skill-'));
process.env.TAB_FERRE_HOME = home;
const { installAgentSkill } = await import('../src/installation.js');
const { root } = await import('../src/config.js');

test('setup installs the canonical skill and links existing agent directories', () => {
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  mkdirSync(join(home, '.codex', 'skills'), { recursive: true });
  const result = installAgentSkill({ source: join(root, 'skill', 'SKILL.md'), homeDir: home });
  const content = readFileSync(join(result.canonical, 'SKILL.md'), 'utf8');
  assert.match(content, /name: tab-ferre/);
  assert.equal(result.installed.length, 2);
  // Windows may not permit symlinks without Developer Mode; installAgentSkill
  // then copies the skill instead.
  if (process.platform !== 'win32')
    assert.equal(lstatSync(join(home, '.claude', 'skills', 'tab-ferre')).isSymbolicLink(), true);
  assert.match(readFileSync(join(home, '.claude', 'skills', 'tab-ferre', 'SKILL.md'), 'utf8'), /tab-ferre guide/);
});

test('guide prints the version-matched workflow', async () => {
  const { stdout } = await exec(process.execPath, ['bin/tab-ferre.js', 'guide'], {
    env: { ...process.env, TAB_FERRE_HOME: home }
  });
  assert.match(stdout, /Round lifecycle/);
  assert.match(stdout, /Error codes/);
  rmSync(home, { recursive: true, force: true });
});
