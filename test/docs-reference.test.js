import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root } from '../src/config.js';

test('AC-13 both reference docs document the title prefix, control field and needs_human filter', () => {
  for (const name of ['reference.md', 'reference.zh-CN.md']) {
    const text = readFileSync(join(root, 'docs', name), 'utf8');
    for (const needle of ['⏸ 需人工 · ', 'control', 'needs_human', '--needs-human'])
      assert.ok(text.includes(needle), `${name} is missing ${JSON.stringify(needle)}`);
    assert.match(text, /`agent`/);
    assert.match(text, /`human`/);
    assert.match(text, /`none`/);
    assert.match(text, /⏸ 需人工 · <|前缀/);
  }
});
