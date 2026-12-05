# Vendored rawler 0.7.2 — local patches

Source: crates.io `rawler-0.7.2` (LGPL-2.1, https://github.com/dnglab/dnglab),
wired in via `[patch.crates-io]` in the workspace `Cargo.toml`.

Changes relative to the published crate:

1. `data/testdata/` removed (12 MB of decoder test fixtures; not used by the
   library build or by this workspace).
2. wasm32 time fix — `std::time::Instant::now()` panics on
   wasm32-unknown-unknown ("time not implemented on this platform"), which
   aborted every CR3 decode in the browser (RuntimeError: unreachable). The
   affected call sites are debug-log timing only, and are now compiled out
   with `#[cfg(not(target_arch = "wasm32"))]`:
   - `src/decompressors/crx/decoder.rs` (CR3/CRX decode — the actual crash)
   - `src/imgop/sensor/bayer/ppg.rs` (defensive, same pattern)
   - `src/imgop/sensor/xtrans/xtrans_fast.rs` (defensive, same pattern)

Native (non-wasm) builds are unchanged, timing logs included.
