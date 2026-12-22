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

### New in 0.7.6
- **Automix: the playing track no longer cuts out as a mix starts.** Now and then the outgoing track went silent the moment a transition began and stayed silent until it ended, or the incoming track could come in at full level at once instead of fading in. The cause was a timing race in how fader moves were handed to the browser's audio engine; a stress test hit it in about 3 of 100 fades. Fader and bass-swap moves are now scheduled differently, and the same test no longer finds a single faulty fade.

### New in 0.7.5
- **Security and dependency updates.** The mobile app moves to Capacitor 9.2.0, which only accepts native bridge calls from the app's own main frame (security fix GHSA-7h4g-wwcm-g79w), frees the Android WebView when the app is closed and rounds safe-area insets up instead of cutting them off. The file picker and keep-awake plugins move to their Capacitor 9 releases (9.0.0); on Android, picked files are now read off the main thread.
- The desktop app moves to Electron 45.7.0 (fixes backported from Chromium, V8, ANGLE, Skia and WebRTC, and faster script loading from the code cache).
- Tag reading moves to music-metadata 13.5.1: compressed ID3v2 frames and frames with a group identifier are read, a FLAC file with a malformed picture is no longer rejected, and when an MP3 has several ID3v2 tags of the same version the last one wins.
- The test tooling moves to Playwright 1.66.0 and CI to softprops/action-gh-release 3.0.6. No features change.

### New in 0.7.4
- **Dependency updates.** Tag reading moves to music-metadata 13.1.0, which fixes several metadata cases: headerless VBR MP3s no longer show up as CBR, E-AC-3, FLAC, Opus and AC-4 audio inside MP4 files is recognised, short APEv2 tags are no longer mistaken for ID3v1, and Ogg Vorbis durations are found faster.
- The mobile app moves to Capacitor 9.1.1 (bug-fix release), the test tooling to Playwright 1.65.2 and CI to actions/setup-node 7.2.0. No features change.

### New in 0.7.3
- **AI beat detection (optional).** Turn on *Settings → Library → AI beat detection* and OpenDJ downloads the Beat This! model (about 83 MB, MIT licence, checked by SHA-256). The model finds the beats and the downbeats ("1") of every track, and the analysis uses them to fix:
  - half or double tempo (drum & bass read as 86 instead of 172 BPM);
  - a beat grid sitting on the off-beat;
  - the bar phase, so phrases, mix points and auto cues start on the real "1" (hip-hop and other tracks without a clear 4/4 kick).
- Tracks analysed before are checked in the background. When the model agrees with a track's grid, nothing changes; when it doesn't, the track is analysed again. Grids you locked are never changed.
- The model runs on the OpenDJ server (desktop app, web server, Docker) with ONNX Runtime, one track at a time at low priority; deck loads never wait for it. On our test tracks it took 6–12 s per track on the CPU and put the grid and "1" right on 24 of 24 tracks, against 18 of 24 without it. It is not available in the mobile app.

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
