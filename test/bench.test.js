import assert from 'node:assert/strict';
import test from 'node:test';
import { runBenchmark } from '../scripts/bench.js';

// The local benchmark is dev tooling: run it small here so the harness itself cannot rot.
// The full 50-card G shape is a manual run (`npm run bench -- g`), not part of `npm test`.
test('the fixture benchmark runs R1 and G without network or real Chrome', async () => {
  const { r1, g } = await runBenchmark({ cards: 4 });
  assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  assert.equal(r1.cards.length, 4);
  assert.equal(r1.reads.length, 0);
  assert.equal(r1.detailNavigations, 0);
  assert.equal(r1.peakTabs, 1);
  assert.equal(g.ok, true, JSON.stringify(g.errors));
  assert.equal(g.cards.length, 4);
  assert.equal(g.reads.length, 4);
  assert.equal(g.detailNavigations, 4);
  assert.equal(g.navigations, 5);
  assert.ok(g.peakTabs <= 10);
  assert.equal(g.challenge, false);
  assert.ok(!JSON.stringify(g).includes('tok-'));
});
