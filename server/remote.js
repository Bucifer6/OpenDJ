// Remote media-server integration: connect, sync catalogue, download tracks for offline use.
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createClient } from './sources/index.js';
import { Library } from './library.js';
import { addFile } from './scanner.js';

const clients = new Map();
const TOKEN_ONLY = new Set(['plex', 'jellyfin', 'emby']);
const USER_DATA = (t) => t.analyzed || t.cues?.length || t.loops?.length || t.hotLoops?.length || t.rating || t.playCount || t.comment || t.tags?.length || t.color;
const cfgSig = (cfg) => `${cfg.type || ''}|${cfg.url || ''}|${cfg.username || ''}|${cfg.password || ''}|${cfg.token || ''}|${cfg.accountToken || ''}|${cfg.userId || ''}|${cfg.pathPrefix || ''}|${cfg.legacyAuth ? 1 : 0}|${cfg.plexUser?.id || ''}|${Array.isArray(cfg.libraryIds) ? cfg.libraryIds.join(',') : ''}`;

export function dropClient(sourceId) { clients.delete(sourceId); }

export function clientFor(library, sourceId) {
  const cfg = library.getSource(sourceId);
  if (!cfg) throw new Error('Unknown source');
  const sig = cfgSig(cfg);
  let c = clients.get(sourceId);
  if (!c || c._cfgVersion !== sig) {
    c = createClient(cfg);
    c._cfgVersion = sig;
    c._connectedAt = 0;
    clients.set(sourceId, c);
  }
  return c;
}

/** Connect with new credentials, persist the resulting token (not raw password where avoidable). */
export async function addSource(library, cfg) {
  // a wrong URL or an offline server is the user's input, not a server fault: 400 / 502 with a readable reason
  const bad = (status, msg) => Object.assign(new Error(msg), { status });
  let u = null; try { u = new URL(String(cfg.url || '')); } catch { /* checked below */ }
  if (!u || !/^https?:$/.test(u.protocol)) throw bad(400, 'Enter the server address as a full URL, e.g. http://192.168.1.10:8096');
  let client, info;
  try { client = createClient(cfg); } catch (e) { throw bad(400, e.message); }
  try { info = await client.connect(); } catch (e) {
    if (e.status) throw bad(e.status === 401 || e.status === 403 ? 400 : 502, e.status === 401 || e.status === 403 ? 'The server refused the login (check user name / password / token)' : e.message); // never pass a remote 401 through (the UI would ask for the OpenDJ login)
    const c = e.cause?.code || e.code;
    if (!c && !(e instanceof TypeError)) throw bad(400, e.message); // login refused, wrong library… (the client's message)
    const why = c === 'ECONNREFUSED' ? 'connection refused' : c === 'ENOTFOUND' || c === 'EAI_AGAIN' ? 'host not found' : c === 'ETIMEDOUT' || c === 'UND_ERR_CONNECT_TIMEOUT' ? 'timed out' : (e.cause?.message || e.message);
    throw bad(502, `Could not reach ${u.host}: ${why}`);
  }
  const saved = library.saveSource({ ...cfg, ...client.persistable(), serverName: info?.serverName || cfg.name }, { replace: true });
  // Plex/Jellyfin/Emby never sign in again once they have a token: don't keep the raw password around.
  // (Subsonic signs every request with it; MediaMax re-logs in when its session expires.)
  if (TOKEN_ONLY.has(saved.type) && saved.token) delete saved.password;
  clients.delete(saved.id);
  return { source: library.publicSource(saved), info };
}

export async function syncSource(library, sourceId, { onProgress } = {}) {
  const cfg = library.getSource(sourceId);
  const client = clientFor(library, sourceId);
  await client.connect();
  const persist = client.persistable();
  if (Object.keys(persist).length) Object.assign(cfg, persist);
  let lastProgAt = 0;
  const tracks = await client.listTracks({
    onProgress: (done, total) => {
      const now = Date.now();
      if (done === total || now - lastProgAt >= 250) {
        lastProgAt = now;
        onProgress?.({ source: sourceId, done, total });
      }
    },
  });
  const upserted = upsertRemoteTracks(library, cfg, tracks);
  const seen = new Set(upserted.map((t) => t.id));
  // Tracks no longer on the server. A server that suddenly lists nothing (or less than half of what it had) is
  // more likely broken or half-indexed than emptied, so nothing is pruned then. Tracks with the user's work on
  // them (cues, analysis, ratings, plays…) are kept and flagged `remoteMissing` instead of deleted.
  let prevCount = 0;
  const gone = [];
  for (const t of library.allTracks()) {
    if (t.sourceId !== sourceId) continue;
    if (t.sourceType === 'remote') prevCount++;
    if (!seen.has(t.id)) gone.push(t);
  }
  let pruned = 0, kept = 0;
  const suspicious = gone.length && (tracks.length === 0 || (prevCount >= 10 && tracks.length < prevCount * 0.5));
  if (!suspicious) {
    for (const t of gone) { if (t.localPath) { t.sourceType = 'local'; t.path = t.localPath; library.markTrackDirty?.(t.id); } }
    const drop = [];
    for (const t of gone) {
      if (t.localPath) continue;
      if (USER_DATA(t)) { t.remoteMissing = true; library.markTrackDirty?.(t.id); kept++; } else drop.push(t.id);
    }
    pruned = drop.length;
    if (drop.length) library.removeTracks(drop);
  }
  for (const t of upserted) { if (t?.remoteMissing) { delete t.remoteMissing; library.markTrackDirty?.(t.id); } }

  let playlists = [];
  try { playlists = await client.listPlaylists(); } catch { /* playlists optional */ }
  for (const rp of playlists) {
    const trackIds = rp.trackRemoteIds.map((r) => Library.remoteId(sourceId, r)).filter((t) => library.getTrack(t));
    const existing = library.data.playlists.find((p) => p.sourceId === sourceId && p.remoteId === rp.remoteId);
    if (existing) { existing.name = rp.name; existing.trackIds = trackIds; }
    else library.data.playlists.push({ id: Library.remoteId(sourceId, 'pl:' + rp.remoteId), name: rp.name, trackIds, sourceId, remoteId: rp.remoteId, folder: cfg.name, createdAt: Date.now() });
  }
  cfg.lastSync = Date.now();
  cfg.trackCount = tracks.length;
  library.markMetaDirty?.();
  library.changed('tracks');
  onProgress?.({ source: sourceId, done: tracks.length, total: tracks.length, finished: true });
  return { tracks: tracks.length, playlists: playlists.length, pruned, keptMissing: kept, skippedPrune: !!suspicious };
}

/** Store normalised remote tracks (listTracks() / playlistTracks() shape) as library tracks; returns them. */
export function upsertRemoteTracks(library, cfg, tracks) {
  return tracks.map((rt) => {
    const { coverUrl, ...rest } = rt;
    return library.upsertTrack({ ...rest, id: Library.remoteId(cfg.id, rt.remoteId), sourceType: 'remote', sourceId: cfg.id, sourceKind: cfg.type, hasCover: !!coverUrl });
  });
}

/**
 * Errors from a media server, as an HTTP status + reason for the UI. A remote 401/403 is never passed through
 * (the UI would take it for the OpenDJ login): it becomes 400 with a readable reason; anything else 502 (or 404).
 */
export function remoteError(e) {
  if (e?.status && e.expose) return e;
  const bad = (status, msg) => Object.assign(new Error(msg), { status, expose: true });
  const code = e?.code;
  if (e?.status === 401 || e?.status === 403 || code === 40 || code === 41 || code === 50) return bad(400, `The media server refused the request (check the connection's user name / password / token): ${String(e.message).slice(0, 200)}`);
  if (e?.status === 404 || code === 70) return bad(404, 'Not found on the media server');
  const c = e?.cause?.code || (typeof code === 'string' ? code : null);
  if (c || e instanceof TypeError) return bad(502, `Could not reach the media server: ${c === 'ECONNREFUSED' ? 'connection refused' : c === 'ENOTFOUND' ? 'host not found' : e?.cause?.message || e.message}`);
  return bad(502, `Media server error: ${String(e?.message || e).slice(0, 300)}`);
}

/** Connect a source's client and persist refreshed account state (tokens), like a sync does. */
async function connected(library, sourceId) {
  const cfg = library.getSource(sourceId);
  const client = clientFor(library, sourceId);
  await client.connect();
  const persist = client.persistable();
  if (Object.keys(persist).some((k) => cfg[k] !== persist[k])) { Object.assign(cfg, persist); library.save(); }
  return { cfg, client };
}

/** Plex Home users of a Plex connection: { users: [{ id, title, admin, protected, restricted, guest, current }] }. */
export async function plexUsers(library, sourceId) {
  const cfg = library.getSource(sourceId);
  if (cfg?.type !== 'plex') throw Object.assign(new Error('User switching is for Plex servers'), { status: 400, expose: true });
  try { const { client } = await connected(library, sourceId); return { users: await client.homeUsers() }; } catch (e) { throw remoteError(e); }
}

/** Switch a Plex connection to another Plex Home user (pin for protected users, never stored). Returns the source. */
export async function switchPlexUser(library, sourceId, userId, pin) {
  const cfg = library.getSource(sourceId);
  if (cfg?.type !== 'plex') throw Object.assign(new Error('User switching is for Plex servers'), { status: 400, expose: true });
  if (typeof userId !== 'string' || !userId || userId.length > 100) throw Object.assign(new Error('Choose a Plex user'), { status: 400, expose: true });
  try {
    const { client } = await connected(library, sourceId);
    const user = await client.switchUser(userId, typeof pin === 'string' || typeof pin === 'number' ? String(pin) : undefined);
    Object.assign(cfg, client.persistable());
    if (!client.config.plexUser) delete cfg.plexUser;
    library.changed('sources');
    clients.delete(sourceId);
    return { source: library.publicSource(cfg), user };
  } catch (e) {
    if (e.status === 400 || e.status === 404) throw Object.assign(new Error(e.message), { status: e.status, expose: true, needsPin: !!e.needsPin });
    throw remoteError(e);
  }
}

/** Live playlist list of a media server: [{ remoteId, name, trackCount, duration, smart, playlistId }]. */
export async function sourcePlaylists(library, sourceId) {
  try {
    const { client } = await connected(library, sourceId);
    const lists = await client.listPlaylists({ tracks: false });
    return lists.map((p) => ({
      remoteId: String(p.remoteId), name: String(p.name || p.remoteId).slice(0, 200), trackCount: p.trackCount ?? null,
      duration: p.duration ?? null, smart: !!p.smart,
      playlistId: library.data.playlists.find((x) => x.sourceId === sourceId && x.remoteId === String(p.remoteId))?.id || null,
    }));
  } catch (e) { throw remoteError(e); }
}

/**
 * Open a media-server playlist: fetch its tracks, store them as remote library tracks (so they stream, analyse and
 * download like synced ones) and mirror the playlist in the library (sourceId + remoteId, like a sync does).
 * Returns { playlist, tracks } with the library track objects in playlist order.
 */
export async function openSourcePlaylist(library, sourceId, remoteId, { name } = {}) {
  let cfg, client, list;
  try {
    ({ cfg, client } = await connected(library, sourceId));
    list = await client.playlistTracks(remoteId);
  } catch (e) { throw remoteError(e); }
  const tracks = upsertRemoteTracks(library, cfg, list);
  const trackIds = [...new Set(tracks.map((t) => t.id))];
  let pl = library.data.playlists.find((p) => p.sourceId === sourceId && p.remoteId === remoteId);
  if (!pl) {
    if (!name) { try { name = (await client.listPlaylists({ tracks: false })).find((p) => String(p.remoteId) === remoteId)?.name; } catch { /* name is cosmetic */ } }
    pl = { id: Library.remoteId(sourceId, 'pl:' + remoteId), name: String(name || 'Playlist').slice(0, 200), trackIds, sourceId, remoteId, folder: cfg.name, createdAt: Date.now() };
    library.data.playlists.push(pl);
  } else pl.trackIds = trackIds;
  library.markMetaDirty?.();
  library.changed('tracks');
  return { playlist: pl, tracks: trackIds.map((t) => library.getTrack(t)) };
}

/** Request info for streaming a remote track through our local proxy. */
export function remoteStream(library, track) {
  return clientFor(library, track.sourceId).streamRequest(track.remoteId, track);
}
export function remoteCover(library, track) {
  return clientFor(library, track.sourceId).coverRequest(track.remoteId, track);
}

export const safe = (s) => {
  const v = String(s || 'Unknown').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Unknown';
  return /^\.+$/.test(v) ? '_' : v.replace(/^\.+/, '_'); // no '.', '..' or hidden names
};
/** A file extension from a (server-controlled) string: 1-5 alphanumerics, else the fallback. */
export const safeExt = (e, fallback = 'mp3') => { const v = String(e || '').replace(/^\./, '').toLowerCase(); return /^[a-z0-9]{1,5}$/.test(v) ? v : fallback; };
const DONE_CAP = 200;
/** Largest file a media server may send for an offline copy (settings.downloadMaxMB, default 4 GiB). */
const downloadLimit = (library) => Math.max(1, Number(library.settings?.downloadMaxMB) || 4096) * 1024 * 1024;

export class DownloadManager {
  constructor(library, emit) {
    this.library = library;
    this.emit = emit;
    this.queue = [];
    this.active = new Map();
    this.done = [];
    this.concurrency = 2;
  }
  list() {
    return {
      queued: this.queue.map((q) => ({ trackId: q })),
      active: [...this.active.values()].map(({ trackId, received, total }) => ({ trackId, received, total })),
      done: this.done.slice(-50),
    };
  }
  enqueue(trackIds) {
    let n = 0;
    for (const tid of trackIds) {
      const t = this.library.getTrack(tid);
      if (!t || t.sourceType !== 'remote' || t.localPath || this.queue.includes(tid) || this.active.has(tid)) continue;
      this.queue.push(tid); n++;
    }
    this.pump();
    this.emit('downloads', this.list());
    return n;
  }
  cancel(tid) {
    this.queue = this.queue.filter((q) => q !== tid);
    this.active.get(tid)?.ctrl.abort();
    this.emit('downloads', this.list());
  }
  pump() {
    while (this.active.size < this.concurrency && this.queue.length) {
      const tid = this.queue.shift();
      const job = { trackId: tid, received: 0, total: 0, ctrl: new AbortController() };
      this.active.set(tid, job);
      this.run(job).then(
        (file) => this.done.push({ trackId: tid, ok: true, file }),
        (err) => this.done.push({ trackId: tid, ok: false, error: err.message }),
      ).finally(() => {
        if (this.done.length > DONE_CAP) this.done.splice(0, this.done.length - DONE_CAP); this.active.delete(tid); this.emit('downloads', this.list()); this.pump(); });
    }
  }
  async run(job) {
    const t = this.library.getTrack(job.trackId);
    const client = clientFor(this.library, t.sourceId);
    const req = client.downloadRequest(t.remoteId, t);
    const res = await fetch(req.url, { headers: req.headers || {}, signal: job.ctrl.signal });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    job.total = Number(res.headers.get('content-length')) || t.size || 0;
    const limit = downloadLimit(this.library);
    const tooBig = () => new Error(`Download is larger than the ${Math.round(limit / 1048576)} MB limit (downloadMaxMB)`);
    if (Number(res.headers.get('content-length')) > limit) { job.ctrl.abort(); throw tooBig(); }
    const ext = safeExt(req.ext, safeExt(t.format));
    const root = path.resolve(this.library.settings.downloadDir);
    const dir = path.join(root, safe(t.albumArtist || t.artist), safe(t.album || 'Singles'));
    if (!isInside(root, dir)) throw new Error('Refusing to download outside the download folder');
    await fs.promises.mkdir(dir, { recursive: true });
    const stem = `${t.trackNumber ? String(t.trackNumber).padStart(2, '0') + ' ' : ''}${safe(t.artist)} - ${safe(t.title)}`.slice(0, 200);
    // per-track temp file: two tracks with the same name never write the same .part
    const tmp = path.join(dir, `.${String(t.id).replace(/[^\w-]/g, '_')}.part`);
    if (!isInside(dir, tmp)) throw new Error('Refusing to download outside the download folder');
    let last = 0;
    const body = Readable.fromWeb(res.body);
    const meter = new Transform({
      transform: (chunk, encoding, callback) => {
        job.received += chunk.length;
        if (job.received > limit) return callback(tooBig());
        if (Date.now() - last > 250) {
          last = Date.now();
          this.emit('downloads', this.list());
        }
        callback(null, chunk);
      },
    });
    let file;
    try {
      await pipeline(body, meter, fs.createWriteStream(tmp));
      file = await uniqueName(dir, stem, ext);
      if (!isInside(root, file)) throw new Error('Refusing to download outside the download folder');
      await fs.promises.link(tmp, file).catch(async (e) => { // link fails if the name was taken meanwhile: never overwrite
        if (e.code === 'EEXIST') { file = await uniqueName(dir, stem, ext); await fs.promises.link(tmp, file); } else await fs.promises.copyFile(tmp, file, fs.constants.COPYFILE_EXCL);
      });
    } finally { await fs.promises.rm(tmp, { force: true }).catch(() => {}); }
    t.localPath = file;
    t.downloadedAt = Date.now();
    // Pick up any embedded tags we didn't get from the server (e.g. BPM/key written by other DJ software).
    try {
      const { readTags } = await import('./scanner.js');
      const tags = await readTags(file, { ffmpeg: this.library.media?.ffmpeg()?.path });
      t.codec = tags.codec; t.hasVideo = tags.hasVideo; t.needsTranscode = tags.needsTranscode;
      if (!t.bpm && tags.bpm) t.bpm = tags.bpm;
      if (!t.key && tags.key) t.key = tags.key;
      if (!t.duration && tags.duration) t.duration = tags.duration;
    } catch { /* ignore */ }
    this.library.markTrackDirty?.(t.id);
    this.library.changed('tracks', { track: t });
    return file;
  }
}

export function isInside(root, p) {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** `<dir>/<stem>.<ext>`, or `<stem> (2).<ext>`… when taken. */
export async function uniqueName(dir, stem, ext) {
  for (let i = 1; i < 1000; i++) {
    const f = path.join(dir, `${stem}${i > 1 ? ` (${i})` : ''}.${ext}`);
    try { await fs.promises.access(f); } catch { return f; }
  }
  throw new Error('Too many files with the same name');
}

export { addFile };
