// Beat This! beat and downbeat tracking, run as a child process of the OpenDJ server (server/beat-model.js forks it):
// ONNX Runtime for Node on the CPU, at below-normal priority, so neither the server's event loop nor the audio in the
// browser waits for it, and a stuck or crashed run only costs this process.
//
// in  (IPC): { type: 'init', model, threads }
//            { type: 'job', id, ffmpeg, input: { file } | { url, headers }, maxSeconds }
// out (IPC): { type: 'ready', loadMs, threads }
//            { type: 'done', id, beats, downbeats, seconds, ms }   (times in seconds)
//            { type: 'error', id?, message }
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { BT_BANDS, BT_RATE, beatsFromLogits, inferLogits, logMel } from '../public/js/audio/beat-this.js';

let ort = null, session = null;
const send = (m) => process.send?.(m);

async function init(m) {
  const t0 = Date.now();
  ort = createRequire(import.meta.url)('onnxruntime-node');
  const threads = Math.max(1, Math.min(64, Math.round(m.threads) || 1));
  session = await ort.InferenceSession.create(m.model, {
    executionProviders: ['cpu'], graphOptimizationLevel: 'all', intraOpNumThreads: threads, interOpNumThreads: 1,
  });
  send({ type: 'ready', loadMs: Date.now() - t0, threads });
}

/** Mono float PCM at 22050 Hz, the first maxSeconds of the track. */
function decode(ffmpeg, input, maxSeconds) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1'];
    if (input.url) {
      const h = Object.entries(input.headers || {}).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      if (h) args.push('-headers', h);
      args.push('-i', input.url);
    } else args.push('-i', input.file);
    args.push('-t', String(maxSeconds), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(BT_RATE), '-f', 'f32le', '-');
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    let size = 0, err = '';
    p.stdout.on('data', (c) => { chunks.push(c); size += c.length; });
    p.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    const t = setTimeout(() => p.kill('SIGKILL'), 180000);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code !== 0 && !size) return reject(new Error(err.trim() || `FFmpeg exited with ${code}`));
      const buf = Buffer.concat(chunks, size);
      const out = new Float32Array(Math.floor(buf.length / 4));
      for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
      resolve(out);
    });
  });
}

async function job(m) {
  if (!session) throw new Error('Beat This! model not loaded');
  const t0 = Date.now();
  const pcm = await decode(m.ffmpeg, m.input, m.maxSeconds);
  if (pcm.length < BT_RATE * 5) throw new Error('Too short to analyse');
  const mel = logMel(pcm);
  const { beat, downbeat } = await inferLogits(mel, async (win, frames) => {
    const r = await session.run({ spect: new ort.Tensor('float32', win, [1, frames, BT_BANDS]) });
    return { beat: r.beat.data, downbeat: r.downbeat.data };
  });
  const { beats, downbeats } = beatsFromLogits(beat, downbeat);
  send({ type: 'done', id: m.id, beats, downbeats, seconds: pcm.length / BT_RATE, ms: Date.now() - t0 });
}

if (process.send) {
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not permitted here */ }
  let chain = Promise.resolve();
  process.on('message', (m) => {
    chain = chain.then(async () => {
      try {
        if (m.type === 'init') await init(m);
        else if (m.type === 'job') await job(m);
      } catch (e) {
        send({ type: 'error', id: m.type === 'job' ? m.id : undefined, message: e?.message || String(e) });
      }
    });
  });
  process.on('disconnect', () => process.exit(0));
}
