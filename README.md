# Inline Media Preview (`mcp-media-preview-app`)

Zero-dependency **MCP App** plugin that brings native-feeling **inline 9:16 & 16:9 video players**, **interactive 72-bar waveform audio players**, and **smart image previews + desktop lightboxes** directly into AI chat streams (Google Antigravity, Claude Desktop, and any SEP-1865 `ext-apps` host).

## Why?

Most AI coding and creative environments render local `.mp4`, `.wav`, and `.png` outputs as text file pills instead of playable inline widgets—and embedding base64 media inside HTML artifacts burns massive context tokens or trips iframe CSP rules.

`mcp-media-preview-app` solves both:
- **Near-zero token overhead:** Streams local files straight from `127.0.0.1` (guarded by a per-session random token) into the MCP App iframe with HTTP `206 Partial Content` range support so scrubbing works instantly on large videos. Media bytes and HTML never enter LLM context.
- **9:16 & 16:9 aware video:** Vertical Shorts and widescreen renders auto-fit cleanly inside inline chat height caps with a minimal overlay scrub bar and fullscreen modal handoff that syncs playback timestamp and play/pause state on minimize.
- **Interactive 72-bar audio waveforms:** Samples 72 normalized peak bars directly from RIFF PCM/float WAV files in `< 1 ms` with bounded memory, and automatically decodes compressed formats (`.mp3`, `.m4a`, `.ogg`, `.opus`, `.aac`, `.flac`) via WebAudio in the client.
- **Three-tier image presentation:** Automatically renders a showcase card for a single image, a compact gallery strip for multiple images, or tiny right-aligned micro-thumbnails (`mode: "peek"`) when an agent silently inspects intermediate frames while working.
- **Native Linux GTK4 lightbox + universal fallback:** On Linux desktops with GTK4 (`python3-gi`), clicking an image or maximizing a video opens a frameless translucent desktop overlay outside the chat iframe (with scroll/pinch zoom, drag pan, and keyboard navigation). On macOS, Windows, or Linux without GTK4, it falls back automatically to an in-iframe modal.
- **Session-resilient & zero npm dependencies:** Includes an app-only (`0`-token) `resolve_media` re-binding tool so reopening historical chats on a new localhost port seamlessly re-hydrates players, built purely on Node.js (`>= 18`) standard library.

---

## Install in Google Antigravity

Clone this repository directly into your Antigravity plugins folder:

```bash
git clone https://github.com/JustBipin/media-preview.git ~/.gemini/config/plugins/media-preview
```

Antigravity discovers `plugin.json`, `mcp_config.json`, and `rules/AGENTS.md` automatically—no build step or `npm install` needed. Manage or toggle it anytime on the Customizations page (`customization://media-preview`).

### Optional: Native Desktop Overlay on Linux
For the frameless desktop lightbox/video overlay outside the chat pane on Linux (Wayland/X11), ensure PyGObject + GTK4 (and the GTK4 GStreamer sink for video playback) are installed:
- **Ubuntu / Debian:** `sudo apt install python3-gi gir1.2-gtk-4.0 gstreamer1.0-gtk4`
- **Fedora:** `sudo dnf install python3-gobject gtk4 gstreamer1-plugin-gtk4`
- **Arch Linux:** `sudo pacman -S python-gobject gtk4 gst-plugin-gtk4`

*(If unavailable, the plugin automatically uses its built-in inline modal.)*

## Install in Any MCP Apps Host (`mcp_config.json`)

```json
{
  "mcpServers": {
    "media-preview": {
      "command": "node",
      "args": ["/absolute/path/to/media-preview/src/server.mjs"]
    }
  }
}
```

## Tool Reference

### `preview_media`
- `paths` (`string[]`, required): Absolute paths (or `file://` URIs) to local media files:
  - **Video:** `.mp4`, `.m4v`, `.webm`, `.mov`, `.mkv`
  - **Audio:** `.wav`, `.mp3`, `.ogg`, `.opus`, `.m4a`, `.aac`, `.flac`
  - **Image:** `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`, `.avif`
- `mode` (`"default" | "peek"`, optional): `"default"` renders full inline players/cards/strips; `"peek"` renders tiny right-aligned micro-thumbnails for silent intermediate frame checks.
- `loop` (`boolean`, optional): Loop video or audio playback (ideal for seamless Short loop checks). Defaults to `false`.
- `autoplay` (`boolean`, optional): Autoplay on load (muted on video per browser policy). Defaults to `false`.

## Smoke Test

```bash
npm test
```

## License

MIT
