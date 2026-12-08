## OpenDJ — free, open-source DJ software

Mix on 2 or 4 decks with your own music from local folders, USB sticks, NAS shares and your Plex, Jellyfin, Emby, Subsonic/Navidrome or MediaMax server. OpenDJ runs as a desktop app on Windows, macOS and Linux, or as a self-hosted web app.

### Download
| System | File |
|---|---|
| Windows 10/11 (most PCs) | `OpenDJ-Setup-<version>-x64.exe`, or `OpenDJ-Portable-<version>.exe` (no install) |
| Windows on ARM | `OpenDJ-Setup-<version>-arm64.exe` |
| Windows, not sure which | `OpenDJ-Setup-<version>.exe` (works on both, larger download) |
| macOS, Apple Silicon (M1–M4) | `OpenDJ-<version>-mac-arm64.dmg` |
| macOS, Intel | `OpenDJ-<version>-mac-x64.dmg` |
| Linux, any distro | `OpenDJ-<version>-linux-x86_64.AppImage` (or `-arm64.AppImage`) |
| Debian / Ubuntu / Mint | `OpenDJ-<version>-linux-amd64.deb` (or `-arm64.deb`) |
| Fedora / openSUSE | `OpenDJ-<version>-linux-x86_64.rpm` (when present) |
| Android phone / tablet | `OpenDJ-<version>-android-debug-signed.apk` (test build, see below) |
| NAS / server | Docker: see *Run as a web app* in the README |

**First launch:**
- The builds are not code-signed yet.
- **Windows:** choose *More info → Run anyway*.
- **macOS:** right-click the app → *Open*.
- **Linux AppImage:** `chmod +x` the file, then run it.

**Check your download:** `SHA256SUMS.txt` lists the checksum of every file (`sha256sum -c SHA256SUMS.txt --ignore-missing`). Security problems: please report them privately, see `SECURITY.md`.

### New in 0.7.2
- **Smooth bass swap (new default).** In Automix blends, the two basslines now cross along a gentle curve centred on the phrase line. The curve covers an eighth of the blend: at least a beat, at most 4 bars. The deck giving up its bass keeps a little sub (-24 dB), so it is not a full kill. The headphone preview and set export play the same swap. The old one-move swap is still available: *Settings → Automix → Bass swap → Club*.
- **Mid and high EQ moves keep running during the bass swap.** Before, holding one EQ band during the swap froze all three.
- **Fader curves follow the real swap point.** When the swap point moves during a blend, the fader curves are rescheduled to match it.
- **A track no longer starts a bar late.** A clock reading taken a few milliseconds before a bar line used to start the incoming track a whole bar late. It now counts as on the line.
- **Smarter transition planning.**
  - At least 10 s of the incoming track now plays after a blend.
  - Long beat-matched blends are less likely when a beat grid is uncertain.
  - Choosing the next track now also weighs loudness jumps, silence and big brightness changes where the two tracks meet. These reasons show in the explanation.
- **Plan checks and transition reports.**
  - Every planned transition is checked for tempo stretch (6 % for blends, 8 % for short swaps), length and level automation. In the set export, a plan that fails these checks becomes a cut, and the reason is recorded.
  - Every live transition records a report: when it started compared with its plan, how far off the bar it started (in ms), and any fallback with its reason.
- **For developers:** `scripts/eval-transitions.mjs` measures how planned transitions score across a library: phrase alignment, bass clash, key clash, energy step and vocal clash. It can compare two variants. `scripts/ab-transitions.mjs` renders blind A/B pairs of transitions and scores your answers.

### New in 0.7.1
- Fixed building the mobile apps on Windows: `npm run mobile:sync` and `npm run mobile:android` no longer fail with `spawnSync npx.cmd EINVAL` on current Node versions.
- Updated vulnerable archive and glob dependencies in the build tooling.

### New in 0.7.0
- The native apps now use Capacitor 9. Android requires Android 8.0 (API 26) or newer. iOS continues to support iOS 16 and newer.
- Updated the audio metadata reader to music-metadata 13.0.3 across desktop and mobile.

### New in 0.6.9
- Updated the desktop runtime to Electron 45.5.0 and the GitHub release publishing action to 3.0.5.

### New in 0.6.8
- **Updated audio metadata parsing and security dependencies.** Updated `music-metadata` to `12.8.2` (with a rebuilt mobile vendor bundle) for improved ASF/Vorbis/MP4 audio tag parsing, and updated `cross-spawn` to `7.1.2` to address Windows command- and argument-injection advisories (`GHSA-w3gc-668g-rf8f`, `GHSA-ghv9-86vm-4v8m`, `GHSA-m6qr-m48x-3xhh`).

### New in 0.6.7
- **Fixed regressions in MCP remote control, DVS needle lift, and Automix transition preview.** Enabling MCP after launch now registers and receives commands on the shared SSE stream; lifting the DVS needle reliably stops deck playback once velocity drops to zero; and the Automix transition preview playhead tracks live position again.
- **Fixed idle audio suspend edge cases, media-server config cache keys, and LibraryUI row patches.** Idle `AudioContext` suspension now respects active microphone, hot-cue previews, and sampler pads with a 2-minute grace window; `Channel.setActive()` isolates each audio-node connect/disconnect; `Deck` releases `onsetCurve` decode buffers cleanly; remote media-server config changes invalidate cached providers properly; and `LibraryUI` row updates now patch duplicate and cloned session rows reliably.

### New in 0.6.6

- Fixed frozen waveforms, BPM displays and clocks on visible decks in desktop and compact landscape layouts.
- Cached tracks can play while optional analysis loads, and master selection stays with a ready deck.

### New in 0.6.5
- **Full-stack resource optimization (lower RAM, CPU, GPU/VRAM, disk I/O, and ~90 MB smaller installers).** Split heavy per-bar analysis (`barFeatures` / `tempoMap`) into an on-demand SQLite `track_analysis` table with slim `/api/tracks?slim=1` payloads, persistent SQLite prepared statements, gzip + `ETag`/`304` HTTP caching, bounded cover-art LRU caching, multiplexed SSE events, and 60 s throttled `library.json` mirroring. Native AI stem separation now streams FFmpeg PCM via temp files (~6 MB RAM instead of multi-GB on long mixes), skips redundant GPU warm-up checks, caches STFT inverse envelopes, disposes ONNX tensors promptly, and releases raw model buffers after load.
- **Zero-GC audio thread, demand-driven idle power savings, and smoother UI.** Eliminated audio-thread scratch allocations and trig/exp hotspots across `DeckProcessor`, FX worklets, phase vocoder, DVS timecode, and the PCM recorder; added FFT-based BPM autocorrelation, 10 s idle `AudioContext.suspend()`, and dynamic Electron background throttling tied to playback/Gig Mode. Fixed Scratch View platter VRAM leaks, dirty-checked 1080p karaoke overlay uploads, capped video/UI frame rates and paused them when hidden, reduced AutoMix queue planning from O(K²) to O(K) with targeted LibraryUI row patches and lazy loading for Video, Sampler Catalog, and CDJ Export, and trimmed unused `onnxruntime-web` bundles from desktop packages.

### New in 0.6.4
- **Drastically lower RAM, CPU, and network usage during Automix and large-library browsing.** Stopped auto-prefetching AI stems when stem transitions are disabled, lowered the ONNX stems child idle timeout from 10 minutes to 90 seconds, capped default ONNX CPU threads, and released raw decode/PCM buffers immediately. Capped Smart/Live Automix background pre-analysis batches (12 remote / 24 local), isolated background decodes on a short-lived `OfflineAudioContext` with >20 min / >100 MB auto-analysis guards, recycled the analysis worker every 8 tracks, reused `detectBpm()`'s low-band onset envelope in elastic grid detection, halved vocal-VAD FFT work, and bounded bar features to 96 blocks. Cached the projected 73k+ track dataset inside `library-view-worker.js` with zero-copy `Int32Array` index transfers, capped active UI repaints to 60 fps and VU meters to 30 fps, added an O(1) cache fast path to `AutoMix.nextTransition()`, and enabled 24-hour browser caching for proxied Plex/media-server artwork.
- **Fixed beat sync drift and half/double-time misalignment (e.g. 88 ↔ 176 BPM).** Made `Deck.alignPhase()`, `AutoMix` phase keeping (`phaseErrorSeconds`), Automix beat-offset/length math, and the deck phase meter half/double-time aware (`1×`, `2×`, `0.5×`); eliminated 3–15 ms worklet IPC lag on sync `play()`; added a continuous 4 Hz manual beat-phase & elastic `tempoMap` keeper in `Engine.tick()` that respects manual jog/bend nudges; and fixed `detectBpm()`'s `fold96` rightward BPM bias (+ parabolic sub-bin beatgrid offset interpolation) along with false-positive elastic grids on steady tracks with breakdowns.

### New in 0.6.3
- **Fixed desktop freezes (`Not Responding`) and Automix stalls on very large libraries (50,000+ tracks).** Fixed an ordering bug in `Library.updateTrack()` that triggered a full SQLite `replaceAll` instead of an incremental write on every analysed track, and keyed `tracks_fts` by `tracks.rowid` to replace O(N²) FTS5 table scans with O(log N) updates (a single track flush on 73k tracks drops from ~15 minutes to ~19 ms; existing `library.db` files migrate automatically on launch).
- **Incremental single-track sync instead of full-library reloads.** Track analysis, play-count updates, stem readiness, and downloads now push targeted single-track SSE updates merged in-place in O(1) rather than reloading the entire `/api/tracks` collection over HTTP.
- **Fast Smart Mix, Live Automix, and Suggestions at 70k+ scale.** Bounded candidate pools in `smartMix()` and `liveNext()`, added bounded top-K pre-selection to `suggestNext()`, throttled analysis-driven suggestion refreshes, cached banned-track lookups, and fixed `_startAutomix` to poll only the queued 60-track analysis batch.
