//! rawcore — RAW decode, demosaic, color transform, downscale and encoders.
//! WASM API per docs/contracts.md section 2. All pixel buffers handed to JS are
//! RGBA interleaved f32, straight alpha (A = 1), linear Rec.2020 (D65), with
//! as-shot white balance applied and EXIF orientation baked into the pixels.

/// `.lumiere` bundle archives (docs/catalog.md section 3). Public so the
/// integration tests can exercise the ZIP reader against hostile input at the
/// layer where the errors are `String`s rather than `JsError`s.
pub mod bundle;
mod color;
mod demosaic;
/// Image encoders, including the streaming session API
/// (docs/export-scaling.md). Public so the integration tests can drive the
/// session layer where the errors are `String`s rather than `JsError`s.
pub mod encode;
mod geometry;
mod meta;
mod pipeline;
mod preview;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use wasm_bindgen::prelude::*;

struct ImageEntry {
    pixels: Vec<f32>, // RGBA f32, width*height*4
    width: u32,
    height: u32,
    meta_json: String,
}

thread_local! {
    // wasm32-unknown-unknown is single-threaded; a thread-local registry gives
    // interior mutability without locks.
    static REGISTRY: RefCell<HashMap<u32, ImageEntry>> = RefCell::new(HashMap::new());
    static NEXT_HANDLE: Cell<u32> = const { Cell::new(1) };
}

fn with_entry<T>(handle: u32, f: impl FnOnce(&ImageEntry) -> T) -> Option<T> {
    REGISTRY.with(|r| r.borrow().get(&handle).map(f))
}

/// Decode a RAW file from memory. Returns an opaque handle to the developed
/// full-resolution image (linear Rec.2020 RGBA f32, orientation baked).
#[wasm_bindgen]
pub fn decode_raw(data: &[u8]) -> Result<u32, JsError> {
    let decoded = pipeline::decode_to_rec2020(data).map_err(|e| JsError::new(&e))?;
    let meta_json = serde_json::to_string(&decoded.meta)
        .map_err(|e| JsError::new(&format!("metadata serialization failed: {e}")))?;
    let entry = ImageEntry {
        pixels: decoded.pixels,
        width: decoded.width as u32,
        height: decoded.height as u32,
        meta_json,
    };
    let handle = NEXT_HANDLE.with(|n| {
        let h = n.get();
        n.set(h.wrapping_add(1).max(1));
        h
    });
    REGISTRY.with(|r| r.borrow_mut().insert(handle, entry));
    Ok(handle)
}

/// Full-resolution width after EXIF orientation (display dimensions).
#[wasm_bindgen]
pub fn image_width(h: u32) -> u32 {
    with_entry(h, |e| e.width).unwrap_or(0)
}

/// Full-resolution height after EXIF orientation (display dimensions).
#[wasm_bindgen]
pub fn image_height(h: u32) -> u32 {
    with_entry(h, |e| e.height).unwrap_or(0)
}

/// Image metadata JSON per the contract schema; "{}" for an unknown handle.
#[wasm_bindgen]
pub fn image_meta_json(h: u32) -> String {
    with_entry(h, |e| e.meta_json.clone()).unwrap_or_else(|| "{}".to_string())
}

/// Width of the box-filtered preview whose long edge fits max_dim.
#[wasm_bindgen]
pub fn preview_width(h: u32, max_dim: u32) -> u32 {
    with_entry(h, |e| {
        geometry::preview_dims(e.width as usize, e.height as usize, max_dim).0 as u32
    })
    .unwrap_or(0)
}

/// Height of the box-filtered preview whose long edge fits max_dim.
#[wasm_bindgen]
pub fn preview_height(h: u32, max_dim: u32) -> u32 {
    with_entry(h, |e| {
        geometry::preview_dims(e.width as usize, e.height as usize, max_dim).1 as u32
    })
    .unwrap_or(0)
}

/// Box-filtered preview pixels (RGBA f32), long edge <= max_dim.
#[wasm_bindgen]
pub fn get_preview_rgba_f32(h: u32, max_dim: u32) -> Vec<f32> {
    with_entry(h, |e| {
        geometry::box_downscale(&e.pixels, e.width as usize, e.height as usize, max_dim).0
    })
    .unwrap_or_default()
}

/// Full-resolution pixels (RGBA f32).
#[wasm_bindgen]
pub fn get_full_rgba_f32(h: u32) -> Vec<f32> {
    with_entry(h, |e| e.pixels.clone()).unwrap_or_default()
}

/// Number of bins in the scene-linear log-luminance histogram.
pub const LOG_LUMA_BINS: usize = 512;
/// Histogram domain in log2 luminance, relative to a 1.0 sensor white.
pub const LOG_LUMA_MIN: f32 = -14.0;
pub const LOG_LUMA_MAX: f32 = 2.0;

/// Histogram of log2 scene-linear luminance over the full-resolution image,
/// for auto-tone analysis. `LOG_LUMA_BINS` bins spanning
/// [`LOG_LUMA_MIN`, `LOG_LUMA_MAX`] stops; luminance uses Rec.2020 weights,
/// matching the working space the pixels are in. Non-positive and non-finite
/// pixels fall in bin 0. Large images are subsampled on a fixed lattice so the
/// cost stays bounded; the lattice is regular, so the distribution is unbiased
/// for tone statistics.
#[wasm_bindgen]
pub fn log_luma_histogram(h: u32) -> Vec<u32> {
    with_entry(h, |e| {
        let mut bins = vec![0u32; LOG_LUMA_BINS];
        let px = (e.width as usize) * (e.height as usize);
        // Cap the sampled pixel count; step is in whole pixels (stride 4 f32).
        const TARGET_SAMPLES: usize = 4_000_000;
        let step = (px / TARGET_SAMPLES).max(1);
        let scale = (LOG_LUMA_BINS - 1) as f32 / (LOG_LUMA_MAX - LOG_LUMA_MIN);
        for i in (0..px).step_by(step) {
            let o = i * 4;
            let y = 0.2627 * e.pixels[o] + 0.6780 * e.pixels[o + 1] + 0.0593 * e.pixels[o + 2];
            let bin = if y > 0.0 && y.is_finite() {
                let l = y.log2();
                (((l - LOG_LUMA_MIN) * scale).round() as i32).clamp(0, LOG_LUMA_BINS as i32 - 1)
                    as usize
            } else {
                0
            };
            bins[bin] += 1;
        }
        bins
    })
    .unwrap_or_default()
}

/// Byte offset of the full-resolution pixel buffer inside wasm linear memory
/// (0 for an unknown handle). JS constructs a `Float32Array` view over wasm
/// memory from this offset; the view is invalid after any wasm call that may
/// allocate (memory growth detaches it), so it must be consumed immediately.
/// The `RefCell` borrow is released before returning — only the raw address
/// crosses the boundary, never a live borrow. On 64-bit native (tests) the
/// cast truncates to the low 32 bits, which preserves alignment.
#[wasm_bindgen]
pub fn full_pixels_ptr(h: u32) -> u32 {
    with_entry(h, |e| e.pixels.as_ptr() as usize as u32).unwrap_or(0)
}

/// Length in f32 elements (width * height * 4) of the full-resolution pixel
/// buffer; 0 for an unknown handle. Pairs with [`full_pixels_ptr`].
#[wasm_bindgen]
pub fn full_pixels_len(h: u32) -> u32 {
    with_entry(h, |e| e.pixels.len() as u32).unwrap_or(0)
}

/// Release an image handle and its pixel memory.
#[wasm_bindgen]
pub fn free_image(h: u32) {
    REGISTRY.with(|r| {
        r.borrow_mut().remove(&h);
    });
}

/// Extract the largest embedded preview JPEG from a RAW file without a full
/// decode (TIFF/EXIF IFD previews, CR3 trak/PRVW boxes, DNG PreviewIFDs).
/// Returns an empty Vec when the file carries no usable preview; the caller
/// falls back to a full decode.
#[wasm_bindgen]
pub fn extract_preview_jpeg(data: &[u8]) -> Vec<u8> {
    preview::extract_preview_jpeg(data)
}

/// Image metadata JSON from header parsing alone (no full decode), same
/// schema as [`image_meta_json`] including "captured_at". Returns the schema
/// with empty/null fields for unrecognized data.
#[wasm_bindgen]
pub fn extract_meta_json(data: &[u8]) -> String {
    serde_json::to_string(&preview::extract_meta(data)).unwrap_or_else(|_| "{}".to_string())
}

/// Encode 8-bit sRGB RGBA to "jpeg" (with quality 1..100) or "png8".
#[wasm_bindgen]
pub fn encode_image8(
    format: &str,
    rgba: &[u8],
    w: u32,
    hgt: u32,
    quality: u8,
) -> Result<Vec<u8>, JsError> {
    encode::encode8(format, rgba, w, hgt, quality).map_err(|e| JsError::new(&e))
}

/// Encode 16-bit sRGB RGBA to "png16" or "tiff16".
#[wasm_bindgen]
pub fn encode_image16(format: &str, rgba: &[u16], w: u32, hgt: u32) -> Result<Vec<u8>, JsError> {
    encode::encode16(format, rgba, w, hgt).map_err(|e| JsError::new(&e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_lifecycle() {
        let entry = ImageEntry {
            pixels: vec![0.5; 4 * 6],
            width: 3,
            height: 2,
            meta_json: "{}".to_string(),
        };
        let handle = NEXT_HANDLE.with(|n| {
            let h = n.get();
            n.set(h + 1);
            h
        });
        REGISTRY.with(|r| r.borrow_mut().insert(handle, entry));
        assert_eq!(image_width(handle), 3);
        assert_eq!(image_height(handle), 2);
        assert_eq!(get_full_rgba_f32(handle).len(), 24);
        assert_eq!(preview_width(handle, 2), 2);
        assert_eq!(preview_height(handle, 2), 1);
        assert_eq!(get_preview_rgba_f32(handle, 2).len(), 8); // 2x1 RGBA
        free_image(handle);
        assert_eq!(image_width(handle), 0);
        assert!(get_full_rgba_f32(handle).is_empty());
        assert_eq!(image_meta_json(handle), "{}");
    }

    #[test]
    fn full_pixels_ptr_len() {
        let entry = ImageEntry {
            pixels: vec![0.25; 3 * 2 * 4],
            width: 3,
            height: 2,
            meta_json: "{}".to_string(),
        };
        let expected_ptr = entry.pixels.as_ptr() as usize as u32;
        let handle = NEXT_HANDLE.with(|n| {
            let h = n.get();
            n.set(h + 1);
            h
        });
        REGISTRY.with(|r| r.borrow_mut().insert(handle, entry));

        let ptr = full_pixels_ptr(handle);
        let len = full_pixels_len(handle);
        assert_eq!(ptr, expected_ptr, "ptr must be the buffer's own address");
        assert_ne!(ptr, 0, "ptr must be nonzero for a live handle");
        assert_eq!(ptr % 4, 0, "f32 buffer must be 4-byte aligned");
        assert_eq!(len, 3 * 2 * 4, "len must be width * height * 4");

        free_image(handle);
        assert_eq!(full_pixels_ptr(handle), 0);
        assert_eq!(full_pixels_len(handle), 0);
    }
}

#[cfg(test)]
mod autotone_tests {
    use super::*;

    fn push(pixels: Vec<f32>, w: u32, hgt: u32) -> u32 {
        let handle = NEXT_HANDLE.with(|n| {
            let h = n.get();
            n.set(h.wrapping_add(1).max(1));
            h
        });
        REGISTRY.with(|r| {
            r.borrow_mut().insert(
                handle,
                ImageEntry {
                    pixels,
                    width: w,
                    height: hgt,
                    meta_json: "{}".to_string(),
                },
            )
        });
        handle
    }

    fn bin_of(l: f32) -> usize {
        let scale = (LOG_LUMA_BINS - 1) as f32 / (LOG_LUMA_MAX - LOG_LUMA_MIN);
        (((l - LOG_LUMA_MIN) * scale).round() as i32).clamp(0, LOG_LUMA_BINS as i32 - 1) as usize
    }

    #[test]
    fn histogram_places_uniform_grey_in_one_bin() {
        // A flat 0.18 grey field: every sample must land in the bin for
        // log2(0.18), and the total must equal the pixel count.
        let px = 64 * 32;
        let h = push(vec![0.18; px * 4], 64, 32);
        let bins = log_luma_histogram(h);
        assert_eq!(bins.len(), LOG_LUMA_BINS);
        assert_eq!(bins.iter().sum::<u32>(), px as u32);
        let expect = bin_of(0.18f32.log2());
        assert_eq!(bins[expect], px as u32, "grey landed in bin {expect}");
        free_image(h);
    }

    #[test]
    fn histogram_handles_black_and_nonfinite() {
        let mut pixels = vec![0.0f32; 4 * 4];
        pixels[4] = f32::NAN;
        pixels[5] = f32::NAN;
        pixels[6] = f32::NAN;
        let h = push(pixels, 2, 2);
        let bins = log_luma_histogram(h);
        assert_eq!(bins[0], 4, "black and NaN pixels collapse into bin 0");
        assert_eq!(bins.iter().sum::<u32>(), 4);
        free_image(h);
    }

    #[test]
    fn histogram_separates_two_exposures_by_exact_stops() {
        // Half the pixels at 0.09, half at 0.36: bins must be two stops apart.
        let mut pixels = Vec::with_capacity(8 * 4);
        for i in 0..8 {
            let v = if i < 4 { 0.09 } else { 0.36 };
            pixels.extend_from_slice(&[v, v, v, 1.0]);
        }
        let h = push(pixels, 8, 1);
        let bins = log_luma_histogram(h);
        let lo = bin_of(0.09f32.log2());
        let hi = bin_of(0.36f32.log2());
        assert_eq!(bins[lo], 4);
        assert_eq!(bins[hi], 4);
        let stops = (hi - lo) as f32 * (LOG_LUMA_MAX - LOG_LUMA_MIN) / (LOG_LUMA_BINS - 1) as f32;
        assert!(
            (stops - 2.0).abs() < 0.05,
            "expected 2 stops apart, got {stops}"
        );
        free_image(h);
    }

    #[test]
    fn histogram_unknown_handle_is_empty() {
        assert!(log_luma_histogram(0).is_empty());
    }
}
