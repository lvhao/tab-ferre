import assert from 'node:assert/strict';
import test from 'node:test';
import { lifecyclePolicy } from '../src/lifecycle.js';

test('defaults allow five tabs per owner and stay configurable', () => {
  assert.equal(lifecyclePolicy({}).maxTabsPerOwner, 5);
  assert.equal(lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_OWNER: '9' }).maxTabsPerOwner, 9);
  assert.throws(() => lifecyclePolicy({ TAB_FERRE_MAX_TABS_PER_OWNER: '0' }), /greater than or equal to 1/);
});
