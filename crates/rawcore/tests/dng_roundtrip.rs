//! End-to-end test: synthesize a Bayer DNG with rawler's writer, then run it
//! through the full rawcore decode pipeline (black level, as-shot WB, MHC
//! demosaic, color matrix, orientation) and verify the developed output.
//!
//! Set RAWCORE_DUMP_DNG=/path/file.dng to also write the synthetic DNG to disk
//! (used to drive the wasm module through Node for runtime verification).

use std::collections::HashMap;
use std::io::Cursor;

use rawler::cfa::PlaneColor;
use rawler::decoders::Camera;
use rawler::dng::writer::DngWriter;
use rawler::dng::{CropMode, DngCompression, DngPhotometricConversion, DNG_VERSION_V1_4};
use rawler::imgop::xyz::Illuminant;
use rawler::pixarray::PixU16;
use rawler::rawimage::{BlackLevel, CFAConfig, RawPhotometricInterpretation, WhiteLevel};
use rawler::{RawImage, CFA};

const W: usize = 64;
const H: usize = 48;
const BLACK: f32 = 512.0;
const WHITE: f32 = 16383.0;
// As-shot WB gains, green-normalized (RGBE order; E unused for RGB Bayer).
const WB: [f32; 3] = [2.0, 1.0, 1.5];
// The scene: flat neutral grey at 0.4 in WB'd camera space.
const LEVEL: f32 = 0.4;

fn synth_dng_sized(w: usize, h: usize) -> Vec<u8> {
    let cfa = CFA::new("RGGB");
    let plane_color = PlaneColor::new("RGB");

    // Sensor values are pre-WB: dividing the neutral level by the WB gain per
    // channel means only a correct WB application recovers equal RGB.
    let mut data = vec![0u16; w * h];
    for y in 0..h {
        for x in 0..w {
            let color = cfa.color_at(y, x); // 0=R 1=G 2=B
            let pre_wb = LEVEL / WB[color];
            data[y * w + x] = (BLACK + pre_wb * (WHITE - BLACK)).round() as u16;
        }
    }

    let cam = Camera {
        clean_make: "Synthetic".to_string(),
        clean_model: "TestCam".to_string(),
        make: "Synthetic".to_string(),
        model: "TestCam".to_string(),
        cfa: cfa.clone(),
        plane_color: plane_color.clone(),
        // Canon EOS 5D Mark II ColorMatrix (XYZ->cam, dcraw table / 10000).
        color_matrix: HashMap::from([(
            Illuminant::D65,
            vec![
                0.4716, 0.0603, -0.0830, -0.7798, 1.5474, 0.2480, -0.1496, 0.1937, 0.6651,
            ],
        )]),
        ..Camera::default()
    };

    let photometric = RawPhotometricInterpretation::Cfa(CFAConfig::new(&cfa, &plane_color));
    let raw = RawImage::new(
        cam,
        PixU16::new_with(data, w, h),
        1,
        [WB[0], WB[1], WB[2], f32::NAN],
        photometric,
        Some(BlackLevel::new(&[BLACK as u16], 1, 1, 1)),
        Some(WhiteLevel::new(vec![WHITE as u32])),
        false,
    );

    let mut cursor = Cursor::new(Vec::new());
    let mut dng = DngWriter::new(&mut cursor, DNG_VERSION_V1_4).expect("DNG writer");
    let mut frame = dng.subframe(0);
    frame
        .raw_image(
            &raw,
            CropMode::None,
            DngCompression::Uncompressed,
            DngPhotometricConversion::Original,
            1,
        )
        .expect("write raw IFD");
    frame.finalize().expect("finalize subframe");
    dng.load_base_tags(&raw).expect("base tags");
    dng.close().expect("close DNG");
    cursor.into_inner()
}

fn synth_dng() -> Vec<u8> {
    synth_dng_sized(W, H)
}

/// Not a test proper: dumps a 24MP synthetic DNG for the wasm performance
/// check (node scratchpad harness). Run explicitly with:
/// RAWCORE_DUMP_DNG=/tmp/big.dng cargo test -p rawcore --release -- --ignored dump_large
#[test]
#[ignore]
fn dump_large_dng() {
    if let Ok(path) = std::env::var("RAWCORE_DUMP_DNG") {
        std::fs::write(&path, synth_dng_sized(6000, 4000)).expect("dump DNG");
    }
}

#[test]
fn synthetic_dng_full_pipeline() {
    let dng = synth_dng();
    if let Ok(path) = std::env::var("RAWCORE_DUMP_DNG") {
        std::fs::write(&path, &dng).expect("dump DNG");
    }

    let handle = rawcore::decode_raw(&dng).expect("decode synthetic DNG");
    assert_eq!(rawcore::image_width(handle), W as u32);
    assert_eq!(rawcore::image_height(handle), H as u32);

    let pixels = rawcore::get_full_rgba_f32(handle);
    assert_eq!(pixels.len(), W * H * 4);

    // Interior pixels (border demosaic is mirror-padded): the neutral scene
    // must come out neutral at LEVEL on all three channels. This validates
    // black subtraction, normalization, WB read-back and application, MHC on a
    // flat field, and the neutral-preserving color matrix in one go.
    let mut max_err = 0.0f32;
    for y in 4..H - 4 {
        for x in 4..W - 4 {
            let o = (y * W + x) * 4;
            for c in 0..3 {
                max_err = max_err.max((pixels[o + c] - LEVEL).abs());
            }
            assert_eq!(pixels[o + 3], 1.0);
        }
    }
    assert!(max_err < 2e-3, "neutral scene deviates by {max_err}");

    // Metadata JSON follows the contract schema even without EXIF.
    let meta: serde_json::Value = serde_json::from_str(&rawcore::image_meta_json(handle)).unwrap();
    assert!(meta.get("camera_make").is_some());
    assert!(meta.get("iso").is_some());

    // Preview: long edge 64 -> max_dim 16 gives a 16x12 box-filtered preview
    // that preserves the flat field.
    assert_eq!(rawcore::preview_width(handle, 16), 16);
    assert_eq!(rawcore::preview_height(handle, 16), 12);
    let preview = rawcore::get_preview_rgba_f32(handle, 16);
    assert_eq!(preview.len(), 16 * 12 * 4);
    let center = (6 * 16 + 8) * 4;
    for c in 0..3 {
        assert!((preview[center + c] - LEVEL).abs() < 2e-3);
    }

    rawcore::free_image(handle);
    assert_eq!(rawcore::image_width(handle), 0);
}
