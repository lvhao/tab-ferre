import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { NativePage } from '../extension/native-page.js';
import { NativeInput } from '../extension/input.js';
import { createRhythm, estimateInputBudget, profiles, randomSeed } from '../extension/humanize.js';
import { cdpFixture } from './cdp-fixture.js';

const draws = (rhythm, count = 20) => Array.from({ length: count }, () => rhythm.uniform(0, 1));

function recorder(seed, options = {}) {
  const events = [], pauses = [];
  const input = new NativeInput(async (method, args) => { events.push({ method, ...args }); }, {
    rhythm:createRhythm({ seed }), pause:async ms => { pauses.push(ms); }, natural:true, ...options
  });
  return { events, pauses, input };
}

test('the same seed reproduces every stream, and different seeds diverge', () => {
  const left = createRhythm({ seed:12345 }), right = createRhythm({ seed:12345 });
  assert.deepEqual(draws(left, 50), draws(right, 50));
  assert.equal(left.duration(320), right.duration(320));
  assert.deepEqual(Array.from({ length: 10 }, () => left.keyGap('word')),
    Array.from({ length: 10 }, () => right.keyGap('word')));
  assert.notDeepEqual(draws(createRhythm({ seed:12346 }), 20), draws(left, 20));
  assert.equal(createRhythm({ seed:'pinned' }).seed, createRhythm({ seed:'pinned' }).seed);
  assert.ok(Number.isInteger(randomSeed()) && randomSeed() >= 0);
});

test('derived streams stay independent, so keyboard draws cannot shift the pointer', () => {
  const pointerA = createRhythm({ seed:'7:pointer' }), keyboard = createRhythm({ seed:'7:keyboard' });
  assert.notDeepEqual(draws(pointerA, 20), draws(keyboard, 20));
  const pointer = createRhythm({ seed:'7:pointer' });
  const first = draws(pointer, 3);
  keyboard.uniform(0, 1);
  keyboard.keyGap('char');
  const second = draws(pointer, 3);
  assert.deepEqual([...first, ...second], draws(createRhythm({ seed:'7:pointer' }), 6));
});

test('pointer duration grows with distance, stays inside the human band and slows for drags', () => {
  const rhythm = createRhythm({ seed:99 });
  const near = rhythm.duration(120), middle = rhythm.duration(320), far = rhythm.duration(640);
  assert.ok(near < middle && middle < far, `${near} < ${middle} < ${far}`);
  for (const distance of [0, 1, 50, 320, 5000]) {
    const value = rhythm.duration(distance);
    assert.ok(value >= 150 && value <= 800, `duration(${distance}) = ${value}`);
  }
  assert.ok(rhythm.duration(320, { drag:true }) > rhythm.duration(320));
});

test('overshoot is exempt for small targets and small moves, and otherwise stays bounded', () => {
  const rhythm = createRhythm({ seed:5 });
  for (let index = 0; index < 200; index++) {
    assert.equal(rhythm.overshoot(400, 30), 0);
    assert.equal(rhythm.overshoot(80, 200), 0);
  }
  const values = Array.from({ length: 400 }, () => rhythm.overshoot(400, 200));
  assert.ok(values.every(value => value === 0 || (value >= profiles.natural.overshoot.min && value <= profiles.natural.overshoot.max)));
  assert.ok(values.some(value => value > 0), 'a 25% chance must fire within 400 draws');
  const rate = values.filter(value => value > 0).length / values.length;
  assert.ok(rate >= 0.15 && rate <= 0.35, `overshoot rate ${rate.toFixed(2)}`);
  assert.equal(rhythm.overshoot(400, 200, { drag:true }), 0, 'a drag never overshoots the drop point');
});

test('every sampler stays finite and inside its declared range', () => {
  const rhythm = createRhythm({ seed:2024 });
  for (let index = 0; index < 10_000; index++) {
    const value = rhythm.uniform(-3, 9);
    assert.ok(Number.isFinite(value) && value >= -3 && value <= 9);
    const char = rhythm.keyGap('char');
    assert.ok(char >= 25 && char <= 300, `char gap ${char}`);
    const word = rhythm.keyGap('word');
    assert.ok(word >= 90 && word <= 420, `word gap ${word}`);
    const sentence = rhythm.keyGap('sentence');
    assert.ok(sentence >= 90 + 180 && sentence <= 420 + 520, `sentence gap ${sentence}`);
    assert.ok(rhythm.wheelDecay() >= 0.65 && rhythm.wheelDecay() <= 0.9);
    assert.ok(rhythm.stepGap() >= 120 && rhythm.stepGap() <= 2500);
    assert.ok(rhythm.thinkGap() >= 1500 && rhythm.thinkGap() <= 3500);
    assert.ok(rhythm.wheelGap('intra') >= 14 && rhythm.wheelGap('intra') <= 40);
    assert.ok(rhythm.wheelGap('inter') >= 140 && rhythm.wheelGap('inter') <= 380);
  }
  for (const distance of [0, 1, 699, 700, 1400, 99999])
    assert.ok([1, 2, 3].includes(rhythm.flickCount(distance)));
  assert.equal(rhythm.flickCount(0), 1);
  assert.equal(rhythm.flickCount(3000), 3);
  assert.equal(estimateInputBudget(0), 60000);
  assert.equal(estimateInputBudget(1000), 133000);
  assert.equal(estimateInputBudget(1e9), 300000);
});

test('natural typing holds Shift for shifted characters and dwells on every key', async () => {
  const { events, pauses, input } = recorder('shift');
  const typed = await input.type('Hi!');
  assert.equal(typed, 3);
  const keyEvents = events.filter(event => event.type === 'keyDown' || event.type === 'keyUp');
  assert.deepEqual(keyEvents.map(event => `${event.type}:${event.key}`), [
    'keyDown:Shift', 'keyDown:H', 'keyUp:H', 'keyUp:Shift',
    'keyDown:i', 'keyUp:i',
    'keyDown:Shift', 'keyDown:!', 'keyUp:!', 'keyUp:Shift'
  ]);
  for (const event of keyEvents.filter(event => /^[A-Z!]$/.test(event.key)))
    assert.equal(event.modifiers & 8, 8, `${event.key} must carry the Shift mask`);
  assert.equal(keyEvents.find(event => event.key === 'i').modifiers, 0);
  // Every press is followed by a non-zero dwell before its release.
  assert.equal(pauses.filter(ms => ms >= 25 && ms <= 70).length, 4);
  assert.ok(pauses.every(ms => ms > 0));
});

test('legacy typing keeps the old event shape and never synthesizes Shift', async () => {
  const { events, input } = recorder('legacy', { natural:false });
  await input.type('Hi!', { natural:false, humanize:false });
  const keys = events.filter(event => event.type === 'keyDown');
  assert.deepEqual(keys.map(event => event.key), ['H', 'i', '!']);
  assert.equal(events.filter(event => event.key === 'Shift').length, 0);
});

test('a random seed is optional and still stays inside the ranges', () => {
  const rhythm = createRhythm();
  assert.ok(Number.isInteger(rhythm.seed) && rhythm.seed >= 0);
  for (let index = 0; index < 200; index++) {
    const gap = rhythm.keyGap('char'), duration = rhythm.duration(300);
    assert.ok(gap >= 25 && gap <= 300, `gap ${gap}`);
    assert.ok(duration >= 150 && duration <= 800, `duration ${duration}`);
  }
});

test('ten seeds spread the key-gap and move-duration medians', () => {
  const seeds = Array.from({ length: 10 }, (_, index) => index + 1);
  const median = values => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
  const gapMedians = new Set(), durationMedians = new Set();
  for (const seed of seeds) {
    const rhythm = createRhythm({ seed });
    gapMedians.add(Math.round(median(Array.from({ length: 50 }, () => rhythm.keyGap('char')))));
    durationMedians.add(Math.round(median(Array.from({ length: 50 }, () => rhythm.duration(300))) * 10));
  }
  assert.ok(gapMedians.size >= 8, `${gapMedians.size} distinct gap medians`);
  assert.ok(durationMedians.size >= 8, `${durationMedians.size} distinct duration medians`);
});

test('move duration quantiles match the distance bands', () => {
  const quantile = (values, position) => {
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.floor(position * (sorted.length - 1))];
  };
  const band = (distance, low, high) => {
    const values = Array.from({ length: 300 }, (_, index) => createRhythm({ seed:index }).duration(distance));
    const p10 = quantile(values, 0.1), p90 = quantile(values, 0.9);
    assert.ok(p10 >= low && p90 <= high, `D=${distance}: p10 ${p10.toFixed(0)}, p90 ${p90.toFixed(0)}`);
  };
  band(120, 150, 250);
  band(300, 250, 370);
  band(600, 340, 500);
});

test('the approach path is bowed, not straight, within a sane deviation', () => {
  const rhythm = createRhythm({ seed:77 });
  const ratios = [];
  for (let index = 0; index < 200; index++) ratios.push(Math.abs(rhythm.bend(300)) / 300 * 0.54);
  assert.ok(ratios.every(ratio => ratio >= 0.01 && ratio <= 0.18), ratios.filter(ratio => ratio < 0.01 || ratio > 0.18).slice(0, 3).join(','));
  assert.ok(Math.abs(rhythm.bend(400)) * 0.54 >= 1.5, 'a 400px move deviates at least 1.5px');
});

test('a chord presses modifiers first, then the key, and releases in reverse', async () => {
  const { events, pauses, input } = recorder('chord');
  await input.press('Control+a');
  const order = events.map(event => `${event.type}:${event.key}:${event.modifiers}`);
  assert.deepEqual(order, ['keyDown:Control:2', 'keyDown:a:2', 'keyUp:a:2', 'keyUp:Control:0']);
  assert.ok(pauses[0] >= 25 && pauses[0] <= 70, `dwell ${pauses[0]}`);
  assert.ok(pauses[1] >= 15 && pauses[1] <= 45, `chord extra ${pauses[1]}`);

  events.length = 0;
  await input.press('Control+Shift+a');
  assert.deepEqual(events.map(event => `${event.type}:${event.key}`), [
    'keyDown:Control', 'keyDown:Shift', 'keyDown:a', 'keyUp:a', 'keyUp:Shift', 'keyUp:Control'
  ]);
});

test('the natural keyboard path is reproducible for a pinned seed', async () => {
  const run = async seed => {
    const { events, pauses, input } = recorder(seed);
    await input.type('hello world');
    await input.press('Tab');
    return { events, pauses };
  };
  assert.deepEqual(await run('replay'), await run('replay'));
  assert.deepEqual(await run('replay'), await run('replay'));
  assert.notDeepEqual(await run('replay'), await run('other'));
});

test('two pages pinned to the same seed trace the same pointer path', async context => {
  const trace = async seed => {
    const dom = new JSDOM('<title>Fixture</title><main><button>Send</button></main>',
      { url:'https://www.zhipin.com', runScripts:'outside-only' });
    context.after(() => dom.window.close());
    const cdp = cdpFixture(dom.window);
    cdp.nativeInput = true;
    const page = new NativePage(cdp.send, async () => {}, dom.window.location.origin,
      { rhythm:createRhythm({ seed }) });
    const snap = await page.snapshot({ document:'document-1' });
    const button = snap.nodes.find(node => node.role === 'button');
    await page.act({ document:'document-1' }, 'click', { ref:button.ref });
    return cdp.mouseEvents.map(event => [event.type, event.x, event.y, event.clickCount]);
  };
  const first = await trace(31), replay = await trace(31), other = await trace(32);
  assert.deepEqual(first, replay);
  assert.notDeepEqual(first, other);
  // The path still moves, presses and releases inside the element bounds.
  assert.ok(first.filter(([type]) => type === 'mouseMoved').length >= 8);
  const press = first.find(([type]) => type === 'mousePressed');
  const release = first.find(([type]) => type === 'mouseReleased');
  assert.ok(press[1] >= 100 && press[1] <= 200 && press[2] >= 100 && press[2] <= 130);
  assert.ok(Math.hypot(release[1] - press[1], release[2] - press[2]) <= 2, 'press and release share the point');
  // Curvature: the largest lateral deviation from the start-to-press chord stays inside the
  // human band (1-18% of the chord), so the path is neither straight nor a wild arc.
  const moved = first.filter(([type]) => type === 'mouseMoved');
  const ax = moved[0][1], ay = moved[0][2];
  const chord = Math.hypot(press[1] - ax, press[2] - ay);
  const deviation = Math.max(...moved.map(([, x, y]) =>
    Math.abs((press[1] - ax) * (ay - y) - (ax - x) * (press[2] - ay)) / (chord || 1)));
  assert.ok(deviation / chord >= 0.005 && deviation / chord <= 0.18, `deviation ${(deviation / chord).toFixed(3)}`);
});

test('natural typing gaps keep a human median, tail and entropy', async () => {
  const { pauses, input } = recorder('gaps');
  await input.type('a'.repeat(200), { humanize:true, natural:true });
  assert.equal(pauses.length, 399, 'each key contributes a dwell, and every key but the last a gap');
  const dwells = pauses.filter((_, index) => index % 2 === 0);
  const gaps = pauses.filter((_, index) => index % 2 === 1);
  assert.ok(dwells.every(ms => ms >= 25 && ms <= 70));
  const sorted = [...gaps].sort((left, right) => left - right);
  const p50 = sorted[Math.floor(sorted.length * 0.5)], p95 = sorted[Math.floor(sorted.length * 0.95)];
  assert.ok(p50 >= 50 && p50 <= 90, `p50 ${p50.toFixed(1)}`);
  assert.ok(p95 <= 300, `p95 ${p95.toFixed(1)}`);
  const bins = new Map();
  for (const gap of gaps) bins.set(Math.floor(gap / 10), (bins.get(Math.floor(gap / 10)) || 0) + 1);
  const entropy = -[...bins.values()].reduce((sum, count) => {
    const probability = count / gaps.length;
    return sum + probability * Math.log2(probability);
  }, 0);
  assert.ok(entropy >= 2, `entropy ${entropy.toFixed(2)} bit`);
});

test('non-ASCII text still commits in 2-6 character IME segments', async () => {
  const { events, input } = recorder('ime');
  const typed = await input.type('你好世界', { humanize:true, natural:true });
  assert.equal(typed, 4);
  const segments = events.filter(event => event.method === 'Input.insertText');
  assert.ok(segments.length >= 1);
  assert.equal(segments.map(event => event.text).join(''), '你好世界');
  assert.ok(segments.every(event => [...event.text].length >= 2 && [...event.text].length <= 6));
  assert.equal(events.filter(event => event.type === 'keyDown').length, 0);
  assert.equal(events.filter(event => /composition/i.test(event.method)).length, 0);
});

test('a failed key keeps the typed count on the error', async () => {
  let calls = 0;
  const input = new NativeInput(async () => {
    calls++;
    if (calls === 4) throw new Error('renderer stalled');
  }, { rhythm:createRhythm({ seed:3 }), pause:async () => {}, natural:true });
  await assert.rejects(() => input.type('hello', { natural:true }), error => {
    assert.equal(error.typed, 2, 'two keys were committed before the failure');
    return true;
  });
});

test('a partial native fill falls back to the value setter and reports recovery', async context => {
  const dom = new JSDOM('<title>Fixture</title><main><label>Query<input></label></main>',
    { url:'https://www.zhipin.com', runScripts:'outside-only' });
  context.after(() => dom.window.close());
  const cdp = cdpFixture(dom.window);
  const page = new NativePage(cdp.send, async () => {}, dom.window.location.origin, {
    input: { type: async () => { const error = new Error('renderer stalled'); error.typed = 2; throw error; } }
  });
  const snap = await page.snapshot({ document:'document-1' });
  const input = snap.nodes.find(node => node.role === 'textbox');
  const result = await page.act({ document:'document-1' }, 'fill', { ref:input.ref, text:'hello' });
  assert.equal(result.recovered, true);
  assert.equal(dom.window.document.querySelector('input').value, 'hello');
});

test('clicks, double clicks, hover and drag use human timings and exact release points', async context => {
  const dom = new JSDOM('<title>Fixture</title><main><button>Send</button><button>Drop</button></main>',
    { url:'https://www.zhipin.com', runScripts:'outside-only' });
  context.after(() => dom.window.close());
  const cdp = cdpFixture(dom.window);
  cdp.nativeInput = true;
  const events = [];
  const send = (method, args) => {
    if (method === 'Input.dispatchMouseEvent') events.push({ at:performance.now(), ...args });
    return cdp.send(method, args);
  };
  const page = new NativePage(send, async () => {}, dom.window.location.origin, { rhythm:createRhythm({ seed:41 }) });
  const snap = await page.snapshot({ document:'document-1' });
  const [button, drop] = snap.nodes.filter(node => node.role === 'button');
  const identity = { document:'document-1' };

  await page.act(identity, 'dblclick', { ref:button.ref });
  const presses = events.filter(event => event.type === 'mousePressed');
  const releases = events.filter(event => event.type === 'mouseReleased');
  assert.deepEqual(presses.map(event => event.clickCount), [1, 2]);
  for (let index = 0; index < 2; index++) {
    const hold = releases[index].at - presses[index].at;
    assert.ok(hold >= 55 && hold <= 190, `hold ${hold.toFixed(0)}ms`);
  }
  const gap = presses[1].at - releases[0].at;
  assert.ok(gap >= 80 && gap <= 260, `double click gap ${gap.toFixed(0)}ms`);

  // Peak speed lands near the middle of the move, which is the minimum-jerk signature.
  const moves = events.filter(event => event.type === 'mouseMoved').slice(0, -2);
  const speeds = moves.slice(1).map((event, index) => Math.hypot(event.x - moves[index].x, event.y - moves[index].y));
  const peak = speeds.indexOf(Math.max(...speeds)) / speeds.length;
  assert.ok(peak >= 0.4 && peak <= 0.6, `peak at ${peak.toFixed(2)}`);
  assert.ok(speeds[0] < 0.35 * Math.max(...speeds) && speeds.at(-1) < 0.35 * Math.max(...speeds));

  events.length = 0;
  await page.act(identity, 'hover', { ref:button.ref });
  assert.equal(events.filter(event => event.type === 'mousePressed' || event.type === 'mouseReleased').length, 0);
  const hoverMoves = events.filter(event => event.type === 'mouseMoved');
  assert.ok(hoverMoves.length >= 8);
  assert.ok(hoverMoves.at(-1).x >= 100 && hoverMoves.at(-1).x <= 200 &&
    hoverMoves.at(-1).y >= 100 && hoverMoves.at(-1).y <= 130, 'hover settles inside the element');

  // The fixture gives every element the same rect, so this drag exercises the press, move and
  // release bookkeeping rather than a long distance. The destination is what must be exact.
  events.length = 0;
  await page.act(identity, 'drag', { source:button.ref, target:drop.ref });
  const down = events.find(event => event.type === 'mousePressed');
  const up = events.find(event => event.type === 'mouseReleased');
  assert.equal(down.buttons, 1);
  assert.equal(up.buttons, 0);
  assert.ok(events.filter(event => event.type === 'mouseMoved' && event.at >= down.at)
    .every(event => event.buttons === 1));
  const held = events.filter(event => event.type === 'mouseMoved');
  const destination = held.at(-1) || down;
  assert.ok(Math.abs(up.x - destination.x) <= 1 && Math.abs(up.y - destination.y) <= 1, 'release lands on the drop point');
  assert.ok(held.every(event => event.x >= 100 && event.x <= 200 && event.y >= 100 && event.y <= 130));
});
