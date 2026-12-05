// AsciiRenderer — two-pass WebGL rendering pipeline.
//
// Pass 1 (EdgeFBO): runs edge.frag.glsl on the source texture; outputs gradient
//   magnitude, angle, and luminance to a half-float FBO.
//
// Pass 2 (Screen): runs ascii.frag.glsl; reads the EdgeFBO and the glyph atlas
//   to composite the final typographic frame directly to the canvas.
//
// Three.js is used for context management, FBO handling, and built-in WebGL2
// capability detection.  RawShaderMaterial keeps full control of the GLSL.

import * as THREE from 'three';
import { GlyphAtlas } from './GlyphAtlas';
import { computeCellCount } from './layout';
import type { RendererConfig } from './types';

import commonVertSrc from './shaders/common.vert.glsl';
import edgeFragSrc   from './shaders/edge.frag.glsl';
import asciiFragSrc  from './shaders/ascii.frag.glsl';

export class AsciiRenderer {
  private readonly renderer:  THREE.WebGLRenderer;
  private readonly camera:    THREE.OrthographicCamera;
  private readonly geometry:  THREE.PlaneGeometry;

  // Pass 1
  private edgeFBO:      THREE.WebGLRenderTarget;
  private edgeMat:      THREE.RawShaderMaterial;
  private edgeScene:    THREE.Scene;

  // Pass 2
  private asciiMat:     THREE.RawShaderMaterial;
  private asciiScene:   THREE.Scene;

  // State
  private atlas:        GlyphAtlas;
  private atlasTex:     THREE.CanvasTexture;
  private config:       RendererConfig;
  private animId:       number | null = null;
  private sourceTex:    THREE.Texture | null = null;

  constructor(canvas: HTMLCanvasElement, config: RendererConfig) {
    this.config = { ...config };

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias:            false,
      alpha:                false,
      powerPreference:      'high-performance',
      preserveDrawingBuffer: true, // required for PNG export and ASCII text readback
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);

    // Orthographic camera looking straight at the quad — no perspective needed
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    // Full-screen quad: PlaneGeometry(2,2) spans NDC [-1,1] in both axes
    this.geometry = new THREE.PlaneGeometry(2, 2);

    // Glyph atlas — built once, uploaded as a texture
    this.atlas    = new GlyphAtlas({
      charset:    config.charset,
      fontSize:   config.fontSize,
      fontFamily: config.fontFamily,
    });
    this.atlasTex = this.buildAtlasTex();

    // Render targets + materials.  FBO resolution and the character grid are
    // both defined in physical backing-store pixels (DPR-scaled), never CSS
    // pixels, so they match the actual canvas being drawn into.
    const { width: pixelW, height: pixelH } = this.getPixelSize();
    this.edgeFBO  = this.makeEdgeFBO(pixelW, pixelH);
    this.edgeMat  = this.makeEdgeMat(pixelW, pixelH);
    this.asciiMat = this.makeAsciiMat();

    // Scene graphs — one mesh per pass
    const edgeMesh  = new THREE.Mesh(this.geometry, this.edgeMat);
    this.edgeScene  = new THREE.Scene();
    this.edgeScene.add(edgeMesh);

    const asciiMesh  = new THREE.Mesh(this.geometry, this.asciiMat);
    this.asciiScene  = new THREE.Scene();
    this.asciiScene.add(asciiMesh);
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  setSourceTexture(tex: THREE.Texture): void {
    this.sourceTex = tex;
    this.edgeMat.uniforms['uSource'].value  = tex;
    this.asciiMat.uniforms['uSource'].value = tex;
  }

  updateConfig(patch: Partial<RendererConfig>): void {
    Object.assign(this.config, patch);

    if (patch.edgeWeight !== undefined)
      this.asciiMat.uniforms['uEdgeWeight'].value = patch.edgeWeight;

    if (patch.contrast !== undefined)
      this.asciiMat.uniforms['uContrast'].value = patch.contrast;

    if (patch.fgColor !== undefined)
      (this.asciiMat.uniforms['uFgColor'].value as THREE.Color).set(patch.fgColor);

    if (patch.bgColor !== undefined)
      (this.asciiMat.uniforms['uBgColor'].value as THREE.Color).set(patch.bgColor);

    // Charset or font changes require a full atlas rebuild
    const needsAtlas = patch.charset !== undefined
      || patch.fontSize   !== undefined
      || patch.fontFamily !== undefined;

    if (needsAtlas) this.rebuildAtlas();

    // Cell size changes only affect grid density — recompute uCellCount from
    // the current backing-store dimensions so it can never go stale.
    if (patch.cellSize !== undefined) this.updateCellCount();
  }

  resize(cssWidth: number, cssHeight: number): void {
    this.renderer.setSize(cssWidth, cssHeight, false);

    // Actual backing-store pixel dimensions after DPR scaling
    const { width: w, height: h } = this.getPixelSize();

    this.edgeFBO.setSize(w, h);
    this.edgeMat.uniforms['uTexelSize'].value.set(1 / w, 1 / h);

    // Grid density is derived from the real canvas pixels, not the CSS size,
    // so the character grid tracks the actual drawable surface at any DPR.
    this.updateCellCount();
  }

  render(): void {
    if (!this.sourceTex) return;

    // Pass 1: edge detection to FBO
    this.renderer.setRenderTarget(this.edgeFBO);
    this.renderer.render(this.edgeScene, this.camera);

    // Pass 2: ASCII compositing to screen
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.asciiScene, this.camera);
  }

  /**
   * Start the animation loop.
   * @param onTick  Called every frame before rendering (for GIF/Math source tick).
   * @param onFps   Called once per second with the rolling FPS value.
   */
  startLoop(onTick?: () => void, onFps?: (fps: number) => void): void {
    let frames = 0;
    let t0 = performance.now();

    const loop = () => {
      onTick?.();
      this.render();
      frames++;
      const now = performance.now();
      if (now - t0 >= 1000) {
        onFps?.(Math.round(frames * 1000 / (now - t0)));
        frames = 0;
        t0 = now;
      }
      this.animId = requestAnimationFrame(loop);
    };
    this.animId = requestAnimationFrame(loop);
  }

  stopLoop(): void {
    if (this.animId !== null) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
  }

  /** Capture the current frame as a PNG Blob. Requires preserveDrawingBuffer: true. */
  exportPng(): Promise<Blob | null> {
    return new Promise<Blob | null>((resolve) =>
      this.renderer.domElement.toBlob(resolve, 'image/png'),
    );
  }

  /**
   * Convert the current rendered frame to plain ASCII text via a 2D canvas
   * pixel readback. High-luminance cells map to dense charset characters,
   * low-luminance cells map to sparse ones.
   */
  generateAsciiText(): string {
    const src = this.renderer.domElement;
    const w   = src.width;
    const h   = src.height;

    const tmp = document.createElement('canvas');
    tmp.width  = w;
    tmp.height = h;
    const ctx  = tmp.getContext('2d');
    if (!ctx) return '';
    ctx.drawImage(src, 0, 0);
    const { data: px } = ctx.getImageData(0, 0, w, h);

    const { cellSize, charset } = this.config;
    // Match the atlas: duplicate characters are packed only once.
    const uniqueChars = [...new Set([...charset])];
    const n    = uniqueChars.length;
    // Same physical-pixel grid the shader uses for uCellCount, so the exported
    // text has exactly one character per on-screen cell.
    const { cols, rows } = computeCellCount(w, h, cellSize);
    const lines: string[] = [];

    for (let row = 0; row < rows; row++) {
      let line = '';
      for (let col = 0; col < cols; col++) {
        const x0 = Math.floor(col * w / cols);
        const x1 = Math.floor((col + 1) * w / cols);
        const y0 = Math.floor(row * h / rows);
        const y1 = Math.floor((row + 1) * h / rows);
        let sum = 0, cnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const i = (y * w + x) * 4;
            sum += px[i] * 0.2126 + px[i + 1] * 0.7152 + px[i + 2] * 0.0722;
            cnt++;
          }
        }
        const lum = cnt > 0 ? sum / (cnt * 255) : 0;
        // Dense charset chars are at index 0 (@), sparse/space at index n-1.
        // High luminance = more fg pixels = denser character = lower index.
        const idx = Math.min(n - 1, Math.floor((1 - lum) * n));
        line += uniqueChars[idx];
      }
      lines.push(line);
    }
    return lines.join('\n');
  }

  dispose(): void {
    this.stopLoop();
    this.edgeFBO.dispose();
    this.edgeMat.dispose();
    this.asciiMat.dispose();
    this.atlasTex.dispose();
    this.geometry.dispose();
    this.renderer.dispose();
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private buildAtlasTex(): THREE.CanvasTexture {
    const tex       = new THREE.CanvasTexture(this.atlas.canvas);
    tex.minFilter   = THREE.NearestFilter;
    tex.magFilter   = THREE.NearestFilter;
    tex.needsUpdate = true;
    return tex;
  }

  private makeEdgeFBO(w: number, h: number): THREE.WebGLRenderTarget {
    return new THREE.WebGLRenderTarget(w, h, {
      type:      THREE.HalfFloatType,
      format:    THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });
  }

  private makeEdgeMat(w: number, h: number): THREE.RawShaderMaterial {
    return new THREE.RawShaderMaterial({
      glslVersion:    THREE.GLSL3,
      vertexShader:   commonVertSrc,
      fragmentShader: edgeFragSrc,
      uniforms: {
        uSource:    { value: null },
        uTexelSize: { value: new THREE.Vector2(1 / w, 1 / h) },
      },
    });
  }

  private makeAsciiMat(): THREE.RawShaderMaterial {
    const { metrics } = this.atlas;
    const { width: pixelW, height: pixelH } = this.getPixelSize();
    const { cols, rows } = computeCellCount(pixelW, pixelH, this.config.cellSize);

    return new THREE.RawShaderMaterial({
      glslVersion:    THREE.GLSL3,
      vertexShader:   commonVertSrc,
      fragmentShader: asciiFragSrc,
      uniforms: {
        uSource:     { value: null },
        uEdge:       { value: this.edgeFBO.texture },
        uAtlas:      { value: this.atlasTex },
        uCellCount:  { value: new THREE.Vector2(cols, rows) },
        uAtlasDims:  { value: new THREE.Vector2(metrics.cols, metrics.rows) },
        uEdgeWeight: { value: this.config.edgeWeight },
        uContrast:   { value: this.config.contrast },
        uFgColor:    { value: new THREE.Color(this.config.fgColor) },
        uBgColor:    { value: new THREE.Color(this.config.bgColor) },
        uCharCount:  { value: metrics.charCount },
      },
    });
  }

  /**
   * Push the current backing-store pixel size + cell size into the shader's
   * uCellCount uniform.  Single code path used by construction, resize, and
   * cellSize config updates so the grid can never diverge from the canvas.
   */
  private updateCellCount(): void {
    const { width, height } = this.getPixelSize();
    const { cols, rows } = computeCellCount(width, height, this.config.cellSize);
    this.asciiMat.uniforms['uCellCount'].value.set(cols, rows);
  }

  /** Physical (DPR-scaled) backing-store dimensions of the WebGL canvas. */
  private getPixelSize(): { width: number; height: number } {
    const { width, height } = this.renderer.domElement;
    return {
      width:  Math.max(1, width),
      height: Math.max(1, height),
    };
  }

  private rebuildAtlas(): void {
    // Release the GPU resources backing the previous atlas before swapping it
    // out, so no stale texture data can linger.
    this.atlasTex.dispose();
    this.atlas = new GlyphAtlas({
      charset:    this.config.charset,
      fontSize:   this.config.fontSize,
      fontFamily: this.config.fontFamily,
    });
    this.atlasTex = this.buildAtlasTex();

    // Update the texture, grid dimensions and character count atomically —
    // all three describe the same atlas and must change together.
    const { metrics } = this.atlas;
    const u = this.asciiMat.uniforms;
    u['uAtlas'].value     = this.atlasTex;
    u['uAtlasDims'].value.set(metrics.cols, metrics.rows);
    u['uCharCount'].value = metrics.charCount;
  }
}
