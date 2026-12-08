// Transition plans: the rules every planned transition must meet before it plays or renders, the fallback when it
// does not, and the report of how it actually went. After the policy limits of Crate's Smart Mix (tempo, length,
// attenuate-only automation, a true-peak ceiling), with OpenDJ's own numbers: blends here are counted in bars and
// run longer than Crate's 12 / 48 s crossfades.
//
// The plan shape is the render plan of automix-export.planFromAdaptive / AutoMix.previewPlan:
//   { style, begin, len, drop, end, inStart, kSwap, outRate, innRate, beatLen, gains: { out, inn }, bassSwap, … }
// Everything here is pure.
import { DROP_STYLES } from './automix.js';
import { planLanes } from './automix-preview.js';
import { GAIN_MIN, GAIN_MAX } from './audio/analysis-core.js';

export const PLAN_LIMITS = Object.freeze({
  /** Incoming track stretch (%) for a beat-matched blend; a short swap (≤ shortBeats) may go to stretchPctShort. */
  stretchPct: 6, stretchPctShort: 8, shortBeats: 16,
  /** Blend length, in outgoing beats. */
  minBeats: 1, maxBeats: 256,
  /** Seconds a plan may run past the end of either track (analysis rounding). */
  endSlack: 0.5,
  /** Highest fader level of the automation: the on-air level (0.8, unity). EQ knobs never boost. */
  maxFader: 0.8,
  /** True-peak ceiling (dBTP) of a rendered transition. */
  truePeakDb: -1,
});

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const endOf = (t) => {
  const d = Number(t?.duration) || 0, e = Number(t?.endTime);
  return finite(e) && e > 0 ? (d ? Math.min(d, e) : e) : d;
};
/** Stretch (%) of a playback-rate ratio, half / double time counting as the same tempo. */
export const stretchPct = (ratio) => {
  if (!(ratio > 0)) return 0;
  const best = [ratio, ratio * 2, ratio / 2].reduce((a, b) => (Math.abs(Math.log(b)) < Math.abs(Math.log(a)) ? b : a));
  return Math.abs(best - 1) * 100;
};

/**
 * Check a plan against the limits. out / inn: the two tracks' analysis (duration, endTime, bpm), optional.
 * Severity: 'fallback' (the plan cannot play as made: play `fallback.style` instead), 'repair' (a value was brought
 * into range in the returned plan), 'warn' (plays as made, reported).
 * @returns {{ ok: boolean, plan: object, issues: { code: string, severity: string, msg: string }[], fallback: { style: string, reason: string } | null }}
 */
export function validatePlan(plan, { out = null, inn = null, limits = PLAN_LIMITS } = {}) {
  const issues = [];
  const add = (code, severity, msg) => issues.push({ code, severity, msg });
  if (!plan || typeof plan.style !== 'string') {
    add('shape', 'fallback', 'no transition style');
    return finish(plan, issues, 'cut');
  }
  const p = { ...plan };
  const drop = DROP_STYLES.has(p.style);
  if (!finite(p.begin) || p.begin < 0) add('shape', 'fallback', 'start time missing');
  const beatLen = finite(p.beatLen) && p.beatLen > 0 ? p.beatLen : 0.5;
  const outEnd = endOf(out), inEnd = endOf(inn);
  if (drop) {
    if (!finite(p.drop) || p.drop < p.begin) add('shape', 'fallback', 'drop point missing or before the start');
    else if (outEnd && p.drop > outEnd + limits.endSlack) add('length', 'fallback', `drops ${(p.drop - outEnd).toFixed(1)} s after the outgoing track ends`);
  } else {
    if (!finite(p.len) || p.len <= 0) add('shape', 'fallback', 'blend has no length');
    else {
      const beats = p.len / beatLen;
      if (beats < limits.minBeats - 1e-6) add('length', 'fallback', `blend shorter than ${limits.minBeats} beat`);
      if (beats > limits.maxBeats + 1e-6) { add('length', 'repair', `blend of ${Math.round(beats)} beats cut to ${limits.maxBeats}`); p.len = limits.maxBeats * beatLen; }
      if (outEnd && finite(p.begin) && p.begin + p.len > outEnd + limits.endSlack) add('length', 'fallback', `blend runs ${(p.begin + p.len - outEnd).toFixed(1)} s past the outgoing track's end`);
      const innRate = finite(p.innRate) && p.innRate > 0 ? p.innRate : 1, outRate = finite(p.outRate) && p.outRate > 0 ? p.outRate : 1;
      if (inEnd && finite(p.inStart) && p.inStart + p.len * innRate / outRate > inEnd + limits.endSlack) add('length', 'fallback', 'blend runs past the incoming track\'s end');
      // tempo: the incoming track plays at the outgoing tempo for the whole overlap
      const s = stretchPct(innRate);
      const lim = beats <= limits.shortBeats ? limits.stretchPctShort : limits.stretchPct;
      if (s > lim + 1e-6) add('tempo', 'fallback', `incoming track stretched ${s.toFixed(1)} % (limit ${lim} % for ${beats <= limits.shortBeats ? 'a short swap' : 'a blend'})`);
      if (p.kSwap != null && !(finite(p.kSwap) && p.kSwap >= 0 && p.kSwap <= 1)) { add('swap', 'repair', 'swap point outside the blend'); p.kSwap = finite(p.kSwap) ? Math.max(0, Math.min(1, p.kSwap)) : null; }
      // automation attenuates only: faders up to the on-air level, EQ never above 0
      const lanes = planLanes(p.style, p.kSwap ?? null, 32, { bassSwap: p.bassSwap, swapWidth: p.swapWidth });
      const boost = lanes?.some((L) => ['inVol', 'outVol'].some((k) => L[k] != null && L[k] > limits.maxFader + 1e-6)
        || ['inLow', 'outLow', 'inMid', 'outMid', 'inHigh', 'outHigh'].some((k) => L[k] != null && L[k] > 1e-6));
      if (boost) add('gain', 'warn', 'automation lifts a level above unity');
    }
  }
  if (!finite(p.inStart) || p.inStart < 0) add('shape', 'fallback', 'incoming start missing');
  else if (inEnd && p.inStart >= inEnd) add('length', 'fallback', 'incoming start past the end of the track');
  // level-match trims stay in the trim range
  if (p.gains) {
    const g = { ...p.gains };
    for (const k of ['out', 'inn']) {
      const v = Number(g[k]) || 0, c = Math.max(GAIN_MIN, Math.min(GAIN_MAX, v));
      if (c !== v) { add('gain', 'repair', `${k === 'out' ? 'outgoing' : 'incoming'} trim ${v} dB clamped to ${c} dB`); g[k] = c; }
    }
    p.gains = g;
  }
  return finish(p, issues, drop || !(Number(out?.bpm) && Number(inn?.bpm)) ? 'cut' : 'echo');
}

function finish(plan, issues, fallbackStyle) {
  const fatal = issues.find((i) => i.severity === 'fallback');
  return { ok: !issues.length, plan, issues, fallback: fatal ? { style: plan?.style === fallbackStyle ? 'cut' : fallbackStyle, reason: `${fatal.code}: ${fatal.msg}` } : null };
}

/** True-peak check of a rendered transition's measured peak (dBFS, e.g. checkRenderedAudio().metrics.peakDb). */
export function peakIssue(peakDb, limits = PLAN_LIMITS) {
  return finite(peakDb) && peakDb > limits.truePeakDb ? { code: 'peak', severity: 'warn', msg: `peak ${peakDb.toFixed(1)} dBFS above the ${limits.truePeakDb} dBTP ceiling` } : null;
}

/**
 * How a transition actually started, against its plan. All times in track seconds unless named otherwise.
 * - lateSec: wall seconds the start came after the planned start (negative: early);
 * - startErrorMs: bar-phase error between the two tracks at the start, the incoming track's position in its bar
 *   against the outgoing track's, in milliseconds of the outgoing beat (0 = downbeats together). null without grids;
 * - fallbacks: [{ from, to, reason }] style changes made before it started;
 * - issues: validatePlan's issues.
 */
export function transitionReport({ at = Date.now(), outTrack, inTrack, style, plannedStyle = style, plannedStart = null, startedAt = null, outRate = 1,
  outGrid = null, inGrid = null, inStart = null, fallbacks = [], issues = [], why = null } = {}) {
  const lateSec = finite(plannedStart) && finite(startedAt) ? (startedAt - plannedStart) / (outRate || 1) : null;
  let startErrorMs = null;
  if (!DROP_STYLES.has(style) && outGrid?.bpm && inGrid?.bpm && finite(startedAt) && finite(inStart)) {
    const phase = (g, t) => {
      const beat = 60 / g.bpm, x = ((t - (g.downbeat ?? g.gridOffset ?? 0)) / beat) % 4;
      return (x + 4) % 4;
    };
    let d = phase(inGrid, inStart) - phase(outGrid, startedAt);
    d = ((d % 4) + 6) % 4 - 2; // -2..2 beats
    startErrorMs = Math.round(d * (60 / outGrid.bpm) / (outRate || 1) * 1000) || 0;
  }
  const round = (x, n = 3) => (finite(x) ? Math.round(x * 10 ** n) / 10 ** n : null);
  return {
    at, style, plannedStyle, why,
    out: outTrack ? { id: outTrack.id, title: outTrack.title ?? null } : null,
    inn: inTrack ? { id: inTrack.id, title: inTrack.title ?? null } : null,
    plannedStart: round(plannedStart), startedAt: round(startedAt), lateSec: round(lateSec), startErrorMs,
    fallbacks: fallbacks.map((f) => ({ from: f.from, to: f.to, reason: f.reason })),
    issues: issues.map((i) => ({ code: i.code, severity: i.severity, msg: i.msg })),
  };
}
