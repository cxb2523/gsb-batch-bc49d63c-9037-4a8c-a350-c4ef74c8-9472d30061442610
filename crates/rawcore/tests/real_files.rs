//! Decode-smoke tests against real camera sample files in samples/ (repo root).
//! Files are gitignored; tests are ignored by default and skip missing files
//! when run explicitly:
//!   cargo test -p rawcore --test real_files -- --ignored --nocapture

use std::path::PathBuf;

fn samples_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../samples")
}

fn decode_one(name: &str) {
    let path = samples_dir().join(name);
    if !path.exists() {
        eprintln!("skip {name}: file not present");
        return;
    }
    let data = std::fs::read(&path).expect("read sample");
    let t = std::time::Instant::now();
    let handle =
        rawcore::decode_raw(&data).unwrap_or_else(|e| panic!("{name}: decode failed: {e:?}"));
    let w = rawcore::image_width(handle) as usize;
    let h = rawcore::image_height(handle) as usize;
    assert!(w > 1000 && h > 1000, "{name}: implausible dims {w}x{h}");
    let pixels = rawcore::get_full_rgba_f32(handle);
    let n = (w * h).min(1_000_000);
    let mut sum = 0.0f64;
    for i in 0..n {
        sum += pixels[i * 4] as f64 + pixels[i * 4 + 1] as f64;
    }
    eprintln!(
        "ok {name}: {w}x{h} in {:?}, mean(sampled r+g) = {:.4}",
        t.elapsed(),
        sum / n as f64
    );
    assert!(sum > 0.0, "{name}: decoded image is all-black");
    rawcore::free_image(handle);
}

/// Preview extraction and header-only metadata: every sample must yield a
/// plausible full JPEG fast (header parsing only, no CFA decode) and report
/// captured_at (all five samples carry EXIF DateTimeOriginal, verified with
/// exiftool).
fn preview_and_meta_one(name: &str) {
    let path = samples_dir().join(name);
    if !path.exists() {
        eprintln!("skip {name}: file not present");
        return;
    }
    let data = std::fs::read(&path).expect("read sample");

    let t = std::time::Instant::now();
    let jpeg = rawcore::extract_preview_jpeg(&data);
    let preview_elapsed = t.elapsed();

    assert!(
        jpeg.len() > 20_000,
        "{name}: preview implausibly small ({} bytes)",
        jpeg.len()
    );
    assert_eq!(&jpeg[..2], &[0xFF, 0xD8], "{name}: preview missing SOI");
    assert_eq!(
        &jpeg[jpeg.len() - 2..],
        &[0xFF, 0xD9],
        "{name}: preview missing EOI"
    );

    let t = std::time::Instant::now();
    let meta_json = rawcore::extract_meta_json(&data);
    let meta_elapsed = t.elapsed();

    let v: serde_json::Value = serde_json::from_str(&meta_json).expect("meta JSON parses");
    let captured_at = v["captured_at"]
        .as_str()
        .unwrap_or_else(|| panic!("{name}: captured_at is null, expected DateTimeOriginal"));
    assert!(
        captured_at.len() >= 19 && captured_at.as_bytes()[10] == b'T',
        "{name}: captured_at not ISO 8601: {captured_at}"
    );
    assert!(
        !v["camera_make"].as_str().unwrap_or_default().is_empty(),
        "{name}: camera_make empty"
    );

    eprintln!(
        "ok {name}: preview {} bytes in {preview_elapsed:?}, meta in {meta_elapsed:?}, captured_at {captured_at}",
        jpeg.len()
    );
    // The <200 ms budget is a release-build contract; debug builds are slower.
    if !cfg!(debug_assertions) {
        assert!(
            preview_elapsed.as_millis() < 200,
            "{name}: extract_preview_jpeg took {preview_elapsed:?} (budget 200 ms)"
        );
    }
}

#[test]
#[ignore]
fn decode_cr2() {
    decode_one("canon-5d3.cr2");
}

#[test]
#[ignore]
fn decode_cr3_sx70() {
    decode_one("canon-sx70.cr3");
}

#[test]
#[ignore]
fn decode_cr3_m50_craw() {
    decode_one("canon-m50-craw.cr3");
}

#[test]
#[ignore]
fn decode_nef() {
    decode_one("nikon-d7200.nef");
}

#[test]
#[ignore]
fn decode_dng() {
    decode_one("pentax-k5ii.dng");
}

#[test]
#[ignore]
fn preview_and_meta_cr2() {
    preview_and_meta_one("canon-5d3.cr2");
}

#[test]
#[ignore]
fn preview_and_meta_cr3_sx70() {
    preview_and_meta_one("canon-sx70.cr3");
}

#[test]
#[ignore]
fn preview_and_meta_cr3_m50_craw() {
    preview_and_meta_one("canon-m50-craw.cr3");
}

#[test]
#[ignore]
fn preview_and_meta_nef() {
    preview_and_meta_one("nikon-d7200.nef");
}

#[test]
#[ignore]
fn preview_and_meta_dng() {
    preview_and_meta_one("pentax-k5ii.dng");
}

/// The synthetic DNG has no embedded preview: the extractor must return an
/// empty Vec (full-decode fallback signal), never garbage or sensor data.
#[test]
#[ignore]
fn preview_absent_synthetic_dng() {
    let path = samples_dir().join("sample.dng");
    if !path.exists() {
        eprintln!("skip sample.dng: file not present");
        return;
    }
    let data = std::fs::read(&path).expect("read sample");
    let jpeg = rawcore::extract_preview_jpeg(&data);
    assert!(
        jpeg.is_empty(),
        "sample.dng has no preview but extractor returned {} bytes",
        jpeg.len()
    );
}
