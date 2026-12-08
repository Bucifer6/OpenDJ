import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SMOOTH_SWAP, bassSwapMode, smoothSwapWidth, swapProgress, knobForDb, smoothSwapLows, withBassSwap, smoothSwapCurve, swapCentre } from '../public/js/bass-swap.js';
import { isoKnobGain } from '../public/js/audio/curves.js';
import { mixLevels, AutoMix } from '../public/js/automix.js';
import { planLanes } from '../public/js/automix-preview.js';
import { createEq, isoLaw } from '../public/js/audio/eq.js';

const db = (g) => 20 * Math.log10(g);
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg}: ${a} vs ${b}`);

test('the swap mode defaults to smooth; only "club" keeps the one-move swap', () => {
  assert.equal(bassSwapMode(undefined), 'smooth');
  assert.equal(bassSwapMode('smooth'), 'smooth');
  assert.equal(bassSwapMode('club'), 'club');
  assert.equal(bassSwapMode('bogus'), 'smooth');
});

test('the smooth swap lasts an eighth of the blend, at least a beat and at most 4 bars', () => {
  assert.equal(smoothSwapWidth(64), 0.125, '16 bars: 2 bars');
  assert.equal(smoothSwapWidth(4), 0.25, '1 bar: a beat');
  assert.equal(smoothSwapWidth(256), 16 / 256, '64 bars: 4 bars');
  assert.equal(smoothSwapWidth(1), 0.5, 'never more than half the transition');
  assert.equal(smoothSwapWidth(0), SMOOTH_SWAP.fraction);
});

test('swap progress follows half a cosine centred on the swap point and stays inside the transition', () => {
  assert.equal(swapProgress(0.4, 0.5, 0.125), 0);
  near(swapProgress(0.5, 0.5, 0.125), 0.5, 1e-12, 'half way at the centre');
  assert.equal(swapProgress(0.6, 0.5, 0.125), 1);
  near(swapProgress(0.5 - 0.0625 / 2, 0.5, 0.125), 0.5 - 0.5 * Math.cos(Math.PI / 4), 1e-12, 'a quarter of the window');
  // a centre near the end is moved in so the whole window plays
  near(swapProgress(1, 0.99, 0.125), 1, 1e-12, 'done at the end');
  near(swapProgress(1 - 0.0625, 0.99, 0.125), 0.5, 1e-12, 'window kept inside');
  assert.equal(swapCentre('bassswap', null), 0.5);
  assert.equal(swapCentre('blend', null), 0.55);
  assert.equal(swapCentre('blend', 0.62), 0.62);
});

test('knobForDb inverts the isolator law, kill zone included', () => {
  assert.equal(knobForDb(0), 0);
  for (const d of [-3, -12, -20, -24]) near(db(isoKnobGain(knobForDb(d))), d, 1e-6, `${d} dB`);
  // a preset law that cannot reach the cut gives its kill
  assert.equal(knobForDb(-90, (v) => Math.pow(10, (v * 26) / 20)), -1);
});

test('the lows end at -24 dB (not a kill) and both sit 12 dB down at the centre', () => {
  const a = smoothSwapLows(0, 0.5, 0.125), m = smoothSwapLows(0.5, 0.5, 0.125), z = smoothSwapLows(1, 0.5, 0.125);
  near(db(isoKnobGain(a.inLow)), -24, 1e-6, 'incoming before'); near(a.outLow, 0, 1e-9, 'outgoing before');
  near(db(isoKnobGain(m.inLow)), -12, 1e-6, 'incoming at centre'); near(db(isoKnobGain(m.outLow)), -12, 1e-6, 'outgoing at centre');
  near(z.inLow, 0, 1e-9, 'incoming after'); near(db(isoKnobGain(z.outLow)), -24, 1e-6, 'outgoing after');
});

test('withBassSwap only reshapes styles that hand the lows over once, and only in smooth mode', () => {
  const club = mixLevels('blend', 0.3, null);
  assert.equal(withBassSwap(club, 'blend', 0.3, { mode: 'club', centre: 0.5 }), club);
  const pp = mixLevels('pingpong', 0.3);
  assert.equal(withBassSwap(pp, 'pingpong', 0.3, { centre: 0.5 }), pp);
  const s = withBassSwap(mixLevels('blend', 0.3, null), 'blend', 0.3, { centre: 0.5, width: 0.125 });
  near(db(isoKnobGain(s.inLow)), -24, 1e-6, 'incoming waits 24 dB down, not killed');
  assert.equal(s.inVol, club.inVol, 'other lanes untouched');
  // no jump anywhere: the lows move by less than 0.05 of knob travel per 1/1000 of the blend
  let prev = null;
  for (let i = 0; i <= 1000; i++) {
    const k = i / 1000, kSwap = 0.5;
    const L = withBassSwap(mixLevels('blend', k, k >= kSwap ? kSwap : null), 'blend', k, { centre: kSwap, width: 0.125 });
    if (prev) { assert.ok(Math.abs(L.inLow - prev.inLow) < 0.05 && Math.abs(L.outLow - prev.outLow) < 0.05, `step at ${k}`); }
    prev = L;
  }
});

test('preview lanes carry the same swap as the executor', () => {
  const smooth = planLanes('blend', 0.5, 64, { bassSwap: 'smooth', swapWidth: 0.125 });
  const club = planLanes('blend', 0.5, 64, { bassSwap: 'club' });
  assert.equal(club[31].inLow, -1); assert.equal(club[33].inLow, 0);
  near(db(isoKnobGain(smooth[32].inLow)), -12, 1e-6, 'lane at the centre');
  const curve = smoothSwapCurve(0, 1, 33);
  near(db(isoKnobGain(curve.inn[0])), -24, 1e-4, 'curve starts with the incoming lows down');
  near(curve.inn[32], 0, 1e-9, 'and ends with them open');
  near(curve.out[0], 0, 1e-9, 'outgoing open at the start');
  const late = smoothSwapCurve(0.5, 1, 9);
  near(db(isoKnobGain(late.inn[0])), -12, 1e-4, 'a late start schedules what is left');
});

// ---- live executor ------------------------------------------------------------------------------------------------
function track(id) {
  return { id, bpm: 120, bpmConfidence: 0.9, key: '8A', energy: 6, genre: 'House', duration: 256, downbeat: 0, gridOffset: 0, mixIn: 0, mixOut: 224,
    phrases: Array.from({ length: 8 }, (_, i) => ({ start: i * 32, end: (i + 1) * 32, type: i === 0 ? 'intro' : i === 7 ? 'outro' : 'verse', energy: 0.6 })) };
}
function session(bassSwap) {
  const a = track('a'), b = track('b');
  const deck = (index, t) => ({ index, track: t, bpm: t.bpm, beatLen: 0.5, gridOffset: 0, duration: 256,
    position: index ? 0 : 200, playing: index === 0, rate: 1, tempo: 0,
    setTempo(v) { this.tempo = v; }, setMaster() {}, matchTempo() {}, setKeyLock() {},
    seek(v) { this.position = v; }, play() { this.playing = true; }, pause() { this.playing = false; } });
  const ctx = { currentTime: 100 };
  const channel = (index) => ({ index, state: {}, curves: [], eqs: [], cancelled: [],
    set(k, v) { this.state[k] = v; },
    scheduleCurve(key, values, at, dur) { this.curves.push({ key, values: Array.from(values), at, dur }); return true; },
    scheduleEq(changes, at) { this.eqs.push({ changes, at }); },
    cancelAutomation(key) { this.cancelled.push(key); } });
  const engine = { on() {}, ctx, decks: [deck(0, a), deck(1, b)], channels: [channel(0), channel(1)] };
  const app = { engine, settings: { automix: { style: 'blend', lengthMode: 'fixed', keepSync: true, transitionBeats: 64, bassSwap } } };
  const am = new AutoMix(app);
  Object.assign(am, { enabled: true, current: engine.decks[0], queue: [a, b], idx: 1 });
  return { am, engine, ctx };
}
/** Start a blend and run its ticks (wall clock = audio clock), the incoming deck following the clock. */
function run(bassSwap) {
  const { am, engine, ctx } = session(bassSwap);
  am.beginTransition();
  const tr = am.transition;
  assert.ok(tr && !tr.drop && tr.style === 'blend', 'a blend started');
  assert.equal(tr.swapAt - tr.inStart, 16, 'the phrase line half way through the 32 s blend');
  const inn = engine.decks[1], t0 = ctx.currentTime, start = inn.position;
  for (let i = 1; am.transition && i < 2000; i++) {
    ctx.currentTime = t0 + i * 0.033; inn.position = start + i * 0.033;
    am.stepTransition();
  }
  return { tr, engine };
}

test('live smooth swap: both low bands cross on the audio clock, centred on the phrase line', () => {
  const { tr, engine } = run('smooth');
  const [chO, chI] = engine.channels;
  const cin = chI.curves.find((c) => c.key === 'eqLow'), cout = chO.curves.find((c) => c.key === 'eqLow');
  assert.ok(cin && cout, 'eqLow curves scheduled on both decks');
  assert.equal(chI.eqs.length + chO.eqs.length, 0, 'no one-move swap');
  const width = tr.swapWidth * tr.dur / 1000;
  near(cin.dur, width, 0.05, 'curve length');
  near(cin.at + cin.dur / 2, 100 + 16, 0.05, 'centred on the phrase line');
  near(db(isoKnobGain(cin.values[0])), -24, 0.5, 'incoming lows start 24 dB down');
  near(cin.values.at(-1), 0, 1e-6, 'and end open');
  near(db(isoKnobGain(cout.values.at(-1))), -24, 0.5, 'outgoing lows end 24 dB down');
  near(tr.kSwap, 0.5, 0.01, 'the other lanes switch at the centre');
});

test('live club swap keeps the one move on the phrase line', () => {
  const { engine } = run('club');
  const [chO, chI] = engine.channels;
  assert.equal(chI.curves.filter((c) => c.key === 'eqLow').length, 0);
  assert.deepEqual(chI.eqs[0].changes, { eqLow: 0 }); assert.deepEqual(chO.eqs[0].changes, { eqLow: -1 });
  near(chI.eqs[0].at, 116, 0.05, 'on the phrase line');
});

test('the fader curves are scheduled again when the real swap point differs from the estimate', () => {
  const { am, engine, ctx } = session('club');
  am.beginTransition();
  const tr = am.transition, [chO, chI] = engine.channels;
  const first = chI.curves.filter((c) => c.key === 'volume').length;
  assert.equal(first, 1, 'scheduled once at the start');
  tr.kSwap = (tr.curveSwapK ?? 0.5) + 0.1; ctx.currentTime += 1;
  am.rescheduleFaderCurves(tr, 0.2);
  const again = chI.curves.filter((c) => c.key === 'volume');
  assert.equal(again.length, 2, 'rescheduled');
  near(again[1].at, ctx.currentTime, 1e-9, 'from now');
  near(again[1].dur, tr.dur / 1000 * 0.8, 1e-6, 'for what is left');
  assert.equal(tr.curveSwapK, tr.kSwap);
  am.rescheduleFaderCurves(tr, 0.3);
  assert.equal(chO.curves.filter((c) => c.key === 'volume').length, 2, 'not again once it matches');
});

test('a curve on the low band holds only that band; mids and highs still move (real isolator EQ)', () => {
  const param = () => ({ value: 0, calls: 0, setTargetAtTime() { this.calls++; }, setValueAtTime() {}, cancelScheduledValues() {} });
  const node = () => ({ gain: param(), frequency: param(), Q: param(), type: '', connect() {}, disconnect() {} });
  const ctx = { currentTime: 0, sampleRate: 48000, createBiquadFilter: node, createGain: node, createWaveShaper: node };
  const eq = createEq(ctx, 'isolator');
  eq.set({ eqLow: -0.5, eqMid: 0.2, eqHigh: -0.2 }, 1, 0.01, new Set(['eqLow']));
  assert.equal(eq.bands.low.gain.calls, 0, 'the scheduled low band is left alone');
  assert.equal(eq.bands.mid.gain.calls, 1); assert.equal(eq.bands.high.gain.calls, 1);
  eq.set({ eqLow: -0.5, eqMid: 0.2, eqHigh: -0.2 }, 1, 0.01);
  assert.equal(eq.bands.low.gain.calls, 1, 'and set again once the curve is done');
  near(eq.gainFor('eqLow', -0.5), isoLaw(-0.5, { boost: 6, cut: 26, killFrom: -0.8 }), 1e-12, 'the preset law for audio-clock curves');
  const battle = createEq(ctx, 'battle');
  assert.ok(battle.gainFor('eqLow', -0.67) < 1e-6, 'battle preset kills earlier than the default law');
  assert.ok(isoKnobGain(-0.67) > 0.01);
});
