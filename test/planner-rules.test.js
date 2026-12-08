import test from 'node:test';
import assert from 'node:assert/strict';
import { barOffsetBeats } from '../public/js/automix.js';
import { planBestTransition, rhythmEvidence, RHYTHM_SURE } from '../public/js/mix-planner.js';
import { joinFit, scoreTransition, weightsFrom } from '../public/js/smartmix.js';
import { MIN_IN_BODY } from '../public/js/adaptive-dj.js';

const BPM = 124, BEAT = 60 / BPM, BAR = 4 * BEAT;

test('bar offset: a hair before a bar line counts as on it, not a whole bar late', () => {
  const t = { bpm: BPM, gridOffset: 0.1 };
  assert.equal(barOffsetBeats(t, 0.1 + 20 * BAR - 0.001), 0);
  assert.equal(barOffsetBeats(t, 0.1 + 20 * BAR + 0.001), 0);
  assert.equal(barOffsetBeats(t, 100 - 0.002, 100), 0); // a clock read just before the planned start
  assert.ok(Math.abs(barOffsetBeats(t, 0.1 + 20 * BAR + BEAT) - 1) < 1e-9); // real offsets are untouched
  assert.ok(Math.abs(barOffsetBeats(t, 0.1 + 20 * BAR - 0.05) - (4 - 0.05 / BEAT)) < 1e-9);
});

test('rhythm evidence: the weaker grid, locked grids are sure, unknown is null', () => {
  assert.equal(rhythmEvidence({}, {}), null);
  assert.equal(rhythmEvidence({ bpmConfidence: null }, {}), null);
  assert.equal(rhythmEvidence({ bpmConfidence: 0.9 }, { bpmConfidence: 0.5 }), 0.5);
  assert.equal(rhythmEvidence({ bpmConfidence: 0.2, bpmLocked: true }, { bpmConfidence: 0.8 }), 0.8);
});

test('planner: a shaky beat grid shortens beat-matched blends', () => {
  const tr = (c) => ({ bpm: BPM, key: '8A', energy: 6, genre: 'house', duration: 360, endTime: 360, bpmConfidence: c });
  const score = (c, bars) => planBestTransition(tr(c), tr(0.95), { styles: ['blend'], fixedBars: bars }).score;
  // no cost on a sure grid, more the shakier it is, and more for a longer overlap
  assert.equal(score(0.95, 16), score(0.7, 16));
  assert.ok(score(0.5, 16) < score(0.6, 16));
  const lost = (bars) => score(0.95, bars) - score(0.4, bars);
  assert.ok(lost(32) > lost(16) && lost(16) > lost(8) && lost(8) > 0);
  // just above the drop-styles-only cutoff, a 32-bar blend is no longer the pick it is on a sure grid
  assert.ok(score(0.4, 32) < score(0.4, 8) && score(0.95, 32) > score(0.95, 8) - 3);
  assert.ok(RHYTHM_SURE > 0.35);
});

test('join fit: loudness steps, silence and brightness at the join', () => {
  const ph = (lufs, start, end) => ({ start, end, lufs, type: 'verse' });
  const out = { duration: 300, endTime: 300, gain: 0, phrases: [ph(-9, 0, 280), ph(-10, 280, 300)] };
  const same = { startTime: 0, gain: 0, phrases: [ph(-10, 0, 30), ph(-9, 30, 300)] };
  const loud = { startTime: 0, gain: 0, phrases: [ph(-1, 0, 300)] };
  const quiet = { startTime: 0, gain: 0, phrases: [ph(-26, 0, 300)] };
  const ok = joinFit(out, same);
  assert.ok(ok.value > 0 && Math.abs(ok.loudDb) < 0.01);
  const up = joinFit(out, loud), down = joinFit(out, quiet);
  assert.ok(up.value < -0.9 && up.why.some((w) => w.includes('jumps')));
  assert.ok(down.value < -0.9 && down.why.some((w) => w.includes('drops')));
  // a 3 dB drop is fine, a 3 dB rise already costs (a little more energy is welcome, not a sudden jump)
  const d3 = joinFit(out, { startTime: 0, phrases: [ph(-13, 0, 300)] }), u3 = joinFit(out, { startTime: 0, phrases: [ph(-7, 0, 300)] });
  assert.ok(d3.value > u3.value);
  // gain is applied before comparing
  assert.ok(Math.abs(joinFit(out, { ...quiet, gain: 16 }).loudDb) < 0.01);
  // silence
  const gap = joinFit({ duration: 300, endTime: 292 }, { startTime: 3 });
  assert.equal(gap.silence, 11);
  assert.ok(gap.value < -0.5 && gap.why[0].includes('silence'));
  // brightness: centroid ratio over the last / first 8 bars
  const bars = (c, from, n) => Array.from({ length: n }, (_, i) => ({ start: from + i * BAR, end: from + (i + 1) * BAR, centroid: c }));
  const dark = { bpm: BPM, duration: 300, endTime: 300, mixOut: 300, barFeatures: bars(800, 300 - 16 * BAR, 16) };
  const bright = { bpm: BPM, mixIn: 0, barFeatures: bars(3000, 0, 16) };
  assert.ok(joinFit(dark, bright).value <= -0.45);
  assert.equal(joinFit({}, {}), null);
});

test('scoreTransition: the join part prefers the smoother join, all else equal', () => {
  const ph = (lufs) => [{ start: 0, end: 300, lufs, type: 'verse' }];
  const cur = { id: 'a', bpm: BPM, key: '8A', energy: 6, genre: 'house', duration: 300, endTime: 300, phrases: ph(-9) };
  const good = { id: 'b', bpm: BPM, key: '8A', energy: 6, genre: 'house', startTime: 0, phrases: ph(-9) };
  const bad = { ...good, id: 'c', phrases: ph(-24) };
  const ctx = { weights: weightsFrom(), history: [cur] };
  const g = scoreTransition(cur, good, ctx), b = scoreTransition(cur, bad, ctx);
  assert.ok(g.parts.join > b.parts.join && g.score > b.score);
  assert.equal(scoreTransition(null, good, {}).parts.join, 0);
});

test('incoming body: at least MIN_IN_BODY seconds of the incoming track play after the blend', async () => {
  const { planAdaptiveTransition } = await import('../public/js/adaptive-dj.js');
  const phrases = (n, len) => Array.from({ length: n }, (_, i) => ({ start: i * len, end: (i + 1) * len, type: i === 0 ? 'intro' : 'verse', energy: 0.6 }));
  const out = { id: 'a', bpm: 120, bpmConfidence: 0.9, key: '8A', energy: 6, genre: 'House', duration: 256, downbeat: 0, gridOffset: 0, mixIn: 0, mixOut: 224, phrases: phrases(8, 32) };
  for (const dur of [256, 120]) {
    const inn = { ...out, id: 'b', duration: dur, mixOut: dur - 16, phrases: phrases(dur / 32 | 0, 32) };
    const p = planAdaptiveTransition(out, inn, { styles: ['blend'] });
    assert.ok(p);
    const inEnd = p.inStart + p.timing.len * (inn.bpm / out.bpm);
    assert.ok(inEnd <= dur - Math.min(MIN_IN_BODY, dur * 0.1) + 1e-6, `${dur}: blend ends at ${inEnd}`);
  }
});
