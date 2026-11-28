import assert from 'node:assert/strict';
import test from 'node:test';
import { highRiskHosts, isHighRisk } from '../extension/policy.js';

test('high-risk hosts cover their subdomains and reject lookalikes', () => {
  for (const host of ['zhipin.com', 'xiaohongshu.com', 'lianjia.com', 'ke.com', 'liepin.com',
    'pinduoduo.com', 'maimai.cn', 'nowcoder.com', 'taptap.cn'])
    assert.ok(highRiskHosts.includes(host), `missing ${host}`);
  assert.equal(isHighRisk('https://www.zhipin.com'), true);
  assert.equal(isHighRisk('https://www.xiaohongshu.com'), true);
  assert.equal(isHighRisk('https://xhslink.com/a/abc'), true);
  assert.equal(isHighRisk('https://sh.lianjia.com/ershoufang/'), true);
  assert.equal(isHighRisk('https://www.ke.com'), true);
  assert.equal(isHighRisk('https://m.58.com'), true);
  assert.equal(isHighRisk('https://hotel.ctrip.com'), true);
  assert.equal(isHighRisk('https://zhipin.com'), true);
  assert.equal(isHighRisk('https://evil-zhipin.com'), false);
  assert.equal(isHighRisk('https://zhipin.com.example.org'), false);
  assert.equal(isHighRisk('https://notlianjia.com'), false);
  assert.equal(isHighRisk('https://ke.com.evil.test'), false);
  assert.equal(isHighRisk('https://example.org'), false);
  assert.equal(isHighRisk('not a url'), false);
});
