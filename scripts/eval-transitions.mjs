// Offline transition evaluation (public/js/transition-eval.js): plans a set through the analysed tracks of a library
// and prints, per transition and in summary, phrase alignment, bass clash, key clash, energy step, vocal clash,
// loudness bump / dip and stretch, plus the plan check's fallbacks. Use it to compare a planner or mixer change on
// your own library before a listening test (scripts/ab-transitions.mjs).
//
//   node scripts/eval-transitions.mjs [library.json | data dir] [--limit 40] [--order smart|file] [--json out.json]
//                                     [--compare bassSwap=smooth,club]
//
// The library is OpenDJ's library.json (its data dir: OPENDJ_DATA, or the app's user data folder); tracks need
// analysis (bpm, phrases).
import fs from 'node:fs';
import path from 'node:path';
import { planSet } from '../public/js/automix-export.js';
import { evaluateTransition, summarizeEvaluations } from '../public/js/transition-eval.js';
import { smartMix } from '../public/js/smartmix.js';

const args = process.argv.slice(2);
const opt = (name, d = null) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
const src = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')) || process.env.OPENDJ_DATA;
if (!src) { console.error('usage: node scripts/eval-transitions.mjs <library.json | data dir> [--limit N] [--order smart|file] [--json out.json] [--compare key=a,b]'); process.exit(2); }
const file = fs.statSync(src).isDirectory() ? path.join(src, 'library.json') : src;
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const all = Array.isArray(raw) ? raw : Array.isArray(raw.tracks) ? raw.tracks : Object.values(raw.tracks || {});
let tracks = all.filter((t) => Number(t.bpm) > 0 && Number(t.duration) > 30);
if (!tracks.length) { console.error(`no analysed tracks in ${file}`); process.exit(1); }
const limit = Math.max(2, Number(opt('limit', 40)) || 40);
if (opt('order', 'smart') === 'smart') tracks = smartMix(tracks, { limit }).tracks.map((x) => x.track ?? x);
tracks = tracks.slice(0, limit);

function run(extra = {}) {
  const plans = planSet(tracks, { start: 0, ...extra });
  const byId = new Map(tracks.map((t) => [String(t.id), t]));
  return plans.map((p) => {
    const out = byId.get(String(p.outTrack.id)), inn = byId.get(String(p.inTrack.id));
    return { from: out.title || out.id, to: inn.title || inn.id, fallback: p.fallback || null, plan: p.issues?.map((i) => i.msg) || [], ...evaluateTransition(out, inn, p) };
  });
}

const fmt = (x) => (x == null ? '-' : typeof x === 'boolean' ? (x ? 'yes' : '') : String(x));
function print(label, rows) {
  console.log(`\n== ${label}: ${rows.length} transitions over ${tracks.length} tracks ==`);
  console.log(['#', 'style', 'bars', 'phrase', 'bass', 'key', 'energy', 'vocal', 'bump', 'dip', 'stretch', 'notes'].join('\t'));
  rows.forEach((r, i) => console.log([i + 1, r.style, fmt(r.bars), fmt(r.phraseOffBeats), fmt(r.bassClashBeats), fmt(r.keyClash), fmt(r.energyStep), fmt(r.vocalClashSec), fmt(r.bumpLu), fmt(r.dipLu), fmt(r.stretchPct),
    [r.fallback && `fallback: ${r.fallback}`, ...r.plan, ...r.issues].filter(Boolean).join('; ')].join('\t')));
  const s = summarizeEvaluations(rows);
  console.log('summary', JSON.stringify(s, null, 2));
  return s;
}

const result = {};
const cmp = opt('compare');
if (cmp) {
  const [key, values] = cmp.split('=');
  for (const v of values.split(',')) result[`${key}=${v}`] = { rows: run({ [key]: v }) };
} else result.default = { rows: run() };
for (const [label, r] of Object.entries(result)) r.summary = print(label, r.rows);
const out = opt('json');
if (out) { fs.writeFileSync(out, JSON.stringify(result, null, 2)); console.log(`\nwrote ${out}`); }
