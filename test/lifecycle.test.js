import assert from 'node:assert/strict';
import test from 'node:test';
import { lifecyclePolicy } from '../src/lifecycle.js';

test('defaults allow ten tabs per round and stay configurable', () => {
  assert.equal(lifecyclePolicy({}).maxTabsPerRound, 10);
  assert.equal(lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '9' }).maxTabsPerRound, 9);
  assert.throws(() => lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '0' }), /greater than or equal to 1/);
});

test('the browser-wide cap follows the round limit without extra configuration', () => {
  assert.equal(lifecyclePolicy({}).globalTabs, 20);
  assert.equal(lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '3' }).globalTabs, 12);
  assert.equal(lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_ROUND: '20' }).globalTabs, 40);
});

test('rounds idle out after five minutes by default and stay configurable', () => {
  assert.equal(lifecyclePolicy({}).roundIdleMs, 5 * 60 * 1000);
  assert.equal(lifecyclePolicy({ TAB_FERRE_ROUND_IDLE_MS: '900' }).roundIdleMs, 900);
  assert.throws(() => lifecyclePolicy({ TAB_FERRE_ROUND_IDLE_MS: '100' }), /greater than or equal to 200/);
});

test('file tools stay off until enabled and cap download limits', () => {
  const off = lifecyclePolicy({});
  assert.equal(off.filesEnabled, false);
  assert.equal(lifecyclePolicy({ TAB_FERRE_FILES: '1' }).filesEnabled, true);
  assert.equal(lifecyclePolicy({ TAB_FERRE_FILES: '0' }).filesEnabled, false);
  assert.equal(off.downloadBytes, 200 * 1024 * 1024);
  assert.equal(off.uploadBytes, 50 * 1024 * 1024);
  assert.equal(off.uploadDir, null);
  assert.equal(off.downloadTtlMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(lifecyclePolicy({ TAB_FERRE_DOWNLOAD_BYTES: '4096' }).downloadBytes, 4096);
  assert.equal(lifecyclePolicy({ TAB_FERRE_DOWNLOAD_BYTES: '999999999999' }).downloadBytes, 1024 * 1024 * 1024);
  assert.equal(lifecyclePolicy({ TAB_FERRE_UPLOAD_BYTES: '999999999999' }).uploadBytes, 200 * 1024 * 1024);
  assert.throws(() => lifecyclePolicy({ TAB_FERRE_DOWNLOAD_BYTES: '0' }), /greater than or equal to 1/);
});
