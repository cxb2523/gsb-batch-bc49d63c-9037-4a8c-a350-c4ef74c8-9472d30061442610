//! Demosaicing: Malvar-He-Cutler gradient-corrected linear interpolation for
//! 2x2 Bayer CFAs, plus a normalized-average bilinear fallback for arbitrary
//! RGB CFA patterns (X-Trans 6x6).
//!
//! Kernels are the 5x5 filters from Malvar, He, Cutler, "High-quality linear
//! interpolation for demosaicing of Bayer-patterned color images" (ICASSP 2004),
//! all scaled by 1/8. For linear image content they reconstruct exactly, which
//! the tests exploit.

/// A CFA pattern as color indices (0 = R, 1 = G, 2 = B) with repeat dims.
#[derive(Clone)]
pub struct CfaPattern {
    pub width: usize,
    pub height: usize,
    pub colors: Vec<u8>, // row-major, width*height entries
}

impl CfaPattern {
    #[inline]
    pub fn color_at(&self, row: usize, col: usize) -> u8 {
        self.colors[(row % self.height) * self.width + (col % self.width)]
    }

    pub fn is_rgb(&self) -> bool {
        self.colors.iter().all(|&c| c <= 2)
    }

    /// True when this is a 2x2 pattern with exactly one R, one B and two G.
    pub fn is_bayer(&self) -> bool {
        if self.width != 2 || self.height != 2 || self.colors.len() != 4 {
            return false;
        }
        let mut counts = [0usize; 3];
        for &c in &self.colors {
            if c > 2 {
                return false;
            }
            counts[c as usize] += 1;
        }
        counts == [1, 2, 1]
    }
}

/// Mirror (reflect-101) an index offset into [0, n), clamping degenerate cases
/// where the reflected index still falls outside (tiny images, large offsets).
#[inline]
fn mirror(i: isize, n: usize) -> usize {
    let n = n as isize;
    let mut i = i;
    if i < 0 {
        i = -i;
    }
    if i >= n {
        i = 2 * n - 2 - i;
    }
    i.clamp(0, n - 1) as usize
}

/// Compute the missing two channels for one pixel from CFA samples around it.
/// `s(dy, dx)` returns the raw CFA sample at the given offset.
/// `c` is the CFA color at the pixel; for green pixels `r_in_row` says whether
/// red samples sit in the same row (true) or the same column (false).
#[inline(always)]
fn mhc_pixel<F: Fn(isize, isize) -> f32>(s: F, c: u8, r_in_row: bool) -> [f32; 3] {
    let v = s(0, 0);
    match c {
        0 | 2 => {
            // G at R/B location: cross of G neighbors, gradient-corrected by
            // the center color's axial second differences.
            let g = 0.125
                * (4.0 * v + 2.0 * (s(-1, 0) + s(1, 0) + s(0, -1) + s(0, 1))
                    - (s(-2, 0) + s(2, 0) + s(0, -2) + s(0, 2)));
            // Opposite color (B at R / R at B): diagonal neighbors.
            let o = 0.125
                * (6.0 * v + 2.0 * (s(-1, -1) + s(-1, 1) + s(1, -1) + s(1, 1))
                    - 1.5 * (s(-2, 0) + s(2, 0) + s(0, -2) + s(0, 2)));
            let g = g.max(0.0);
            let o = o.max(0.0);
            if c == 0 {
                [v, g, o]
            } else {
                [o, g, v]
            }
        }
        _ => {
            // R and B at a green location. "row" = chroma neighbors in the same
            // row, "col" = chroma neighbors in the same column.
            let diag = s(-1, -1) + s(-1, 1) + s(1, -1) + s(1, 1);
            let row_est = 0.125
                * (5.0 * v + 4.0 * (s(0, -1) + s(0, 1)) - diag - (s(0, -2) + s(0, 2))
                    + 0.5 * (s(-2, 0) + s(2, 0)));
            let col_est = 0.125
                * (5.0 * v + 4.0 * (s(-1, 0) + s(1, 0)) - diag - (s(-2, 0) + s(2, 0))
                    + 0.5 * (s(0, -2) + s(0, 2)));
            let row_est = row_est.max(0.0);
            let col_est = col_est.max(0.0);
            if r_in_row {
                [row_est, v, col_est]
            } else {
                [col_est, v, row_est]
            }
        }
    }
}

/// Malvar-He-Cutler demosaic of a 2x2 Bayer mosaic into RGBA f32 (A = 1).
/// `pat` must satisfy `is_bayer()`.
pub fn demosaic_bayer_mhc(cfa: &[f32], w: usize, h: usize, pat: &CfaPattern) -> Vec<f32> {
    assert!(
        pat.is_bayer(),
        "demosaic_bayer_mhc requires a 2x2 RGB Bayer pattern"
    );
    assert_eq!(cfa.len(), w * h);
    let mut out = vec![0.0f32; w * h * 4];
    if w == 0 || h == 0 {
        return out;
    }

    // Per (row parity, col parity): color and whether R is in the same row.
    let mut color = [0u8; 4];
    let mut r_in_row = [false; 4];
    for py in 0..2 {
        for px in 0..2 {
            let c = pat.color_at(py, px);
            color[py * 2 + px] = c;
            r_in_row[py * 2 + px] = pat.color_at(py, 1 - px) == 0;
        }
    }

    let interior = w >= 5 && h >= 5;
    for y in 0..h {
        let row_base = y * w;
        let fast_row = interior && y >= 2 && y < h - 2;
        for x in 0..w {
            let pi = (y & 1) * 2 + (x & 1);
            let c = color[pi];
            let rgb = if fast_row && x >= 2 && x < w - 2 {
                let base = row_base + x;
                // Safety: y in [2, h-2) and x in [2, w-2) keep every tap with
                // |dy|,|dx| <= 2 inside the buffer.
                mhc_pixel(
                    |dy, dx| unsafe {
                        *cfa.get_unchecked((base as isize + dy * w as isize + dx) as usize)
                    },
                    c,
                    r_in_row[pi],
                )
            } else {
                mhc_pixel(
                    |dy, dx| cfa[mirror(y as isize + dy, h) * w + mirror(x as isize + dx, w)],
                    c,
                    r_in_row[pi],
                )
            };
            let o = (row_base + x) * 4;
            out[o] = rgb[0];
            out[o + 1] = rgb[1];
            out[o + 2] = rgb[2];
            out[o + 3] = 1.0;
        }
    }
    out
}

/// Bilinear (normalized-average) demosaic for arbitrary RGB CFA patterns.
/// Used for X-Trans (6x6): every 5x5 window of X-Trans contains all colors,
/// so a radius-1-then-2 search always terminates.
pub fn demosaic_bilinear_generic(
    cfa: &[f32],
    w: usize,
    h: usize,
    pat: &CfaPattern,
) -> Result<Vec<f32>, String> {
    if !pat.is_rgb() {
        return Err("CFA contains non-RGB filter colors; unsupported sensor".to_string());
    }
    if cfa.len() != w * h {
        return Err("CFA buffer size mismatch".to_string());
    }
    let mut out = vec![0.0f32; w * h * 4];

    // Precompute, per pattern cell and target color, the sample offsets to
    // average. Search radius 1 first, then 2.
    let pw = pat.width;
    let ph = pat.height;
    let mut plans: Vec<Vec<(i8, i8)>> = vec![Vec::new(); pw * ph * 3];
    for py in 0..ph {
        for px in 0..pw {
            for target in 0..3u8 {
                let plan = &mut plans[(py * pw + px) * 3 + target as usize];
                if pat.color_at(py, px) == target {
                    plan.push((0, 0));
                    continue;
                }
                for radius in 1..=2i8 {
                    for dy in -radius..=radius {
                        for dx in -radius..=radius {
                            if dy.abs().max(dx.abs()) != radius {
                                continue;
                            }
                            let sy = (py as isize + dy as isize).rem_euclid(ph as isize) as usize;
                            let sx = (px as isize + dx as isize).rem_euclid(pw as isize) as usize;
                            if pat.color_at(sy, sx) == target {
                                plan.push((dy, dx));
                            }
                        }
                    }
                    if !plan.is_empty() {
                        break;
                    }
                }
                if plan.is_empty() {
                    return Err(format!(
                        "CFA pattern has no color {target} within radius 2; unsupported sensor"
                    ));
                }
            }
        }
    }

    // Border pixels cannot use the precomputed plans: mirroring folds a sample
    // onto a position whose actual CFA color differs from the planned one, so
    // they search the actual (mirrored) neighborhood instead.
    let gather = |y: usize, x: usize, target: u8| -> f32 {
        if pat.color_at(y, x) == target {
            return cfa[y * w + x];
        }
        for radius in 1..=6isize {
            let mut sum = 0.0f32;
            let mut n = 0u32;
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    if dy.abs().max(dx.abs()) != radius {
                        continue;
                    }
                    let sy = mirror(y as isize + dy, h);
                    let sx = mirror(x as isize + dx, w);
                    if pat.color_at(sy, sx) == target {
                        sum += cfa[sy * w + sx];
                        n += 1;
                    }
                }
            }
            if n > 0 {
                return sum / n as f32;
            }
        }
        0.0
    };

    for y in 0..h {
        let py = y % ph;
        let interior_row = y >= 2 && y + 2 < h;
        for x in 0..w {
            let o = (y * w + x) * 4;
            if interior_row && x >= 2 && x + 2 < w {
                let cell = (py * pw + x % pw) * 3;
                for target in 0..3usize {
                    let plan = &plans[cell + target];
                    let mut sum = 0.0f32;
                    for &(dy, dx) in plan {
                        let sy = (y as isize + dy as isize) as usize;
                        let sx = (x as isize + dx as isize) as usize;
                        sum += cfa[sy * w + sx];
                    }
                    out[o + target] = sum / plan.len() as f32;
                }
            } else {
                for target in 0..3u8 {
                    out[o + target as usize] = gather(y, x, target);
                }
            }
            out[o + 3] = 1.0;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rggb() -> CfaPattern {
        CfaPattern {
            width: 2,
            height: 2,
            colors: vec![0, 1, 1, 2],
        }
    }

    /// Linear scene: each channel is an affine function of (x, y). MHC kernels
    /// reconstruct affine signals exactly in the interior.
    fn linear_scene(w: usize, h: usize) -> (Vec<f32>, Vec<[f32; 3]>) {
        let mut truth = Vec::with_capacity(w * h);
        for y in 0..h {
            for x in 0..w {
                let fx = x as f32 / w as f32;
                let fy = y as f32 / h as f32;
                truth.push([
                    0.10 + 0.50 * fx + 0.10 * fy,
                    0.20 + 0.20 * fx + 0.40 * fy,
                    0.30 - 0.10 * fx + 0.30 * fy,
                ]);
            }
        }
        (Vec::new(), truth)
    }

    fn mosaic(truth: &[[f32; 3]], w: usize, h: usize, pat: &CfaPattern) -> Vec<f32> {
        let mut cfa = vec![0.0f32; w * h];
        for y in 0..h {
            for x in 0..w {
                cfa[y * w + x] = truth[y * w + x][pat.color_at(y, x) as usize];
            }
        }
        cfa
    }

    #[test]
    fn mhc_reconstructs_linear_gradient() {
        let (w, h) = (32, 24);
        let pat = rggb();
        let (_, truth) = linear_scene(w, h);
        let cfa = mosaic(&truth, w, h, &pat);
        let out = demosaic_bayer_mhc(&cfa, w, h, &pat);
        let mut max_err = 0.0f32;
        for y in 2..h - 2 {
            for x in 2..w - 2 {
                let o = (y * w + x) * 4;
                for c in 0..3 {
                    let err = (out[o + c] - truth[y * w + x][c]).abs();
                    max_err = max_err.max(err);
                }
                assert_eq!(out[o + 3], 1.0);
            }
        }
        assert!(max_err < 1e-5, "interior max error {max_err}");
    }

    #[test]
    fn mhc_border_is_bounded() {
        let (w, h) = (16, 16);
        let pat = rggb();
        let (_, truth) = linear_scene(w, h);
        let cfa = mosaic(&truth, w, h, &pat);
        let out = demosaic_bayer_mhc(&cfa, w, h, &pat);
        // Mirror-padded borders are approximate; error must stay small for a
        // smooth scene (well below one 8-bit step at the gradient scale used).
        let mut max_err = 0.0f32;
        for y in 0..h {
            for x in 0..w {
                let o = (y * w + x) * 4;
                for c in 0..3 {
                    max_err = max_err.max((out[o + c] - truth[y * w + x][c]).abs());
                }
            }
        }
        assert!(max_err < 0.05, "border max error {max_err}");
    }

    #[test]
    fn mhc_all_bayer_phases() {
        for colors in [
            vec![0u8, 1, 1, 2],
            vec![2, 1, 1, 0],
            vec![1, 0, 2, 1],
            vec![1, 2, 0, 1],
        ] {
            let pat = CfaPattern {
                width: 2,
                height: 2,
                colors,
            };
            assert!(pat.is_bayer());
            let (w, h) = (20, 20);
            let (_, truth) = linear_scene(w, h);
            let cfa = mosaic(&truth, w, h, &pat);
            let out = demosaic_bayer_mhc(&cfa, w, h, &pat);
            for y in 2..h - 2 {
                for x in 2..w - 2 {
                    let o = (y * w + x) * 4;
                    for c in 0..3 {
                        assert!(
                            (out[o + c] - truth[y * w + x][c]).abs() < 1e-5,
                            "pattern {:?} at ({x},{y}) c{c}",
                            pat.colors
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn generic_bilinear_on_xtrans_flat_field() {
        // Fuji X-Trans pattern.
        let xtrans = "GBGGRGRGRBGBGBGGRGGRGGBGBGBRGRGRGGBG";
        let colors: Vec<u8> = xtrans
            .chars()
            .map(|c| match c {
                'R' => 0u8,
                'G' => 1,
                'B' => 2,
                _ => unreachable!(),
            })
            .collect();
        let pat = CfaPattern {
            width: 6,
            height: 6,
            colors,
        };
        let (w, h) = (24, 18);
        // Flat field per channel must reconstruct exactly everywhere.
        let truth: Vec<[f32; 3]> = vec![[0.4, 0.6, 0.2]; w * h];
        let cfa = mosaic(&truth, w, h, &pat);
        let out = demosaic_bilinear_generic(&cfa, w, h, &pat).unwrap();
        for (i, px) in out.chunks_exact(4).enumerate() {
            for c in 0..3 {
                assert!(
                    (px[c] - truth[i][c]).abs() < 1e-6,
                    "pixel {i} channel {c}: {}",
                    px[c]
                );
            }
            assert_eq!(px[3], 1.0);
        }
    }
}
