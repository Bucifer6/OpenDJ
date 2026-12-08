// Offline evaluation of planned transitions: the numbers to compare planner or mixer changes on a whole library
// before anyone listens (scripts/eval-transitions.mjs), and to pick the pairs worth a blind listen
// (scripts/ab-transitions.mjs). Pure: render plans (automix-export.planFromAdaptive) and track analysis in, numbers out.
//
// Per transition:
// - phraseOffBeats: how far the blend start sits from the nearest outgoing phrase line, and the incoming start from
//   the nearest incoming one (beats, the larger of the two); 0 is on the phrase;
// - bassClashBeats: beats where both decks' lows play within 12 dB of full (faders up): two basslines fighting.
//   The smooth swap crosses through -12 dB / -12 dB only at its centre; a club swap never overlaps;
// - keyClash: the keys clash (Camelot), unless the local chroma of the two windows agrees (>= 0.72);
// - energyStep: incoming minus outgoing energy (1..10 scale);
// - vocalClashSec, bumpLu, dipLu, stretchPct: from the objective checker (transition-check.js).
import { DROP_STYLES } from './automix.js';
import { planLanes } from './automix-preview.js';
import { checkTransition } from './transition-check.js';
import { camelotRelation } from './smartmix.js';
import { isoKnobGain } from './audio/curves.js';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const NEAR_FULL = 10 ** (-12 / 20);

/** Beats from `t` to the nearest phrase boundary of `track` (null without phrases). */
export function phraseDistanceBeats(track, t) {
  const ph = Array.isArray(track?.phrases) ? track.phrases : [];
  const bpm = Number(track?.bpm);
  if (!ph.length || !bpm || !finite(t)) return null;
  let best = Infinity;
  for (const p of ph) for (const x of [p.start, p.end]) if (finite(x)) best = Math.min(best, Math.abs(x - t));
  return Number.isFinite(best) ? best / (60 / bpm) : null;
}

/** Evaluate one render plan of out → inn. */
export function evaluateTransition(out, inn, plan) {
  const drop = DROP_STYLES.has(plan.style);
  const r1 = (x) => (finite(x) ? Math.round(x * 10) / 10 : null);
  const po = phraseDistanceBeats(out, drop ? plan.drop : plan.begin), pi = phraseDistanceBeats(inn, plan.inStart);
  const ea = Number(out?.energy), eb = Number(inn?.energy);
  const key = camelotRelation(out?.key, inn?.key);
  const m = {
    style: plan.style, bars: drop ? 0 : r1(plan.len / (plan.beatLen || 0.5) / 4),
    phraseOffBeats: po == null && pi == null ? null : r1(Math.max(po ?? 0, pi ?? 0)),
    bassClashBeats: 0, keyClash: key.kind === 'clash', energyStep: finite(ea) && finite(eb) && ea > 0 && eb > 0 ? r1(eb - ea) : null,
    vocalClashSec: 0, bumpLu: 0, dipLu: 0, stretchPct: 0, issues: [],
  };
  if (!drop && plan.len > 0) {
    const steps = 128, lanes = planLanes(plan.style, plan.kSwap ?? null, steps, { bassSwap: plan.bassSwap, swapWidth: plan.swapWidth }) || [];
    const beats = plan.len / (plan.beatLen || 0.5);
    let clash = 0;
    for (const L of lanes) {
      const up = (v) => v == null || v > 0.05;
      const low = (v) => isoKnobGain(v ?? 0) >= NEAR_FULL - 1e-9;
      if (up(L.inVol) && up(L.outVol) && low(L.inLow) && low(L.outLow)) clash++;
    }
    m.bassClashBeats = r1(clash / (steps + 1) * beats);
    const c = checkTransition(out, inn, { style: plan.style, begin: plan.begin, len: plan.len, inStart: plan.inStart, ratio: (plan.innRate || 1) / (plan.outRate || 1), rate: plan.outRate || 1, kSwap: plan.kSwap });
    Object.assign(m, { vocalClashSec: c.metrics.vocalOverlapSec, bumpLu: c.metrics.bumpLu, dipLu: c.metrics.dipLu, stretchPct: c.metrics.stretchPct });
    if (c.metrics.chromaSim != null && m.keyClash && c.metrics.chromaSim >= 0.72) m.keyClash = false;
    m.issues = c.issues;
  }
  return m;
}

/** Summary of many evaluations: means, worst values and counts. */
export function summarizeEvaluations(list) {
  const n = list.length;
  const mean = (k) => {
    const v = list.map((m) => m[k]).filter(finite);
    return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 100) / 100 : null;
  };
  const max = (k) => {
    const v = list.map((m) => m[k]).filter(finite);
    return v.length ? Math.max(...v) : null;
  };
  const styles = {};
  for (const m of list) styles[m.style] = (styles[m.style] || 0) + 1;
  return {
    transitions: n, styles,
    onPhrase: list.filter((m) => m.phraseOffBeats != null && m.phraseOffBeats < 0.5).length,
    phraseOffBeats: { mean: mean('phraseOffBeats'), max: max('phraseOffBeats') },
    bassClashBeats: { mean: mean('bassClashBeats'), max: max('bassClashBeats') },
    keyClashes: list.filter((m) => m.keyClash).length,
    energyStep: { meanAbs: (() => { const v = list.map((m) => m.energyStep).filter(finite).map(Math.abs); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 100) / 100 : null; })(), max: max('energyStep') },
    vocalClashSec: { mean: mean('vocalClashSec'), max: max('vocalClashSec') },
    bumpLu: { max: max('bumpLu') }, dipLu: { max: max('dipLu') }, stretchPct: { max: max('stretchPct') },
    withIssues: list.filter((m) => m.issues?.length).length,
  };
}
