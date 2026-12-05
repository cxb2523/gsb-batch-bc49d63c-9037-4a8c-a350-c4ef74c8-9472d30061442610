// Small WebGL2 helpers: shader compilation with error reporting, texture and
// render-target management. Targets are reallocated only when their size
// changes, so steady-state rendering performs zero GL object churn.

export interface Target {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
  w: number;   // allocated texture width
  h: number;   // allocated texture height
  lw: number;  // logical (rendered) width, <= w
  lh: number;  // logical (rendered) height, <= h
  ifmt: number;
}

/** Allocation granularity for padded (grow-only) targets. */
export const TARGET_GRANULARITY = 64;
/** Padded targets shrink only when the needed alloc drops below 75 % of the current one. */
const SHRINK_FACTOR = 0.75;

function compileShader(
  gl: WebGL2RenderingContext, type: number, src: string, label: string,
): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error(`gpu: createShader failed for ${label}`);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? 'no log';
    gl.deleteShader(sh);
    throw new Error(`gpu: shader compile failed (${label}): ${log}`);
  }
  return sh;
}

export function compileProgram(
  gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string, label: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc, `${label}.vert`);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc, `${label}.frag`);
  const prog = gl.createProgram();
  if (!prog) throw new Error(`gpu: createProgram failed for ${label}`);
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? 'no log';
    gl.deleteProgram(prog);
    throw new Error(`gpu: program link failed (${label}): ${log}`);
  }
  return prog;
}

export function createTex(
  gl: WebGL2RenderingContext, w: number, h: number, ifmt: number, filter: number,
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('gpu: createTexture failed');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, ifmt, w, h);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function allocTarget(
  gl: WebGL2RenderingContext, w: number, h: number, lw: number, lh: number,
  ifmt: number, filter: number,
): Target {
  const tex = createTex(gl, w, h, ifmt, filter);
  const fbo = gl.createFramebuffer();
  if (!fbo) throw new Error('gpu: createFramebuffer failed');
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error(
      `gpu: framebuffer incomplete (0x${status.toString(16)}) for ` +
      `${w}x${h} ifmt 0x${ifmt.toString(16)}`,
    );
  }
  return { tex, fbo, w, h, lw, lh, ifmt };
}

/**
 * Ensure a render target of the given exact size/format exists. Returns the
 * target unchanged when the size already matches (no per-frame allocation).
 */
export function ensureTarget(
  gl: WebGL2RenderingContext, t: Target | null, w: number, h: number,
  ifmt: number, filter: number,
): Target {
  if (t && t.w === w && t.h === h && t.ifmt === ifmt) return t;
  if (t) deleteTarget(gl, t);
  return allocTarget(gl, w, h, w, h, ifmt, filter);
}

/**
 * Ensure a padded render target whose LOGICAL size is w x h. The allocation is
 * rounded up to TARGET_GRANULARITY and only grows (never reallocates while the
 * needed size still fits), so per-pixel bbox changes during a rotate drag do
 * not churn GL objects. The allocation shrinks only when the needed alloc
 * drops below 75 % of the current one in either dimension. Callers render with
 * the viewport at (lw, lh) and sample with UVs scaled by (lw/w, lh/h).
 */
export function ensureTargetPadded(
  gl: WebGL2RenderingContext, t: Target | null, w: number, h: number,
  ifmt: number, filter: number,
): Target {
  const aw = Math.ceil(w / TARGET_GRANULARITY) * TARGET_GRANULARITY;
  const ah = Math.ceil(h / TARGET_GRANULARITY) * TARGET_GRANULARITY;
  if (t && t.ifmt === ifmt) {
    const fits = t.w >= aw && t.h >= ah;
    const wasteful = aw < t.w * SHRINK_FACTOR || ah < t.h * SHRINK_FACTOR;
    if (fits && !wasteful) {
      t.lw = w;
      t.lh = h;
      return t;
    }
    // Grow monotonically unless the target became wasteful (then right-size).
    const nw = wasteful ? aw : Math.max(aw, t.w);
    const nh = wasteful ? ah : Math.max(ah, t.h);
    deleteTarget(gl, t);
    return allocTarget(gl, nw, nh, w, h, ifmt, filter);
  }
  if (t) deleteTarget(gl, t);
  return allocTarget(gl, aw, ah, w, h, ifmt, filter);
}

export function deleteTarget(gl: WebGL2RenderingContext, t: Target | null): void {
  if (!t) return;
  gl.deleteFramebuffer(t.fbo);
  gl.deleteTexture(t.tex);
}
