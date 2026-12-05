//! Full decode pipeline: RAW bytes -> linear Rec.2020 (D65) RGBA f32 with
//! as-shot white balance applied and EXIF orientation baked in.

use rawler::decoders::RawDecodeParams;
use rawler::imgop::xyz::Illuminant;
use rawler::rawimage::RawPhotometricInterpretation;
use rawler::rawsource::RawSource;
use rawler::{Orientation, RawImage};

use crate::color;
use crate::demosaic::{self, CfaPattern};
use crate::geometry;
use crate::meta::{self, ImageMeta};

pub struct Decoded {
    pub pixels: Vec<f32>, // RGBA f32, len = width*height*4
    pub width: usize,
    pub height: usize,
    pub meta: ImageMeta,
}

pub fn decode_to_rec2020(data: &[u8]) -> Result<Decoded, String> {
    if data.is_empty() {
        return Err("empty file".to_string());
    }
    let source = RawSource::new_from_slice(data);
    let decoder = rawler::get_decoder(&source)
        .map_err(|e| format!("unsupported or corrupt RAW file: {e}"))?;
    let params = RawDecodeParams::default();
    let raw = decoder
        .raw_image(&source, &params, false)
        .map_err(|e| format!("RAW decode failed: {e}"))?;
    let md = decoder.raw_metadata(&source, &params).ok();

    let meta = meta::build_meta(md.as_ref(), &raw.clean_make, &raw.clean_model);
    let orientation = md
        .as_ref()
        .and_then(|m| m.exif.orientation)
        .filter(|o| (1..=8).contains(o))
        .unwrap_or_else(|| orientation_to_u16(raw.orientation));

    let (rgba, w, h, is_mono) = develop_to_camera_rgba(&raw)?;
    let mut rgba = rgba;

    if !is_mono {
        let xyz2cam = pick_xyz2cam(&raw);
        let m = color::cam_to_rec2020(xyz2cam);
        color::apply_matrix_rgba(&mut rgba, &m);
    }

    let (pixels, dw, dh) = geometry::bake_orientation(rgba, w, h, orientation);
    Ok(Decoded {
        pixels,
        width: dw,
        height: dh,
        meta,
    })
}

fn orientation_to_u16(o: Orientation) -> u16 {
    match o {
        Orientation::Normal | Orientation::Unknown => 1,
        Orientation::HorizontalFlip => 2,
        Orientation::Rotate180 => 3,
        Orientation::VerticalFlip => 4,
        Orientation::Transpose => 5,
        Orientation::Rotate90 => 6,
        Orientation::Transverse => 7,
        Orientation::Rotate270 => 8,
    }
}

/// Normalize black/white levels, apply as-shot WB (green = 1, clipped at 1.0),
/// crop to the recommended area and demosaic. Returns camera-RGB RGBA plus a
/// monochrome flag (mono skips WB and the color matrix).
fn develop_to_camera_rgba(raw: &RawImage) -> Result<(Vec<f32>, usize, usize, bool), String> {
    let w = raw.width;
    let h = raw.height;
    if w == 0 || h == 0 {
        return Err("decoded image has zero dimensions".to_string());
    }
    let wb = sanitize_wb(raw.wb_coeffs);

    match &raw.photometric {
        RawPhotometricInterpretation::Cfa(config) => {
            if raw.cpp != 1 {
                return Err(format!("CFA image with cpp={} is unsupported", raw.cpp));
            }
            let mut data = raw.data.as_f32().into_owned();
            if data.len() != w * h {
                return Err("raw data size mismatch".to_string());
            }
            // Black/white normalization: 2x2 tile anchored at the frame origin
            // (matches rawler's own scaling; X-Trans ships uniform levels).
            let black = raw.blacklevel.as_bayer_array();
            let white = raw.whitelevel.as_bayer_array();
            let mut scale = [1.0f32; 4];
            for i in 0..4 {
                let d = white[i] - black[i];
                scale[i] = if d > 0.0 { 1.0 / d } else { 1.0 };
            }
            // Per-CFA-color WB gains, folded into one multiply per pixel.
            let cfa = &config.cfa;
            if cfa.width == 0 || cfa.height == 0 {
                return Err("missing CFA pattern".to_string());
            }
            let pw = cfa.width;
            let ph = cfa.height;
            let mut gain = vec![1.0f32; pw * ph];
            for r in 0..ph {
                for c in 0..pw {
                    let color_idx = cfa.color_at(r, c);
                    gain[r * pw + c] = if color_idx < 4 { wb[color_idx] } else { 1.0 };
                }
            }
            for (y, row) in data.chunks_exact_mut(w).enumerate() {
                let brow = (y & 1) * 2;
                let grow = (y % ph) * pw;
                for (x, v) in row.iter_mut().enumerate() {
                    let bi = brow + (x & 1);
                    let raw_v = (*v - black[bi]).max(0.0) * scale[bi];
                    *v = (raw_v * gain[grow + x % pw]).min(1.0);
                }
            }
            // Crop to the recommended visible area before demosaic so masked
            // border pixels cannot bleed into the image.
            let (data, cw, ch, ox, oy) = crop_to_visible(data, w, h, 1, raw);
            let shifted = cfa.shift(ox, oy);
            let pat = CfaPattern {
                width: shifted.width,
                height: shifted.height,
                colors: (0..shifted.height)
                    .flat_map(|r| (0..shifted.width).map(move |c| (r, c)))
                    .map(|(r, c)| shifted.color_at(r, c).min(255) as u8)
                    .collect(),
            };
            let rgba = if pat.is_bayer() {
                demosaic::demosaic_bayer_mhc(&data, cw, ch, &pat)
            } else {
                demosaic::demosaic_bilinear_generic(&data, cw, ch, &pat)?
            };
            Ok((rgba, cw, ch, false))
        }
        RawPhotometricInterpretation::LinearRaw => {
            let cpp = raw.cpp;
            let mut data = raw.data.as_f32().into_owned();
            if data.len() != w * h * cpp {
                return Err("raw data size mismatch".to_string());
            }
            let black = raw.blacklevel.as_vec();
            let white = raw.whitelevel.as_vec();
            match cpp {
                3 => {
                    let mut bl = [0.0f32; 3];
                    let mut sc = [1.0f32; 3];
                    for c in 0..3 {
                        bl[c] = black[c % black.len()];
                        let d = white[c % white.len()] - bl[c];
                        sc[c] = if d > 0.0 { 1.0 / d } else { 1.0 };
                    }
                    for px in data.chunks_exact_mut(3) {
                        for c in 0..3 {
                            px[c] = (((px[c] - bl[c]).max(0.0) * sc[c]) * wb[c]).min(1.0);
                        }
                    }
                    let (data, cw, ch, _, _) = crop_to_visible(data, w, h, 3, raw);
                    let mut rgba = vec![0.0f32; cw * ch * 4];
                    for (src, dst) in data.chunks_exact(3).zip(rgba.chunks_exact_mut(4)) {
                        dst[..3].copy_from_slice(src);
                        dst[3] = 1.0;
                    }
                    Ok((rgba, cw, ch, false))
                }
                1 => Ok(develop_mono(data, w, h, raw)),
                other => Err(format!("linear RAW with cpp={other} is unsupported")),
            }
        }
        RawPhotometricInterpretation::BlackIsZero => {
            if raw.cpp != 1 {
                return Err(format!(
                    "monochrome image with cpp={} is unsupported",
                    raw.cpp
                ));
            }
            let data = raw.data.as_f32().into_owned();
            if data.len() != w * h {
                return Err("raw data size mismatch".to_string());
            }
            Ok(develop_mono(data, w, h, raw))
        }
    }
}

/// Monochrome path: normalize to 0..1 and replicate the single channel.
fn develop_mono(
    mut data: Vec<f32>,
    w: usize,
    h: usize,
    raw: &RawImage,
) -> (Vec<f32>, usize, usize, bool) {
    let black = raw.blacklevel.as_vec();
    let white = raw.whitelevel.as_vec();
    let bl = black.first().copied().unwrap_or(0.0);
    let wl = white.first().copied().unwrap_or(1.0);
    let d = wl - bl;
    let sc = if d > 0.0 { 1.0 / d } else { 1.0 };
    for v in data.iter_mut() {
        *v = ((*v - bl).max(0.0) * sc).min(1.0);
    }
    let (data, cw, ch, _, _) = crop_to_visible(data, w, h, 1, raw);
    let mut rgba = vec![0.0f32; cw * ch * 4];
    for (src, dst) in data.iter().zip(rgba.chunks_exact_mut(4)) {
        dst[0] = *src;
        dst[1] = *src;
        dst[2] = *src;
        dst[3] = 1.0;
    }
    (rgba, cw, ch, true)
}

/// Crop to crop_area (recommended) or active_area, intersected with the frame.
/// Returns (data, width, height, offset_x, offset_y).
fn crop_to_visible(
    data: Vec<f32>,
    w: usize,
    h: usize,
    cpp: usize,
    raw: &RawImage,
) -> (Vec<f32>, usize, usize, usize, usize) {
    let area = raw.crop_area.or(raw.active_area);
    let Some(rect) = area else {
        return (data, w, h, 0, 0);
    };
    let x0 = rect.p.x.min(w);
    let y0 = rect.p.y.min(h);
    let cw = rect.d.w.min(w - x0);
    let ch = rect.d.h.min(h - y0);
    if cw == 0 || ch == 0 || (x0 == 0 && y0 == 0 && cw == w && ch == h) {
        return (data, w, h, 0, 0);
    }
    let mut out = Vec::with_capacity(cw * ch * cpp);
    for y in y0..y0 + ch {
        let start = (y * w + x0) * cpp;
        out.extend_from_slice(&data[start..start + cw * cpp]);
    }
    (out, cw, ch, x0, y0)
}

/// Sanitize as-shot WB coefficients (RGBE order) and normalize green to 1.
fn sanitize_wb(raw_wb: [f32; 4]) -> [f32; 4] {
    let mut wb = raw_wb;
    let bad = |v: f32| !v.is_finite() || v <= 0.0;
    if bad(wb[0]) || bad(wb[1]) || bad(wb[2]) {
        return [1.0, 1.0, 1.0, 1.0];
    }
    if bad(wb[3]) {
        wb[3] = wb[1]; // second green / emerald defaults to green
    }
    let g = wb[1];
    [wb[0] / g, 1.0, wb[2] / g, wb[3] / g]
}

/// Pick the XYZ(D50)->camera matrix: prefer daylight-family calibrations, fall
/// back to any provided matrix, then to the static xyz_to_cam table.
fn pick_xyz2cam(raw: &RawImage) -> [[f32; 3]; 3] {
    let preference = [
        Illuminant::D65,
        Illuminant::D55,
        Illuminant::Daylight,
        Illuminant::D50,
        Illuminant::FineWeather,
        Illuminant::Flash,
    ];
    let from_map = preference
        .iter()
        .find_map(|il| raw.color_matrix.get(il))
        .or_else(|| raw.color_matrix.values().next());
    if let Some(flat) = from_map {
        if flat.len() >= 9 {
            let mut m = [[0.0f32; 3]; 3];
            for i in 0..3 {
                for j in 0..3 {
                    m[i][j] = flat[i * 3 + j];
                }
            }
            if m.iter().flatten().any(|v| *v != 0.0) {
                return m;
            }
        }
    }
    let t = &raw.xyz_to_cam;
    let mut m = [[0.0f32; 3]; 3];
    m.copy_from_slice(&t[..3]);
    if m.iter().flatten().all(|v| *v == 0.0) {
        // No usable matrix: identity keeps the image viewable (neutral-correct
        // because WB is already applied).
        return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    }
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wb_sanitize_normalizes_green() {
        let wb = sanitize_wb([2.0, 1.0, 1.5, f32::NAN]);
        assert_eq!(wb, [2.0, 1.0, 1.5, 1.0]);
        let wb = sanitize_wb([2048.0, 1024.0, 1536.0, 1024.0]);
        assert_eq!(wb, [2.0, 1.0, 1.5, 1.0]);
        assert_eq!(sanitize_wb([f32::NAN; 4]), [1.0; 4]);
        assert_eq!(sanitize_wb([0.0, 0.0, 0.0, 0.0]), [1.0; 4]);
    }

    #[test]
    fn rejects_garbage_input() {
        assert!(decode_to_rec2020(&[]).is_err());
        assert!(decode_to_rec2020(&[0u8; 64]).is_err());
        let mut not_raw = b"GIF89a".to_vec();
        not_raw.extend_from_slice(&[0u8; 256]);
        assert!(decode_to_rec2020(&not_raw).is_err());
    }
}
