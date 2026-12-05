# Third-party components

## rawler

`third_party/rawler` is a vendored copy of [rawler](https://github.com/dnglab/dnglab),
the RAW decoding library from the DNGLab project, licensed under the
**GNU Lesser General Public License, version 2.1**.

The copy is **modified**. The changes are limited to making the library run
under `wasm32-unknown-unknown` and are documented, with rationale, in
`third_party/rawler/LUMIERE-PATCHES.md`. In summary: calls to
`std::time::Instant::now()` used only for debug timing panic on that target and
aborted every CR3 decode in the browser, so they are compiled out for wasm.

As required by the LGPL, that directory remains under LGPL-2.1, its complete
corresponding source is distributed here, and the build scripts needed to
rebuild and relink it (`crates/rawcore/build.sh`) are included, so a recipient
can replace the library with a modified version of their own.

The rest of this project is licensed under GPL-3.0-or-later, which LGPL-2.1
section 3 expressly permits for a work that uses the library.

## Film and paper data

Characteristic curves, granularity figures and process data are derived from
manufacturer datasheets and published technical literature. Sources are cited
per stock in `web/src/film/SOURCES.md`, and values that are estimates rather
than published measurements are marked as such there.
