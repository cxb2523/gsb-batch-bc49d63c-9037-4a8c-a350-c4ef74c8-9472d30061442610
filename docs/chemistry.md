# lumiere — development chemistry model (phase 2 design, v0.2.0)

Extends the film block with a physically grounded model of the development process
itself: developer choice, time/temperature kinetics, agitation, push/pull,
cross-processing and bleach bypass. Almost everything bakes into the existing
`FilmRuntime` LUTs at build time; the GPU gains exactly two features (adjacency
pass, silver-retention blend).

## EditState extension (applied to types.ts when phase 2 starts)

```ts
process: {
  developer: DeveloperId | null; // null = stock's standard process; B&W stocks only
  pushStops: number;             // -2..+3, 0 = box-speed development time
  tempC: number | null;          // null = process standard (20 B&W, 37.8 C-41, 38 E-6)
  agitation: 'continuous' | 'standard' | 'reduced' | 'stand';
  crossProcess: 'none' | 'e6-in-c41' | 'c41-in-e6';  // color stocks only
  bleachBypass: number;          // 0..1 silver retention; color stocks only
}
```

`DeveloperId`: `d76 | d76-1+1 | xtol | rodinal-1+25 | rodinal-1+50 | hc110-b |
ilford-ddx | rodinal-stand-1+100`. Each has a `DeveloperProfile` in the film
module: `{ gammaRate, solvency, acutance, compensating, fogRate, speedShiftStops }`.

## Physics, applied at LUT build time (film module)

- **Development kinetics.** Density buildup saturates: `gamma(t_eff) =
  gamma_inf * (1 - exp(-k * t_eff))` with `t_eff = t_std * pushFactor *
  arrhenius(tempC)` (rate roughly doubles per 9 °C). Push +N stops uses the
  manufacturer push-time convention: gamma rises ~0.10-0.14/stop (B&W), fog rises
  0.02-0.04/stop, grain multiplier grows, and shadow speed gains only ~0.3 stop per
  pushed stop — midtones/highlights lift, shadows stay thin (the authentic pushed
  look; pushing must NOT behave like an exposure slider).
- **Developer character.** `solvency` (D-76 stock, XTOL high; Rodinal zero) shrinks
  effective grain sigma and slightly softens acutance; dilute/acutance developers do
  the opposite. `compensating` (dilution- and agitation-driven) applies a soft
  highlight-dependent gamma reduction above a knee (local exhaustion): stand
  development is the extreme.
- **Agitation.** Scales both `compensating` and adjacency:
  continuous 0.3x, standard 1x, reduced 2x, stand 4x.
- **Adjacency (Mackie lines).** Developer exhaustion diffusion. Runtime gains
  `adjacencyAmount` (developer.acutance × agitation factor, 0 disables) and
  `adjacencyRadiusPx` (diffusion length ~150 µm on film, scaled through the film
  format exactly like grain size). GPU applies `D' = D + amount * (D - blur_r(D))`
  in the density domain using a dedicated small blur of the density proxy.
- **Cross-processing.** e6-in-c41: substitute steeper curves (gamma ×~1.35), hard
  shoulder retained, per-layer toe/shoulder logE shifts of opposite sign
  (crossover), saturation up, fogged base color. c41-in-e6: flat muddy positive
  with orange-mask cast — lower contrast, lifted blacks.
- **C-41/E-6 temperature error.** |tempC − standard| drives per-layer gamma
  divergence (crossover cast: shadows and highlights shift opposite directions) —
  the layers' activation energies differ; ±1 °C is visible, ±3 °C is a ruined roll.
- **Bleach bypass.** Retained silver adds neutral density on top of the dye image:
  `linear_out = colorPositive * 10^(-retain * (D_silver - Dmin))` where `D_silver`
  is the total developed-silver density (luma-weighted layer densities, 256-entry
  `silverLut` on the runtime). Result: desaturation + contrast + density, computed
  from the actual density math rather than a saturation slider.

## GPU additions (the only per-frame cost)

1. Density-proxy adjacency: one half-res mono density render + separable blur at
   `adjacencyRadiusPx` + one extra texture sample in the develop pass.
2. Silver retention: one LUT sample + one exp10 in the develop pass.

## UI

"Process" accordion section between Film and Light: developer select + push/pull +
temp + agitation (B&W), cross-process + bleach bypass (color), with the developer
row showing computed equivalent dev time as a development aid. New built-in
presets: "Tri-X in Rodinal 1+50", "HP5+ stand 1+100", "Velvia x-pro", "800T bleach
bypass".

## Verification additions

verify.mjs: push +2 raises mid-grey output and fog floor while leaving deep
shadows nearly unchanged (assert on sampled ramp values); adjacency produces a
measurable edge overshoot on a synthetic step target; bleach bypass reduces
saturation while increasing density; selftest asserts kinetics monotonicity and
crossover direction.
