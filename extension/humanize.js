// Seeded rhythm kernel for human-like input.
//
// Every timing and jitter draw used by the pointer and keyboard paths comes from this
// module. The generator is a small deterministic PRNG (mulberry32), so one seed always
// produces the same sequence and two tabs never share a stream. The host can pin the seed
// with TAB_FERRE_RHYTHM_SEED (passed through the open command) to compare traces across
// runs; otherwise a random 32-bit seed is minted per tab.
//
// This module is deliberately dependency-free: the extension bundle must not import host
// code, and the shapes are unit-tested directly under node --test.

const UINT32 = 4294967296;

// mulberry32: 32-bit state, uniform in [0, 1). Fast enough to call per event and stable
// across Node and Chrome for a given seed.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / UINT32;
  };
}

// FNV-1a over the string form. String seeds let callers derive independent streams from
// one tab seed ("<seed>:pointer", "<seed>:keyboard") without coordinating counters.
function hashSeed(value) {
  const text = String(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function normalizeSeed(seed) {
  if (typeof seed === 'number') {
    if (!Number.isFinite(seed)) throw new TypeError('Rhythm seed must be a finite number');
    return seed >>> 0;
  }
  if (typeof seed === 'string' && seed.length) return hashSeed(seed);
  if (typeof seed === 'bigint') return Number(seed & 0xffffffffn) >>> 0;
  throw new TypeError('Rhythm seed must be a number, bigint or non-empty string');
}

export function randomSeed() {
  const crypto = globalThis.crypto;
  if (crypto?.getRandomValues) return crypto.getRandomValues(new Uint32Array(1))[0];
  return Math.floor(Math.random() * UINT32) >>> 0;
}

const clamp = (min, max, value) => Math.min(max, Math.max(min, value));

// Parameter sets are named so a caller can ask for a slower or livelier profile later.
// P0 only exposes `natural`; the numbers are the defaults agreed for the human path.
export const profiles = Object.freeze({
  natural: Object.freeze({
    duration: Object.freeze({ min: 150, max: 800, base: 180, exponent: 0.45 }),
    speed: Object.freeze({ min: 0.85, max: 1.2 }),
    bend: Object.freeze({ minRatio: 0.02, maxRatio: 0.08 }),
    overshoot: Object.freeze({
      chance: 0.25, minDistance: 120, minTarget: 48, minEdge: 40,
      min: 2, max: 14, ratio: Object.freeze([0.02, 0.06]), timeScale: 1.15
    }),
    steps: Object.freeze({ frameMs: 16, min: 8, max: 48 }),
    settle: Object.freeze({ count: Object.freeze([1, 2]), gap: Object.freeze([8, 25]), drift: 0.5 }),
    click: Object.freeze({ aim: Object.freeze([20, 70]), hold: Object.freeze([55, 150]) }),
    doubleClick: Object.freeze({ gap: Object.freeze([80, 180]) }),
    drag: Object.freeze({ timeScale: 1.3, pauseChance: 0.3, pause: Object.freeze([40, 120]) }),
    key: Object.freeze({
      dwell: Object.freeze([25, 70]),
      interKey: Object.freeze({ median: 65, sigma: 0.40, min: 25, max: 300 }),
      wordGap: Object.freeze({ median: 160, sigma: 0.50, min: 90, max: 420 }),
      sentenceGap: Object.freeze([180, 520]),
      chordExtra: Object.freeze([15, 45])
    }),
    wheel: Object.freeze({
      decay: Object.freeze([0.65, 0.90]),
      flickDistance: 700, maxFlicks: 3,
      intraGap: Object.freeze([14, 40]), interGap: Object.freeze([140, 380])
    }),
    pacing: Object.freeze({ median: 350, sigma: 0.55, min: 120, max: 2500, thinkChance: 0.08, think: Object.freeze([1500, 3500]) }),
    budget: Object.freeze({ base: 3000, perChar: 130, min: 60000, max: 300000 })
  })
});

export function createRhythm({ seed = null, profile = 'natural', speed = 1 } = {}) {
  const parameters = profiles[profile];
  if (!parameters) throw new TypeError(`Unknown rhythm profile: ${profile}`);
  const resolvedSeed = seed === null || seed === undefined ? randomSeed() : normalizeSeed(seed);
  const next = mulberry32(resolvedSeed);
  const speedFactor = clamp(parameters.speed.min, parameters.speed.max, Number(speed || 1))
    * (parameters.speed.min + next() * (parameters.speed.max - parameters.speed.min));

  const uniform = (min, max) => min + (max - min) * next();
  const int = (min, max) => {
    const low = Math.ceil(Math.min(min, max)), high = Math.floor(Math.max(min, max));
    return low + Math.floor(next() * (high - low + 1));
  };
  let spare = null;
  const normal = () => {
    if (spare !== null) { const value = spare; spare = null; return value; }
    let u = 0, v = 0;
    while (u === 0) u = next();
    while (v === 0) v = next();
    const radius = Math.sqrt(-2 * Math.log(u));
    spare = radius * Math.sin(2 * Math.PI * v);
    return radius * Math.cos(2 * Math.PI * v);
  };
  const logNormal = (median, sigma) => median * Math.exp(sigma * normal());
  const bounded = (settings, value) => clamp(settings.min, settings.max, value);

  function duration(distance, { targetSize = 0, drag = false } = {}) {
    // targetSize is accepted for the shared contract; the P0 duration model is a pure
    // distance fit (a smaller target is handled by the overshoot exemption, not duration).
    void targetSize;
    const d = Number.isFinite(distance) ? Math.max(0, distance) : 0;
    const raw = parameters.duration.base * Math.pow(Math.max(d, 1) / 100, parameters.duration.exponent) * speedFactor;
    return clamp(parameters.duration.min, parameters.duration.max, raw * (drag ? parameters.drag.timeScale : 1));
  }

  function overshoot(distance, targetSize = 0, { drag = false } = {}) {
    const { chance, minDistance, minTarget, min, max, ratio } = parameters.overshoot;
    // A drag must land on the drop point; corrections mid-drag would read as a miss.
    if (drag || !Number.isFinite(distance) || distance < minDistance) return 0;
    if (!Number.isFinite(targetSize) || targetSize < minTarget) return 0;
    if (uniform(0, 1) >= chance) return 0;
    return clamp(min, max, uniform(ratio[0], ratio[1]) * distance);
  }

  function keyGap(kind = 'char') {
    const key = parameters.key;
    if (kind === 'word') return bounded(key.wordGap, logNormal(key.wordGap.median, key.wordGap.sigma));
    if (kind === 'sentence')
      return bounded(key.wordGap, logNormal(key.wordGap.median, key.wordGap.sigma)) +
        uniform(key.sentenceGap[0], key.sentenceGap[1]);
    return bounded(key.interKey, logNormal(key.interKey.median, key.interKey.sigma));
  }

  // Lateral bow of the approach path: a signed fraction of the chord. The cubic keeps the
  // midpoint at about 0.54 of the control offset, so the visible deviation stays 1-4%.
  function bend(distance) {
    const { minRatio, maxRatio } = parameters.bend;
    const d = Number.isFinite(distance) ? Math.max(0, distance) : 0;
    return (uniform(0, 1) < 0.5 ? -1 : 1) * uniform(minRatio, maxRatio) * d;
  }
  function wheelDecay() { return uniform(parameters.wheel.decay[0], parameters.wheel.decay[1]); }
  function flickCount(distance) {
    const d = Math.abs(Number(distance) || 0);
    return clamp(1, parameters.wheel.maxFlicks, Math.ceil(d / parameters.wheel.flickDistance));
  }
  function wheelGap(kind = 'intra') {
    const range = kind === 'inter' ? parameters.wheel.interGap : parameters.wheel.intraGap;
    return uniform(range[0], range[1]);
  }
  function stepGap() {
    const pacing = parameters.pacing;
    return clamp(pacing.min, pacing.max, logNormal(pacing.median, pacing.sigma));
  }
  function thinkGap() { return uniform(parameters.pacing.think[0], parameters.pacing.think[1]); }

  return {
    seed: resolvedSeed,
    profile,
    speed: speedFactor,
    uniform,
    int,
    normal,
    logNormal,
    duration,
    overshoot,
    bend,
    keyGap,
    wheelDecay,
    flickCount,
    wheelGap,
    stepGap,
    thinkGap
  };
}

// Host-side deadline for a typing command: enough for one dwell per character plus a
// human word-level cadence. P0 keeps the profile in the kernel; wiring the deadline into
// the command path is part of the P1 budget work.
export function estimateInputBudget(chars = 0) {
  const parameters = profiles.natural.budget;
  const count = Number.isFinite(chars) ? Math.max(0, chars) : 0;
  return clamp(parameters.min, parameters.max, parameters.base + parameters.perChar * count);
}
