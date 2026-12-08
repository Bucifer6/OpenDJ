// Bass swap shapes for Automix blends.
//
// 'club' (the original): the low band changes hands in one move on the swap point, a full kill on the deck that gives
// it up. 'smooth' (the default since 0.7.2, after the handoff of Crate's Smart Mix): both decks' lows cross along half
// a cosine over an eighth of the transition (at least a beat, at most 4 bars), centred on the swap point, between
// unity and SMOOTH_SWAP.cutDb. The cut is deep but not a kill, so a little sub stays under the other track, and at
// the centre each deck's lows sit 12 dB down. The curve is linear in dB along the cosine.
//
// Every function here is pure: the live executor (automix.js), the headphone preview and the set export use them,
// so all three play the same swap.
import { isoKnobGain, dbToGain } from './audio/curves.js';

export const BASS_SWAP_MODES = ['smooth', 'club'];
export const SMOOTH_SWAP = Object.freeze({ cutDb: -24, fraction: 0.125, minBeats: 1, maxBeats: 16 });
/** Styles whose lows change hands once (pingpong trades bars, stem styles swap stems, drop styles cut). */
export const SMOOTH_SWAP_STYLES = new Set(['blend', 'phrase', 'bassswap', 'eqswap', 'filter', 'crossfade']);

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/** The configured mode: anything but 'club' plays the smooth swap. */
export const bassSwapMode = (v) => (v === 'club' ? 'club' : 'smooth');

/**
 * Width of the smooth swap in transition progress (0..1) for a transition of `beats` outgoing beats: an eighth of it,
 * but at least SMOOTH_SWAP.minBeats and at most SMOOTH_SWAP.maxBeats beats, and never more than half the transition.
 */
export function smoothSwapWidth(beats) {
  const b = Number(beats);
  if (!(b > 0)) return SMOOTH_SWAP.fraction;
  const lo = Math.min(0.5, SMOOTH_SWAP.minBeats / b), hi = Math.min(0.5, SMOOTH_SWAP.maxBeats / b);
  return clamp(SMOOTH_SWAP.fraction, lo, Math.max(lo, hi));
}

/** Where the lows change hands when the plan has no phrase swap point: the style's own default. */
export const swapCentre = (style, kSwap) => (Number.isFinite(kSwap) ? kSwap : style === 'bassswap' || style === 'eqswap' ? 0.5 : 0.55);

/**
 * How far the swap is at progress `k`, 0 before the window and 1 after it, along half a cosine over `width` centred
 * on `centre`. The window is kept inside the transition.
 */
export function swapProgress(k, centre, width) {
  const w = clamp(Number(width) || SMOOTH_SWAP.fraction, 1e-3, 1);
  const c = clamp(Number.isFinite(centre) ? centre : 0.5, w / 2, 1 - w / 2);
  const x = (k - (c - w / 2)) / w;
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  return 0.5 - 0.5 * Math.cos(Math.PI * x);
}

/**
 * EQ knob (-1..0) that gives `db` of cut under `gainOf` (knob -> linear gain, monotonic; the default isolator law
 * when not given), by bisection. 0 dB or more gives 0.
 */
export function knobForDb(db, gainOf = isoKnobGain) {
  if (!(db < 0)) return 0;
  const target = dbToGain(db);
  let lo = -1, hi = 0;
  if (gainOf(lo) >= target) return lo;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (gainOf(mid) >= target) hi = mid; else lo = mid;
  }
  return hi;
}

/** The two decks' low knobs at progress `k` of a smooth swap. */
export function smoothSwapLows(k, centre, width, gainOf = isoKnobGain) {
  const p = swapProgress(k, centre, width);
  return { inLow: knobForDb(SMOOTH_SWAP.cutDb * (1 - p), gainOf), outLow: knobForDb(SMOOTH_SWAP.cutDb * p, gainOf) };
}

/**
 * Mixer levels `L` (mixLevels / dynamicMixLevels) with the bass swap of `mode` at progress `k`: unchanged in 'club'
 * mode, for styles that do not hand the lows over once, or when the style leaves the lows alone; otherwise the lows
 * follow the smooth swap centred on `centre`.
 */
export function withBassSwap(L, style, k, { mode = 'smooth', centre = null, width = SMOOTH_SWAP.fraction, gainOf } = {}) {
  if (!L || bassSwapMode(mode) !== 'smooth' || !SMOOTH_SWAP_STYLES.has(style)) return L;
  if (L.inLow == null && L.outLow == null) return L;
  return { ...L, ...smoothSwapLows(k, swapCentre(style, centre), width, gainOf) };
}

/**
 * The audio-clock curves of a smooth swap: `n` knob values per deck from `from` to `to` (progress inside the swap
 * window, 0..1, so a late start can schedule only what is left).
 */
export function smoothSwapCurve(from = 0, to = 1, n = 33, gainOf = isoKnobGain) {
  const inn = new Float32Array(n), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = from + (to - from) * (i / (n - 1));
    const p = x <= 0 ? 0 : x >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * x);
    inn[i] = knobForDb(SMOOTH_SWAP.cutDb * (1 - p), gainOf);
    out[i] = knobForDb(SMOOTH_SWAP.cutDb * p, gainOf);
  }
  return { inn, out };
}
