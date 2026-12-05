# Inline Media Preview Rules

When the `media-preview` plugin is active (`preview_media` tool available):
- **Silent inspection checks (`mode: "peek"`):** Whenever you call `read_file` on `.png`, `.jpg`, or `.webp` inspect sheets/frames during an intermediate step (checking your own renders while working), call `preview_media` with `mode: "peek"` in the **same parallel tool batch**. This renders tiny right-aligned thumbnails beside the step row so the user can see what you checked without cluttering chat.
- **Presenting outputs to the user (`mode: "default"` / omitted):**
  - **Single image** (e.g. a cover or hero still): pass 1 path (`paths: [img]`) so it renders at showcase card size.
  - **Image collection** (multiple stills/frames): batch them in one call (`paths: [img1, img2, ...]`) so they render as a thumbnail row.
  - **Audio / Video:** call `preview_media` whenever handing off `.wav`, `.mp3`, `.mp4`, or `.webm` outputs, and still include the clickable `[basename](file:///abs/path)` link in your text reply.
