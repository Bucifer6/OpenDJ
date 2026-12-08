// The optional Beat This! AI beat and downbeat model (Settings → Library → AI beat detection): its pinned download,
// the child process that runs it (server/beat-model-child.js) and its routes. Off by default. When it is on and the
// model is downloaded, the browser's analysis (public/js/audio/background-analysis.js) asks the server for a track's
// beats and downbeats and refines the DSP beat grid with them (gridFromBeats in public/js/audio/beat-this.js):
// half / double tempo errors, the beat phase and the bar phase (where "1" is).
//
//   <data>/beat-model/<sha256>.onnx(.json)   the downloaded model, verified against MODEL.sha256
//
// Needs onnxruntime-node (an optional dependency, as for server stems) and FFmpeg; without them the status says why
// and the analysis keeps its DSP grid.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guardedFetch } from './netguard.js';
import { nativeRuntime } from './stems.js';

/**
 * Beat This! `final0` (CPJKU, MIT) as exported to ONNX by @jgorset/beat-this 1.x (MIT). Release assets can be
 * replaced, so the file is pinned by SHA-256 and anything else is rejected.
 */
export const BEAT_MODEL = Object.freeze({
  name: 'Beat This! (final0)',
  url: 'https://github.com/jgorset/beat-this/releases/download/v1.0.0/beat-this.onnx',
  sha256: '5d8a94ce99fb33a6b26df6f6d8076decd52b8fd9439e3206d9b8bcdb1c2881bd',
  bytes: 83008106,
  licence: 'Beat This! by Foscarin, Schlüter and Widmer (CPJKU, JKU Linz), MIT licence; ONNX export by Johannes Gorset (@jgorset/beat-this), MIT licence.',
  homepage: 'https://github.com/CPJKU/beat_this',
});

/** Longest stretch of a track the model hears (s). */
export const MAX_SECONDS = 20 * 60;
const IDLE_MS = 3 * 60e3;
const JOB_TIMEOUT_MS = 10 * 60e3;
const ID_RE = /^[\w-]{1,64}$/;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
export const defaultThreads = () => Math.max(1, Math.min(8, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 2)));

/**
 * @param {object} o
 * @param {Function} o.route    route(method, pattern, handler) from server/index.js
 * @param {object}   o.library  settings (beatModel), getTrack(), media.ffmpeg()
 * @param {Function} [o.input]  async (track) → { file } | { url, headers } | null: what FFmpeg decodes
 * @param {Function} [o.detect] tests: replaces the child process, async (input) → { beats, downbeats }
 * @param {object}   [o.pin]    tests: another { url, sha256, bytes }
 * @param {object}   [o.runtime] tests: nativeRuntime() result
 */
export function registerBeatModelRoutes({ route, library, emit = () => {}, dataDir = library.dataDir, fetch: f = globalThis.fetch, restricted = false, lookup, input = null, detect = null, pin = BEAT_MODEL, runtime = null }) {
  const dir = path.join(dataDir, 'beat-model');
  const file = path.join(dir, `${pin.sha256}.onnx`);
  const settings = () => library.settings || {};
  const ffmpeg = () => library.media?.ffmpeg?.() || null;
  const rt = () => runtime || nativeRuntime();
  let download = null; // { received, total, ctrl, promise }
  let downloadError = null, lastError = null, last = null;

  const ready = () => {
    try { return JSON.parse(fs.readFileSync(file + '.json', 'utf8')).sha256 === pin.sha256 && fs.existsSync(file); } catch { return false; }
  };
  /** Why the model can't run on this server (null: it can, once downloaded). */
  const unavailable = () => (detect ? null : rt().reason || (!ffmpeg() ? 'FFmpeg is needed for AI beat detection' : null));
  const usable = () => settings().beatModel === true && !unavailable() && ready();

  async function fetchModel(d) {
    fs.mkdirSync(dir, { recursive: true });
    const part = `${file}.${crypto.randomBytes(4).toString('hex')}.part`;
    let lastEmit = 0;
    const progress = (force) => { const now = Date.now(); if (force || now - lastEmit > 400) { lastEmit = now; emit('beat-model', { received: d.received, total: d.total }); } };
    try {
      const res = await guardedFetch(pin.url, { signal: d.ctrl.signal }, { fetch: f, check: restricted, lookup });
      if (!res.ok || !res.body) throw new Error(`Model download failed: HTTP ${res.status}`);
      const len = Number(res.headers.get('content-length')) || 0;
      const limit = pin.bytes * 1.01 + 1024;
      if (len > limit) throw new Error('Model file is larger than expected');
      if (len) d.total = len;
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(part);
      const done = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
      for await (const c of res.body) {
        const b = Buffer.from(c);
        d.received += b.length; progress();
        if (d.received > limit) throw new Error('Model file is larger than expected');
        hash.update(b);
        if (!out.write(b)) await new Promise((r) => out.once('drain', r));
      }
      out.end();
      await done;
      const hex = hash.digest('hex');
      if (hex !== pin.sha256) throw new Error('Model download is corrupt (SHA-256 mismatch)');
      await fs.promises.rename(part, file);
      fs.writeFileSync(file + '.json', JSON.stringify({ url: pin.url, sha256: hex, bytes: d.received, at: Date.now() }));
      downloadError = null;
      progress(true);
      emit('beat-model', { ready: true });
    } catch (e) {
      downloadError = d.ctrl.signal.aborted ? 'Download cancelled' : e.message;
      emit('beat-model', { error: downloadError });
      throw e;
    } finally {
      await fs.promises.rm(part, { force: true }).catch(() => {});
    }
  }

  // ---------------- the child process ----------------
  let child = null, childKey = '', idle = null, stderr = '', readyWait = null, seq = 0;
  let chain = Promise.resolve();
  const waiting = new Map();
  const stopChild = (why = 'stopped') => {
    clearTimeout(idle); idle = null;
    const c = child; child = null; childKey = '';
    if (c && c.exitCode == null) c.kill();
    for (const w of waiting.values()) w.reject(new Error(`Beat model ${why}`));
    waiting.clear();
    readyWait?.reject(new Error(`Beat model ${why}`)); readyWait = null;
  };
  async function startChild(init) {
    const key = JSON.stringify(init);
    if (child && childKey === key) return;
    stopChild('restarted');
    stderr = '';
    const c = child = fork(fileURLToPath(new URL('./beat-model-child.js', import.meta.url)), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, execArgv: [] });
    childKey = key;
    try { os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }
    c.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    c.on('message', (m) => {
      if (m.type === 'ready') { readyWait?.resolve(); readyWait = null; }
      else if (m.type === 'done') { waiting.get(m.id)?.resolve(m); waiting.delete(m.id); }
      else if (m.type === 'error') {
        const err = new Error(m.message);
        if (m.id) { waiting.get(m.id)?.reject(err); waiting.delete(m.id); } else { readyWait?.reject(err); readyWait = null; }
      }
    });
    c.on('exit', (code, signal) => {
      if (child !== c) return;
      const tail = stderr.trim().split('\n').pop();
      stopChild(`exited (${signal ?? code})${tail ? `: ${tail}` : ''}`);
    });
    const loaded = new Promise((resolve, reject) => { readyWait = { resolve, reject }; });
    c.send(init);
    await loaded;
  }
  async function runChild(src) {
    const threads = Math.max(1, Math.min(64, Math.round(Number(settings().beatModelThreads)) || defaultThreads()));
    await startChild({ type: 'init', model: file, threads });
    clearTimeout(idle);
    const id = String(++seq), c = child;
    const result = new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
    const timer = setTimeout(() => stopChild('timed out'), JOB_TIMEOUT_MS);
    c.send({ type: 'job', id, ffmpeg: ffmpeg().path, input: src, maxSeconds: MAX_SECONDS });
    try { return await result; } finally {
      clearTimeout(timer);
      if (child === c) idle = setTimeout(() => stopChild('idle'), IDLE_MS);
    }
  }

  /** Beats and downbeats (s) of a track, one track at a time (requests queue). */
  function detectTrack(t) {
    const run = chain.then(async () => {
      const src = input ? await input(t) : null;
      if (!src) throw bad('The server cannot read this track', 422);
      const t0 = Date.now();
      try {
        const r = detect ? await detect(src) : await runChild(src);
        lastError = null;
        last = { ms: r.ms ?? Date.now() - t0, seconds: r.seconds ?? null };
        return { beats: r.beats, downbeats: r.downbeats, ms: last.ms };
      } catch (e) {
        lastError = `${t.title || t.id}: ${e.message}`;
        console.warn(`[beat-model] ${lastError}`);
        throw Object.assign(e, { status: e.status || 422 });
      }
    });
    chain = run.catch(() => {});
    return run;
  }

  const status = () => {
    const r = rt();
    return {
      enabled: settings().beatModel === true,
      usable: usable(),
      unavailable: unavailable(),
      runtime: detect ? 'stub' : r.version || null,
      model: {
        name: BEAT_MODEL.name, licence: BEAT_MODEL.licence, homepage: BEAT_MODEL.homepage, bytes: pin.bytes, sha256: pin.sha256,
        ready: ready(), downloading: download ? { received: download.received, total: download.total } : null, error: downloadError,
      },
      last, lastError,
    };
  };

  route('GET', '/api/beat-model', () => status());
  route('POST', '/api/beat-model/download', () => {
    const why = unavailable();
    if (why) throw bad(why, 409);
    if (ready()) return status();
    if (!download) {
      const d = download = { received: 0, total: pin.bytes, ctrl: new AbortController(), promise: null };
      downloadError = null;
      d.promise = fetchModel(d).catch(() => {}).finally(() => { if (download === d) download = null; });
    }
    return status();
  });
  route('POST', '/api/beat-model/cancel', () => { download?.ctrl.abort(); return { ok: true }; });
  route('DELETE', '/api/beat-model', async () => {
    const d = download;
    d?.ctrl.abort(); await d?.promise;
    stopChild('removed');
    await fs.promises.rm(file, { force: true });
    await fs.promises.rm(file + '.json', { force: true });
    return status();
  });
  route('POST', '/api/beat-model/detect/:id', async ({ params }) => {
    if (!ID_RE.test(params.id)) throw bad('Bad track id');
    const t = library.getTrack(params.id);
    if (!t) throw bad('Track not found', 404);
    if (!usable()) throw bad(settings().beatModel !== true ? 'AI beat detection is turned off' : unavailable() || 'The beat model is not downloaded yet', 409);
    return detectTrack(t);
  });

  return { status, usable, downloadDone: () => download?.promise ?? Promise.resolve(), close: () => { download?.ctrl.abort(); stopChild('closed'); } };
}
