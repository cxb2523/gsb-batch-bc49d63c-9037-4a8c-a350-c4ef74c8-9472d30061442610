import { BasePass } from '../core/BasePass.js'
import type { PassRegistry } from '../core/BasePass.js'

export interface GaussianBlurOptions {
  /** Blur sigma (standard deviation in pixels). Blender: Bilateral Blur → Iterations. Default 2. */
  sigma?: number
  /** Number of passes (1 = single-direction, 2 = separable H then V). Default 2. */
  passes?: number
}

/**
 * Subset of three/addons ShaderPass that this node depends on.
 * The composer owns the ping-pong buffers, so the node itself never
 * allocates a WebGLRenderTarget — there is nothing to leak per pass.
 */
interface ShaderPassLike {
  /** Cloned shader uniforms; `resolution` is the uniform kept in sync on resize. */
  uniforms: { resolution: { value: number[] } }
  /** Called by EffectComposer with the *drawing-buffer* size on add and on resize. */
  setSize(width: number, height: number): void
  dispose(): void
}

type ShaderPassCtor = new (shader: unknown) => ShaderPassLike

/**
 * GaussianBlur — separable Gaussian blur.
 * Blender Compositor: Blur node (Gaussian filter type) / Bilateral Blur.
 *
 * Separable implementation:
 *   - passes >= 2 → two shader passes, horizontal first then vertical, chained
 *     through the EffectComposer's read/write buffers (true 2D Gaussian).
 *   - passes == 1 → a single horizontal pass (one-directional blur).
 *
 * `sigma` controls the standard deviation in pixels and fixes the 7-tap kernel
 * weights. Every generated shader pass overrides setSize() so its `resolution`
 * uniform always matches the composer's actual drawing-buffer size; the texel
 * step (1 / resolution) therefore stays exactly one physical pixel and the
 * blur radius in pixels is resolution-independent.
 */
export class GaussianBlur extends BasePass {
  readonly passType = 'GaussianBlur'
  parameters: { sigma: number; passes: number }

  constructor(opts: GaussianBlurOptions = {}) {
    super()
    this.parameters = {
      sigma:  opts.sigma  ?? 2,
      passes: opts.passes ?? 2,
    }
  }

  _threePassDeps() { return ['ShaderPass'] }

  _buildThree(width: number, height: number, reg: PassRegistry): unknown {
    const ShaderPass = reg['ShaderPass'] as ShaderPassCtor | undefined
    if (!ShaderPass) throw new Error('GaussianBlur: ShaderPass not found.')

    const sigma = Math.max(0.1, this.parameters.sigma)
    // 7-tap kernel weights from sigma (normalised so the taps sum to 1).
    const kernel = gaussKernel7(sigma)
    const separable = this.parameters.passes >= 2

    const makePass = (horizontal: boolean): ShaderPassLike => {
      const pass = new ShaderPass({
        uniforms: {
          tDiffuse:   { value: null },
          // Seeded from the compile-time size and kept in sync via setSize().
          // EffectComposer forwards physical drawing-buffer pixels there
          // (CSS size × pixel ratio), so this uniform always names the exact
          // texel grid of the sampled buffer — nothing is hard-coded.
          resolution: { value: [width, height] },
          horizontal: { value: horizontal ? 1.0 : 0.0 },
          sigma:      { value: sigma },
        },
        vertexShader: `
          varying vec2 vUv;
          void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }
        `,
        fragmentShader: `
          uniform sampler2D tDiffuse;
          uniform vec2 resolution;
          uniform float horizontal;
          uniform float sigma;
          varying vec2 vUv;

          void main() {
            vec2 texel = 1.0 / resolution;
            vec2 dir   = horizontal > 0.5 ? vec2(texel.x, 0.0) : vec2(0.0, texel.y);

            float weights[7];
            weights[0] = ${kernel[0].toFixed(6)};
            weights[1] = ${kernel[1].toFixed(6)};
            weights[2] = ${kernel[2].toFixed(6)};
            weights[3] = ${kernel[3].toFixed(6)};
            weights[4] = ${kernel[4].toFixed(6)};
            weights[5] = ${kernel[5].toFixed(6)};
            weights[6] = ${kernel[6].toFixed(6)};

            vec4 result = vec4(0.0);
            for (int i = 0; i < 7; i++) {
              float offset = float(i - 3);
              result += texture2D(tDiffuse, vUv + dir * offset * sigma) * weights[i];
            }
            gl_FragColor = result;
          }
        `,
      })

      // EffectComposer.setSize() forwards the physical drawing-buffer
      // dimensions (CSS size × pixel ratio) to every pass. Track them so the
      // texel step stays exactly one physical pixel at any window resolution.
      pass.setSize = (nextWidth: number, nextHeight: number): void => {
        pass.uniforms.resolution.value[0] = nextWidth
        pass.uniforms.resolution.value[1] = nextHeight
      }
      // Seed immediately — addPass() also calls setSize(), but this keeps the
      // uniform correct even if the pass is used outside an EffectComposer.
      pass.setSize(width, height)

      return pass
    }

    // passes >= 2: horizontal then vertical, in order — the composer chains
    // them through its ping-pong render targets. passes == 1: horizontal only.
    const passes = separable
      ? [makePass(true), makePass(false)]
      : [makePass(true)]
    return passes
  }
}

function gaussKernel7(sigma: number): number[] {
  const k = [0, 0, 0, 0, 0, 0, 0]
  let sum = 0
  for (let i = 0; i < 7; i++) {
    const x = i - 3
    k[i] = Math.exp(-(x * x) / (2 * sigma * sigma))
    sum += k[i]
  }
  return k.map(v => v / sum)
}
