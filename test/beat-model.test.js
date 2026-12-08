// The optional Beat This! AI beat model: its feature front end and postprocessing (against the reference
// implementation's numbers), how its beats refine the DSP grid in the analysis, the background check's queue rule,
// and the server's pinned download and routes (the model itself is replaced by a stub here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { BT_BANDS, BT_BORDER, BT_CHUNK, beatsFromLogits, btFrames, chunkPlan, gridFromBeats, inferLogits, logMel, melFilters, peakTimes } from '../public/js/audio/beat-this.js';
import { analyzeTrack, analyzeStructure, analysisPatch, computeWaveform, modelGrid, knownDownbeat } from '../public/js/audio/analysis-core.js';
import { needsBeatModel } from '../public/js/audio/analysis-queue.js';
import { sanitizeField, EDITABLE_TRACK_FIELDS } from '../public/js/shared/library-core.js';
import { sanitizeSetting } from '../public/js/shared/settings-schema.js';
import { Library } from '../server/library.js';
import { registerBeatModelRoutes, BEAT_MODEL } from '../server/beat-model.js';
import { synthTrack } from './synth-track.js';

const SR = 22050;

test('mel filterbank matches the reference (torchaudio slaney, 30 Hz–11 kHz, 128 bands)', () => {
  const f = melFilters();
  assert.equal(f.length, 128);
  // reference values from @jgorset/beat-this preprocessing.json (exported from torchaudio)
  const near = (a, b) => a[0] === b[0] && Math.abs(a[1] - b[1]) < 1e-4;
  assert.ok(near(f[0][0], [2, 0.5115262866]) && near(f[0][1], [3, 0.6454877853]) && f[0].length === 2, JSON.stringify(f[0]));
  assert.ok(near(f[1][0], [3, 0.3545122147]) && near(f[1][1], [4, 0.8025019765]), JSON.stringify(f[1]));
  assert.equal(f[64].length, 5);
  assert.ok(near(f[64][0], [93, 0.3323864341]) && near(f[64][4], [97, 0.0669106618]));
  assert.equal(f[127].length, 26);
  assert.ok(near(f[127][0], [485, 0.0292457528]) && near(f[127][25], [510, 0.0631650090]));
});

test('log-mel features: 50 frames a second, centred frames, the tone lands in its band', () => {
  const pcm = new Float32Array(SR * 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = 0.5 * Math.sin((2 * Math.PI * 1000 * i) / SR);
  const mel = logMel(pcm);
  const frames = btFrames(pcm.length);
  assert.equal(frames, 101);
  assert.equal(mel.length, frames * BT_BANDS);
  const mid = mel.subarray(50 * BT_BANDS, 51 * BT_BANDS);
  let best = 0;
  for (let b = 1; b < BT_BANDS; b++) if (mid[b] > mid[best]) best = b;
  assert.ok(best >= 36 && best <= 38, `1 kHz peaks in band ${best}`); // slaney mel 15 ≈ band 37
  assert.ok(mel.every((v) => Number.isFinite(v) && v >= 0));
  assert.equal(logMel(new Float32Array(1000)).length, btFrames(1000) * BT_BANDS);
});

test('model windows cover every frame exactly once, with borders dropped', async () => {
  for (const frames of [10, 1487, 1488, 1489, 1500, 3000, 7777]) {
    assert.ok(chunkPlan(frames).every((c) => c.count <= BT_CHUNK));
    const mel = new Float32Array(frames * BT_BANDS);
    for (let f = 0; f < frames; f++) mel[f * BT_BANDS] = f; // band 0 carries the frame number
    const { beat } = await inferLogits(mel, async (win, n) => {
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = win[i * BT_BANDS];
      return { beat: out, downbeat: out };
    });
    let seen = 0;
    for (let f = 0; f < frames; f++) if (beat[f] === f) seen++;
    assert.equal(seen, frames, `${frames} frames`);
  }
  assert.equal(BT_BORDER, 6);
});

test('peak picking: positive 7-frame maxima, plateaus merged, downbeats snapped to beats', () => {
  const beat = new Float32Array(300).fill(-5), down = new Float32Array(300).fill(-5);
  for (let f = 10; f < 300; f += 25) beat[f] = 3;
  beat[110] = -1; // a negative peak never counts
  beat[160] = 3; beat[161] = 3; // a plateau: one beat between the two frames
  for (let f = 11; f < 300; f += 100) down[f] = 2; // one frame off the beat
  const { beats, downbeats } = beatsFromLogits(beat, down);
  assert.deepEqual(beats.slice(0, 4), [0.2, 0.7, 1.2, 1.7]);
  assert.ok(!beats.includes(2.2), 'negative logit');
  assert.ok(beats.includes(3.21), JSON.stringify(beats));
  assert.deepEqual(downbeats, [0.2, 2.7, 4.2]);
  assert.deepEqual(peakTimes(new Float32Array([0, 1, 0])), [0.02]);
});

const grid = (bpm, first, n, jitter = 0) => {
  let s = 7;
  const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1;
  return Array.from({ length: n }, (_, i) => first + (i * 60) / bpm + jitter * rnd());
};
const circ = (x, p) => { const m = ((x % p) + p) % p; return Math.min(m, p - m); };

test('gridFromBeats fixes the DSP tempo level, beat phase and bar phase', () => {
  // drum and bass read at half time by the DSP: the model's 172 BPM beats win
  const b = grid(172, 0.31, 400, 0.008);
  const g = gridFromBeats(b, b.filter((_, i) => i % 4 === 2), { bpm: 86, beatOffsetMs: 310 });
  assert.equal(g.bpm, 172);
  assert.ok(g.changed.includes('tempo'));
  const period = 60000 / 172;
  assert.ok(circ(g.downbeatMs - (310 + 2 * period), 4 * period) < 20, `downbeat ${g.downbeatMs}`);
  // the DSP grid on the off-beat: the beats move it back, tempo kept
  const h = grid(124, 0.5, 300, 0.005);
  const g2 = gridFromBeats(h, h.filter((_, i) => i % 4 === 0), { bpm: 124, beatOffsetMs: 500 + 242 });
  assert.equal(g2.bpm, 124);
  assert.ok(g2.changed.includes('phase'));
  assert.ok(circ(g2.beatOffsetMs - 500, 60000 / 124) < 15, `beat phase ${g2.beatOffsetMs}`);
  assert.ok(g2.fit > 0.95);
  assert.deepEqual(gridFromBeats(h, h.filter((_, i) => i % 4 === 0), { bpm: 124, beatOffsetMs: 500 }).changed, ['downbeat']);
  // too few downbeats or no agreement on the bar: no downbeat
  assert.equal(gridFromBeats(h, h.slice(0, 5).filter((_, i) => i % 4 === 0), { bpm: 124, beatOffsetMs: 500 }).downbeatMs, null);
  assert.equal(gridFromBeats(h, h.filter((_, i) => i % 2 === 0), { bpm: 124, beatOffsetMs: 500 }).downbeatMs, null);
});

test('gridFromBeats ignores the model where it disagrees in other ways or has no steady beat', () => {
  const h = grid(124, 0.5, 300);
  assert.equal(gridFromBeats(h.slice(0, 10), [], { bpm: 124, beatOffsetMs: 500 }), null, 'too few beats');
  assert.equal(gridFromBeats(h, [], { bpm: 100, beatOffsetMs: 0 }), null, '124 against 100: not a metrical level');
  let t = 0;
  const rubato = Array.from({ length: 200 }, (_, i) => (t += 0.3 + 0.3 * Math.abs(Math.sin(i * 1.7))));
  assert.equal(gridFromBeats(rubato, [], { bpm: 120, beatOffsetMs: 0 }), null, 'no steady tempo');
  assert.ok(Math.abs(gridFromBeats(h, [], { bpm: null, beatOffsetMs: null }).bpm - 124) < 0.5, 'no DSP tempo: the model\'s');
});

test('modelGrid: the offset is the model\'s downbeat in the first bar; out-of-range tempos are refused', () => {
  const b = grid(172, 0.31, 400);
  const g = modelGrid({ bpm: 86, offset: 0.31 }, { beats: b, downbeats: b.filter((_, i) => i % 4 === 2) });
  const beat = 60 / 172;
  assert.equal(g.bpm, 172);
  assert.ok(g.offset >= 0 && g.offset < 4 * beat);
  assert.equal(g.downbeatAt, g.offset);
  assert.ok(circ(g.offset - (0.31 + 2 * beat), 4 * beat) < 0.02, `offset ${g.offset}`);
  assert.deepEqual(g.changed, ['tempo', 'phase']);
  // no clear bar phase: the offset is a beat (first beat period), no downbeat
  const n = modelGrid({ bpm: 172, offset: 0.31 }, { beats: b, downbeats: [] });
  assert.equal(n.downbeatAt, undefined);
  assert.ok(n.offset < beat && n.changed.length === 0);
  // a 2x level that would leave the usable range: the DSP grid stays
  const slow = grid(65, 0.2, 200);
  assert.equal(modelGrid({ bpm: 130, offset: 0.2 }, { beats: grid(260, 0.2, 400), downbeats: [] }), null);
  assert.equal(modelGrid({ bpm: 65, offset: 0.2 }, { beats: slow, downbeats: [] }).bpm, 65);
  assert.equal(modelGrid({ bpm: 120, offset: 0 }, null), null);
  assert.equal(knownDownbeat({ gridDownbeat: true, gridOffset: 1.25 }), 1.25);
  assert.equal(knownDownbeat({ gridDownbeat: false, gridOffset: 1.25 }), undefined);
});

// One synthetic house track analysed with and without the model's beats.
const SECTIONS = [
  { bars: 8, hats: true, pad: 0.05 },
  { bars: 16, kick: true, bass: true, hats: true, pad: 0.05 },
  { bars: 8, hats: true, pad: 0.12 },
  { bars: 16, kick: true, bass: true, hats: true, pad: 0.05 },
];
let synth;
const track = () => (synth ||= synthTrack(SECTIONS));

test('analysis: the model\'s bar phase decides where "1" is; agreeing beats only confirm the grid', () => {
  const tr = track();
  const bpm = 124, beat = 60 / bpm;
  const beats = grid(bpm, tr.downbeat, Math.floor((tr.mono.length / SR - tr.downbeat) / beat));
  const plain = analyzeTrack(tr.mono.slice(), SR);
  assert.equal(plain.beatModel, null);
  assert.equal(plain.gridDownbeat, false);
  // the model agrees with the DSP: the same downbeat, a known one
  const same = analyzeTrack(tr.mono.slice(), SR, { beats: { beats, downbeats: beats.filter((_, i) => i % 4 === 0) } });
  assert.equal(same.beatModel, 'kept');
  assert.equal(same.gridDownbeat, true);
  assert.ok(circ(same.downbeat - tr.downbeat, 4 * beat) < 0.03, `downbeat ${same.downbeat} vs ${tr.downbeat}`);
  assert.ok(circ(same.gridOffset - tr.downbeat, 4 * beat) < 0.03, 'the grid offset is the downbeat');
  // the model hears "1" one beat later: its bar phase wins over the energy vote
  const moved = analyzeTrack(tr.mono.slice(), SR, { beats: { beats, downbeats: beats.filter((_, i) => i % 4 === 1) } });
  assert.equal(moved.beatModel, 'applied');
  assert.ok(circ(moved.downbeat - (tr.downbeat + beat), 4 * beat) < 0.03, `downbeat ${moved.downbeat}`);
  // the structure can be recomputed later from the waveform with the known downbeat (deck.refreshStructure)
  const w = computeWaveform(tr.mono, SR);
  const again = analyzeStructure(w, moved.bpm, moved.gridOffset, { duration: moved.duration, downbeatAt: knownDownbeat(moved) });
  assert.ok(Math.abs(again.downbeat - moved.downbeat) < 1e-6 || circ(again.downbeat - moved.downbeat, 4 * beat) < 0.01);
  // beats that support no grid: the DSP's stays, marked as checked
  const none = analyzeTrack(tr.mono.slice(), SR, { beats: { beats: beats.slice(0, 5), downbeats: [] } });
  assert.equal(none.beatModel, 'kept');
  assert.equal(none.gridDownbeat, false);
  assert.equal(none.bpm, plain.bpm);
});

test('analysisPatch: the model fields are saved; a locked grid keeps its own', () => {
  const r = { bpm: 172, gridOffset: 0.5, beatModel: 'applied', gridDownbeat: true, key: 'Am' };
  const p = analysisPatch({ id: 'a' }, r, { duration: 100 });
  assert.equal(p.beatModel, 'applied');
  assert.equal(p.gridDownbeat, true);
  const locked = analysisPatch({ id: 'b', bpm: 86, gridOffset: 0.2, bpmLocked: true }, r, { duration: 100 });
  assert.equal(locked.bpm, 86);
  assert.equal(locked.gridDownbeat, false);
  assert.ok(EDITABLE_TRACK_FIELDS.includes('beatModel') && EDITABLE_TRACK_FIELDS.includes('gridDownbeat'));
  assert.equal(sanitizeField('beatModel', 'kept'), 'kept');
  assert.equal(sanitizeField('beatModel', '<b>'), null);
  assert.equal(sanitizeField('gridDownbeat', 1), true);
  assert.deepEqual(sanitizeSetting('beatModel', true), { ok: true, value: true });
  assert.deepEqual(sanitizeSetting('beatModelThreads', 500), { ok: false });
});

test('needsBeatModel: analysed, unlocked, readable tracks the model has not handled', () => {
  const t = { id: 'x', analyzed: true, sourceType: 'local' };
  assert.equal(needsBeatModel(t), true);
  assert.equal(needsBeatModel({ ...t, analyzed: false }), false, 'full analysis first');
  for (const v of ['applied', 'kept', 'failed']) assert.equal(needsBeatModel({ ...t, beatModel: v }), false, v);
  assert.equal(needsBeatModel({ ...t, bpmLocked: true }), false);
  assert.equal(needsBeatModel({ ...t, gridLocked: true }), false);
  assert.equal(needsBeatModel({ ...t, missing: true }), false);
  assert.equal(needsBeatModel({ ...t, unreadable: true }), false);
  assert.equal(needsBeatModel({ ...t, sourceType: 'remote' }), false, 'streaming only');
  assert.equal(needsBeatModel({ ...t, sourceType: 'remote', localPath: '/x.mp3' }), true);
  assert.equal(needsBeatModel({ ...t, duration: 90 * 60 }), false, 'a DJ mix');
});

// ---------------- server: pinned download and routes ----------------
function harness({ body = crypto.randomBytes(4096), sha256, settings = {}, detect, runtime = { version: '1.31.1' }, ffmpeg = true, input } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opendj-beatmodel-'));
  const library = new Library(dir);
  library.upsertTrack({ id: 'trk1', title: 'Song', sourceType: 'local', path: path.join(dir, 'song.wav') });
  if (ffmpeg) library.media = { ffmpeg: () => ({ path: 'ffmpeg' }) };
  Object.assign(library.settings, settings);
  const pin = { url: 'https://models.example/beat-this.onnx', sha256: sha256 ?? crypto.createHash('sha256').update(body).digest('hex'), bytes: body.length };
  const routes = new Map(), events = [];
  const route = (method, pattern, handler) => routes.set(`${method} ${pattern}`, handler);
  let fetched = 0;
  const fetch = async (url) => { fetched++; assert.equal(String(url), pin.url); return new Response(body, { status: 200, headers: { 'content-length': String(body.length) } }); };
  const bm = registerBeatModelRoutes({ route, library, emit: (t, p) => events.push([t, p]), dataDir: dir, fetch, pin, detect, runtime, input: input ?? (async () => ({ file: path.join(dir, 'song.wav') })) });
  const call = async (method, pattern, params = {}) => {
    try { return { ok: true, body: await routes.get(`${method} ${pattern}`)({ params }) }; } catch (e) { return { ok: false, status: e.status, error: e.message }; }
  };
  return { dir, library, bm, call, events, get fetched() { return fetched; } };
}

test('server: the download is pinned by SHA-256; a mismatch installs nothing; remove deletes it', async () => {
  const bad = harness({ sha256: 'f'.repeat(64) });
  await bad.call('POST', '/api/beat-model/download');
  await bad.bm.downloadDone();
  const st = (await bad.call('GET', '/api/beat-model')).body;
  assert.equal(st.model.ready, false);
  assert.match(st.model.error, /SHA-256 mismatch/);
  assert.deepEqual(fs.readdirSync(path.join(bad.dir, 'beat-model')), [], 'no partial file left');

  const h = harness({ settings: { beatModel: true } });
  const first = (await h.call('POST', '/api/beat-model/download')).body;
  assert.ok(first.model.downloading, 'reports the download');
  await h.bm.downloadDone();
  const ready = (await h.call('GET', '/api/beat-model')).body;
  assert.equal(ready.model.ready, true);
  assert.equal(ready.usable, true, 'on, downloaded, runtime and FFmpeg there');
  assert.ok(h.events.some(([t, p]) => t === 'beat-model' && p.ready));
  await h.call('POST', '/api/beat-model/download');
  assert.equal(h.fetched, 1, 'downloaded once');
  const gone = (await h.call('DELETE', '/api/beat-model')).body;
  assert.equal(gone.model.ready, false);
  assert.equal(fs.readdirSync(path.join(h.dir, 'beat-model')).length, 0);
});

test('server: without onnxruntime-node or FFmpeg the model is unavailable and nothing downloads', async () => {
  const noRt = harness({ runtime: { reason: 'onnxruntime-node is not installed on the server' }, settings: { beatModel: true } });
  const st = (await noRt.call('GET', '/api/beat-model')).body;
  assert.match(st.unavailable, /onnxruntime-node/);
  const r = await noRt.call('POST', '/api/beat-model/download');
  assert.equal(r.status, 409);
  assert.equal(noRt.fetched, 0);
  const noFf = harness({ ffmpeg: false });
  assert.match((await noFf.call('GET', '/api/beat-model')).body.unavailable, /FFmpeg/);
});

test('server: detect runs only when on and downloaded, one track at a time; failures are reported per track', async () => {
  let running = 0, maxRunning = 0, calls = 0;
  const detect = async (src) => {
    calls++; running++; maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 20));
    running--;
    if (src.file.endsWith('bad.wav')) throw new Error('Too short to analyse');
    return { beats: [0.5, 1], downbeats: [0.5], ms: 5, seconds: 1 };
  };
  const h = harness({ detect, input: async (t) => ({ file: t.id === 'trk2' ? 'bad.wav' : 'song.wav' }) });
  h.library.upsertTrack({ id: 'trk2', title: 'Broken', sourceType: 'local', path: 'bad.wav' });
  assert.equal((await h.call('POST', '/api/beat-model/detect/:id', { id: 'trk1' })).status, 409, 'off');
  h.library.settings.beatModel = true;
  const notYet = await h.call('POST', '/api/beat-model/detect/:id', { id: 'trk1' });
  assert.equal(notYet.status, 409);
  assert.match(notYet.error, /not downloaded/);
  await h.call('POST', '/api/beat-model/download');
  await h.bm.downloadDone();
  assert.equal((await h.call('GET', '/api/beat-model')).body.usable, true);
  const [a, b, c] = await Promise.all([
    h.call('POST', '/api/beat-model/detect/:id', { id: 'trk1' }),
    h.call('POST', '/api/beat-model/detect/:id', { id: 'trk2' }),
    h.call('POST', '/api/beat-model/detect/:id', { id: 'trk1' }),
  ]);
  assert.deepEqual(a.body, { beats: [0.5, 1], downbeats: [0.5], ms: 5 });
  assert.equal(b.status, 422);
  assert.ok(c.ok, 'the queue goes on after a failure');
  assert.equal(maxRunning, 1);
  assert.equal(calls, 3);
  const st = (await h.call('GET', '/api/beat-model')).body;
  assert.equal(st.lastError, null, 'cleared by the next good track');
  assert.equal((await h.call('POST', '/api/beat-model/detect/:id', { id: '../etc' })).status, 400);
  assert.equal((await h.call('POST', '/api/beat-model/detect/:id', { id: 'nope' })).status, 404);
});

test('the pinned model is the published Beat This! export', () => {
  assert.equal(BEAT_MODEL.url, 'https://github.com/jgorset/beat-this/releases/download/v1.0.0/beat-this.onnx');
  assert.match(BEAT_MODEL.sha256, /^[0-9a-f]{64}$/);
  assert.equal(BEAT_MODEL.bytes, 83008106);
  assert.match(fs.readFileSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8'), /Beat This!/);
});
