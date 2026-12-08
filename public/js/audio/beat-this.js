/**
 * Beat This! (optional AI beat and downbeat tracker): the model's input features, its windowing, the peak picking of
 * its output, and how its beats refine the DSP beat grid of a track's analysis. Everything here is pure (no DOM, no
 * Node APIs): the model runs on the server in a child process (server/beat-model-child.js) and is downloaded on
 * request (server/beat-model.js); the browser analysis (analysis-core.js) applies gridFromBeats.
 *
 * Beat This! by Francesco Foscarin, Jan Schlüter and Gerhard Widmer (CPJKU, JKU Linz), MIT licence:
 * github.com/CPJKU/beat_this — "Beat this! Accurate beat tracking without DBN postprocessing", ISMIR 2024. The
 * preprocessing, chunking and "minimal" postprocessing follow the upstream package 1.1.0 and its MIT TypeScript port
 * @jgorset/beat-this (github.com/jgorset/beat-this), whose ONNX export of the `final0` checkpoint is the model used.
 *
 * Input: mono PCM at 22050 Hz. Features: 50 frames per second (hop 441), STFT of 1024 with a periodic Hann window,
 * centred with reflect padding, magnitude / sqrt(1024), 128 Slaney mel bands from 30 Hz to 11 kHz (no band
 * normalisation), log1p(1000 · x). The network takes [1, frames, 128] and returns beat and downbeat logits per frame.
 */

export const BT_RATE = 22050;
export const BT_HOP = 441;
export const BT_FPS = BT_RATE / BT_HOP; // 50
export const BT_BANDS = 128;
const N_FFT = 1024;
const BINS = N_FFT / 2 + 1;
/** Frames per model run and the frames at each edge whose predictions are discarded (upstream: 1500 and 6). */
export const BT_CHUNK = 1500;
export const BT_BORDER = 6;

// ---------------------------------------------------------------- mel filterbank (torchaudio melscale_fbanks, slaney)
const hzToMel = (f) => (f < 1000 ? (3 * f) / 200 : 15 + Math.log(f / 1000) / (Math.log(6.4) / 27));
const melToHz = (m) => (m < 15 ? (200 * m) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (m - 15)));

/** Sparse triangular filters: for each band, its [bin, weight] pairs. */
export function melFilters(sr = BT_RATE, nFft = N_FFT, bands = BT_BANDS, fMin = 30, fMax = 11000) {
  const nBins = nFft / 2 + 1;
  const mMin = hzToMel(fMin), mMax = hzToMel(fMax);
  const fPts = Array.from({ length: bands + 2 }, (_, i) => melToHz(mMin + ((mMax - mMin) * i) / (bands + 1)));
  const out = [];
  for (let b = 0; b < bands; b++) {
    const lo = fPts[b], c = fPts[b + 1], hi = fPts[b + 2];
    const f = [];
    for (let k = 0; k < nBins; k++) {
      const hz = (k * sr) / 2 / (nBins - 1);
      const w = Math.max(0, Math.min((hz - lo) / (c - lo), (hi - hz) / (hi - c)));
      if (w > 0) f.push([k, w]);
    }
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------- FFT (radix-2, in place, size 1024)
const LOG2 = 10;
const rev = new Uint16Array(N_FFT);
for (let i = 0; i < N_FFT; i++) {
  let r = 0;
  for (let b = 0; b < LOG2; b++) r |= ((i >> b) & 1) << (LOG2 - 1 - b);
  rev[i] = r;
}
const cosT = new Float64Array(N_FFT / 2), sinT = new Float64Array(N_FFT / 2);
for (let i = 0; i < N_FFT / 2; i++) {
  cosT[i] = Math.cos((2 * Math.PI * i) / N_FFT);
  sinT[i] = -Math.sin((2 * Math.PI * i) / N_FFT);
}
function fft(re, im) {
  for (let i = 0; i < N_FFT; i++) {
    const j = rev[i];
    if (j > i) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let size = 2; size <= N_FFT; size <<= 1) {
    const half = size >> 1, step = N_FFT / size;
    for (let s = 0; s < N_FFT; s += size) {
      for (let k = 0; k < half; k++) {
        const wr = cosT[k * step], wi = sinT[k * step];
        const a = s + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

let filterCache = null;
function tables() {
  if (filterCache) return filterCache;
  const f = melFilters();
  const offsets = new Int32Array(BT_BANDS + 1);
  let n = 0;
  for (let b = 0; b < BT_BANDS; b++) { offsets[b] = n; n += f[b].length; }
  offsets[BT_BANDS] = n;
  const bins = new Uint16Array(n), weights = new Float64Array(n);
  for (let b = 0, p = 0; b < BT_BANDS; b++) for (const [k, w] of f[b]) { bins[p] = k; weights[p++] = w; }
  const window = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT); // periodic Hann
  return (filterCache = { offsets, bins, weights, window });
}

/** Number of feature frames for a recording of `samples` samples (centred frames: one per hop, plus the last). */
export const btFrames = (samples) => Math.floor(samples / BT_HOP) + 1;

/** Log-mel features of mono 22050 Hz PCM: Float32Array of frames × 128, frame-major. */
export function logMel(pcm) {
  const { offsets, bins, weights, window } = tables();
  const n = pcm.length, frames = btFrames(n), out = new Float32Array(frames * BT_BANDS);
  const re = new Float64Array(N_FFT), im = new Float64Array(N_FFT), mag = new Float64Array(BINS);
  const scale = 1000 / Math.sqrt(N_FFT);
  for (let f = 0; f < frames; f++) {
    const start = f * BT_HOP - N_FFT / 2;
    for (let i = 0; i < N_FFT; i++) {
      let j = start + i;
      if (j < 0) j = -j; // reflect padding
      if (j >= n) j = 2 * n - 2 - j;
      re[i] = j >= 0 && j < n ? (pcm[j] || 0) * window[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < BINS; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    const o = f * BT_BANDS;
    for (let b = 0; b < BT_BANDS; b++) {
      let v = 0;
      for (let p = offsets[b]; p < offsets[b + 1]; p++) v += mag[bins[p]] * weights[p];
      out[o + b] = Math.log1p(v * scale);
    }
  }
  return out;
}

/**
 * The model runs: windows of up to BT_CHUNK frames overlapping by 2 · BT_BORDER, the first starting BT_BORDER frames
 * before the track (zero padded) and the last moved back to end at the track's end. Each window keeps its frames from
 * `keepFrom` (track frame) up to its end minus the border, so every frame is predicted once (upstream "keep_first").
 */
export function chunkPlan(frames) {
  const starts = [];
  for (let s = -BT_BORDER; s < frames - BT_BORDER; s += BT_CHUNK - 2 * BT_BORDER) starts.push(s);
  if (frames > BT_CHUNK - 2 * BT_BORDER) starts[starts.length - 1] = frames - (BT_CHUNK - BT_BORDER);
  return starts.map((start) => {
    const first = Math.max(0, start), stop = Math.min(start + BT_CHUNK, frames);
    const padLeft = Math.max(0, -start), padRight = Math.max(0, Math.min(BT_BORDER, start + BT_CHUNK - frames));
    return { start, count: stop - first + padLeft + padRight, padLeft, padRight };
  });
}

/**
 * Run the model over a whole track's features. `run(window, frames)` runs the network on [1, frames, 128] and returns
 * its beat and downbeat logits. Frames the model never saw stay at -1000.
 */
export async function inferLogits(mel, run) {
  const frames = mel.length / BT_BANDS;
  const beat = new Float32Array(frames).fill(-1000), downbeat = new Float32Array(frames).fill(-1000);
  let written = 0;
  for (const c of chunkPlan(frames)) {
    const first = Math.max(0, c.start), stop = Math.min(c.start + BT_CHUNK, frames);
    const win = new Float32Array(c.count * BT_BANDS);
    win.set(mel.subarray(first * BT_BANDS, stop * BT_BANDS), c.padLeft * BT_BANDS);
    const r = await run(win, c.count);
    if (r.beat.length !== c.count || r.downbeat.length !== c.count) throw new Error('Beat This! returned the wrong number of frames');
    for (let i = Math.max(BT_BORDER, written - c.start); i < c.count - BT_BORDER; i++) {
      beat[c.start + i] = r.beat[i];
      downbeat[c.start + i] = r.downbeat[i];
    }
    written = Math.max(written, c.start + c.count - BT_BORDER);
  }
  return { beat, downbeat };
}

/** Times (s) of positive logit peaks: 7-frame local maxima, neighbouring peak frames merged (upstream minimal). */
export function peakTimes(logits) {
  const n = logits.length, peaks = [];
  for (let i = 0; i < n; i++) {
    const v = logits[i];
    if (!(v > 0)) continue;
    let max = true;
    for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 3); j++) if (logits[j] > v) { max = false; break; }
    if (max) peaks.push(i);
  }
  const out = [];
  for (let i = 0; i < peaks.length;) {
    let j = i + 1, sum = peaks[i], mean = peaks[i];
    while (j < peaks.length && peaks[j] - mean <= 1) {
      sum += peaks[j];
      mean += (peaks[j] - mean) / (j - i + 1);
      j++;
    }
    out.push(sum / (j - i) / BT_FPS);
    i = j;
  }
  return out;
}

/** Beats and downbeats (s); each downbeat moves to its nearest beat. */
export function beatsFromLogits(beat, downbeat) {
  const beats = peakTimes(beat), raw = peakTimes(downbeat);
  if (!beats.length || !raw.length) return { beats, downbeats: raw };
  const downbeats = [];
  let c = 0;
  for (const t of raw) {
    while (c + 1 < beats.length && Math.abs(beats[c + 1] - t) < Math.abs(beats[c] - t)) c++;
    if (downbeats[downbeats.length - 1] !== beats[c]) downbeats.push(beats[c]);
  }
  return { beats, downbeats };
}

// ---------------------------------------------------------------- refining the DSP grid
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : NaN;
};

/**
 * The beat grid the model's beats and downbeats support, starting from the DSP grid (constant tempo, as the DSP
 * analysis assumes). Null when the model found too few beats, or they don't follow a steady tempo (rubato, tempo
 * changes, no beat): the DSP analysis is kept as it is then.
 *
 * - Tempo: the median beat interval. When it is the DSP tempo × 2, ½, 1.5 or ⅔ (within 4 %), the DSP picked the wrong
 *   metrical level and the model's tempo is used; otherwise the DSP tempo is kept (it is measured over the whole track
 *   with sub-frame precision).
 * - Beat phase: the circular mean of the model's beats against that tempo.
 * - Bar phase: the beat of the bar (0..3) most of the model's downbeats land on, when at least 8 do and ≥ 55 % agree.
 *
 * `dsp` = { bpm, beatOffsetMs } of the DSP analysis. Returns { bpm, beatOffsetMs, downbeatMs (null: no clear bar
 * phase), fit (share of beats within 70 ms of the grid), barVote (share of on-grid downbeats on the chosen phase),
 * changed: subset of ['tempo', 'phase', 'downbeat'] } or null.
 */
export function gridFromBeats(beats, downbeats, dsp) {
  if (beats.length < 16) return null;
  const ibi = [];
  for (let i = 1; i < beats.length; i++) ibi.push(beats[i] - beats[i - 1]);
  const med = median(ibi);
  if (!(med > 0.2 && med < 2)) return null;
  const steady = ibi.filter((d) => Math.abs(d / med - 1) < 0.08).length / ibi.length;
  if (steady < 0.6) return null;
  const btBpm = 60 / med;
  const changed = [];
  let bpm = dsp.bpm && dsp.bpm > 0 ? dsp.bpm : btBpm;
  if (!dsp.bpm || dsp.bpm <= 0) changed.push('tempo');
  else {
    const r = btBpm / dsp.bpm;
    const level = [2, 0.5, 1.5, 2 / 3].find((m) => Math.abs(r / m - 1) < 0.04);
    if (level) {
      bpm = Math.round(dsp.bpm * level * 100) / 100;
      changed.push('tempo');
    } else if (Math.abs(r - 1) > 0.04) return null; // the two disagree in another way: leave the DSP grid alone
  }
  const period = 60 / bpm;
  // beat phase: circular mean of beat times modulo the period
  let sx = 0, sy = 0;
  for (const t of beats) {
    const a = (2 * Math.PI * t) / period;
    sx += Math.cos(a); sy += Math.sin(a);
  }
  let phase = ((Math.atan2(sy, sx) / (2 * Math.PI)) * period + period) % period;
  const dist = (t) => {
    const x = (((t - phase) % period) + period) % period;
    return Math.min(x, period - x);
  };
  const fit = beats.filter((t) => dist(t) < 0.07).length / beats.length;
  if (fit < 0.5) return null;
  if (dsp.beatOffsetMs != null && !changed.includes('tempo')) {
    const d = (((dsp.beatOffsetMs / 1000 - phase) % period) + period) % period;
    if (Math.min(d, period - d) > 0.03) changed.push('phase');
  } else if (dsp.beatOffsetMs != null) changed.push('phase');
  // bar phase: which beat (counted from `phase`) the downbeats fall on, among those on the grid
  const votes = [0, 0, 0, 0];
  let on = 0;
  for (const t of downbeats) {
    if (dist(t) >= 0.07) continue;
    const k = Math.round((t - phase) / period);
    votes[((k % 4) + 4) % 4]++;
    on++;
  }
  let best = 0;
  for (let p = 1; p < 4; p++) if (votes[p] > votes[best]) best = p;
  const barVote = on ? votes[best] / on : 0;
  const downbeatMs = on >= 8 && barVote >= 0.55 ? Math.round((phase + best * period) * 1000) : null;
  if (downbeatMs != null) changed.push('downbeat');
  return { bpm, beatOffsetMs: Math.round(phase * 1000), downbeatMs, fit: Math.round(fit * 1000) / 1000, barVote: Math.round(barVote * 1000) / 1000, changed };
}
