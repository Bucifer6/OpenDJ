// Automix transition planner: works out the best way to mix one track into the next.
//
// For each pair of tracks it tries every transition style at every sensible length (4, 8, 16, 32, 64 bars) and scores
// each option on what the analysis knows about the two tracks:
//   - tempo gap (a long beat-matched overlap far from a track's own tempo sounds stretched; > 8 % is never blended),
//   - key (clashing keys only overlap briefly or under a filter, unless key sync fixes them),
//   - vocals (from the AI vocal stem's per-second map when the stems are prepared, else guessed from the sections):
//     two voices at once is the classic automix mistake, so overlaps are penalised unless the plan holds the
//     incoming vocals back (VOC knob: AI stems when loaded, else the mixer's DSP quick stems) or uses a stem swap,
//   - phrasing (the overlap should fit the outgoing outro and the incoming intro, ideally ending where the incoming
//     track's main part starts),
//   - energy and genre changes (rises want short, punchy changes; drops and genre changes a filter or wash),
//   - variety (not the same style every time) and what this DJ chose before (learned style preferences).
// Pure functions, no audio: a plan takes well under a millisecond, on any device, without a GPU.
//
// Learning (settings.mixLearning): when the DJ overrides a planned style, that style's bias goes up and the planned
// one's goes down a little. Kilobytes of numbers, nothing else.
import { tempoDistance, planMixOut, incomingStart, outroBars, introBars, DROP_STYLES, autoTransitionLength, LOG_BPM_JUMP } from './automix.js';
import { camelotRelation, genreSimilarity } from './smartmix.js';
import { decodeVocalMap } from './shared/vocal-map.js';
import { FAMILIES, EFFECT_STYLES, pairFamily, effectsOverBudget } from './dj-styles.js';

/** Styles the planner chooses from. 'stemswap' needs AI stems on both decks. */
export const PLANNER_STYLES = ['blend', 'bassswap', 'crossfade', 'filter', 'stemswap', 'drumbridge', 'vocalcarry', 'acapellain', 'pingpong', 'echo', 'cut', 'backspin', 'brake', 'loop', 'reverb'];
/** Stem transitions (P2.5): need AI stems on both decks. */
export const STEM_STYLES = new Set(['stemswap', 'drumbridge', 'vocalcarry', 'acapellain']);
const BLEND_STYLES = new Set(['blend', 'bassswap', 'crossfade', 'filter', 'stemswap', 'drumbridge', 'vocalcarry', 'acapellain', 'pingpong']);
const LENGTHS = [4, 8, 16, 32, 64];
/** Longest overlap each blend style is used for (bars). */
const MAX_BARS = { blend: 64, stemswap: 64, drumbridge: 16, vocalcarry: 16, acapellain: 16, pingpong: 8, filter: 16, crossfade: 16, bassswap: 8 };
/** Prior per style: how good the style is "in general", before the tracks are looked at. Novelty styles are rare. */
const PRIOR = { blend: 4, stemswap: 5, drumbridge: 1, vocalcarry: 0.5, acapellain: 0.5, pingpong: -2, bassswap: 2.5, filter: 1.5, crossfade: 0, echo: 1, cut: -1, loop: -1.5, reverb: -1, backspin: -4, brake: -4.5 };
export const BIAS_LIMIT = 5;
/** Shown with a blend's length: what real DJs do (docs/automix-research/04-real-mixes.md §2.2). */
export const REAL_BLENDS = '; most DJs: 8-26 bars';

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : null);

/** Phrase-based guess of vocal presence where there is no vocal map (0..1, and how sure it is). */
const SECTION_VOCALS = { intro: 0.15, outro: 0.2, buildup: 0.35, breakdown: 0.45, verse: 0.6, drop: 0.55, chorus: 0.7 };

/**
 * Average vocal presence of a track between a and b (track seconds): { v: 0..1, known: true when measured }.
 * t: { stems: { vocals } | vocalMap, phrases }
 */
export function vocalsBetween(t, a, b) {
  if (!(b > a)) return { v: 0, known: !!(t?.stems?.vocals || t?.vocalMapAuto) };
  const map = t?.vocalMap || decodeVocalMap(t?.stems?.vocals) || decodeVocalMap(t?.vocalMapAuto);
  const fromStems = !!(t?.vocalMap || t?.stems?.vocals);
  if (map?.length) {
    const i0 = Math.max(0, Math.floor(a)), i1 = Math.min(map.length, Math.ceil(b));
    if (i1 <= i0) return { v: 0, known: true, source: fromStems ? 'stems' : 'dsp' };
    let s = 0; for (let i = i0; i < i1; i++) s += map[i];
    return { v: s / (i1 - i0), known: true, source: fromStems ? 'stems' : 'dsp' };
  }
  const ph = Array.isArray(t?.phrases) ? t.phrases : [];
  if (!ph.length) return { v: 0.4, known: false };
  let s = 0, w = 0;
  for (const p of ph) {
    const o = Math.min(b, p.end) - Math.max(a, p.start);
    if (o > 0) { s += o * (SECTION_VOCALS[p.type] ?? 0.5); w += o; }
  }
  return { v: w ? s / w : 0.4, known: false };
}

/** Learned style biases, sanitised: { style: -5..5 }. */
export function learnedBias(learning) {
  const b = learning?.bias || {};
  return Object.fromEntries(PLANNER_STYLES.map((s) => [s, Math.max(-BIAS_LIMIT, Math.min(BIAS_LIMIT, Number(b[s]) || 0))]));
}

/**
 * The DJ chose `chosen` where the planner had picked `planned`: new learning state (pure; the caller saves it).
 * Each choice moves the chosen style up by 0.6 and the planned one down by 0.3, with a slow decay of everything
 * else towards 0 so old habits fade.
 */
export function learnChoice(learning, chosen, planned) {
  const bias = learnedBias(learning);
  if (!PLANNER_STYLES.includes(chosen) || chosen === planned) return { bias, n: Number(learning?.n) || 0 };
  for (const s of PLANNER_STYLES) bias[s] *= 0.97;
  bias[chosen] = Math.min(BIAS_LIMIT, bias[chosen] + 0.6);
  if (PLANNER_STYLES.includes(planned)) bias[planned] = Math.max(-BIAS_LIMIT, bias[planned] - 0.3);
  for (const s of PLANNER_STYLES) bias[s] = Math.round(bias[s] * 1000) / 1000;
  return { bias, n: (Number(learning?.n) || 0) + 1 };
}

/**
 * Plan the transition from `out` into `inn`.
 * out / inn: track info ({ bpm, key, energy, genre, duration, endTime, mixIn, mixOut, downbeat, gridOffset, phrases,
 *   stems: { ready, vocals } }).
 * opts: { stemsOut, stemsIn (AI stems will be loaded on the decks), keySync, prevStyle, vary, fixedBars (the
 *   settings' fixed length: only the style is planned), learning (settings.mixLearning), styles (limit the choice) }
 * @returns {{ style, bars, beats, vocals: 'hold-in'|null, score, why, lengthWhy, options: {style,bars,score}[] }}
 */
/** Beat-grid confidence at or above which a long beat-matched blend costs nothing extra. */
export const RHYTHM_SURE = 0.7;

/**
 * How far both beat grids can be trusted, 0..1: the lower of the two tracks' bpmConfidence, null when neither track
 * reports one. A grid the user locked counts as sure.
 */
export function rhythmEvidence(out, inn) {
  const c = [out, inn].map((t) => (t?.bpmLocked || t?.gridLocked ? 1 : t?.bpmConfidence == null || t.bpmConfidence === '' ? null : num(t.bpmConfidence))).filter((v) => v != null);
  return c.length ? Math.max(0, Math.min(1, Math.min(...c))) : null;
}

export function planBestTransition(out, inn, opts = {}) {
  const ba = num(out?.bpm) || 0, bb = num(inn?.bpm) || 0, grid = !!(ba && bb);
  const d = grid ? tempoDistance(ba, bb) : 0, bigJump = d > LOG_BPM_JUMP;
  const ea = num(out?.energy), eb = num(inn?.energy), de = ea != null && eb != null && ea > 0 && eb > 0 ? eb - ea : 0;
  const key = camelotRelation(out?.key, inn?.key), clash = key.kind === 'clash' && !opts.keySync;
  const g = out && inn && (out.genre || inn.genre) ? genreSimilarity(out, inn) : null;
  const ob = outroBars(out), ib = introBars(inn);
  const bias = learnedBias(opts.learning);
  const stemsBoth = !!(opts.stemsOut && opts.stemsIn);
  const allowed = new Set(opts.styles || PLANNER_STYLES);
  const inStart = incomingStart(inn || {});
  // genre family of the pair (P2.1): technique preferences, blend lengths and the effect budget
  const famId = opts.family !== undefined ? opts.family : pairFamily(out, inn), fam = FAMILIES[famId] || null;
  const outBar = ba ? 240 / ba : 2, inBar = bb ? 240 / bb : 2;
  const rhythm = rhythmEvidence(out, inn);
  const cands = [];

  const add = (style, bars, parts, extra = {}) => {
    const score = parts.reduce((s, [v]) => s + v, 0);
    cands.push({ style, bars, score, parts, ...extra });
  };

  for (const style of PLANNER_STYLES) {
    if (!allowed.has(style)) continue;
    if (STEM_STYLES.has(style) && !stemsBoth) continue;
    if (style === 'pingpong' && famId !== 'open') continue; // a chop between records: open format only
    const blend = BLEND_STYLES.has(style);
    if (blend && (!grid || bigJump)) continue; // never beat-match far off a track's tempo, nor without beat grids
    if (!grid && !['echo', 'cut', 'reverb'].includes(style)) continue; // spins, brakes and loops need a beat grid
    const base = [[PRIOR[style] ?? 0, null], [bias[style] || 0, bias[style] > 0.5 ? 'you often pick it' : bias[style] < -0.5 ? 'you often change it' : null]];
    // variety: an effect never twice running; with "vary styles" other styles rotate too, except the core EQ blends
    // of club music (house, techno, trance, drum & bass DJs blend transition after transition)
    const clubCore = ['house', 'techno', 'trance', 'bass'].includes(famId) && ['blend', 'bassswap', 'stemswap'].includes(style);
    if (opts.prevStyle && opts.prevStyle === style) base.push([EFFECT_STYLES.has(style) ? -5 : opts.vary && !clubCore ? -6.5 : -1.5, 'same as the last transition']);
    if (opts.recent?.includes(style)) base.push([-0.8, null]);
    if (fam?.prior[style]) base.push([fam.prior[style], fam.prior[style] >= 1 ? `${fam.label}: ${style === 'cut' ? 'cut on the 1' : style === 'blend' ? 'long EQ blend' : style}` : null]);
    // effects are seasoning: past the family's budget they are held back (P2.6)
    if (EFFECT_STYLES.has(style) && effectsOverBudget(opts.recent, fam?.fxBudget ?? 0.3)) base.push([-2.5, null]);

    if (blend) {
      const lengths = opts.fixedBars ? [opts.fixedBars] : [...new Set([...LENGTHS, ...(opts.candidateBars || [])])]
        .filter((b) => Number.isInteger(b) && b >= 4 && b <= (MAX_BARS[style] || 16));
      for (const bars of lengths) {
        // key lock artefacts show beyond about 6 %: further than that only a quick 4-bar bass swap beat-matches
        if (d > Math.log(1.06) && !(style === 'bassswap' && bars <= 4)) continue;
        const p = [...base];
        if (fam) {
          // past the family's longest usual blend only over a long outro and a long intro (both at least that long)
          if (bars > fam.maxBars && !(ob != null && ib != null && Math.min(ob, ib) >= bars)) p.push([-(bars - fam.maxBars) * 0.4, `long for ${fam.label}`]);
          // the family's usual overlap (house: 16 bars); stronger for club music, which is blended rather than cut
          else if (fam.bestBars.includes(bars)) p.push([['house', 'techno', 'trance', 'lounge', 'disco'].includes(famId) ? 1.6 : 0.8, null]);
        }
        // rhythm evidence: the weaker of the two beat grids. Under 0.35 only drop styles are offered (automix.js);
        // between that and 0.7 a long beat-matched overlap gets riskier the shakier the grid, so it costs more per bar
        if (rhythm != null && rhythm < RHYTHM_SURE) p.push([-((RHYTHM_SURE - rhythm) / (RHYTHM_SURE - 0.35)) * bars * 0.45, rhythm < 0.55 && bars > 8 ? 'beat grid unsure: shorter overlap' : null]);
        // tempo: the incoming track plays at the outgoing tempo for the whole overlap
        if (d > 0.005) p.push([-d * 100 * (0.5 + bars / 16), d > 0.03 ? `${Math.round((Math.exp(d) - 1) * 100)} % tempo gap` : null]);
        // key
        if (clash) p.push([-(bars / 4) * (style === 'filter' ? 0.6 : 2.5), style === 'filter' ? 'filter hides the key clash' : 'key clash']);
        else if (key.kind !== 'unknown' && bars >= 16) p.push([2 * Math.max(0, key.value), key.value >= 0.8 ? 'keys match' : null]);
        // phrasing
        // compatible club pair (keys and genre agree, tempo close): a DJ lets the incoming intro run under the outgoing
        // track's last main section too (long blend); vocals that would collide are scored below either way
        const club = ['house', 'techno', 'trance', 'lounge', 'disco'].includes(famId);
        const longBlend = club && key.value >= 0.8 && g != null && g >= 0.8 && d < 0.02;
        if (ob != null) p.push(bars > ob ? [-(bars - ob) * (longBlend ? 0.15 : 0.7), longBlend ? null : `longer than the ${ob}-bar outro`] : [1.5, null]);
        // like a club DJ: compatible club records are layered for a while (16 to 32 bars; longer is rare in real mixes)
        if (longBlend && bars >= 16 && bars <= 32 && famId !== 'disco') p.push([1, 'long blend']);
        if (ib != null) {
          if (ib === 0) p.push([-(bars - 4) * 0.6, bars > 4 ? 'incoming track has no intro' : null]);
          else if (Math.abs(bars - ib) <= 1) p.push([3, `lands on the incoming track's main part (${ib}-bar intro)`]);
          // past the incoming intro its main part plays under the outgoing outro: the classic long blend when keys
          // and genre agree, so it costs little then; otherwise the full penalty
          else if (bars > ib) p.push([-(bars - ib) * (longBlend ? 0.1 : 0.35), null]);
        }
        if (ob == null && ib == null) p.push([-Math.abs(bars - 16) * 0.15, null]); // no structure: a middle length
        // energy and genre
        // energy rises: the swap should not drag on; in club music the incoming intro is the quiet part, so the first 16
        // bars of a blend over it are fine (a DJ still layers it), only what is longer than that costs
        if (de >= 2) p.push([style === 'bassswap' ? 3 : club ? -Math.max(0, bars - 16) * 0.25 - (bars >= 16 ? 1 : 0) : -bars * 0.25, style === 'bassswap' ? 'energy rises: quick swap' : null]);
        if (de <= -2) p.push([style === 'filter' ? 3 : 0, style === 'filter' ? 'energy drops: filter sweep' : null]);
        if (g === 0) p.push([style === 'filter' ? 1.5 : -(bars / 4) * 1.2, style === 'filter' ? 'genre change: filter sweep' : 'genre change']);
        else if (g != null && g >= 0.8 && bars >= 16 && (style === 'blend' || style === 'stemswap')) p.push([1.5, 'same genre: long blend']);
        // vocals: incoming window is beat-matched to the outgoing one
        const w = planMixOut(out || {}, { transitionBeats: bars * 4 });
        const len = Math.min(w.len, bars * outBar);
        const vo = vocalsBetween(out, w.start, w.start + len), vi = vocalsBetween(inn, inStart, inStart + len * (inBar / outBar));
        const overlap = Math.min(vo.v, vi.v), conf = vo.known && vi.known ? 1 : vo.known || vi.known ? 0.75 : 0.5;
        let vocals = null, keep = 1;
        if (STEM_STYLES.has(style)) keep = 0.1;
        if (style === 'pingpong') keep = 0; // the records alternate: never both heard
        else if (overlap > 0.2 && style !== 'crossfade') { vocals = 'hold-in'; keep = opts.stemsIn ? 0.3 : 0.6; }
        const vPen = overlap * bars * 1.6 * conf * keep;
        if (vPen > 0.2) p.push([-vPen, keep < 1 || overlap < 0.3 ? null : `vocals would overlap${vo.known && vi.known ? '' : ' (estimated)'}`]);
        if (vocals) p.push([0, `incoming vocals held back until the swap${opts.stemsIn ? ' (AI stems)' : ''}`]);
        if (style === 'stemswap') p.push([overlap > 0.2 ? 2.5 : 1, 'stem swap: drums, then bass, vocals last']);
        // drum bridge: only drums overlap, so keys and genres never clash (and a tempo gap is hidden)
        if (style === 'drumbridge') p.push([(clash ? 4 : 0) + (g === 0 ? 2 : 0) + (d > 0.03 ? 1.5 : 0), clash || g === 0 ? 'drum bridge: only the drums overlap' : null]);
        // acapella carry: the outgoing vocal rides over the incoming instrumental (keys must match)
        if (style === 'vocalcarry') p.push(key.value >= 0.8 && vo.v > 0.4 && vi.v < 0.3 ? [3, 'acapella carry: the outgoing vocal over the new beat'] : [-6, null]);
        // acapella in: the incoming vocal comes in over the outgoing instrumental before its drop
        if (style === 'acapellain') p.push(key.value >= 0.8 && vi.v > 0.4 && vo.v < 0.3 ? [3, 'acapella in: the new vocal over the outgoing beat'] : [-6, null]);
        if (style === 'pingpong') p.push(bars === 8 ? [clash ? 3 : 1, 'ping-pong: the two records trade bars'] : [-4, null]);
        add(style, bars, p, { vocals });
      }
    } else {
      // drop styles: the outgoing track's effect, then the incoming track drops in on a bar line (no overlap)
      const p = [...base];
      if (bigJump) p.push([8, `${Math.round(ba)} → ${Math.round(bb)} BPM is too far to blend`]);
      if (!grid) p.push([style === 'echo' ? 6 : 3, 'no beat grid: no beat-matched overlap']);
      if (clash) p.push([2, 'no overlap: the key clash is never heard']);
      if (g === 0) p.push([style === 'echo' || style === 'reverb' ? 2 : 0.5, 'genre change']);
      if (de >= 2) p.push([style === 'cut' || style === 'backspin' ? 3 : 0, style === 'cut' || style === 'backspin' ? 'energy rises: straight in' : null]);
      if (de <= -2) p.push([style === 'reverb' || style === 'echo' ? 3 : -1, style === 'reverb' || style === 'echo' ? 'energy drops: let it ring out' : null]);
      // cutting a voice off mid-word is worse than echoing it out
      const w = planMixOut(out || {}, { transitionBeats: 16 });
      const drop = w.start + w.len;
      const vo = vocalsBetween(out, drop - 4, drop);
      const hard = style === 'cut' || style === 'loop' || style === 'backspin' || style === 'brake';
      if (vo.v > 0.15) p.push([-vo.v * (hard ? 6 : 1.5), hard ? 'would cut a vocal off' : null]);
      if (!bigJump && grid) p.push([-2.5, null]); // a beat-matched blend is usually smoother when one is possible
      const bars = opts.fixedBars || autoTransitionLength(out || {}, inn || {}, style).bars;
      add(style, bars, p);
    }
  }
  if (!cands.length) return { style: 'echo', bars: opts.fixedBars || 8, beats: (opts.fixedBars || 8) * 4, vocals: null, score: 0, why: 'echo out', lengthWhy: '', options: [] };
  cands.sort((a, b) => b.score - a.score);
  const best = cands[0];
  const reasons = best.parts.filter(([, r]) => r).sort((a, b) => Math.abs(b[0]) - Math.abs(a[0])).map(([, r]) => r);
  const seen = new Set(), options = [];
  for (const c of cands) { if (seen.has(c.style)) continue; seen.add(c.style); options.push({ style: c.style, bars: c.bars, score: Math.round(c.score * 10) / 10 }); if (options.length >= 4) break; }
  return {
    style: best.style, bars: best.bars, beats: best.bars * 4, vocals: best.vocals || null, score: Math.round(best.score * 10) / 10,
    why: `planned: ${[...new Set(reasons)].slice(0, 3).join(', ') || 'best fit for these two tracks'}`, family: famId || null,
    lengthWhy: `${best.bars} bars (planned${BLEND_STYLES.has(best.style) ? REAL_BLENDS : ''})`, options,
  };
}

/**
 * Stem levels during a stem swap at progress k (0..1): [vocals, drums, bass, other] for each deck plus faders.
 * The incoming drums come in first under the outgoing track, then its music, the bass swaps at the middle, the
 * outgoing vocals leave, and the incoming vocals enter only after them.
 */
export function stemLevels(style, k) {
  k = clamp01(k);
  const e = (a, b) => { const x = clamp01((k - a) / (b - a)); return x * x * (3 - 2 * x); };
  if (style === 'drumbridge') {
    // outgoing strips to its drums, the incoming drums join, then the outgoing drums leave; a few bars of drums only
    // (the bridge), then the incoming bass, music and vocals: [vocals, drums, bass, other]
    return { inn: [e(0.86, 0.98), e(0.4, 0.55), e(0.74, 0.78), e(0.78, 0.92)], out: [1 - e(0, 0.2), 1 - e(0.6, 0.74), 1 - e(0.3, 0.36), 1 - e(0.05, 0.3)], inVol: 0.8, outVol: 0.8 * (1 - e(0.9, 1)) };
  }
  if (style === 'vocalcarry') {
    // the incoming instrumental takes over under the outgoing vocal (bass swap at the middle); the incoming vocal only
    // after the outgoing one has finished
    const swap = e(0.48, 0.52);
    return { inn: [e(0.88, 0.98), e(0, 0.25), swap, e(0.3, 0.55)], out: [1 - e(0.8, 0.88), 1 - e(0.4, 0.55), 1 - swap, 1 - e(0.3, 0.5)], inVol: 0.8, outVol: 0.8 * (1 - e(0.9, 1)) };
  }
  if (style === 'acapellain') {
    // the outgoing vocal leaves first; the incoming vocal alone over the outgoing beat; at 3/4 the incoming band drops in
    const swap = e(0.74, 0.77);
    return { inn: [e(0.25, 0.4), e(0.72, 0.76), swap, e(0.72, 0.78)], out: [1 - e(0, 0.22), 1 - e(0.74, 0.8), 1 - swap, 1 - e(0.74, 0.85)], inVol: 0.8, outVol: 0.8 * (1 - e(0.85, 1)) };
  }
  return stemSwapLevels(k);
}
export function stemSwapLevels(k) {
  k = clamp01(k);
  const e = (a, b) => { const x = clamp01((k - a) / (b - a)); return x * x * (3 - 2 * x); };
  const swap = e(0.48, 0.52);
  return {
    inn: [e(0.75, 0.9), e(0, 0.2), swap, e(0.25, 0.5)],
    out: [1 - e(0.45, 0.72), 1 - e(0.3, 0.55), 1 - swap, 1 - e(0.5, 0.88)],
    inVol: 0.8, outVol: 0.8 * (1 - e(0.88, 1)),
  };
}
