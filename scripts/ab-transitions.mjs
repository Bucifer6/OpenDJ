// Blind A/B listening test of two transition variants (default: the smooth bass swap against the club swap).
// Renders each planned transition of a set twice with the app's own offline renderer (renderTransition: EQ, faders,
// filters, the master limiter), writes the pair as X / Y WAV files in random order, and keeps the key apart. Listen,
// write down which of each pair you prefer, then score.
//
//   node scripts/ab-transitions.mjs render [--music DIR] [--out DIR] [--pairs 6] [--a bassSwap=smooth] [--b bassSwap=club]
//   node scripts/ab-transitions.mjs score  --out DIR answers.txt      (answers: one line per pair, "01 X" or "01 Y")
//
// Without --music it uses the generated demo library (scripts/demo). OPENDJ_CHROMIUM=/path/to/chromium for another
// browser binary.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const mode = args[0];
const opt = (name, d = null) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
const outDir = path.resolve(opt('out', 'ab-transitions'));
const variant = (s) => Object.fromEntries((s || '').split(',').filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k, v === 'true' ? true : v === 'false' ? false : Number.isFinite(+v) && v !== '' ? +v : v]; }));

/** Two-sided binomial p-value of k successes in n at p = 0.5. */
function binomialP(k, n) {
  const pmf = (i) => { let c = 1; for (let j = 0; j < i; j++) c = c * (n - j) / (j + 1); return c / 2 ** n; };
  const obs = pmf(k);
  let p = 0; for (let i = 0; i <= n; i++) if (pmf(i) <= obs + 1e-12) p += pmf(i);
  return Math.min(1, p);
}

if (mode === 'score') {
  const key = JSON.parse(fs.readFileSync(path.join(outDir, 'key.json'), 'utf8'));
  const file = args.find((a, i) => i > 0 && !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
  if (!file) { console.error('usage: ab-transitions.mjs score --out DIR answers.txt'); process.exit(2); }
  const tally = { A: 0, B: 0 }; let n = 0;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s*[:\-]?\s*([XYxy])/);
    if (!m) continue;
    const pair = key.pairs.find((p) => p.n === Number(m[1]));
    if (!pair) { console.warn(`no pair ${m[1]}`); continue; }
    tally[pair[m[2].toUpperCase()]]++; n++;
  }
  console.log(`A = ${JSON.stringify(key.a)}\nB = ${JSON.stringify(key.b)}`);
  console.log(`${n} answers: A preferred ${tally.A}, B preferred ${tally.B}; two-sided p = ${binomialP(Math.max(tally.A, tally.B), n).toFixed(3)}`);
  process.exit(0);
}
if (mode !== 'render') { console.error('usage: ab-transitions.mjs render|score …'); process.exit(2); }

const A = variant(opt('a', 'bassSwap=smooth')), B = variant(opt('b', 'bassSwap=club'));
const pairs = Math.max(1, Number(opt('pairs', 6)) || 6);
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { start } = await import('../server/index.js');

let music = opt('music');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opendj-ab-'));
if (!music) {
  const { TRACKS, renderTrack } = await import('./demo/make-demo-library.mjs');
  music = path.join(tmp, 'Music'); fs.mkdirSync(music);
  const SR = 44100;
  for (const def of TRACKS.slice(0, pairs + 1)) {
    const a = renderTrack(def), n = Math.min(a.L.length, 120 * SR);
    const buf = Buffer.alloc(44 + n * 4);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 4, 4); buf.write('WAVE', 8); buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(2, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 4, 40);
    for (let i = 0; i < n; i++) { buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, a.L[i])) * 32767), 44 + i * 4); buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, a.R[i])) * 32767), 46 + i * 4); }
    fs.writeFileSync(path.join(music, `${def.artist} - ${def.title}.wav`.replace(/[\\/:*?"<>|]/g, '_')), buf);
  }
}

const app = await start({ port: 0, dataDir: path.join(tmp, 'data') });
const launch = { args: ['--autoplay-policy=no-user-gesture-required'] };
if (process.env.OPENDJ_CHROMIUM) launch.executablePath = process.env.OPENDJ_CHROMIUM;
const browser = await chromium.launch(launch);
try {
  const page = await browser.newPage();
  await page.goto(app.url);
  await page.waitForFunction(() => window.opendj?.ready, null, { timeout: 30000 });
  await page.evaluate(() => window.opendj.engine.resume());
  await page.evaluate(async (dir) => (await fetch('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: dir }) })).json(), path.resolve(music));
  await page.waitForFunction(() => window.opendj.library.tracks.size > 1, null, { timeout: 60000 });
  await page.waitForFunction(() => [...window.opendj.library.tracks.values()].every((t) => t.analyzed), null, { timeout: 600000 });
  const plans = await page.evaluate(async (n) => {
    const { planSet } = await import('/js/automix-export.js');
    const { smartMix } = await import('/js/smartmix.js');
    const lib = window.opendj.library, all = [...lib.tracks.values()].filter((t) => t.bpm > 0);
    const order = smartMix(all, { limit: n + 1 }).tracks.map((x) => x.track ?? x);
    return planSet(order.map((t) => lib.track(t.id))).filter((p) => p.drop == null).slice(0, n);
  }, pairs);
  if (!plans.length) throw new Error('no blend transitions planned');
  fs.mkdirSync(outDir, { recursive: true });
  const key = { a: A, b: B, created: new Date().toISOString(), pairs: [] };
  for (let i = 0; i < plans.length; i++) {
    const p = plans[i];
    const renders = {};
    for (const [name, v] of [['A', A], ['B', B]]) {
      // 16-bit stereo WAV made in the page, sent back base64
      renders[name] = await page.evaluate(async ({ plan }) => {
        const { renderTransition } = await import('/js/automix-preview.js');
        const buf = await renderTransition(window.opendj.engine.ctx, plan, { gains: plan.gains });
        const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L, n = L.length, sr = buf.sampleRate;
        const out = new DataView(new ArrayBuffer(44 + n * 4));
        const w = (o, s) => { for (let j = 0; j < s.length; j++) out.setUint8(o + j, s.charCodeAt(j)); };
        w(0, 'RIFF'); out.setUint32(4, 36 + n * 4, true); w(8, 'WAVE'); w(12, 'fmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 2, true);
        out.setUint32(24, sr, true); out.setUint32(28, sr * 4, true); out.setUint16(32, 4, true); out.setUint16(34, 16, true); w(36, 'data'); out.setUint32(40, n * 4, true);
        for (let j = 0; j < n; j++) { out.setInt16(44 + j * 4, Math.round(Math.max(-1, Math.min(1, L[j])) * 32767), true); out.setInt16(46 + j * 4, Math.round(Math.max(-1, Math.min(1, R[j])) * 32767), true); }
        let s = ''; const u8 = new Uint8Array(out.buffer);
        for (let j = 0; j < u8.length; j += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(j, j + 0x8000));
        return btoa(s);
      }, { plan: { ...p, ...v } });
    }
    const swap = crypto.randomInt(2) === 1;
    const nn = String(i + 1).padStart(2, '0');
    fs.writeFileSync(path.join(outDir, `pair-${nn}-X.wav`), Buffer.from(renders[swap ? 'B' : 'A'], 'base64'));
    fs.writeFileSync(path.join(outDir, `pair-${nn}-Y.wav`), Buffer.from(renders[swap ? 'A' : 'B'], 'base64'));
    key.pairs.push({ n: i + 1, X: swap ? 'B' : 'A', Y: swap ? 'A' : 'B', style: p.style, from: p.outTrack?.title, to: p.inTrack?.title });
    console.log(`pair ${nn}: ${p.outTrack?.title} → ${p.inTrack?.title} (${p.style})`);
  }
  fs.writeFileSync(path.join(outDir, 'key.json'), JSON.stringify(key, null, 2));
  fs.writeFileSync(path.join(outDir, 'answers.txt'), key.pairs.map((p) => `${String(p.n).padStart(2, '0')} ?`).join('\n') + '\n');
  console.log(`\n${plans.length} pairs in ${outDir}. Listen without opening key.json, replace each ? in answers.txt with X or Y, then:\n  node scripts/ab-transitions.mjs score --out ${outDir} ${path.join(outDir, 'answers.txt')}`);
} finally {
  await browser.close();
  await app.close?.();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode || 0); // the app server keeps the event loop alive
}
