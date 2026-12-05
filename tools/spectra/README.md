# tools/spectra — the film module's spectral colour generator

Offline. Nothing here ships to the browser; it writes
`web/src/film/spectra.js`, which is plain data.

```
node tools/spectra/generate.mjs           # regenerate spectra.js
node tools/spectra/generate.mjs --check    # fail if the committed file is stale
```

`--check` is the CI-shaped invocation: it regenerates into memory and exits
non-zero on any difference, so the committed data can never drift from the
dataset it was derived from.

## What it does

1. `cie.mjs` — the CIE 1931 2° observer and the D65/D50 relative SPDs on the
   published 10 nm grid, Planckian sources, RGB↔XYZ derivation from primaries,
   CIE Lab and ΔE\*ab, Bradford adaptation, and the Mallett-Yuksel-style
   spectral upsampling solver (projected gradient with a per-wavelength simplex
   projection, so non-negativity and sum-to-one are exact).
2. `film-spectra.mjs` — the film data: layer spectral sensitivities per
   emulsion family, image-dye densities split into their principal band and
   their unwanted absorption (which is what lets the orange mask be modelled
   rather than tinted), RA-4 paper sensitivities and dyes, ISO 5-3 Status M/A
   read filters, and the emulsion-pack transmittance that colours halation.
3. `generate.mjs` — integrates all of it and emits, per stock, the taking
   matrix, the rendering matrix, the derived panchromatic weights for
   monochrome stocks, and the per-layer halation weights.

It imports `FILM_STOCKS` from `web/src/film/index.ts` (node strips the types)
so the characteristic curves have one home. `index.ts` imports `spectra.js` for
data only, so the cycle is inert — but `spectra.js` has to exist, and it is
committed for exactly that reason.

## Why `.js` and not `.ts`

The frozen `web/tsconfig.json` enables neither `allowImportingTsExtensions` (so
`index.ts` cannot write `'./spectra.ts'`) nor anything that would let node
resolve an extensionless `'./spectra'` under type stripping, which the film
selftest runs on. A `.js` module with JSDoc types satisfies tsc (`allowJs`),
vite and node alike.

## Sanity checks it prints

The white points it derives from its own tables, against the published values:

| illuminant | derived        | published        |
|------------|----------------|------------------|
| D65        | 0.3127, 0.3291 | 0.3127, 0.3290   |
| D50        | 0.3457, 0.3586 | 0.3457, 0.3585   |
| A (2856 K) | 0.4476, 0.4075 | 0.4476, 0.4074   |

and the spectral basis error at the Rec.709 primaries (5.64 / 3.91 / 0.37
ΔE\*ab — not zero, because the primaries sit on the edge of the reflectance
gamut and no non-negative decomposition reaches them).

Everything else is verified against the running module in
`web/src/film/selftest.ts` section 8, and written up in
`web/src/film/SOURCES.md`.
