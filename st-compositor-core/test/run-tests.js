/**
 * Test suite for @st-compositor-core.
 * Runs in Node.js (ESM) — no DOM / WebGL required.
 * Tests construction, parameters, dependency declarations, and backend errors.
 */

import assert from 'assert'
import {
  BasePass,
  Bloom, DepthOfField, Blur, ChromaticAberration,
  Vignette, FilmGrain, ColorBalance, HueSaturation,
  BrightnessContrast, Gamma, Exposure, Mix, Pixelate, Sharpen,
  AlphaOver, SetAlpha, ZCombine, SeparateRGBA, CombineRGBA, SSAO, SSR,
  MotionBlur, LensFlare, GlareStreaks, GaussianBlur, CompositorOutput,
} from '../dist/index.js'

let passed = 0
let failed = 0
// Async tests (anything returning a promise) are tracked here and awaited
// before the summary, so a rejection counts as a failure with the correct
// exit code instead of escaping as an unhandled rejection.
const pending = []

function test(name, fn) {
  try {
    const result = fn()
    if (result && typeof result.then === 'function') {
      pending.push(result.then(
        () => { console.log(`  ✓ ${name}`); passed++ },
        (err) => {
          console.error(`  ✗ ${name}`)
          console.error(`    ${err && err.message ? err.message : err}`)
          failed++
        }
      ))
      return
    }
    console.log(`  ✓ ${name}`)
    passed++
  } catch (err) {
    console.error(`  ✗ ${name}`)
    console.error(`    ${err.message}`)
    failed++
  }
}

// ── All pass classes ──────────────────────────────────────────────────────────

const ALL_PASSES = [
  ['Bloom',               () => new Bloom()],
  ['DepthOfField',        () => new DepthOfField()],
  ['Blur',                () => new Blur()],
  ['ChromaticAberration', () => new ChromaticAberration()],
  ['Vignette',            () => new Vignette()],
  ['FilmGrain',           () => new FilmGrain()],
  ['ColorBalance',        () => new ColorBalance()],
  ['HueSaturation',       () => new HueSaturation()],
  ['BrightnessContrast',  () => new BrightnessContrast()],
  ['Gamma',               () => new Gamma()],
  ['Exposure',            () => new Exposure()],
  ['Mix',                 () => new Mix()],
  ['Pixelate',            () => new Pixelate()],
  ['Sharpen',             () => new Sharpen()],
]

// ── Construction & parameters ─────────────────────────────────────────────────

console.log('\nConstruction & parameters')

for (const [name, make] of ALL_PASSES) {
  test(`${name} — constructs with defaults`, () => {
    const p = make()
    assert.ok(p instanceof BasePass, 'should extend BasePass')
    assert.ok(typeof p.parameters === 'object', 'should have parameters object')
    assert.strictEqual(p.enabled, true, 'should be enabled by default')
    assert.strictEqual(typeof p.passType, 'string', 'passType should be string')
  })

  test(`${name} — parameters are plain numbers`, () => {
    const p = make()
    for (const [key, val] of Object.entries(p.parameters)) {
      assert.strictEqual(typeof val, 'number', `parameters.${key} should be number, got ${typeof val}`)
    }
  })
}

// ── Custom constructor options ────────────────────────────────────────────────

console.log('\nCustom constructor options')

test('Bloom — accepts custom options', () => {
  const b = new Bloom({ threshold: 0.3, strength: 2.5, radius: 0.7 })
  assert.strictEqual(b.parameters.threshold, 0.3)
  assert.strictEqual(b.parameters.strength,  2.5)
  assert.strictEqual(b.parameters.radius,    0.7)
})

test('Blur — accepts custom radius', () => {
  const b = new Blur({ radius: 10, x: 0.5, y: 0.5 })
  assert.strictEqual(b.parameters.radius, 10)
  assert.strictEqual(b.parameters.x, 0.5)
  assert.strictEqual(b.parameters.y, 0.5)
})

test('ChromaticAberration — accepts custom offset', () => {
  const c = new ChromaticAberration({ offset: 0.01 })
  assert.strictEqual(c.parameters.offset, 0.01)
})

test('Vignette — accepts custom darkness and offset', () => {
  const v = new Vignette({ darkness: 0.9, offset: 0.8 })
  assert.strictEqual(v.parameters.darkness, 0.9)
  assert.strictEqual(v.parameters.offset,   0.8)
})

test('FilmGrain — greyscale converts to number', () => {
  const f = new FilmGrain({ intensity: 0.6, greyscale: true })
  assert.strictEqual(f.parameters.greyscale, 1)
  assert.strictEqual(f.parameters.intensity, 0.6)
})

test('ColorBalance — accepts lift/gamma/gain per channel', () => {
  const c = new ColorBalance({ liftR: 0.1, gammaG: 1.2, gainB: 0.8 })
  assert.strictEqual(c.parameters.liftR,  0.1)
  assert.strictEqual(c.parameters.gammaG, 1.2)
  assert.strictEqual(c.parameters.gainB,  0.8)
  // Unspecified channels should be defaults
  assert.strictEqual(c.parameters.liftG,  0)
  assert.strictEqual(c.parameters.gammaR, 1)
})

test('HueSaturation — accepts all options', () => {
  const h = new HueSaturation({ hue: 0.7, saturation: 2.0, value: 0.8, fac: 0.5 })
  assert.strictEqual(h.parameters.hue,        0.7)
  assert.strictEqual(h.parameters.saturation, 2.0)
  assert.strictEqual(h.parameters.value,      0.8)
  assert.strictEqual(h.parameters.fac,        0.5)
})

test('BrightnessContrast — accepts brightness and contrast', () => {
  const b = new BrightnessContrast({ brightness: 0.2, contrast: 0.5 })
  assert.strictEqual(b.parameters.brightness, 0.2)
  assert.strictEqual(b.parameters.contrast,   0.5)
})

test('Gamma — accepts gamma value', () => {
  const g = new Gamma({ gamma: 2.2 })
  assert.strictEqual(g.parameters.gamma, 2.2)
})

test('Exposure — accepts EV stops', () => {
  const e = new Exposure({ exposure: -1 })
  assert.strictEqual(e.parameters.exposure, -1)
})

test('Mix — accepts fac', () => {
  const m = new Mix({ fac: 0.3 })
  assert.strictEqual(m.parameters.fac, 0.3)
})

test('Pixelate — accepts pixelSize', () => {
  const p = new Pixelate({ pixelSize: 16 })
  assert.strictEqual(p.parameters.pixelSize, 16)
})

test('Sharpen — accepts intensity', () => {
  const s = new Sharpen({ intensity: 0.9 })
  assert.strictEqual(s.parameters.intensity, 0.9)
})

// ── Runtime parameter mutation ────────────────────────────────────────────────

console.log('\nRuntime parameter mutation (GSAP compatibility)')

test('parameters are directly mutable', () => {
  const b = new Bloom({ strength: 1.0 })
  b.parameters.strength = 3.0
  assert.strictEqual(b.parameters.strength, 3.0)
})

test('enabled flag is mutable', () => {
  const b = new Blur()
  b.enabled = false
  assert.strictEqual(b.enabled, false)
})

// ── _threePassDeps ────────────────────────────────────────────────────────────

console.log('\n_threePassDeps declarations')

test('Bloom declares UnrealBloomPass', () => {
  assert.ok(new Bloom()._threePassDeps().includes('UnrealBloomPass'))
})

test('DepthOfField declares BokehPass', () => {
  assert.ok(new DepthOfField()._threePassDeps().includes('BokehPass'))
})

test('FilmGrain declares FilmPass', () => {
  assert.ok(new FilmGrain()._threePassDeps().includes('FilmPass'))
})

test('ShaderPass-based passes declare ShaderPass', () => {
  const shaderPasses = [
    new Blur(), new ChromaticAberration(), new Vignette(),
    new ColorBalance(), new HueSaturation(), new BrightnessContrast(),
    new Gamma(), new Exposure(), new Mix(), new Pixelate(), new Sharpen(),
  ]
  for (const p of shaderPasses) {
    assert.ok(
      p._threePassDeps().includes('ShaderPass'),
      `${p.passType} should declare ShaderPass`
    )
  }
})

// ── pmndrs _isPmndrsEffect ────────────────────────────────────────────────────

console.log('\npmndrs effect flags')

test('Bloom is a pmndrs effect', ()  => assert.strictEqual(new Bloom()._isPmndrsEffect, true))
test('Vignette is a pmndrs effect',  () => assert.strictEqual(new Vignette()._isPmndrsEffect, true))
test('Pixelate is a pmndrs effect',  () => assert.strictEqual(new Pixelate()._isPmndrsEffect, true))
test('Exposure is a pmndrs effect',  () => assert.strictEqual(new Exposure()._isPmndrsEffect, true))
test('Blur is NOT a pmndrs effect (ShaderPass-only)', () => assert.strictEqual(new Blur()._isPmndrsEffect, false))
test('ColorBalance is NOT a pmndrs effect', () => assert.strictEqual(new ColorBalance()._isPmndrsEffect, false))

// ── _buildThree with empty registry throws clear error ────────────────────────

console.log('\n_buildThree error handling')

test('Bloom throws clear error when UnrealBloomPass missing', () => {
  assert.throws(
    () => new Bloom()._buildThree(1920, 1080, {}),
    /UnrealBloomPass not found/
  )
})

test('DepthOfField throws clear error when BokehPass missing', () => {
  assert.throws(
    () => new DepthOfField()._buildThree(1920, 1080, {}),
    /BokehPass not found/
  )
})

test('Blur throws clear error when ShaderPass missing', () => {
  assert.throws(
    () => new Blur()._buildThree(1920, 1080, {}),
    /ShaderPass not found/
  )
})

// ── _buildPmndrs default throws for unsupported passes ───────────────────────

console.log('\n_buildPmndrs default behaviour')

test('Mix._buildPmndrs throws — not a pmndrs effect', () => {
  assert.throws(() => new Mix()._buildPmndrs({}), /pmndrs backend is not supported/)
})

test('ColorBalance._buildPmndrs throws — not a pmndrs effect', () => {
  assert.throws(() => new ColorBalance()._buildPmndrs({}), /pmndrs backend is not supported/)
})

test('Bloom._buildPmndrs throws clear error when BloomEffect missing from registry', () => {
  assert.throws(() => new Bloom()._buildPmndrs({}), /BloomEffect not found/)
})

// ── Phase 2 — Compositing operations ─────────────────────────────────────────

console.log('\nPhase 2 — Compositing operations')

test('AlphaOver constructs with defaults', () => {
  const p = new AlphaOver()
  assert.strictEqual(p.passType, 'AlphaOver')
  assert.strictEqual(p.parameters.fac, 1.0)
  assert.strictEqual(p.parameters.bgR, 0)
})

test('AlphaOver respects background colour', () => {
  const p = new AlphaOver({ background: '#ff0000' })
  assert(Math.abs(p.parameters.bgR - 1.0) < 0.01)
  assert(Math.abs(p.parameters.bgG) < 0.01)
})

test('AlphaOver _threePassDeps returns ShaderPass', () => {
  assert.deepStrictEqual(new AlphaOver()._threePassDeps(), ['ShaderPass'])
})

test('AlphaOver _buildThree throws when ShaderPass missing', () => {
  assert.throws(() => new AlphaOver()._buildThree(1, 1, {}), /ShaderPass not found/)
})

test('SetAlpha constructs with defaults', () => {
  const p = new SetAlpha()
  assert.strictEqual(p.passType, 'SetAlpha')
  assert.strictEqual(p.parameters.alpha, 1.0)
})

test('SetAlpha custom alpha', () => {
  assert.strictEqual(new SetAlpha({ alpha: 0.5 }).parameters.alpha, 0.5)
})

test('SetAlpha _threePassDeps returns ShaderPass', () => {
  assert.deepStrictEqual(new SetAlpha()._threePassDeps(), ['ShaderPass'])
})

test('ZCombine constructs with defaults', () => {
  const p = new ZCombine()
  assert.strictEqual(p.passType, 'ZCombine')
  assert.strictEqual(p.parameters.split, 0.5)
  assert.strictEqual(p.parameters.softness, 0.1)
})

test('ZCombine _buildThree throws when ShaderPass missing', () => {
  assert.throws(() => new ZCombine()._buildThree(1, 1, {}), /ShaderPass not found/)
})

test('SeparateRGBA constructs with defaults', () => {
  const p = new SeparateRGBA()
  assert.strictEqual(p.passType, 'SeparateRGBA')
  assert.strictEqual(p.parameters.channel, 0)
})

test('SeparateRGBA respects channel option', () => {
  assert.strictEqual(new SeparateRGBA({ channel: 2 }).parameters.channel, 2)
})

test('SeparateRGBA _buildThree throws when ShaderPass missing', () => {
  assert.throws(() => new SeparateRGBA()._buildThree(1, 1, {}), /ShaderPass not found/)
})

test('CombineRGBA constructs with defaults', () => {
  const p = new CombineRGBA()
  assert.strictEqual(p.passType, 'CombineRGBA')
  assert.strictEqual(p.parameters.r, 1.0)
  assert.strictEqual(p.parameters.alpha, 1.0)
})

test('CombineRGBA custom channel gains', () => {
  const p = new CombineRGBA({ r: 2.0, g: 0.5, b: 0.0, alpha: 0.8 })
  assert.strictEqual(p.parameters.r, 2.0)
  assert.strictEqual(p.parameters.b, 0.0)
})

test('CombineRGBA _buildThree throws when ShaderPass missing', () => {
  assert.throws(() => new CombineRGBA()._buildThree(1, 1, {}), /ShaderPass not found/)
})

// ── Phase 3 — Advanced passes ─────────────────────────────────────────────────

console.log('\nPhase 3 — Advanced passes')

test('SSAO constructs with defaults', () => {
  const p = new SSAO()
  assert.strictEqual(p.passType, 'SSAO')
  assert.strictEqual(p.parameters.radius, 0.5)
  assert.strictEqual(p.parameters.minDistance, 0.005)
})

test('SSAO _threePassDeps returns SSAOPass', () => {
  assert.deepStrictEqual(new SSAO()._threePassDeps(), ['SSAOPass'])
})

test('SSAO _buildThree throws when SSAOPass missing', () => {
  assert.throws(() => new SSAO()._buildThree(1, 1, {}), /SSAOPass not found/)
})

test('SSAO gives its normal render the same clipping planes it was given', () => {
  const plane = { normal: { z: -1 }, constant: 0 }
  class FakePass { constructor() { this.normalMaterial = {} } }
  const built = new SSAO({ clippingPlanes: [plane] })._buildThree(1, 1, { SSAOPass: FakePass, _scene: {}, _camera: {} })
  assert.deepStrictEqual(built.normalMaterial.clippingPlanes, [plane])
  const plain = new SSAO()._buildThree(1, 1, { SSAOPass: FakePass, _scene: {}, _camera: {} })
  assert.strictEqual(plain.normalMaterial.clippingPlanes, undefined, 'no planes given: the material is left alone')
})

test('CompositorOutput: the render target has no stencil by default, and gets one on request', async () => {
  const renderer = { getSize: (v) => v.set(64, 64), getPixelRatio: () => 1, setSize() {}, getDrawingBufferSize: (v) => v.set(64, 64) }
  const make = async (opts) => { const c = new CompositorOutput({ renderer, scene: {}, camera: {}, ...opts }); await c.compile(); return c._composer.renderTarget1 }
  const off = await make({})
  assert.strictEqual(off.stencilBuffer, false)
  assert.strictEqual(off.samples, 0)
  const on = await make({ stencil: true, samples: 4 })
  assert.strictEqual(on.stencilBuffer, true)
  assert.strictEqual(on.samples, 4)
})

test('SSAO _buildThree throws when scene missing', () => {
  assert.throws(() => new SSAO()._buildThree(1, 1, { SSAOPass: class {} }), /scene not provided/)
})

test('SSR constructs with defaults', () => {
  const p = new SSR()
  assert.strictEqual(p.passType, 'SSR')
  assert.strictEqual(p.parameters.maxDistance, 180)
  assert.strictEqual(p.parameters.opacity, 0.5)
  assert.strictEqual(p.parameters.maxRoughness, 0.8)
})

test('SSR _threePassDeps returns SSRPass', () => {
  assert.deepStrictEqual(new SSR()._threePassDeps(), ['SSRPass'])
})

test('SSR _buildThree throws when SSRPass missing', () => {
  assert.throws(() => new SSR()._buildThree(1, 1, {}), /SSRPass not found/)
})

test('SSR enabled flag works', () => {
  const p = new SSR()
  p.enabled = false
  assert.strictEqual(p.enabled, false)
})

// ── SECURITY: GLSL loop bounds are capped to compile-time constants ───────────

console.log('\nSecurity — GLSL loop-bound capping')

// Mock ShaderPass that captures the shader object it is constructed with, so we
// can read the generated fragmentShader and assert on the baked loop bound.
function captureFragmentShader(pass) {
  let captured = null
  const MockShaderPass = class { constructor(shader) { captured = shader } }
  pass._buildThree(1920, 1080, { ShaderPass: MockShaderPass })
  return captured.fragmentShader
}

// Extract every integer literal used as a `for (... i <= N ...)` / `i < N` bound.
function loopBounds(src) {
  const bounds = []
  const re = /for\s*\(\s*int\s+\w+\s*=\s*\d+\s*;\s*\w+\s*[<>]=?\s*(\d+)\s*;/g
  let m
  while ((m = re.exec(src)) !== null) bounds.push(Number(m[1]))
  return bounds
}

test('MotionBlur caps a huge samples value into the shader loop bound', () => {
  const src = captureFragmentShader(new MotionBlur({ samples: 1e9 }))
  const bounds = loopBounds(src)
  assert.ok(bounds.length > 0, 'expected a baked loop bound')
  assert.ok(bounds.every((b) => b <= 64), `loop bound not capped: ${bounds}`)
})

test('MotionBlur NaN samples does not produce NaN in the shader', () => {
  const src = captureFragmentShader(new MotionBlur({ samples: NaN }))
  assert.ok(!/NaN/.test(src), 'NaN leaked into generated GLSL')
  assert.ok(loopBounds(src).every((b) => b >= 1))
})

test('LensFlare caps a huge ghosts value into the shader loop bound', () => {
  const src = captureFragmentShader(new LensFlare({ ghosts: 1e9 }))
  const bounds = loopBounds(src)
  assert.ok(bounds.length > 0)
  assert.ok(bounds.every((b) => b <= 32), `loop bound not capped: ${bounds}`)
})

test('GlareStreaks caps huge length and streaks values', () => {
  const src = captureFragmentShader(new GlareStreaks({ length: 1e9, streaks: 1e9 }))
  assert.ok(loopBounds(src).every((b) => b <= 128), 'length loop not capped')
  assert.ok(!/NaN|Infinity/.test(src), 'NaN/Infinity leaked into generated GLSL')
})

// ── GaussianBlur — separable H+V blur, resolution tracking, lifecycle ─────────

console.log('\nGaussianBlur — separable blur')

// Fake ShaderPass: records the shader it was built with, mimics the real
// ShaderPass surface the node relies on (uniforms, setSize override slot,
// dispose), and counts disposals so GPU-resource leaks are observable.
let fakePassSeq = 0
class FakeShaderPass {
  constructor(shader) {
    this.id = ++fakePassSeq
    this.shader = shader
    this.uniforms = shader.uniforms
    this.disposed = false
  }
  // The real Pass base class exposes a no-op setSize; GaussianBlur overrides it.
  setSize() {}
  dispose() { this.disposed = true }
}
const gaussianRegistry = { ShaderPass: FakeShaderPass }

test('GaussianBlur constructs with defaults (sigma=2, passes=2)', () => {
  const p = new GaussianBlur()
  assert.strictEqual(p.passType, 'GaussianBlur')
  assert.strictEqual(p.parameters.sigma, 2)
  assert.strictEqual(p.parameters.passes, 2)
  assert.ok(p instanceof BasePass)
})

test('GaussianBlur _threePassDeps returns ShaderPass', () => {
  assert.deepStrictEqual(new GaussianBlur()._threePassDeps(), ['ShaderPass'])
})

test('GaussianBlur _buildThree throws when ShaderPass missing', () => {
  assert.throws(() => new GaussianBlur()._buildThree(1920, 1080, {}), /ShaderPass not found/)
})

test('GaussianBlur passes>=2 returns TWO ordered channels: horizontal then vertical', () => {
  const built = new GaussianBlur({ sigma: 2, passes: 2 })._buildThree(1920, 1080, gaussianRegistry)
  assert.ok(Array.isArray(built), 'separable blur must return an array of channels')
  assert.strictEqual(built.length, 2, 'passes>=2 expands to exactly two shader passes')
  assert.strictEqual(built[0].uniforms.horizontal.value, 1.0, 'first channel is horizontal')
  assert.strictEqual(built[1].uniforms.horizontal.value, 0.0, 'second channel is vertical')
  assert.notStrictEqual(built[0], built[1], 'the two channels are distinct pass instances')
})

test('GaussianBlur passes=1 returns a single horizontal-only channel', () => {
  const built = new GaussianBlur({ passes: 1 })._buildThree(1920, 1080, gaussianRegistry)
  assert.ok(Array.isArray(built), 'single-direction mode still returns an array')
  assert.strictEqual(built.length, 1, 'passes=1 produces exactly one shader pass')
  assert.strictEqual(built[0].uniforms.horizontal.value, 1.0, 'the single channel is horizontal')
})

test('GaussianBlur seeds resolution from the build size, not a hard-coded 1920x1080', () => {
  const built = new GaussianBlur()._buildThree(800, 600, gaussianRegistry)
  for (const channel of built) {
    assert.deepStrictEqual(channel.uniforms.resolution.value, [800, 600])
    assert.ok(!/1920|1080/.test(channel.shader.fragmentShader), 'no baked-in reference resolution in GLSL')
  }
})

test('GaussianBlur setSize tracks the composer drawing-buffer size on resize', () => {
  const built = new GaussianBlur()._buildThree(800, 600, gaussianRegistry)
  // EffectComposer.setSize forwards physical (drawing-buffer) pixels to every pass.
  for (const channel of built) channel.setSize(1280, 720)
  for (const channel of built) {
    assert.deepStrictEqual(channel.uniforms.resolution.value, [1280, 720])
  }
  // The texel step is derived in-shader as 1/resolution, so a fixed sigma keeps
  // the same pixel radius at any resolution.
  assert.ok(built[0].shader.fragmentShader.includes('vec2 texel = 1.0 / resolution;'))
})

test('GaussianBlur keeps the 7-tap kernel semantics driven by sigma', () => {
  const built = new GaussianBlur({ sigma: 3.5, passes: 2 })._buildThree(64, 64, gaussianRegistry)
  const src = built[0].shader.fragmentShader
  assert.strictEqual(built[0].uniforms.sigma.value, 3.5)
  assert.strictEqual(loopBounds(src).every((b) => b === 7), true, 'kernel loop stays bounded to 7 taps')
  // Symmetric normalised weights: first and last baked weights must match.
  const weights = [...src.matchAll(/weights\[\d\]\s*=\s*([0-9.]+);/g)].map((m) => Number(m[1]))
  assert.strictEqual(weights.length, 7)
  assert.ok(Math.abs(weights[0] - weights[6]) < 1e-9, 'kernel is symmetric')
  const sum = weights.reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(sum - 1) < 1e-6, `kernel weights normalise to 1 (got ${sum})`)
})

// ── GaussianBlur × CompositorOutput integration (real compile path) ───────────

function makeRenderer(cssWidth, cssHeight, pixelRatio = 1) {
  return {
    getSize: (v) => v.set(cssWidth, cssHeight),
    getPixelRatio: () => pixelRatio,
    getDrawingBufferSize: (v) => v.set(cssWidth * pixelRatio, cssHeight * pixelRatio),
    setSize() {},
    render() {},
  }
}

async function compileWith(passNodes, renderer = makeRenderer(640, 480)) {
  const comp = new CompositorOutput({ renderer, scene: {}, camera: {} })
  for (const node of passNodes) comp.add(node)
  await comp.compile()
  // Strip the fixed RenderPass head and OutputPass tail; only user passes remain.
  const middle = comp._composer.passes.slice(1, -1)
  return { comp, middle }
}

// Track GPU-resource disposal without a GL context: wrap dispose on every
// material and render target the composer created.
function spyDisposal(composer) {
  const disposed = { materials: 0, targets: 0 }
  for (const pass of composer.passes) {
    if (pass.material) {
      const original = pass.material.dispose.bind(pass.material)
      pass.material.dispose = () => { disposed.materials++; original() }
    }
  }
  for (const target of [composer.renderTarget1, composer.renderTarget2]) {
    const original = target.dispose.bind(target)
    target.dispose = () => { disposed.targets++; original() }
  }
  return disposed
}

test('CompositorOutput expands GaussianBlur into two chained, ordered channels', async () => {
  const { comp, middle } = await compileWith([new GaussianBlur({ passes: 2 })])
  assert.strictEqual(middle.length, 2, 'H and V channels are both added to the composer')
  assert.strictEqual(middle[0].uniforms.horizontal.value, 1.0, 'horizontal channel comes first')
  assert.strictEqual(middle[1].uniforms.horizontal.value, 0.0, 'vertical channel comes second')
  comp.dispose()
})

test('CompositorOutput passes=1 adds a single channel', async () => {
  const { comp, middle } = await compileWith([new GaussianBlur({ passes: 1 })])
  assert.strictEqual(middle.length, 1)
  assert.strictEqual(middle[0].uniforms.horizontal.value, 1.0)
  comp.dispose()
})

test('CompositorOutput feeds the drawing-buffer size into both channels', async () => {
  // pixelRatio 2 → physical 1280×960 even though the CSS size is 640×480.
  const { comp, middle } = await compileWith(
    [new GaussianBlur({ passes: 2 })],
    makeRenderer(640, 480, 2)
  )
  for (const channel of middle) {
    assert.deepStrictEqual(channel.uniforms.resolution.value, [1280, 960],
      'resolution must track physical drawing-buffer pixels, not CSS pixels or 1920x1080')
  }
  // The composer stores its logical size in CSS pixels and applies the pixel
  // ratio itself when forwarding sizes, matching EffectComposer's convention.
  assert.strictEqual(comp._composer._width, 640)
  assert.strictEqual(comp._composer._height, 480)
  assert.strictEqual(comp._composer._pixelRatio, 2)
  comp.dispose()
})

test('CompositorOutput.setSize fans the new size out to the blur channels', async () => {
  const { comp, middle } = await compileWith([new GaussianBlur({ passes: 2 })])
  comp.setSize(1024, 768)
  for (const channel of middle) {
    assert.deepStrictEqual(channel.uniforms.resolution.value, [1024, 768],
      'resize must update the texel step so the pixel blur radius does not drift')
  }
  comp.dispose()
})

test('CompositorOutput skips the whole group when GaussianBlur.enabled=false', async () => {
  const blur = new GaussianBlur({ passes: 2 })
  blur.enabled = false
  const { comp, middle } = await compileWith([blur])
  assert.strictEqual(middle.length, 0, 'neither H nor V channel may be compiled')
  comp.dispose()
})

test('CompositorOutput recompile disposes old channels and render targets (no leak)', async () => {
  const blur = new GaussianBlur({ passes: 2 })
  const { comp } = await compileWith([blur])
  const oldComposer = comp._composer
  const oldChannels = oldComposer.passes.slice(1, -1)
  assert.strictEqual(oldChannels.length, 2)
  const disposed = spyDisposal(oldComposer)
  // RenderPass owns no material; the material-bearing passes are H, V and Output.
  const oldMaterialCount = oldComposer.passes.filter((c) => c.material).length
  assert.strictEqual(oldMaterialCount, 3)

  await comp.compile() // must tear the previous round down before rebuilding

  assert.strictEqual(disposed.materials, 3,
    'every previous-round shader material (H + V + Output) is disposed')
  assert.strictEqual(disposed.targets, 2, 'both previous-round render targets are disposed')
  assert.notStrictEqual(comp._composer, oldComposer, 'a fresh composer replaces the old one')
  const rebuilt = comp._composer.passes.slice(1, -1)
  assert.strictEqual(rebuilt.length, 2, 'the new round rebuilds both channels')
  assert.ok(rebuilt.every((c) => !oldChannels.includes(c)), 'no stale channel instance survives')
  comp.dispose()
})

test('CompositorOutput remove leaves no residual blur channels after recompile', async () => {
  const blur = new GaussianBlur({ passes: 2 })
  const comp = new CompositorOutput({ renderer: makeRenderer(640, 480), scene: {}, camera: {} })
  comp.add(blur)
  await comp.compile()
  assert.strictEqual(comp._composer.passes.slice(1, -1).length, 2)

  comp.remove(blur)
  await comp.compile()
  assert.strictEqual(comp._composer.passes.slice(1, -1).length, 0,
    'removing the node then recompiling leaves no H/V channels behind')
  assert.strictEqual(comp.passes.length, 0)
  comp.dispose()
})

// ── Summary ───────────────────────────────────────────────────────────────────

await Promise.all(pending)

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
