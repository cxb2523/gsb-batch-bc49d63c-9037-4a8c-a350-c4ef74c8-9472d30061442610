// All GLSL ES 3.00 sources for the pipeline. Pass order:
//   Pm3 lens   : source-space resample — distortion, lateral CA, lens
//                vignetting (v0.7; skipped when the lens block is inert)
//   Pm2 nr     : edge-preserving luma/chroma noise reduction + defringe,
//                BEFORE the film block so sensor noise is cleaned without
//                touching the grain that is added afterwards
//   Pm1 capture: Van Cittert deconvolution step(s), still pre-film
//   P0 scene   : geometry (orient/flip/rotate/perspective) + WB delta +
//                exposure + tone regions + contrast, into the rotated-bbox FBO
//   P1 bright  : soft-knee bright-pass (halation source), half res
//   P2 blur    : separable 9-tap Gaussian, run per halation level and for
//                the adjacency density blur
//   P3 blit    : linear downsample between halation levels
//   P3b density: half-res mono density proxy of the scene (adjacency source)
//   P4 develop : tone-curve LUT + vibrance/saturation + film block
//                (halation add, characteristic-curve LUT, adjacency density
//                correction, dye matrix, base tint, silver retention, grain)
//                + vignette
//   display    : crop/zoom/pan quad + Rec.2020->sRGB (or a soft proof) +
//                gamut soft-clip + sRGB encode + ordered dither (also used for
//                histogram readback and export finishing)
//   usm        : print sharpening, LAST, radius in output pixels

/** Fullscreen triangle, no vertex buffers (gl_VertexID). */
export const VS_FULLSCREEN = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * Positioned quad for the display/histogram/export passes.
 * uQuad = (origin.xy, size.zw) in pixels of the destination surface;
 * uViewport = destination size in pixels; uYSign = 1 for the canvas
 * (y flipped so v=0 is the top of the screen), -1 for FBO targets
 * (row 0 of the FBO holds the image top row, matching readPixels order).
 */
export const VS_QUAD = `#version 300 es
uniform vec4 uQuad;
uniform vec2 uViewport;
uniform float uYSign;
uniform vec4 uUvRect;
out vec2 vUv;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vec2 px = uQuad.xy + corner * uQuad.zw;
  vec2 clip = px / uViewport * 2.0 - 1.0;
  clip.y *= -uYSign;
  vUv = uUvRect.xy + corner * uUvRect.zw;
  gl_Position = vec4(clip, 0.0, 1.0);
}
`;

/**
 * Pm3 lens corrections (docs/darkroom.md section 5), in SOURCE space — before
 * any framing, because distortion, lateral chromatic aberration and
 * vignetting are properties of the lens that made the file, not of the print.
 *
 * Radius is normalized to 1 at the frame corner (half-diagonal), so the same
 * slider means the same optical correction on any aspect ratio.
 *  - distortion: `r_src = r * (1 + k r^2)`, the classic single-term radial
 *    model. A positive slider gives k < 0, so corners read from further in and
 *    are stretched outward — the correction for barrel.
 *  - lateral CA: the red and blue records are resampled at a slightly
 *    different radial scale, which is exactly what lateral CA is.
 *  - vignetting: a `1 + v r^4` gain, the cos^4 fall-off shape.
 */
export const FS_LENS = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uSrc;
uniform vec2 uDims;   // source dimensions, px
uniform vec4 uLens;   // k, red radial scale, blue radial scale, vignette
void main() {
  vec2 n = (vUv - 0.5) * 2.0;              // -1..1 per axis
  vec2 half2 = uDims * 0.5;
  float norm = max(length(half2), 1e-6);
  vec2 q = n * half2 / norm;               // |q| = 1 at the corner
  float r2 = dot(q, q);
  float d = 1.0 + uLens.x * r2;
  vec2 uvG = 0.5 + 0.5 * n * d;
  vec2 uvR = 0.5 + 0.5 * n * (d * uLens.y);
  vec2 uvB = 0.5 + 0.5 * n * (d * uLens.z);
  vec3 c = vec3(
    texture(uSrc, uvR).r,
    texture(uSrc, uvG).g,
    texture(uSrc, uvB).b);
  float a = texture(uSrc, uvG).a;
  c *= max(1.0 + uLens.w * r2 * r2, 0.0);
  o = vec4(max(c, 0.0), a);
}
`;

/**
 * Pm2 noise reduction and defringe (docs/darkroom.md section 4).
 *
 * THE ORDER IS THE POINT: this runs on the source, before the film block, so
 * scanner and sensor noise is cleaned without touching the grain the
 * photographer deliberately adds afterwards. Luma and chroma are separated and
 * filtered with different criteria, which is why chroma blotches can be melted
 * away while edge contrast survives.
 *
 * The filter is a 5x5 bilateral on luminance (range term in STOPS, so it is
 * exposure-independent) and a guided filter on chromaticity: the chroma
 * weights depend on the LUMA difference only, never on the chroma difference,
 * because a chroma-similarity weight would preserve exactly the blotches the
 * control is asked to remove. Chromaticity is c / luma, so the two halves
 * recombine without touching each other's domain.
 *
 * Defringe is the same neighbourhood used once more: purple (r and b above g)
 * or green chromaticity is pulled toward neutral in proportion to the local
 * normalized luminance gradient, so it only acts at the high-contrast edges
 * where lateral CA leaves colour.
 */
export const FS_NR = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uTexel;    // 1 / source dimensions
uniform vec4 uNr;       // tap spacing px, luma sigma (stops), chroma guide sigma, defringe
uniform vec2 uNrMix;    // luma mix, chroma mix
const vec3 LW = vec3(0.2627, 0.6780, 0.0593);
void main() {
  vec4 s0 = texture(uTex, vUv);
  vec3 c0 = max(s0.rgb, 0.0);
  float Y0 = max(dot(c0, LW), 1e-6);
  vec3 k0 = c0 / Y0;
  float step = uNr.x;
  float sl = uNr.y;
  float sg = uNr.z;
  float wlSum = 0.0;
  float wcSum = 0.0;
  float Ysum = 0.0;
  vec3 Ksum = vec3(0.0);
  float gx = 0.0;
  float gy = 0.0;
  for (int dy = -2; dy <= 2; dy++) {
    for (int dx = -2; dx <= 2; dx++) {
      vec2 off = vec2(float(dx), float(dy));
      vec3 c = max(texture(uTex, vUv + off * step * uTexel).rgb, 0.0);
      float Y = max(dot(c, LW), 1e-6);
      float dl = log2(Y / Y0);
      float r2 = dot(off, off);
      // Spatial terms: tight for luma (structure must survive), wide for
      // chroma (chroma noise is low frequency and the eye cannot resolve it).
      float wsL = exp(-r2 / (2.0 * 1.2 * 1.2));
      float wsC = exp(-r2 / (2.0 * 2.2 * 2.2));
      float wl = wsL * exp(-(dl * dl) / (2.0 * sl * sl));
      float wc = wsC * exp(-(dl * dl) / (2.0 * sg * sg));
      wlSum += wl;
      wcSum += wc;
      Ysum += wl * Y;
      Ksum += wc * (c / Y);
      if (dy == 0 && dx == 1) gx += Y;
      if (dy == 0 && dx == -1) gx -= Y;
      if (dy == 1 && dx == 0) gy += Y;
      if (dy == -1 && dx == 0) gy -= Y;
    }
  }
  float Yf = Ysum / max(wlSum, 1e-6);
  vec3 Kf = Ksum / max(wcSum, 1e-6);
  float Y = mix(Y0, Yf, uNrMix.x);
  vec3 K = mix(k0, Kf, uNrMix.y);
  if (uNr.w > 0.0) {
    float grad = (abs(gx) + abs(gy)) / Y0;
    float edge = smoothstep(0.15, 0.60, grad);
    float purple = clamp(min(K.r, K.b) - K.g, 0.0, 1.0);
    float green = clamp(K.g - max(K.r, K.b), 0.0, 1.0);
    float amt = clamp(uNr.w * edge * (purple + green) * 3.0, 0.0, 1.0);
    K = mix(K, vec3(1.0), amt);
  }
  o = vec4(max(Y * K, 0.0), s0.a);
}
`;

/**
 * Pm1 capture sharpening: one Van Cittert (Landweber) deconvolution step
 * against a Gaussian PSF, run twice by the pipeline.
 *
 *   e_{n+1} = e_n + a (x - G * e_n),  e_0 = x
 *
 * which is the first terms of the Neumann series for G^-1 — deconvolution,
 * truncated, rather than an unsharp mask dressed up as one. `uEst` is e_n and
 * `uBlur` is G * e_n; the first iteration passes x for both x and e_n.
 *
 * It is applied as a LUMINANCE gain on the original colour, so sharpening
 * cannot invent chroma, and the gain is clamped to +-uClamp stops, so it
 * cannot ring past a stated bound however high the amount is driven.
 */
export const FS_VC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uX;
uniform sampler2D uEst;
uniform sampler2D uBlur;
uniform float uGain;
uniform float uClamp;   // stops
const vec3 LW = vec3(0.2627, 0.6780, 0.0593);
void main() {
  vec4 sx = texture(uX, vUv);
  vec3 x = max(sx.rgb, 0.0);
  vec3 e = max(texture(uEst, vUv).rgb, 0.0);
  vec3 b = max(texture(uBlur, vUv).rgb, 0.0);
  float Yx = max(dot(x, LW), 1e-6);
  float Ye = max(dot(e, LW), 1e-6);
  float Yb = max(dot(b, LW), 1e-6);
  float Yn = Ye + uGain * (Yx - Yb);
  float g = clamp(Yn / Yx, exp2(-uClamp), exp2(uClamp));
  o = vec4(x * g, sx.a);
}
`;

/**
 * Print (output) sharpening, the LAST thing that happens to the picture: an
 * unsharp mask in the OUTPUT-ENCODED domain, with its radius converted from
 * millimetres on the print to pixels of the surface being written
 * (see `outputRadiusPx` in optics.ts). Sharpening for print is decided against
 * the print size, so that is what the control asks for.
 *
 * uUvA/uUvB map this pass's fullscreen triangle onto the display result:
 * identity for an off-screen target, y-flipped for the canvas.
 */
export const FS_USM = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uBase;
uniform sampler2D uBlur;
uniform float uAmount;
uniform float uDither;
uniform vec2 uUvA;
uniform vec2 uUvB;
// Where this framebuffer sits inside the whole output image, in pixels (v0.7).
// A banded export renders one strip at a time, so gl_FragCoord alone would
// restart the dither pattern at every band; adding the strip's origin makes the
// noise a function of the OUTPUT pixel and a banded file bit-identical to a
// one-shot one. Zero for every unbanded draw.
uniform vec2 uOrigin;
void main() {
  vec2 uv = uUvA + vUv * uUvB;
  vec3 b = texture(uBase, uv).rgb;
  vec3 g = texture(uBlur, uv).rgb;
  vec3 c = clamp(b + uAmount * (b - g), 0.0, 1.0);
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy + uOrigin, vec2(0.06711056, 0.00583715))));
  c += (ign - 0.5) * uDither;
  o = vec4(c, 1.0);
}
`;

/** P0 scene pass. */
export const FS_SCENE = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 o;

uniform sampler2D uSrc;
uniform vec2 uOriented;   // oriented source dims (after 90-step orient), px
uniform vec2 uFrame;      // rotated bounding-box dims, px
uniform float uRot;       // free rotation, radians, clockwise positive
uniform int uOrient;      // 0..3 = 0/90/180/270 degrees clockwise
uniform vec2 uFlip;       // 1 or -1 per axis
uniform mat3 uWb;         // white-balance delta in linear Rec.2020
uniform float uExposure;  // 2^ev
uniform vec4 uRegions;    // highlights, shadows, whites, blacks in -1..1
uniform float uContrast;  // -1..1
uniform int uPerspOn;     // 0 = the geometry of v0.6, exactly
uniform vec4 uPersp;      // keystone v, keystone h, aspect x, aspect y
uniform float uZoom;      // perspective scale, 1 = untouched

const vec3 LW = vec3(0.2627, 0.6780, 0.0593); // Rec.2020 luma

// Region controls act as smooth multiplicative gains on log2 luminance
// relative to middle grey (0.18). Mask slopes and gain ceilings are sized so
// the combined log-domain slope stays positive: the mapping is monotone for
// every control combination (no inversions). Contrast is a tanh sigmoid in
// log2 space pivoted at 0.18, blended in by |amount| so 0 is exact identity.
vec3 applyTone(vec3 c) {
  float L = max(dot(c, LW), 1e-7);
  float l2 = log2(L / 0.18);
  float mh = smoothstep(0.0, 3.5, l2);
  float ms = smoothstep(0.0, 3.5, -l2);
  float mw = smoothstep(2.0, 5.5, l2);
  float mb = smoothstep(2.0, 5.5, -l2);
  float l2c = l2 + uRegions.x * 1.2 * mh + uRegions.y * 1.2 * ms
                 + uRegions.z * 0.9 * mw + uRegions.w * 1.0 * mb;
  float g = exp2(uContrast);
  const float A = 5.0;
  float sig = A * tanh(g * l2c / A);
  float l2o = mix(l2c, sig, abs(uContrast));
  return c * exp2(l2o - l2);
}

void main() {
  // Inverse geometry: frame px -> (perspective) -> unrotate -> unflip ->
  // unorient -> source uv. The perspective block is a projective map composed
  // into the SAME inverse mapping the rotation already uses, so keystone,
  // aspect, scale and rotation together still cost exactly one resample of the
  // source — not a second one stacked on the first. The fine level of
  // PerspectiveState.rotate is folded into uRot (and into the rotated bounding
  // box) by the pipeline, because it is the same operation as rotateDeg.
  vec2 p = (vUv - 0.5) * uFrame;
  if (uPerspOn == 1) {
    vec2 n = (vUv - 0.5) * 2.0;
    float w = 1.0 + uPersp.x * n.y + uPersp.y * n.x;
    w = abs(w) < 1e-3 ? (w < 0.0 ? -1e-3 : 1e-3) : w;
    vec2 sn = (n / w) * uPersp.zw / uZoom;
    p = sn * 0.5 * uFrame;
  }
  float cs = cos(uRot);
  float sn = sin(uRot);
  vec2 q = vec2(cs * p.x + sn * p.y, -sn * p.x + cs * p.y);
  vec2 ouv = q / uOriented + 0.5;
  ouv = 0.5 + (ouv - 0.5) * uFlip;
  vec2 suv;
  if (uOrient == 0) suv = ouv;
  else if (uOrient == 1) suv = vec2(ouv.y, 1.0 - ouv.x);
  else if (uOrient == 2) suv = vec2(1.0 - ouv.x, 1.0 - ouv.y);
  else suv = vec2(1.0 - ouv.y, ouv.x);
  if (any(lessThan(suv, vec2(0.0))) || any(greaterThan(suv, vec2(1.0)))) {
    o = vec4(0.0);
    return;
  }
  vec3 c = max(texture(uSrc, suv).rgb, 0.0);
  c = max(uWb * c, 0.0);
  c *= uExposure;
  c = applyTone(c);
  o = vec4(c, 1.0);
}
`;

/**
 * P1 bright-pass: soft knee around 0.7 linear (0.55..0.85 smoothstep).
 * uUvScale maps logical UVs to the (possibly padded) input texture's UVs.
 */
export const FS_BRIGHT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uUvScale;
const vec3 LW = vec3(0.2627, 0.6780, 0.0593);
void main() {
  vec3 c = max(texture(uTex, vUv * uUvScale).rgb, 0.0);
  float L = dot(c, LW);
  float w = smoothstep(0.55, 0.85, L);
  o = vec4(c * w, 1.0);
}
`;

/**
 * Specular-content measurement for automatic halation strength
 * (docs/product.md finding 6). Rendered into a 1x1 RGBA16F target: one
 * fragment stratified-samples the scene on a 48x48 grid and returns the
 * coverage-weighted fraction of the frame above the SAME bright-pass knee the
 * halation source uses, so the number means "how much of this frame is
 * specular". Out-of-frame pixels (rotation border) carry scene alpha 0 and are
 * excluded from both numerator and denominator.
 */
export const FS_SPEC = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uUvScale;
const vec3 LW = vec3(0.2627, 0.6780, 0.0593);
void main() {
  const int N = 48;
  float sum = 0.0;
  float cov = 0.0;
  for (int y = 0; y < N; y++) {
    for (int x = 0; x < N; x++) {
      vec2 uv = (vec2(float(x), float(y)) + 0.5) / float(N);
      vec4 s = texture(uTex, uv * uUvScale);
      float a = clamp(s.a, 0.0, 1.0);
      vec3 c = max(s.rgb, 0.0) / max(a, 1e-4);
      sum += a * smoothstep(0.55, 0.85, dot(c, LW));
      cov += a;
    }
  }
  float f = sum / max(cov, 1e-4);
  o = vec4(f, f, f, 1.0);
}
`;

/**
 * P2 separable Gaussian (sigma = 2.0, 9 taps). uStep = input texel * direction
 * (in the input texture's alloc-normalized UVs). uUvScale maps logical UVs to
 * input UVs; taps are clamped to uUvMax = ((lw-0.5)/w, (lh-0.5)/h) so a padded
 * input behaves like CLAMP_TO_EDGE at its logical border.
 */
export const FS_BLUR = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uStep;
uniform vec2 uUvScale;
uniform vec2 uUvMax;
vec3 tap(vec2 uv) {
  return texture(uTex, clamp(uv, vec2(0.0), uUvMax)).rgb;
}
void main() {
  vec2 uv = vUv * uUvScale;
  vec3 c = tap(uv) * 0.2042;
  c += (tap(uv + uStep) + tap(uv - uStep)) * 0.1802;
  c += (tap(uv + 2.0 * uStep) + tap(uv - 2.0 * uStep)) * 0.1238;
  c += (tap(uv + 3.0 * uStep) + tap(uv - 3.0 * uStep)) * 0.0663;
  c += (tap(uv + 4.0 * uStep) + tap(uv - 4.0 * uStep)) * 0.0276;
  o = vec4(c, 1.0);
}
`;

/**
 * P3 downsample blit (relies on linear filtering of the source).
 * uUvScale maps logical UVs to the (possibly padded) input texture's UVs.
 */
export const FS_BLIT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uUvScale;
void main() {
  o = vec4(texture(uTex, vUv * uUvScale).rgb, 1.0);
}
`;

/**
 * P3b adjacency density proxy, rendered at half resolution and
 * coverage-weighted: R = D * a, G = a, where D = min(-log10(max(luma, 1e-6)),
 * 3.0) and a is the scene texture's alpha (1 inside the rotated source rect,
 * 0 outside — the scene pass writes vec4(0) there). Blurring both channels
 * and dividing R by G in the develop pass reconstructs the blur of in-frame
 * density only, so out-of-frame pixels never leak into the blur and free
 * rotation cannot paint a rim around the frame. The density formula and its
 * 3.0 ceiling (a film-plausible maximum above base; the raw 1e-6 floor would
 * yield D = 6) MUST stay identical to the develop pass's per-pixel proxy so
 * flat fields cancel exactly.
 * uUvScale maps logical UVs to the (possibly padded) input texture's UVs.
 */
export const FS_DENSITY = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uUvScale;
const vec3 LW = vec3(0.2627, 0.6780, 0.0593);
void main() {
  vec4 s = texture(uTex, vUv * uUvScale);
  float cov = clamp(s.a, 0.0, 1.0);
  // The scene texture is effectively premultiplied (rgb = 0 wherever alpha
  // is 0), so half-res taps straddling the frame edge see color already
  // scaled by coverage; un-premultiply so they record the IN-FRAME density
  // rather than density + (-log10 coverage). Interior taps divide by 1.
  vec3 c = max(s.rgb, 0.0) / max(cov, 1e-4);
  float d = min(-log(max(dot(c, LW), 1e-6)) * 0.4342944819032518, 3.0);
  o = vec4(d * cov, cov, 0.0, 1.0);
}
`;

/**
 * Mask tile rasterizer (docs/darkroom.md section 1). One draw per mask into
 * its tile of the R8 mask atlas, with the viewport set to the tile: the
 * fullscreen triangle makes vUv run 0..1 across the tile, which IS the
 * normalized cropped frame the mask is defined in.
 *
 * The maths mirrors `web/src/masks/index.ts` exactly (radialValueAt /
 * linearValueAt), including the aspect correction that keeps a round burning
 * card round on a 3:2 print; `masks.selftest.ts` recovers the rendered
 * coverage from a real render and compares it against the CPU rasterizer, so
 * the two cannot drift apart unnoticed. Brush masks are rasterized by that
 * same CPU code and uploaded into the atlas (their strokes are data, not
 * uniforms).
 */
export const FS_MASK = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform int uKind;    // 0 radial, 1 linear
uniform vec4 uShape;  // radial: cx, cy, rx, ry | linear: x0, y0, x1, y1
uniform vec4 uParam;  // radial: angle(rad), feather, inside; w: frame aspect
void main() {
  float A = uParam.w;
  float cov = 0.0;
  if (uKind == 0) {
    float cs = cos(uParam.x);
    float sn = sin(uParam.x);
    float u = (vUv.x - uShape.x) * A;
    float v = vUv.y - uShape.y;
    float ur = u * cs + v * sn;
    float vr = -u * sn + v * cs;
    float ax = max(abs(uShape.z) * A, 1e-6);
    float ay = max(abs(uShape.w), 1e-6);
    float t = length(vec2(ur / ax, vr / ay));
    float f = clamp(uParam.y, 0.0, 1.0);
    cov = f <= 1e-6 ? (t <= 1.0 ? 1.0 : 0.0) : 1.0 - smoothstep(1.0 - f, 1.0, t);
    if (uParam.z < 0.5) cov = 1.0 - cov;
  } else {
    float dx = (uShape.z - uShape.x) * A;
    float dy = uShape.w - uShape.y;
    float len2 = dx * dx + dy * dy;
    if (len2 >= 1e-12) {
      float t = (((vUv.x - uShape.x) * A) * dx + (vUv.y - uShape.y) * dy) / len2;
      cov = smoothstep(0.0, 1.0, t);
    }
  }
  o = vec4(cov, 0.0, 0.0, 1.0);
}
`;

/** P4 develop pass. */
export const FS_DEVELOP = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 o;

uniform sampler2D uScene;     // P0 output (rotated frame, linear Rec.2020)
uniform sampler2D uCurveLut;  // 256x4 R32F: rows 0=luma 1=r 2=g 3=b
uniform sampler2D uFilmLut;   // 256x1 RGBA32F: characteristic curve, logE -4..4
uniform sampler2D uSigmaLut;  // 256x1 R32F: grain sigma per LUT index
uniform sampler2D uHal0;      // halation blur levels (1/2, 1/4, 1/8 res)
uniform sampler2D uHal1;
uniform sampler2D uHal2;
uniform sampler2D uAdjDen;    // blurred half-res density proxy (R channel)
uniform sampler2D uSilverLut; // 256x1 R32F: developed-silver density above Dmin
uniform sampler2D uLamLut;    // 256x1 RGBA32F: grain LAMBDA per record
uniform sampler2D uDtLut;     // 256x1 RGBA32F: dt/dD per record
uniform sampler2D uSpec;      // 1x1: measured specular fraction of the frame
uniform sampler2D uMaskAtlas; // R8 mask atlas, one tile per local adjustment
uniform sampler2D uLocalBlur; // 1/8-res blur of the scene (local clarity)

uniform vec2 uSceneScale;     // logical UV -> scene texture UV (padded alloc)
uniform vec4 uHalScale0;      // xy: logical UV -> level UV, zw: UV clamp max
uniform vec4 uHalScale1;
uniform vec4 uHalScale2;
uniform vec4 uAdjScale;       // xy: logical UV -> adj UV, zw: UV clamp max

uniform vec2 uFrame;          // logical frame dims, px
uniform vec3 uHalWeights;     // per-level halation sum weights
uniform vec3 uHalTint;        // per-stock halation tint * halationStrength
uniform mat3 uTakingMatrix;   // linear Rec.2020 -> layer exposure; rows sum to 1
uniform int uFilmOn;
uniform int uMono;            // bwWeights non-null
uniform vec3 uBwWeights;
uniform mat3 uDyeMatrix;      // DENSITY-domain dye mixing; rows sum to 1
uniform vec3 uBaseTint;
uniform float uFilmStrength;  // 0..1
uniform float uGrainAmount;
uniform float uGrainSizePx;   // grain lattice cell spacing in px
uniform uint uGrainSeed;
uniform int uGrainMode;       // 0 off, 1 calibrated-sigma fallback, 2 boolean model
uniform float uGrainKappa;    // density at full development (p = D / kappa)
uniform float uGrainPsi;      // E[a^2] / E[a]^2 of the grain area
uniform float uGrainRadCells; // mean grain radius in cell-spacing units
uniform float uGrainLogSigma; // sigma of ln(radius)
uniform float uGrainRadTrunc; // radius clamp, in mean radii
uniform vec2 uGrainClump;     // x: clump lattice in cells, y: log-amplitude
uniform vec3 uGrainLayer;     // per-record lattice/grain size multiplier
uniform float uGrainSoft;     // grain edge softness (fraction of the radius)
uniform int uGrainSamples;    // stratified samples per pixel (Monte-Carlo path)
uniform float uHalAuto;       // 1 = scale halation by the measured specular content
uniform float uAdjAmount;     // adjacency (Mackie line) strength, 0 disables
uniform float uSilverRetain;  // bleach-bypass silver retention, 0 disables
uniform float uVibrance;      // -1..1
uniform float uSaturation;    // -1..1
uniform vec4 uCrop;           // crop rect in frame uv (x, y, w, h)
uniform vec4 uVig;            // amount -1..1, midpoint 0..1, roundness -1..1, feather 0..1

// -- colour: the enlarger head and the colour editor (docs/darkroom.md 6) ----
uniform int uWheelsOn;        // 0 disables lift/gamma/gain entirely
uniform int uHslOn;           // 0 disables the eight-range editor entirely
uniform vec3 uCLift;          // shadows, in the display-encoded domain
uniform vec3 uCGamma;         // midtones, as a pow exponent
uniform vec3 uCGain;          // highlights = enlarger filtration, luma-normalized
uniform float uHslHue[8];     // -1..1, x HSL_HUE_DEG degrees
uniform float uHslSat[8];
uniform float uHslLum[8];     // -1..1, x HSL_LUM_STOPS stops
uniform float uHslC[8];       // band centres, in WORKING-space hue degrees
uniform float uHslWL[8];      // gap to the previous centre
uniform float uHslWR[8];      // gap to the next centre

// -- local adjustments (dodging and burning, docs/darkroom.md section 1) -----
uniform int uMaskCount;       // 0 disables the whole block
uniform vec4 uMaskC[8];       // kind (0 atlas, 1 luminosity), combine, inverted, amount
uniform vec4 uMaskA[8];       // exposure (stops), contrast, highlights, shadows
uniform vec4 uMaskB[8];       // saturation, clarity, unused, unused
uniform vec4 uMaskL[8];       // luminosity lo, hi, feather; w = atlas tile index
uniform mat3 uMaskWb[8];      // relative print filtration, stored as (M - I)
uniform vec4 uAtlas;          // cols, rows, half-texel inset in tile uv, unused
uniform vec4 uLocalBlurScale; // xy: logical UV -> blur UV, zw: UV clamp max
uniform float uClarityOn;     // 1 = uLocalBlur holds a real blur

const vec3 LW = vec3(0.2627, 0.6780, 0.0593);

float srgbEnc(float x) {
  return x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1.0 / 2.4) - 0.055;
}
float srgbDec(float x) {
  return x <= 0.04045 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4);
}

float curveRow(int row, float x) {
  float f = clamp(x, 0.0, 1.0) * 255.0;
  int i0 = int(floor(f));
  float fr = f - float(i0);
  float a = texelFetch(uCurveLut, ivec2(i0, row), 0).r;
  float b = texelFetch(uCurveLut, ivec2(min(i0 + 1, 255), row), 0).r;
  return mix(a, b, fr);
}

// Tone curve applied in the sRGB-encoded 0..1 domain (luma row, then the
// channel row); values above 1.0 pass through linearly so scene-referred
// highlights keep their headroom. Monotone by construction.
float toneChannel(int row, float lin) {
  float x = max(lin, 0.0);
  float e = x >= 1.0 ? 1.0 : srgbEnc(x);
  float ext = max(x - 1.0, 0.0);
  float c = curveRow(1 + row, curveRow(0, e)) + ext;
  return c >= 1.0 ? c : srgbDec(max(c, 0.0));
}

float lg10(float x) { return log(x) * 0.4342944819032518; }

vec3 filmLutS(float t) {
  float f = clamp(t, 0.0, 1.0) * 255.0;
  int i0 = int(floor(f));
  float fr = f - float(i0);
  vec3 a = texelFetch(uFilmLut, ivec2(i0, 0), 0).rgb;
  vec3 b = texelFetch(uFilmLut, ivec2(min(i0 + 1, 255), 0), 0).rgb;
  return mix(a, b, fr);
}
float sigmaLutS(float t) {
  float f = clamp(t, 0.0, 1.0) * 255.0;
  int i0 = int(floor(f));
  float fr = f - float(i0);
  float a = texelFetch(uSigmaLut, ivec2(i0, 0), 0).r;
  float b = texelFetch(uSigmaLut, ivec2(min(i0 + 1, 255), 0), 0).r;
  return mix(a, b, fr);
}
vec3 lamLutS(float t) {
  float f = clamp(t, 0.0, 1.0) * 255.0;
  int i0 = int(floor(f));
  float fr = f - float(i0);
  vec3 a = texelFetch(uLamLut, ivec2(i0, 0), 0).rgb;
  vec3 b = texelFetch(uLamLut, ivec2(min(i0 + 1, 255), 0), 0).rgb;
  return mix(a, b, fr);
}
vec3 dtLutS(float t) {
  float f = clamp(t, 0.0, 1.0) * 255.0;
  int i0 = int(floor(f));
  float fr = f - float(i0);
  vec3 a = texelFetch(uDtLut, ivec2(i0, 0), 0).rgb;
  vec3 b = texelFetch(uDtLut, ivec2(min(i0 + 1, 255), 0), 0).rgb;
  return mix(a, b, fr);
}
float silverLutS(float t) {
  float f = clamp(t, 0.0, 1.0) * 255.0;
  int i0 = int(floor(f));
  float fr = f - float(i0);
  float a = texelFetch(uSilverLut, ivec2(i0, 0), 0).r;
  float b = texelFetch(uSilverLut, ivec2(min(i0 + 1, 255), 0), 0).r;
  return mix(a, b, fr);
}

// PCG-style integer hash -> [0,1).
float hash01(ivec2 p, uint seed) {
  uvec2 v = uvec2(p) ^ uvec2(seed, seed * 0x9E3779B9u + 0x85EBCA6Bu);
  v = v * 1664525u + 1013904223u;
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> 16u;
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> 16u;
  return float(v.x) * (1.0 / 4294967296.0);
}

// Quintic-smoothed value noise on an integer lattice, output roughly in
// [-1, 1] with measured sigma ~0.452.
float vnoise(vec2 p, uint seed) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  ivec2 ii = ivec2(i);
  float a = hash01(ii, seed);
  float b = hash01(ii + ivec2(1, 0), seed);
  float c = hash01(ii + ivec2(0, 1), seed);
  float d = hash01(ii + ivec2(1, 1), seed);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 2.0 - 1.0;
}

// Band-limited grain: three octaves (0.5x, 1x, 2x) centered on the grain
// frequency, weights 0.5/1.0/0.5, normalized to approximately unit sigma.
// Derivation: measured per-octave value-noise sigma is ~0.452; the octaves
// are independent, so the field sigma is 0.452 * sqrt(0.25 + 1 + 0.25)
// = 0.452 * sqrt(1.5) ~ 0.5536, and the normalization factor is
// 1 / 0.5536 ~ 1.8065 (matches grainSigmaLut's unit-sigma assumption).
// Used only by the legacy calibrated-sigma path (uGrainMode 1), for runtimes
// that arrive without the boolean-grain extension.
float grainNoise(vec2 p, uint seed) {
  float n = 0.5 * vnoise(p * 0.5, seed)
          + vnoise(p, seed ^ 0x68BC21EBu)
          + 0.5 * vnoise(p * 2.0, seed ^ 0x02E5BE93u);
  return n * 1.8065;
}

// --------------------------------------------------------------------------
// Boolean point-process grain (docs/film-physics.md section 1)
// --------------------------------------------------------------------------
// A virtual grain lattice at the crystal scale: one grain candidate per cell,
// hashed sub-cell position, log-normal radius (CV 0.25, truncated), developed
// with probability p = D / kappa (Bernoulli). Density is Nutting's law on the
// developed grain area, D = log10(e) * (grain area per unit area), so the
// aperture integral of the field is what carries the counting statistics.
//
// Two regimes of the SAME model, blended over cell = 0.35..0.7 px:
//  - cells resolvable: Monte-Carlo integration of the grain field over the
//    pixel footprint (low-discrepancy samples against the cell neighbourhood);
//  - cells far below a pixel: the large-aperture limit, a Gaussian with
//    exactly this model's variance, var(D) = (kappa*psi*D - D^2) * cell^2.
// Blend amplitudes are sqrt(1-w) / sqrt(w) so the two independent draws sum to
// the model variance rather than to a weighted average of it.

const float LOG10E_C = 0.4342944819032518;
// Sigma of the single-octave value-noise field used for the clump intensity
// (lattice values uniform in [-1,1)); measured, see film/CLUMP_NOISE_SIGMA.
const float CLUMP_SIGMA = 0.4531;
// sqrt of the field's correlation area per squared lattice spacing (1.628796).
const float CLUMP_CORR_ROOT = 1.276243;

// PCG-family 4-output hash (Jarzynski & Olano, JCGT 9(3), 2020): one call
// gives a cell its sub-cell position, its radius draw and its development draw.
uvec4 pcg4d(uvec4 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  v ^= v >> 16u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  return v;
}
vec4 hash4(ivec2 p, uint seed) {
  uvec4 h = pcg4d(uvec4(uvec2(p) + 0x7fffu, seed, 0x9E3779B9u));
  return vec4(h) * (1.0 / 4294967296.0);
}

/** Standard normal from two uniforms (Box-Muller). */
float gauss1(vec2 u) {
  return sqrt(-2.0 * log(max(u.x, 1e-7))) * cos(6.283185307179586 * u.y);
}

/**
 * Opacity of one grain at distance d (cells) from its centre. Silver grains
 * are hard discs; dye clouds get a soft edge over +-uGrainSoft of the radius.
 * The soft profile integrates to pi*r^2*(1 + 0.2*soft^2), so the radius is
 * pre-scaled by 1/sqrt(1 + 0.2*soft^2) and softness changes the structure of
 * the grain without changing the density it contributes.
 */
float grainWeight(float d, float r) {
  float e = uGrainSoft * r;
  if (e <= 0.0) return d <= r ? 1.0 : 0.0;
  return 1.0 - smoothstep(r - e, r + e, d);
}

/**
 * Monte-Carlo estimate of the developed grain area per unit area over one
 * pixel: mean grain multiplicity at uGrainSamples low-discrepancy points
 * (R2 sequence, per-pixel random offset) inside the pixel footprint.
 * All lengths are in lattice cells.
 */
float grainAreaSum(vec2 pxCell, float pxSizeCells, float p, uint seed, ivec2 ipx) {
  int ns = uGrainSamples;
  vec2 sp[16];
  vec2 off = hash4(ipx, seed ^ 0x51633E2Du).xy;
  for (int j = 0; j < ns; j++) {
    vec2 u = fract(off + float(j) * vec2(0.7548776662, 0.5698402909));
    sp[j] = pxCell + (u - 0.5) * pxSizeCells;
  }
  float rScale = inversesqrt(1.0 + 0.2 * uGrainSoft * uGrainSoft);
  float rMax = uGrainRadCells * uGrainRadTrunc;
  float halfLogVar = 0.5 * uGrainLogSigma * uGrainLogSigma;
  int R = int(ceil(rMax + 0.5 * pxSizeCells)) + 1;
  R = min(R, 8);
  ivec2 base = ivec2(floor(pxCell));
  float acc = 0.0;
  for (int dy = -R; dy <= R; dy++) {
    for (int dx = -R; dx <= R; dx++) {
      ivec2 c = base + ivec2(dx, dy);
      vec4 h = hash4(c, seed);
      if (h.w >= p) continue; // grain candidate did not develop
      // Second draw for the radius: h.xy is already the sub-cell position and
      // reusing a component here would correlate a grain's size with where in
      // its cell it sits. Only developed cells pay for it.
      vec2 hr = hash4(c, seed ^ 0xB5297A4Du).xy;
      float r = min(uGrainRadCells
        * exp(uGrainLogSigma * gauss1(hr) - halfLogVar), rMax) * rScale;
      vec2 gp = vec2(c) + h.xy;
      for (int j = 0; j < ns; j++) {
        acc += grainWeight(length(sp[j] - gp), r);
      }
    }
  }
  return acc / float(ns);
}

/**
 * Density deviation of one record from its mean density D (above Dmin):
 * clump-field modulation plus grain counting statistics. Everything is in the
 * density domain, so the caller applies it by walking the characteristic
 * curve — the negative's grain then prints through the paper curve.
 */
float grainDeltaD(float D, float cellPx, uint seed, vec2 fragPx) {
  ivec2 ipx = ivec2(fragPx);
  if (D <= 0.0 || cellPx <= 0.0) return 0.0;
  // Clumping (Cox process): a log-normal intensity field at the stock's
  // perceived grain scale. Its amplitude fades once its correlation area
  // drops below a pixel, exactly as the counting term does, so preview,
  // browser tile and export describe the same film.
  float clumpPx = uGrainClump.x * cellPx;
  float c = uGrainClump.y * min(1.0, CLUMP_CORR_ROOT * clumpPx);
  float Dl = D;
  if (c > 1e-4) {
    float n = vnoise(fragPx / max(clumpPx, 1e-6), seed ^ 0x1B873593u) / CLUMP_SIGMA;
    Dl = D * exp(c * n - 0.5 * c * c);
  }
  float p = clamp(Dl / max(uGrainKappa, 1e-4), 0.0, 1.0);
  float wMc = smoothstep(0.35, 0.7, cellPx);
  float dev = 0.0;
  if (wMc < 1.0) {
    float v = max(uGrainKappa * uGrainPsi * Dl - Dl * Dl, 0.0);
    float sig = cellPx * sqrt(v);
    vec4 h = hash4(ipx, seed ^ 0x2545F491u);
    dev += sqrt(1.0 - wMc) * sig * gauss1(h.xy);
  }
  if (wMc > 0.0) {
    float s = grainAreaSum(fragPx / cellPx, 1.0 / cellPx, p, seed, ipx);
    dev += sqrt(wMc) * (LOG10E_C * s - Dl);
  }
  return (Dl - D) + dev;
}

/** Grain as a walk along the characteristic curve: t -> t + dt/dD * dD. */
float grainWalk(float t, float dD, float dtPerD) {
  return clamp(t + clamp(dtPerD * dD * uGrainAmount, -0.35, 0.35), 0.0, 1.0);
}

// --------------------------------------------------------------------------
// Local adjustments (docs/darkroom.md section 1)
// --------------------------------------------------------------------------

/**
 * Tonal selection of a luminosity mask, on the DISPLAYED tonal range (the
 * sRGB-encoded luminance of the print, which is the scale the histogram and
 * the lo/hi controls speak). Identical to luminosityValueAt in
 * web/src/masks/index.ts: the band is closed at an end that reaches 0 or 1, so
 * a shadow mask really does include pure black.
 */
float lumSelect(float L, vec4 p) {
  float lo = clamp(min(p.x, p.y), 0.0, 1.0);
  float hi = clamp(max(p.x, p.y), 0.0, 1.0);
  float f = clamp(p.z, 0.0, 1.0);
  float v = 1.0;
  if (lo > 0.0) {
    v *= f <= 1e-6 ? step(lo, L)
       : smoothstep(lo, max(min(lo + f, 1.0), lo + 1e-6), L);
  }
  if (hi < 1.0) {
    v *= f <= 1e-6 ? step(L, hi)
       : 1.0 - smoothstep(min(max(hi - f, 0.0), hi - 1e-6), hi, L);
  }
  return clamp(v, 0.0, 1.0);
}

/**
 * The scene pass's region machinery (FS_SCENE applyTone), reused for a local
 * contrast / highlights / shadows adjustment: multiplicative gains on log2
 * luminance relative to middle grey, provably monotone, with contrast as the
 * same tanh sigmoid blended in by |amount| so 0 is an exact identity. Whites
 * and blacks have no local control, so their terms are absent rather than
 * zeroed.
 */
// ---------------------------------------------------------------------------
// Colour (docs/darkroom.md section 6)
// ---------------------------------------------------------------------------
// Both blocks work in the DISPLAY-ENCODED domain, like the tone curve above
// and like every three-way colour corrector: lift/gamma/gain and a hue wheel
// are defined on code values, not on scene radiance. Scene-referred headroom
// above 1.0 is carried through additively, exactly as toneChannel does, so a
// highlight never gets clipped by a colour move.

float encPass(float x) { return x >= 1.0 ? 1.0 : srgbEnc(max(x, 0.0)); }
float decPass(float x) { return x >= 1.0 ? x : srgbDec(max(x, 0.0)); }

/**
 * Lift / gamma / gain = shadows / midtones / highlights. The gain is the
 * enlarger head: uCGain is the filtration expressed as a luma-normalized
 * linear gain (see wheelGain in optics.ts), so dialling the same density into
 * all three filters — neutral density — is exactly nothing here, which is what
 * makes the wheel and the Y/M/C readout describe the same print.
 */
vec3 applyWheels(vec3 c) {
  vec3 ext = max(c - 1.0, 0.0);
  vec3 e = vec3(encPass(c.r), encPass(c.g), encPass(c.b));
  e = uCLift + e * (1.0 - uCLift);
  e = pow(max(e, 0.0), uCGamma) * uCGain;
  vec3 t = e + ext;
  return vec3(decPass(t.r), decPass(t.g), decPass(t.b));
}

// Eight ranges in the frozen order of ColorState.hsl. The centres arrive as
// uniforms because the names (Red, Orange, ...) are DISPLAY hues and this pass
// works in Rec.2020: optics.ts converts them once (see HSL_CENTERS_WORKING).
// The per-side widths are the gaps to the neighbouring centres and the weight
// is a raised cosine over them, so ADJACENT BANDS SUM TO EXACTLY 1: the eight
// controls partition the hue circle instead of overlapping it, which is why
// moving one range cannot move another's centre (measured).
vec3 applyHsl(vec3 c) {
  vec3 ext = max(c - 1.0, 0.0);
  vec3 e = vec3(encPass(c.r), encPass(c.g), encPass(c.b));
  float mx = max(e.r, max(e.g, e.b));
  float mn = min(e.r, min(e.g, e.b));
  float ch = mx - mn;
  if (ch < 1e-5 || mx < 1e-5) return c;
  float h;
  if (mx == e.r) h = mod((e.g - e.b) / ch, 6.0);
  else if (mx == e.g) h = (e.b - e.r) / ch + 2.0;
  else h = (e.r - e.g) / ch + 4.0;
  h *= 60.0;
  float sat = ch / mx;
  float dh = 0.0;
  float ds = 0.0;
  float dl = 0.0;
  for (int i = 0; i < 8; i++) {
    float d = h - uHslC[i];
    d = d > 180.0 ? d - 360.0 : (d < -180.0 ? d + 360.0 : d);
    float t = d >= 0.0 ? d / max(uHslWR[i], 1e-3) : -d / max(uHslWL[i], 1e-3);
    if (t >= 1.0) continue;
    float w = 0.5 + 0.5 * cos(3.14159265 * t);
    dh += w * uHslHue[i];
    ds += w * uHslSat[i];
    dl += w * uHslLum[i];
  }
  // A near-neutral pixel has no meaningful hue, so it is not selected by any
  // range: without this the noise floor of a grey would pick up a hue shift.
  float sw = smoothstep(0.02, 0.15, sat);
  float h2 = mod(h + dh * 30.0 * sw + 360.0, 360.0);
  float s2 = clamp(sat * max(1.0 + ds * sw, 0.0), 0.0, 1.0);
  float v2 = max(mx * exp2(0.5 * dl * sw), 0.0);
  float hh = h2 / 60.0;
  float cc = v2 * s2;
  float xx = cc * (1.0 - abs(mod(hh, 2.0) - 1.0));
  vec3 r;
  if (hh < 1.0) r = vec3(cc, xx, 0.0);
  else if (hh < 2.0) r = vec3(xx, cc, 0.0);
  else if (hh < 3.0) r = vec3(0.0, cc, xx);
  else if (hh < 4.0) r = vec3(0.0, xx, cc);
  else if (hh < 5.0) r = vec3(xx, 0.0, cc);
  else r = vec3(cc, 0.0, xx);
  r += vec3(v2 - cc);
  vec3 t = r + ext;
  return vec3(decPass(t.r), decPass(t.g), decPass(t.b));
}

vec3 applyToneLocal(vec3 c, float hi, float sh, float con) {
  float L = max(dot(c, LW), 1e-7);
  float l2 = log2(L / 0.18);
  float mh = smoothstep(0.0, 3.5, l2);
  float ms = smoothstep(0.0, 3.5, -l2);
  float l2c = l2 + hi * 1.2 * mh + sh * 1.2 * ms;
  float g = exp2(con);
  const float A = 5.0;
  float sig = A * tanh(g * l2c / A);
  float l2o = mix(l2c, sig, abs(con));
  return c * exp2(l2o - l2);
}

void main() {
  vec4 s = texture(uScene, vUv * uSceneScale);
  vec3 c = max(s.rgb, 0.0);

  // Tone curve (luma row then per-channel rows).
  c = vec3(toneChannel(0, c.r), toneChannel(1, c.g), toneChannel(2, c.b));

  // Vibrance / saturation. Vibrance protects already-saturated colors and
  // skin/red hues (weight fades within ~40 degrees of 30-degree orange).
  float L = dot(c, LW);
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float chroma = mx - mn;
  float sat = chroma / max(mx, 1e-4);
  float h;
  if (chroma < 1e-5) h = 0.0;
  else if (mx == c.r) h = mod((c.g - c.b) / chroma, 6.0);
  else if (mx == c.g) h = (c.b - c.r) / chroma + 2.0;
  else h = (c.r - c.g) / chroma + 4.0;
  h *= 60.0;
  float hd = abs(h - 30.0);
  hd = min(hd, 360.0 - hd);
  float protect = mix(0.25, 1.0, smoothstep(15.0, 55.0, hd));
  float vib = uVibrance * protect * (1.0 - smoothstep(0.25, 0.85, sat));
  float sf = max(1.0 + uSaturation + vib, 0.0);
  c = max(mix(vec3(L), c, sf), 0.0);

  // Film block.
  if (uFilmOn == 1) {
    vec3 hal = uHalWeights.x * texture(uHal0, min(vUv * uHalScale0.xy, uHalScale0.zw)).rgb
             + uHalWeights.y * texture(uHal1, min(vUv * uHalScale1.xy, uHalScale1.zw)).rgb
             + uHalWeights.z * texture(uHal2, min(vUv * uHalScale2.xy, uHalScale2.zw)).rgb;
    float halL = max(dot(hal, LW), 0.0);
    // Automatic halation strength (docs/product.md finding 6): the halation a
    // frame receives scales with how much of it is specular, so normalizing by
    // the measured specular fraction keeps the effect at a constant visual
    // weight instead of asking for per-image tuning. A frame with the
    // reference amount of speculars (HAL_SPEC_REF of its area above the
    // bright-pass knee) is left exactly as the stock specifies; sparser
    // speculars are boosted, a blown-out frame is pulled back. Clamped so the
    // measurement can never invert the control.
    const float HAL_SPEC_REF = 0.02;
    const float HAL_SPEC_MIN = 0.002;
    float halScale = 1.0;
    if (uHalAuto > 0.5) {
      float spec = texelFetch(uSpec, ivec2(0, 0), 0).r;
      halScale = clamp(HAL_SPEC_REF / max(spec, HAL_SPEC_MIN), 0.4, 2.5);
    }
    // Halation adds pre-curve, in linear light, because it is light that
    // scattered off the film base and came back into the emulsion. The taking
    // matrix then turns that light into what each sensitised layer records
    // (docs/film-physics.md section 2): it is identity on the monochrome path
    // (bwWeights IS that path's taking row, applied below) and for any stock
    // with no encoded spectra, so it is applied unconditionally.
    vec3 filmIn = uTakingMatrix * (c + uHalTint * (halScale * halL));
    vec2 fragPx = vUv * uFrame;
    vec2 gp = fragPx / max(uGrainSizePx, 0.25);
    bool booleanGrain = uGrainMode == 2 && uGrainAmount > 0.0;
    vec3 pos;
    vec3 sig;
    vec3 nz;
    float tS; // luma-based logE index (silver LUT lookup)
    if (uMono == 1) {
      float m = dot(filmIn, uBwWeights);
      float t = (lg10(max(m, 1e-6) / 0.18) + 4.0) / 8.0;
      float tg = t;
      if (booleanGrain) {
        // One silver realization, shared by the three output channels.
        float dD = grainDeltaD(lamLutS(t).g / 2.302585092994046,
          uGrainSizePx * uGrainLayer.y, uGrainSeed, fragPx);
        tg = grainWalk(t, dD, dtLutS(t).g);
      }
      pos = filmLutS(tg);
      sig = vec3(sigmaLutS(t));
      nz = vec3(grainNoise(gp, uGrainSeed)); // single realization shared by RGB
      tS = t;
    } else {
      float tr = (lg10(max(filmIn.r, 1e-6) / 0.18) + 4.0) / 8.0;
      float tg = (lg10(max(filmIn.g, 1e-6) / 0.18) + 4.0) / 8.0;
      float tb = (lg10(max(filmIn.b, 1e-6) / 0.18) + 4.0) / 8.0;
      sig = vec3(sigmaLutS(tr), sigmaLutS(tg), sigmaLutS(tb));
      float gr = tr;
      float gg = tg;
      float gb = tb;
      if (booleanGrain) {
        // Three independent dye-cloud realizations, one per layer, each with
        // its own cloud size (the blue-sensitive/yellow layer is coarsest).
        const float LN10C = 2.302585092994046;
        gr = grainWalk(tr, grainDeltaD(lamLutS(tr).r / LN10C,
          uGrainSizePx * uGrainLayer.x, uGrainSeed, fragPx), dtLutS(tr).r);
        gg = grainWalk(tg, grainDeltaD(lamLutS(tg).g / LN10C,
          uGrainSizePx * uGrainLayer.y, uGrainSeed ^ 0x9E3779B9u, fragPx), dtLutS(tg).g);
        gb = grainWalk(tb, grainDeltaD(lamLutS(tb).b / LN10C,
          uGrainSizePx * uGrainLayer.z, uGrainSeed ^ 0x7F4A7C15u, fragPx), dtLutS(tb).b);
      }
      pos = vec3(filmLutS(gr).r, filmLutS(gg).g, filmLutS(gb).b);
      nz = vec3(grainNoise(gp, uGrainSeed),
                grainNoise(gp, uGrainSeed ^ 0x9E3779B9u),
                grainNoise(gp, uGrainSeed ^ 0x7F4A7C15u));
      tS = (lg10(max(dot(filmIn, LW), 1e-6) / 0.18) + 4.0) / 8.0;
    }
    // Adjacency (Mackie lines): developer-exhaustion unsharp correction in
    // the density domain, D' = D + amount * (D_pixel - D_blur). The per-pixel
    // proxy uses the SAME scene sample, formula and 3.0 D ceiling as the
    // half-res proxy texture (density pass), so a flat field yields zero
    // correction. The proxy texture is coverage-weighted (R = D * a, G = a,
    // a = scene alpha, 0 outside the rotated frame): dBlur = R / G is the
    // blur of in-frame density only, so edges against the frame border get
    // correction from in-frame content alone and rotation paints no rim.
    // Where coverage is ~0 there is nothing to compare against — fall back
    // to dPix (zero correction). The differential is clamped to +-1.5 D
    // (more than any real edge) before scaling, and the applied correction
    // to +-0.5 D; with the proxy ceiling this keeps low acutance amounts
    // subtle even against black content instead of saturating the clamp.
    // Adding dD to density multiplies transmittance (linear positive) by
    // 10^(-dD).
    if (uAdjAmount > 0.0) {
      float dPix = min(-lg10(max(dot(max(s.rgb, 0.0), LW), 1e-6)), 3.0);
      vec2 adjS = texture(uAdjDen, min(vUv * uAdjScale.xy, uAdjScale.zw)).rg;
      float dBlur = adjS.y > 1e-4 ? adjS.x / max(adjS.y, 1e-4) : dPix;
      float dDiff = clamp(dPix - dBlur, -1.5, 1.5);
      float dAdj = clamp(uAdjAmount * dDiff, -0.5, 0.5);
      pos *= pow(10.0, -dAdj);
    }
    // The rendering matrix mixes DYE DENSITIES, not linear positives. Every
    // stage it stands for is linear in density and not in transmittance: the
    // image dyes' densities add, the enlarger light a colour negative passes
    // is 10^-D of the lamp, the paper's dye amounts are linear in the LOG of
    // the exposure they received, and the print's reflection density is linear
    // in those dye amounts. So the physically right composition of the layers
    // is D_out = M * D_pos, which on the linear positive is the weighted
    // geometric mean pos^M, not the arithmetic mix M * pos.
    //
    // The two agree exactly on the neutral axis (rows sum to 1, so a grey maps
    // to itself either way) and to first order near it, which is why the
    // difference is invisible in a grey-axis check. They diverge in proportion
    // to how far apart the three records are — i.e. with saturation — and an
    // arithmetic mix injects a fixed fraction of the dominant record into the
    // other two, which desaturates and rotates the hue. On the colour-negative
    // path, where the print stage puts ~0.25 off-diagonal into the matrix, that
    // was a 35-degree rotation of a saturated red into orange: the reference
    // portrait's dress measured hue 348 in the clean develop and 24 through
    // Portra 400, and measures 10 through the same stock now.
    //
    // Guarded at 1e-8 so a record that underflows to zero cannot produce a
    // -inf density. That is density 8, four decades below the darkest value any
    // stock and chemistry combination puts in the LUT (measured: 3.0e-6, i.e.
    // density 5.5, on cross-processed Velvia), so the guard never clamps a
    // tone that a photograph can actually reach.
    vec3 f = uBaseTint * exp2(uDyeMatrix * log2(max(pos, 1e-8)));
    // Bleach bypass: retained silver adds neutral density on top of the dye
    // image, linear_out *= 10^(-retain * D_silver(logE)). After dye matrix
    // and base tint, before grain.
    if (uSilverRetain > 0.0) {
      f *= pow(10.0, -uSilverRetain * silverLutS(tS));
    }
    // Legacy calibrated-sigma grain (uGrainMode 1) for runtimes that arrive
    // without the boolean-grain extension; mode 2 already walked the curve.
    if (uGrainMode == 1) f += nz * sig * uGrainAmount;
    f = max(f, 0.0);
    c = mix(c, f, uFilmStrength);
  }

  // Vignette, radial in crop-frame coordinates.
  if (uVig.x != 0.0) {
    vec2 cc = uCrop.xy + 0.5 * uCrop.zw;
    vec2 hs = max(0.5 * uCrop.zw, vec2(1e-4));
    vec2 p = (vUv - cc) / hs;
    float aspect = (uCrop.z * uFrame.x) / max(uCrop.w * uFrame.y, 1.0);
    float rPos = max(uVig.z, 0.0);   // toward circular
    float rNeg = max(-uVig.z, 0.0);  // toward rectangular (superellipse)
    vec2 circ = vec2(aspect, 1.0) / max(aspect, 1.0);
    vec2 q = p * mix(vec2(1.0), circ, rPos);
    float n = mix(2.0, 8.0, rNeg);
    float d = pow(pow(abs(q.x), n) + pow(abs(q.y), n), 1.0 / n);
    float mid = mix(0.15, 1.5, uVig.y);
    float fe = max(uVig.w, 0.02) * 1.25;
    float tv = clamp((d - mid) / fe, 0.0, 1.0);
    tv = tv * tv * (3.0 - 2.0 * tv);
    c = max(c * (1.0 + uVig.x * tv), 0.0);
  }

  // Colour: the enlarger head and the eight-range colour editor. Both sit
  // AFTER the film block — filtration is dialled on the printing light, not on
  // the negative — and BEFORE the local adjustments, so a burn under the
  // enlarger acts on the graded print, which is the physical order.
  if (uWheelsOn == 1) c = applyWheels(c);
  if (uHslOn == 1) c = applyHsl(c);

  // Dodging and burning. These are PRINT operations: the negative has already
  // been developed above, and what happens here is what a pair of hands does
  // under the enlarger — so the block sits at the very end of the chain, after
  // the lens vignette that belongs to the capture.
  //
  // Up to eight masks are applied in ONE pass by accumulating their parameter
  // deltas, coverage-weighted: no per-mask re-run of the chain. Geometric
  // masks are read from their atlas tile; luminosity masks are evaluated here
  // against the luminance of the CURRENT render, which is the only place that
  // number exists. Masks are normalized in the CROPPED frame, hence the uCrop
  // remap.
  if (uMaskCount > 0) {
    vec2 muv = (vUv - uCrop.xy) / max(uCrop.zw, vec2(1e-6));
    float Lenc = srgbEnc(clamp(dot(max(c, 0.0), LW), 0.0, 1.0));
    float acc = 0.0;
    float ev = 0.0;
    float con = 0.0;
    float hiA = 0.0;
    float shA = 0.0;
    float sat = 0.0;
    float cla = 0.0;
    mat3 wb = mat3(0.0);
    for (int i = 0; i < 8; i++) {
      if (i >= uMaskCount) break;
      vec4 mc = uMaskC[i];
      float own;
      if (mc.x < 0.5) {
        float idx = uMaskL[i].w;
        vec2 tile = vec2(mod(idx, uAtlas.x), floor(idx / uAtlas.x));
        // Clamp inside the tile by half a texel: a bilinear tap must never
        // reach into the neighbouring mask's tile.
        vec2 t = clamp(muv, vec2(uAtlas.z), vec2(1.0 - uAtlas.z));
        own = texture(uMaskAtlas, (tile + t) / uAtlas.xy).r;
      } else {
        own = lumSelect(Lenc, uMaskL[i]);
      }
      if (mc.z > 0.5) own = 1.0 - own;
      own = clamp(own, 0.0, 1.0) * mc.w;
      // add: independent; subtract: only outside the masks above; intersect:
      // only inside them. Matches combineStep() in web/src/masks/index.ts.
      float eff = mc.y < 0.5 ? own : (mc.y < 1.5 ? own * (1.0 - acc) : own * acc);
      acc = acc + eff - acc * eff;
      ev += eff * uMaskA[i].x;
      con += eff * uMaskA[i].y;
      hiA += eff * uMaskA[i].z;
      shA += eff * uMaskA[i].w;
      sat += eff * uMaskB[i].x;
      cla += eff * uMaskB[i].y;
      wb += eff * uMaskWb[i];
    }
    // Stacked masks can accumulate past the range one control has. Exposure
    // keeps its full stacked authority (a burn on top of a burn is a longer
    // burn); the shaping controls are clamped to the range their maths is
    // monotone over.
    ev = clamp(ev, -8.0, 8.0);
    con = clamp(con, -1.0, 1.0);
    hiA = clamp(hiA, -1.0, 1.0);
    shA = clamp(shA, -1.0, 1.0);
    sat = clamp(sat, -1.0, 1.0);
    cla = clamp(cla, -1.0, 1.0);
    if (ev != 0.0) c *= exp2(ev);
    if (con != 0.0 || hiA != 0.0 || shA != 0.0) c = applyToneLocal(c, hiA, shA, con);
    // Print filtration: the accumulated relative white-balance shift, stored
    // as (M - I) so an unused mask contributes exactly nothing.
    c = max(c + wb * c, 0.0);
    if (sat != 0.0) {
      float Ls = dot(c, LW);
      c = max(mix(vec3(Ls), c, max(1.0 + sat, 0.0)), 0.0);
    }
    // Clarity: mid-frequency local contrast in the linear domain. The
    // differential is the pixel's log2 luminance against a heavily blurred
    // copy of the same scene, CLAMPED to one stop before it is scaled, so the
    // control lifts structure instead of drawing a halo around every hard
    // edge: the gain can never exceed +-1/2 stop.
    if (cla != 0.0 && uClarityOn > 0.5) {
      float lp = max(dot(max(s.rgb, 0.0), LW), 1e-5);
      vec3 bl = texture(uLocalBlur, min(vUv * uLocalBlurScale.xy, uLocalBlurScale.zw)).rgb;
      float lb = max(dot(max(bl, 0.0), LW), 1e-5);
      float d = clamp(log2(lp / lb), -1.0, 1.0);
      c = max(c * exp2(0.5 * cla * d), 0.0);
    }
  }

  o = vec4(c, s.a);
}
`;

/**
 * Display pass: Rec.2020 -> sRGB with hue-preserving gamut mapping
 * (desaturate toward luma, no per-channel clipping, no hue flips), sRGB
 * encode, interleaved-gradient ordered dither, composite over stage color.
 */
export const FS_DISPLAY = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform mat3 uCsc;      // linear Rec.2020 -> linear sRGB
uniform float uDither;  // 0 or 1/255
uniform vec3 uStage;    // stage background, already sRGB-encoded
uniform float uClipWarn; // 0 off, 1 paint clipped highlights/shadows
// -- soft proofing (docs/darkroom.md section 7). Bound by the canvas, the
// renderDisplay probe and the export paths from the SAME ProofSession frame,
// so preview and file share matrices and paper. The export passes a proof view
// with uProofWarn = 0: the flat-grey gamut marker is a screen overlay and is
// never baked into a file. The histogram and thumbnails bind uProof = 0.
uniform int uProof;      // 0 off, 1 relative colorimetric, 2 perceptual
uniform mat3 uProofM;    // linear Rec.2020 -> the proofed space, white to white
uniform mat3 uProofBack; // the proofed space -> linear sRGB
uniform float uProofWarn; // 1 = paint out-of-gamut pixels
uniform float uProofPaper; // 1 = simulate paper white and black
uniform vec3 uPaperW;    // paper white, linear sRGB
uniform vec3 uPaperB;    // paper black, linear sRGB
// Origin of this framebuffer inside the whole output image, px (v0.7 banded
// export). See FS_USM for why the dither needs it; zero for every other draw.
uniform vec2 uOrigin;

const vec3 SLW = vec3(0.2126, 0.7152, 0.0722); // Rec.709/sRGB luma
// Out-of-gamut is painted the neutral 50 % grey the trade uses, so it cannot
// be confused with the clipping warning's red and blue. 128/255 exactly.
const vec3 OOG = vec3(0.5019608);
// Perceptual intent compresses the WHOLE gamut a little rather than only
// moving the offenders, so the relationships between near-boundary colours
// survive. This is that compression, in saturation.
const float PERCEPTUAL_PULL = 0.06;

float srgbEnc(float x) {
  return x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1.0 / 2.4) - 0.055;
}

/** Minimal desaturation toward luma that brings a colour inside [0,1]. */
float gamutPull(vec3 c, float L) {
  float mn = min(c.r, min(c.g, c.b));
  float mx = max(c.r, max(c.g, c.b));
  float f = 0.0;
  if (mn < 0.0 && L > 0.0) f = max(f, mn / (mn - L));
  if (mx > 1.0 && L < 1.0) f = max(f, (mx - 1.0) / (mx - L));
  return clamp(f, 0.0, 1.0);
}

void main() {
  vec4 t = texture(uTex, vUv);
  vec3 c = uCsc * max(t.rgb, 0.0);
  bool oog = false;
  if (uProof > 0) {
    vec3 d = uProofM * max(t.rgb, 0.0);
    oog = any(lessThan(d, vec3(-0.0005))) || any(greaterThan(d, vec3(1.0005)));
    float Ld = clamp(dot(d, SLW), 0.0, 1.0);
    float f = gamutPull(d, Ld);
    if (uProof == 2) f = clamp(f + PERCEPTUAL_PULL, 0.0, 1.0);
    d = clamp(mix(d, vec3(Ld), f), 0.0, 1.0);
    c = uProofBack * d;
    if (uProofPaper > 0.5) c = uPaperB + (uPaperW - uPaperB) * clamp(c, 0.0, 1.0);
  }
  // Gamut soft-clip: minimal desaturation toward luma that brings the pixel
  // inside [0,1]; preserves hue and luma, then a final clamp.
  float L = dot(c, SLW);
  float mn = min(c.r, min(c.g, c.b));
  float mx = max(c.r, max(c.g, c.b));
  float f = 0.0;
  if (mn < 0.0 && L > 0.0) f = max(f, mn / (mn - L));
  if (mx > 1.0 && L < 1.0) f = max(f, (mx - 1.0) / (mx - L));
  f = clamp(f, 0.0, 1.0);
  c = clamp(mix(c, vec3(L), f), 0.0, 1.0);
  vec3 e = vec3(srgbEnc(c.r), srgbEnc(c.g), srgbEnc(c.b));
  // Clipping warning. Measured on the DISPLAY-referred result (what the export
  // would contain), so it answers "will this print lose detail" rather than
  // "was the sensor saturated": highlights that reach the top of the encoded
  // range paint red, shadows crushed to black paint blue. The pre-clip value mx
  // is used for highlights so a colour driven past the gamut boundary still
  // registers even after the soft-clip pulls it back to 1.0.
  if (uClipWarn > 0.5) {
    float hiMax = max(mx, max(e.r, max(e.g, e.b)));
    float loMin = min(e.r, min(e.g, e.b));
    if (hiMax >= 0.9961) {          // >= 254/255 in the encoded output
      e = vec3(0.85, 0.13, 0.09);
    } else if (loMin <= 0.0039) {   // <= 1/255
      e = vec3(0.13, 0.36, 0.75);
    }
  }
  // Interleaved gradient noise (Jimenez), ordered with a blue-ish spectrum.
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy + uOrigin, vec2(0.06711056, 0.00583715))));
  e += (ign - 0.5) * uDither;
  // The gamut warning is painted last and flat (no dither), so an out-of-gamut
  // pixel is exactly 128,128,128 and can be counted rather than eyeballed.
  if (oog && uProofWarn > 0.5) e = OOG;
  vec3 outc = mix(uStage, e, clamp(t.a, 0.0, 1.0));
  o = vec4(outc, 1.0);
}
`;
