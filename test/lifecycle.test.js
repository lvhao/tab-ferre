import assert from 'node:assert/strict';
import test from 'node:test';
import { lifecyclePolicy } from '../src/lifecycle.js';

test('defaults allow ten tabs per round and stay configurable', () => {
  assert.equal(lifecyclePolicy({}).maxTabsPerOwner, 10);
  assert.equal(lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_OWNER: '9' }).maxTabsPerOwner, 9);
  assert.throws(() => lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_OWNER: '0' }), /greater than or equal to 1/);
});

test('the browser-wide cap follows the round limit without extra configuration', () => {
  assert.equal(lifecyclePolicy({}).globalTabs, 20);
  assert.equal(lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_OWNER: '3' }).globalTabs, 12);
  assert.equal(lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_OWNER: '20' }).globalTabs, 40);
});

test('rounds idle out after five minutes by default and stay configurable', () => {
  assert.equal(lifecyclePolicy({}).roundIdleMs, 5 * 60 * 1000);
  assert.equal(lifecyclePolicy({ TAB_FERRE_ROUND_IDLE_MS: '900' }).roundIdleMs, 900);
  assert.throws(() => lifecyclePolicy({ TAB_FERRE_ROUND_IDLE_MS: '100' }), /greater than or equal to 200/);
});
