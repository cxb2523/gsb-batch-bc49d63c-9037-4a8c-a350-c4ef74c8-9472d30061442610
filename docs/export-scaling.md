# lumiere — large-format export (phase 4 export track, v0.4.0)

Problem: monolithic export peaks at ~1 GB wasm + ~1 GB JS + >2 GB VRAM for a
full-res 16-bit export of a 45-60 MP file; browsers kill it or the VRAM guard
refuses. Requirement: full-resolution PNG-16/TIFF-16 export of the largest
current sensors (100 MP+) within ordinary memory limits.

## Design: banded render + streaming encode

Nothing ever materializes the full output image:

1. **Global low-frequency fields first.** The halation pyramid is computed
   ONCE for the whole frame at a capped resolution (scene pass rendered at
   <= 2048 long edge — halation is low-frequency by nature, this matches what
   the preview shows). Bands sample it with global UVs, so banding cannot seam
   the halation. The adjacency field has small support (~radius px) and is
   computed per band inside the padding margin.
2. **Band render.** exportRender becomes a session:
   `exportBegin(source, state, film, opts)` uploads the source texture once
   and returns `{width, height, bandRows, bandCount}`;
   `exportRenderBand(i)` renders output rows [i*bandRows, ...) into a
   W x (bandRows + 2*pad) target (pad = max spatial support: adjacency radius
   + resample margin, >= 64), reads back only the band, returns Uint8Array or
   Uint16Array rows; `exportEnd()` frees everything (also on any throw).
   Band height chosen so per-band VRAM stays under ~256 MB; source texture is
   the only full-frame GPU allocation (RGBA32F, unavoidable for precision —
   the VRAM budget check now only needs to cover source + one band).
3. **Streaming encoders in wasm** (contract section 2 v0.4):
   `encode_begin(format, w, h, bit_depth, quality) -> session`,
   `encode_rows8/16(session, rgba, rows)`, `encode_finish(session) -> bytes`,
   `encode_abort(session)`. PNG streams scanlines through png::StreamWriter
   into the compressed buffer; TIFF writes strips (RowsPerStrip = band);
   JPEG accumulates RGB8 rows internally (8-bit full-frame RGB is the one
   acceptable buffer, ~3 B/px) and encodes at finish. Peak wasm memory:
   resident source pixels + one band + the compressed output.
4. **JS orchestration** (export module): for each band — renderBand,
   quantize if 16-bit, encode_rows, release the view; yield to the event loop
   between bands and report progress ("Band 7/23") through the busy overlay;
   abort cleanly on the load-generation guard.
5. **Border framing** becomes row-synthesis: top/bottom border rows are
   generated directly; left/right padding is prepended/appended per band row
   before encoding. No full-image compositing buffer.

## Acceptance (harness)

- Banded output is bit-identical (8-bit) / within 1 LSB (16-bit, dither) to
  the monolithic path on a medium image where both fit — proves no seams from
  banding, including with rotation, adjacency, grain and halation active.
- A synthetic large export (upscaled source or high-MP DNG, >= 80 MP) exports
  full-res PNG-16 and TIFF-16 successfully with wasm memory growth < 400 MB
  over resident and no VRAM budget refusal.
- Abort mid-export leaves no leaked GPU resources or wasm sessions.
- Progress events observed during a multi-band export.
