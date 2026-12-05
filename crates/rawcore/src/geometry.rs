//! Geometry: EXIF orientation baking and box-filter downscaling on RGBA f32.

/// Bake an EXIF orientation (TIFF tag 274, values 1..8) into the pixel buffer.
/// Returns (pixels, width, height) with display dimensions.
pub fn bake_orientation(
    mut pixels: Vec<f32>,
    w: usize,
    h: usize,
    orientation: u16,
) -> (Vec<f32>, usize, usize) {
    debug_assert_eq!(pixels.len(), w * h * 4);
    match orientation {
        2 => {
            // Flip horizontal, in place.
            for y in 0..h {
                let row = &mut pixels[y * w * 4..(y + 1) * w * 4];
                for x in 0..w / 2 {
                    let a = x * 4;
                    let b = (w - 1 - x) * 4;
                    for c in 0..4 {
                        row.swap(a + c, b + c);
                    }
                }
            }
            (pixels, w, h)
        }
        3 => {
            // Rotate 180, in place: reverse the buffer by whole pixels.
            let n = w * h;
            for i in 0..n / 2 {
                let a = i * 4;
                let b = (n - 1 - i) * 4;
                for c in 0..4 {
                    pixels.swap(a + c, b + c);
                }
            }
            (pixels, w, h)
        }
        4 => {
            // Flip vertical, in place: swap rows.
            let row_len = w * 4;
            for y in 0..h / 2 {
                let (top, rest) = pixels.split_at_mut((h - 1 - y) * row_len);
                top[y * row_len..y * row_len + row_len].swap_with_slice(&mut rest[..row_len]);
            }
            (pixels, w, h)
        }
        5..=8 => {
            // Transposing variants: output is h x w.
            let mut out = vec![0.0f32; w * h * 4];
            let (dw, dh) = (h, w);
            for dy in 0..dh {
                let dst_row = dy * dw;
                for dx in 0..dw {
                    let (sx, sy) = match orientation {
                        5 => (dy, dx),                 // transpose
                        6 => (dy, h - 1 - dx),         // rotate 90 CW
                        7 => (w - 1 - dy, h - 1 - dx), // transverse
                        _ => (w - 1 - dy, dx),         // 8: rotate 270 CW
                    };
                    let s = (sy * w + sx) * 4;
                    let d = (dst_row + dx) * 4;
                    out[d..d + 4].copy_from_slice(&pixels[s..s + 4]);
                }
            }
            (out, dw, dh)
        }
        _ => (pixels, w, h), // 1 or unknown: leave as decoded
    }
}

/// Bin size so that the long edge fits max_dim: ceil(long_edge / max_dim).
pub fn preview_bin(w: usize, h: usize, max_dim: u32) -> usize {
    let long = w.max(h);
    let max_dim = (max_dim as usize).max(1);
    long.div_ceil(max_dim).max(1)
}

/// Output dimensions of the box-filtered preview.
pub fn preview_dims(w: usize, h: usize, max_dim: u32) -> (usize, usize) {
    let bin = preview_bin(w, h, max_dim);
    (w.div_ceil(bin).max(1), h.div_ceil(bin).max(1))
}

/// Box-filter downscale of an RGBA f32 buffer by integer binning; edge bins may
/// be partial and are averaged over the pixels actually covered.
pub fn box_downscale(pixels: &[f32], w: usize, h: usize, max_dim: u32) -> (Vec<f32>, usize, usize) {
    debug_assert_eq!(pixels.len(), w * h * 4);
    let bin = preview_bin(w, h, max_dim);
    if bin <= 1 {
        return (pixels.to_vec(), w, h);
    }
    let (ow, oh) = preview_dims(w, h, max_dim);
    let mut out = vec![0.0f32; ow * oh * 4];
    let mut acc = vec![[0.0f64; 3]; ow];
    let mut cnt = vec![0u32; ow];
    for oy in 0..oh {
        acc.iter_mut().for_each(|a| *a = [0.0; 3]);
        cnt.iter_mut().for_each(|c| *c = 0);
        let y0 = oy * bin;
        let y1 = (y0 + bin).min(h);
        for y in y0..y1 {
            let row = &pixels[y * w * 4..(y + 1) * w * 4];
            for x in 0..w {
                let ox = x / bin;
                let px = &row[x * 4..x * 4 + 3];
                let a = &mut acc[ox];
                a[0] += px[0] as f64;
                a[1] += px[1] as f64;
                a[2] += px[2] as f64;
                cnt[ox] += 1;
            }
        }
        for ox in 0..ow {
            let n = cnt[ox].max(1) as f64;
            let o = (oy * ow + ox) * 4;
            out[o] = (acc[ox][0] / n) as f32;
            out[o + 1] = (acc[ox][1] / n) as f32;
            out[o + 2] = (acc[ox][2] / n) as f32;
            out[o + 3] = 1.0;
        }
    }
    (out, ow, oh)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tagged(w: usize, h: usize) -> Vec<f32> {
        // Pixel (x, y) carries value x + y*1000 in the red channel.
        let mut p = vec![0.0f32; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let o = (y * w + x) * 4;
                p[o] = (x + y * 1000) as f32;
                p[o + 3] = 1.0;
            }
        }
        p
    }

    fn red_at(p: &[f32], w: usize, x: usize, y: usize) -> f32 {
        p[(y * w + x) * 4]
    }

    #[test]
    fn orientation_rotate_90_cw() {
        let (w, h) = (3, 2);
        let src = tagged(w, h);
        let (out, ow, oh) = bake_orientation(src, w, h, 6);
        assert_eq!((ow, oh), (2, 3));
        // Rotate 90 CW: src (0,0) lands at dst (h-1, 0) = (1, 0).
        assert_eq!(red_at(&out, ow, 1, 0), 0.0);
        // src (2,1) [value 1002] lands at dst (0, 2).
        assert_eq!(red_at(&out, ow, 0, 2), 1002.0);
        // src (0,1) [value 1000] lands at dst (0, 0).
        assert_eq!(red_at(&out, ow, 0, 0), 1000.0);
    }

    #[test]
    fn orientation_involutions() {
        let (w, h) = (4, 3);
        for o in [2u16, 3, 4] {
            let src = tagged(w, h);
            let (once, ..) = bake_orientation(src.clone(), w, h, o);
            let (twice, ..) = bake_orientation(once, w, h, o);
            assert_eq!(twice, src, "orientation {o} applied twice must be identity");
        }
    }

    #[test]
    fn orientation_rotate_270() {
        let (w, h) = (3, 2);
        let src = tagged(w, h);
        let (out, ow, oh) = bake_orientation(src, w, h, 8);
        assert_eq!((ow, oh), (2, 3));
        // Rotate 270 CW (90 CCW): src (2,0) [value 2] lands at dst (0,0).
        assert_eq!(red_at(&out, ow, 0, 0), 2.0);
        // src (0,1) [value 1000] lands at dst (1, 2).
        assert_eq!(red_at(&out, ow, 1, 2), 1000.0);
    }

    #[test]
    fn downscale_dims() {
        assert_eq!(preview_dims(6000, 4000, 2560), (2000, 1334));
        assert_eq!(preview_dims(6001, 4000, 2560), (2001, 1334));
        assert_eq!(preview_dims(2560, 1440, 2560), (2560, 1440));
        assert_eq!(preview_dims(100, 50, 2560), (100, 50));
        assert_eq!(preview_dims(5121, 100, 2560), (1707, 34));
        // Degenerate max_dim guard.
        assert_eq!(preview_bin(4000, 3000, 0), 4000);
    }

    #[test]
    fn downscale_averages_bins() {
        // 4x2 image, bin 2 -> 2x1. Red channel values 0..7.
        let (w, h) = (4, 2);
        let mut p = vec![0.0f32; w * h * 4];
        for i in 0..w * h {
            p[i * 4] = i as f32;
            p[i * 4 + 3] = 1.0;
        }
        let (out, ow, oh) = box_downscale(&p, w, h, 2);
        assert_eq!((ow, oh), (2, 1));
        // Bin (0,0) covers reds {0,1,4,5} -> 2.5; bin (1,0) covers {2,3,6,7} -> 4.5.
        assert!((out[0] - 2.5).abs() < 1e-6);
        assert!((out[4] - 4.5).abs() < 1e-6);
        assert_eq!(out[3], 1.0);
    }

    #[test]
    fn downscale_partial_edge_bins() {
        // 5x1, bin 2 -> 3x1; last bin covers a single column.
        let (w, h) = (5, 1);
        let mut p = vec![0.0f32; w * h * 4];
        for i in 0..w {
            p[i * 4] = i as f32;
        }
        let (out, ow, _) = box_downscale(&p, w, h, 3);
        assert_eq!(ow, 3);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[4] - 2.5).abs() < 1e-6);
        assert!((out[8] - 4.0).abs() < 1e-6);
    }

    #[test]
    fn downscale_preserves_flat_field() {
        let (w, h) = (30, 20);
        let p = vec![0.25f32; w * h * 4];
        let (out, ow, oh) = box_downscale(&p, w, h, 7);
        assert_eq!((ow, oh), preview_dims(w, h, 7));
        for px in out.chunks_exact(4) {
            assert!((px[0] - 0.25).abs() < 1e-6);
        }
    }
}
