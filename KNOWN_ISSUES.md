# Known Issues

Findings from an independent pre-release audit (code, specs, security, README visuals). Nothing here is fixed yet. Items are ranked by severity. The older optimization backlog lives in [TODO.md](./TODO.md).

Line numbers refer to the commit this file was written against and may drift.

## Blockers (fix before a public release)

- [x] **B2. Malformed `file://` URI can hang the MCP host.** Fixed: paths are parsed through a non-throwing `toLocalPath()`, and every RPC handler failure now returns a JSON-RPC `-32603` error. Covered by `npm test`.
  - `fileURLToPath()` runs outside any `try/catch` in `registerAndDescribePaths` (`src/server.mjs` ~L401-403) and `open_modal` (~L867). A URI like `file://tmp/out.mp4` throws synchronously.
  - `dispatch()` (~L964-979) logs the error to stderr but never sends a JSON-RPC error response, so the host waits forever.
  - Fix: wrap path parsing in `try/catch`, and have `dispatch().catch()` reply with `{ error: { code: -32603 } }` for the request `id`.
- [x] **B3. README screenshots don't match the real UI.** Decided to keep the current images as-is; they are accepted as representative of the Antigravity look. Original notes below for reference.
  - `hero-antigravity-chat.jpg`: video and audio are side by side (real layout stacks them), both show as playing, the inline portrait video shows `0:08 / 0:18` (real UI shows only `0:08`), `peek` thumbnails sit inside the "Thought" row, and the composer shows an internal model name.
  - `showcase-gallery.jpg`: the prompt and peek row show 4 frames but the strip shows 3, and the reply mentions `peek` under a `default` strip.
  - `hero-lightbox.jpg`: shows macOS window controls while demonstrating the Linux-only GTK4 overlay.
  - `showcase-waveform.jpg`: bars are full width, but `ui.html` caps `.mp-audio-bar` at 360px.
  - Fix: regenerate from the real `ui.html` rendered in a headless browser, or use real screenshots.

## Should fix before public release

- [ ] **S1. HTTP server headers (`src/server.mjs` ~L237-245).**
  - Add `Access-Control-Allow-Private-Network: true` so hosts on `https://` sandbox origins can fetch from `127.0.0.1`.
  - Add `X-Content-Type-Options: nosniff` and a sandbox CSP on SVG responses.
  - Reuse `commonHeaders` in `resolveModalClose` and `flushAllModalWaiters`.
- [ ] **S2. Native modal fails silently without GTK media support (`src/modal.py`).**
  - README lists `gstreamer1.0-gtk4` for Debian/Ubuntu, but `Gtk.MediaFile` needs `libgtk-4-media-gstreamer` plus codec plugins.
  - `modal.py` reports ready even when media or image loaders are missing, so users see a blank dark window. Handle `notify::error` on the media file, and check that the image pixbuf loaded before reporting `modalOpened: true`.
- [ ] **S3. Reliability bugs currently in `TODO.md` that are small to fix:**
  - `modal.py` is spawned with an unread stderr pipe, which can freeze the overlay once the 64 KB buffer fills. Use `stdio: ['pipe', 'pipe', 'ignore']`.
  - `playBtn.innerHTML` is rewritten every frame during playback, which can drop clicks on the pause button.
  - `postMessage` handler doesn't check `event.source === window.parent`, and `pendingRpc` has no timeouts.
- [ ] **S4. `open_modal` skips the media registry and accepts relative paths.** It opens any media file on disk, and both it and `preview_media` resolve relative paths against the server's working directory. Require absolute paths and check the registry.
- [ ] **S5. `Range` parsing returns `206` for invalid ranges (`src/server.mjs` ~L307-334).** `bytes=-0` and `bytes=10-abc` serve the whole file instead of `416`. Validate with `/^(\d*)-(\d*)$/` first.
- [ ] **S6. Video scrubber and fallback modal edge cases (`src/ui.html`).**
  - `.mp-vscrub` has no `pointercancel` handler or `touch-action: none`, so a cancelled gesture can leave it stuck in drag mode.
  - The inline fallback modal hardcodes `max-height: 676px` and clips when the host iframe is shorter than ~720px.
- [ ] **S7. Misc robustness.**
  - No `error` handlers on `<video>`, `<audio>`, or `<img>`, so unsupported codecs fail silently.
  - The 1500 ms native-modal startup timeout permanently disables the modal on a slow cold start. Raise it and don't latch.
  - On macOS and Windows, every click makes a pointless `open_modal` RPC. Pass a `nativeModalSupported` flag in the boot config.
  - Double-clicking a video toggles play twice, and rapid clicks can fire duplicate `open_modal` calls.
- [ ] **S8. Tool schema and agent rule.**
  - `preview_media` schema description omits `.m4v`, `.mkv`, `.opus`, `.aac`, `.jpeg`, `.avif`, and `file://` URIs.
  - `rules/AGENTS.md` should scope `peek` to render and media verification, and mention that the tool schema is lazy-loaded.

## Nice to have

- [ ] Handle `ui/notifications/tool-input` so the view can re-hydrate through `resolve_media` when the result is too large or missing, show the text of error results, and guard against interleaved renders.
- [ ] Pause other players when one starts.
- [ ] Only default `WAYLAND_DISPLAY` to `wayland-0` when no `DISPLAY` is set and the socket exists.
- [ ] Packaging: reconcile `package.json` name and `bin` with the README (or mark `private`), add `author`/`repository`/`homepage`, and note absolute `node` paths for GUI hosts on macOS.
- [ ] `test/smoke.mjs`: add per-RPC timeouts and wait for the child to exit so a hang fails fast.
- [ ] Remove the unlabeled dashed gridlines in `assets/readme/tokens-*.svg`, since the bar lengths aren't on a linear or log scale.
- [ ] Remaining `TODO.md` items: Broadcast WAV chunk walking, JPEG/WebP/GIF dimension probing, EXIF orientation and zoom filtering in `modal.py`, cached `ui.html` and async `stat`.

## Verified good

- Plugin manifest, `mcp_config.json`, `rules/AGENTS.md`, and `logo.svg` follow the Antigravity plugin spec.
- MCP Apps protocol handling (`ui://` resource, `_meta.ui`, visibility, CSP, initialize handshake, theming) is compliant.
- No personal paths, emails, or EXIF metadata in source files, SVGs, or JPEGs.
- HTTP server binds to `127.0.0.1` only, uses a random per-session token and a registry for `/media/*`, and WAV peak extraction reads a bounded amount of data.
