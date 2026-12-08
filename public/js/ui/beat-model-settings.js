// Settings → Library → AI beat detection: the optional Beat This! model (server/beat-model.js). Turn it on, download
// it (about 83 MB, SHA-256 checked), see what it did, remove it. The model runs on the OpenDJ server; the background
// analysis uses it (public/js/audio/background-analysis.js).
import { el } from '../util.js';
import { api } from '../api.js';

const mb = (b) => `${Math.round((b || 0) / 1e6)} MB`;

export function beatModelSettings(app) {
  const s = app.settings;
  const info = el('div', { class: 'hint', 'data-beat-model': 'status' }, 'Checking…');
  const actions = el('div', { class: 'row' });
  const box = el('input', { type: 'checkbox', checked: s.beatModel === true });
  let timer = null;
  const counts = () => {
    let applied = 0, kept = 0, failed = 0, waiting = 0;
    for (const t of app.library.tracks.values()) {
      if (t.beatModel === 'applied') applied++; else if (t.beatModel === 'kept') kept++; else if (t.beatModel === 'failed') failed++;
      else if (t.analyzed && !t.bpmLocked && !t.gridLocked && !t.missing) waiting++;
    }
    return { applied, kept, failed, waiting };
  };
  const btn = (label, fn) => el('button', { class: 'btn sm', type: 'button', onclick: async () => {
    try { await fn(); } catch (e) { app.toast(`⚠ ${e.message}`); }
    refresh();
  } }, label);

  async function refresh() {
    clearTimeout(timer);
    let st;
    try { st = await api.beatModel(); } catch (e) { info.textContent = `⚠ ${e.message}`; return; }
    if (!info.isConnected && timer !== null) return; // settings closed
    const m = st.model || {};
    const lines = [];
    if (st.unavailable) lines.push(`Not available on this server: ${st.unavailable}.`);
    else if (m.downloading) lines.push(`Downloading ${m.name}… ${mb(m.downloading.received)} of ${mb(m.downloading.total)}`);
    else if (m.ready) lines.push(`${m.name}: downloaded (${mb(m.bytes)}, SHA-256 verified).`);
    else lines.push(`${m.name || 'Beat This!'}: not downloaded (${mb(m.bytes)}).${m.error ? ` Last attempt: ${m.error}.` : ''}`);
    if (st.usable) {
      const c = counts();
      lines.push(`Grids changed by the model: ${c.applied} · confirmed: ${c.kept}${c.failed ? ` · could not read: ${c.failed}` : ''}${c.waiting ? ` · still to check: ${c.waiting}` : ''}`);
    } else if (st.enabled && m.ready === false && !st.unavailable) lines.push('Download the model to use it.');
    if (st.last) lines.push(`Last track: ${(st.last.ms / 1000).toFixed(1)} s${st.last.seconds ? ` for ${Math.round(st.last.seconds)} s of audio` : ''}.`);
    if (st.lastError) lines.push(`Last error: ${st.lastError}`);
    info.replaceChildren(...lines.map((l) => el('div', {}, l)));
    actions.replaceChildren(
      ...(st.unavailable ? [] : m.downloading ? [btn('Cancel download', () => api.beatModelCancel())]
        : m.ready ? [btn('Remove model', async () => { await api.beatModelDelete(); app.analyser?.refreshBeatModel(); })]
          : [btn(`Download model (${mb(m.bytes)})`, () => api.beatModelDownload())]),
      m.homepage ? el('a', { href: m.homepage, target: '_blank', rel: 'noopener', class: 'hint' }, 'About Beat This!') : null,
    );
    if (m.downloading) timer = setTimeout(refresh, 1000);
    else { timer = 0; app.analyser?.refreshBeatModel(); }
  }

  box.addEventListener('change', async () => {
    await app.setSetting('beatModel', box.checked);
    if (box.checked) {
      const st = await api.beatModel().catch(() => null);
      if (st && !st.unavailable && !st.model?.ready && !st.model?.downloading) await api.beatModelDownload().catch((e) => app.toast(`⚠ ${e.message}`));
    }
    refresh();
  });
  refresh();
  return el('div', { class: 'field', 'data-beat-model': 'settings' },
    el('label', { class: 'check' }, box, ' AI beat detection (Beat This!): fixes half / double tempo, the beat grid and where "1" is'),
    el('small', { class: 'hint' }, 'Runs on the OpenDJ server, one track at a time, while tracks are analysed in the background; tracks analysed before are checked too. Grids you locked are never changed. Model by CPJKU (JKU Linz), MIT licence.'),
    info, actions);
}
