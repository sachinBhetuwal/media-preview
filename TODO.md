# Engineering Backlog & Planned Optimizations

> See also [KNOWN_ISSUES.md](./KNOWN_ISSUES.md) for the full pre-release audit, ranked by severity.

Tracked cleanups, edge-case fixes, and performance optimizations for upcoming releases.

## High Priority (Reliability & Leaks)

- [ ] **Prevent `modal.py` `stderr` pipe deadlock (`src/server.mjs`)**
  - `modal.py` is currently spawned with `stdio: ['pipe', 'pipe', 'pipe']`, while `child.stderr` is never read. If GTK4, GStreamer, or Mesa/Wayland emits >64 KB of warnings over a long session, `modal.py` can block on `stderr.write()`.
  - **Plan:** Switch `stdio[2]` to `'ignore'` (or attach `child.stderr.resume()` in non-debug mode).

- [ ] **Guard `postMessage` origin/source and add RPC request timeouts (`src/ui.html`)**
  - Verify `event.source === window.parent` in the `window.addEventListener('message', ...)` handler.
  - Add a timeout on `rpcRequest()` entries in `pendingRpc` so unanswered host calls cannot accumulate in memory.

## Performance & Rendering Polish

- [ ] **Eliminate 60fps DOM churn during playback (`src/ui.html`)**
  - `syncVideoUi()` currently assigns `playBtn.innerHTML = paused ? PLAY_SVG : PAUSE_SVG` on every `requestAnimationFrame` tick (`60fps`), re-parsing SVG nodes continuously and risking detached click targets when `mousedown`/`mouseup` straddle a frame.
  - `paintWaveProgress()` iterates and updates styles/classes on all 72 `.mp-wave-bar` elements every frame even when the active bar index has not changed.
  - **Plan:** Track previous `paused` state and previous active bar index/fraction so only changed DOM nodes are touched.

- [ ] **Cache booted `ui.html` in memory & switch HTTP Range `stat` to async (`src/server.mjs`)**
  - Cache the `/*__MEDIA_SERVER_BOOT__*/`-injected HTML string once per server boot (bypassing cache only when `MEDIA_PREVIEW_DEV=1` is set).
  - Replace redundant `existsSync()` + `statSync()` pairs with a single `fs.promises.stat()` in the HTTP `206 Partial Content` handler so video scrubbing never blocks stdio RPCs.

## Format & Media Edge Cases

- [ ] **Support large metadata headers in `probeWavInfo()` (`src/server.mjs`)**
  - Walk RIFF chunk headers (`bext`, `iXML`, `LIST`, `JUNK`, `PAD `) using 8-byte `readSync` hops instead of only inspecting the first 4 KB buffer, so Broadcast WAV / DAW exports still get `< 1 ms` server-side peak extraction.

- [ ] **Probe `.jpg`, `.webp`, and `.gif` dimensions on the server (`src/server.mjs`)**
  - Add lightweight header parsers for JPEG (`SOF0`/`SOF2`), WebP (`VP8 `/`VP8L`/`VP8X`), and GIF (`6..10` bytes) alongside `probePngDimensions()` to prevent portrait layout shift before `img.onload`.

- [ ] **Apply EXIF orientation & adaptive zoom filtering in GTK4 lightbox (`src/modal.py`)**
  - Call `pixbuf.apply_embedded_orientation()` after `GdkPixbuf.Pixbuf.new_from_file()` so portrait camera/phone JPEGs with EXIF rotation tags render upright.
  - Use `cairo.FILTER_BEST` when downscaling high-res images and `cairo.FILTER_NEAREST` when zoomed in (`>= 4×`) for pixel inspection.
