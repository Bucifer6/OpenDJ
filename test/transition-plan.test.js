import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlan, transitionReport, peakIssue, stretchPct, PLAN_LIMITS } from '../public/js/transition-plan.js';
import { evaluateTransition, summarizeEvaluations, phraseDistanceBeats } from '../public/js/transition-eval.js';
import { planSet } from '../public/js/automix-export.js';

const BPM = 120, BEAT = 0.5, BAR = 2;
function track(id, extra = {}) {
  return { id, title: id, bpm: BPM, bpmConfidence: 0.9, key: '8A', energy: 6, genre: 'House', duration: 256, endTime: 256,
    downbeat: 0, gridOffset: 0, mixIn: 0, mixOut: 224,
    phrases: Array.from({ length: 8 }, (_, i) => ({ start: i * 32, end: (i + 1) * 32, type: i === 0 ? 'intro' : i === 7 ? 'outro' : 'verse', energy: 0.6, lufs: -9 })), ...extra };
}
const blend = (extra = {}) => ({ style: 'blend', begin: 192, len: 64, inStart: 0, innRate: 1, outRate: 1, beatLen: BEAT, kSwap: 0.5, bassSwap: 'smooth', gains: { out: 0, inn: 0 }, ...extra });

test('stretch counts half / double time as the same tempo', () => {
  assert.ok(Math.abs(stretchPct(1.05) - 5) < 1e-9);
  assert.ok(Math.abs(stretchPct(2.1) - 5) < 1e-9);
  assert.equal(stretchPct(1), 0);
});

test('a good plan passes', () => {
  const v = validatePlan(blend(), { out: track('a'), inn: track('b') });
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  assert.equal(v.fallback, null);
});

test('tempo: 6 % for a blend, 8 % for a short swap, else a fallback', () => {
  const out = track('a'), inn = track('b');
  assert.equal(validatePlan(blend({ innRate: 1.059 }), { out, inn }).fallback, null);
  const far = validatePlan(blend({ innRate: 1.07 }), { out, inn });
  assert.equal(far.fallback?.style, 'echo');
  assert.match(far.fallback.reason, /^tempo: /);
  assert.equal(validatePlan(blend({ innRate: 1.07, len: 8 * BEAT }), { out, inn }).fallback, null); // 8 beats: a quick swap
  assert.ok(validatePlan(blend({ innRate: 1.09, len: 8 * BEAT }), { out, inn }).fallback);
});

test('lengths: no blend past either track, at least a beat, at most the limit (repaired)', () => {
  const out = track('a'), inn = track('b');
  assert.match(validatePlan(blend({ begin: 230 }), { out, inn }).fallback.reason, /^length: .*outgoing/);
  assert.match(validatePlan(blend({ inStart: 220 }), { out, inn }).fallback.reason, /^length: .*incoming/);
  assert.match(validatePlan(blend({ len: 0.1 }), { out, inn }).fallback.reason, /^length/);
  const long = validatePlan(blend({ begin: 0, len: 300 * BEAT }), { out: track('a', { duration: 400, endTime: 400 }), inn: track('b', { duration: 400, endTime: 400 }) });
  assert.equal(long.fallback, null);
  assert.equal(long.plan.len, PLAN_LIMITS.maxBeats * BEAT);
  assert.equal(long.issues[0].severity, 'repair');
  // a drop needs its drop point inside the outgoing track
  assert.equal(validatePlan({ style: 'cut', begin: 200, drop: 224, inStart: 0, beatLen: BEAT }, { out, inn }).ok, true);
  assert.equal(validatePlan({ style: 'cut', begin: 200, drop: 300, inStart: 0, beatLen: BEAT }, { out, inn }).fallback.style, 'cut');
  assert.equal(validatePlan(null).fallback.style, 'cut');
});

test('automation attenuates only, trims stay in range, the swap point is clamped', () => {
  for (const style of ['blend', 'phrase', 'bassswap', 'eqswap', 'filter', 'crossfade'])
    for (const bassSwap of ['smooth', 'club']) assert.ok(!validatePlan(blend({ style, bassSwap })).issues.some((i) => i.code === 'gain'), `${style} ${bassSwap}`);
  const g = validatePlan(blend({ gains: { out: 9, inn: -20 } }));
  assert.deepEqual(g.plan.gains, { out: 6, inn: -12 });
  assert.equal(g.fallback, null);
  assert.equal(validatePlan(blend({ kSwap: 1.4 })).plan.kSwap, 1);
  assert.equal(peakIssue(-0.5).code, 'peak');
  assert.equal(peakIssue(-3), null);
});

test('report: late start and bar-phase error', () => {
  const g = { bpm: BPM, downbeat: 0 };
  const onBar = transitionReport({ style: 'blend', plannedStart: 192, startedAt: 192.02, outGrid: g, inGrid: g, inStart: 0.02 });
  assert.equal(onBar.lateSec, 0.02);
  assert.equal(onBar.startErrorMs, 0);
  // the incoming track a quarter beat behind the outgoing bar phase: -125 ms at 120 BPM
  const off = transitionReport({ style: 'blend', plannedStart: 192, startedAt: 192, outGrid: g, inGrid: g, inStart: 2 - 0.125,
    fallbacks: [{ from: 'stemswap', to: 'blend', reason: 'stems: not loaded' }] });
  assert.equal(off.startErrorMs, -125);
  assert.equal(off.fallbacks[0].to, 'blend');
  assert.equal(transitionReport({ style: 'cut', startedAt: 1, inStart: 0, outGrid: g, inGrid: g }).startErrorMs, null);
});

test('evaluation: phrase alignment, bass clash by swap mode, key clash, energy step', () => {
  const out = track('a'), inn = track('b', { key: '3B', energy: 8 });
  assert.equal(phraseDistanceBeats(out, 192), 0);
  assert.equal(phraseDistanceBeats(out, 193), 2);
  const smooth = evaluateTransition(out, inn, blend());
  assert.equal(smooth.phraseOffBeats, 0);
  assert.equal(smooth.keyClash, true);
  assert.equal(smooth.energyStep, 2);
  assert.ok(smooth.bassClashBeats <= 1, `smooth swap: two full basslines for at most a beat (${smooth.bassClashBeats})`);
  const club = evaluateTransition(out, inn, blend({ bassSwap: 'club' }));
  assert.ok(club.bassClashBeats <= 1);
  // every blend style hands the lows over, so two full basslines never last
  for (const style of ['crossfade', 'filter', 'phrase']) assert.ok(evaluateTransition(out, track('b'), blend({ style })).bassClashBeats <= 1, style);
  const off = evaluateTransition(out, track('b'), blend({ begin: 193 }));
  assert.equal(off.phraseOffBeats, 2);
  const s = summarizeEvaluations([smooth, club, off]);
  assert.equal(s.transitions, 3);
  assert.equal(s.onPhrase, 2);
  assert.equal(s.keyClashes, 2);
});

test('set export: every plan passes the rules or is a fallback cut with its reason', () => {
  const tracks = ['a', 'b', 'c', 'd'].map((id) => track(id));
  tracks[2] = track('c', { bpm: 150 }); // too far to blend into
  const plans = planSet(tracks);
  assert.ok(plans.length >= 2);
  for (const p of plans) {
    if (p.fallback) assert.equal(p.style, 'cut');
    else assert.ok(!p.issues.some((i) => i.severity === 'fallback'));
  }
});
