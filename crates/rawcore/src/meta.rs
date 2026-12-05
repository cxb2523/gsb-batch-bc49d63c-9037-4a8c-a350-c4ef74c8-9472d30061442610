//! Image metadata extraction into the contract JSON schema.

use rawler::decoders::RawMetadata;
use serde::Serialize;

/// Mirrors `ImageMeta` in web/src/types.ts. Missing fields serialize as null.
#[derive(Serialize, Clone, Debug, Default)]
pub struct ImageMeta {
    pub camera_make: String,
    pub camera_model: String,
    pub iso: Option<u32>,
    pub exposure_time_s: Option<f64>,
    pub f_number: Option<f64>,
    pub focal_mm: Option<f64>,
    pub lens: Option<String>,
    /// EXIF DateTimeOriginal as ISO 8601 (with UTC offset when the file
    /// carries OffsetTimeOriginal), or null when absent/invalid.
    pub captured_at: Option<String>,
}

fn rational_f64(r: &rawler::formats::tiff::Rational) -> Option<f64> {
    if r.d == 0 {
        None
    } else {
        Some(r.n as f64 / r.d as f64)
    }
}

pub fn build_meta(
    md: Option<&RawMetadata>,
    fallback_make: &str,
    fallback_model: &str,
) -> ImageMeta {
    let mut meta = ImageMeta {
        camera_make: fallback_make.to_string(),
        camera_model: fallback_model.to_string(),
        ..Default::default()
    };
    let Some(md) = md else { return meta };
    if !md.make.is_empty() {
        meta.camera_make = md.make.clone();
    }
    if !md.model.is_empty() {
        meta.camera_model = md.model.clone();
    }
    let exif = &md.exif;
    // ISO: the 16-bit EXIF field saturates at 65535; prefer the 32-bit fields then.
    meta.iso = match exif.iso_speed_ratings {
        Some(v) if v < u16::MAX => Some(v as u32),
        _ => exif
            .iso_speed
            .or(exif.recommended_exposure_index)
            .or(exif.iso_speed_ratings.map(u32::from)),
    };
    meta.exposure_time_s = exif.exposure_time.as_ref().and_then(rational_f64);
    meta.f_number = exif
        .fnumber
        .as_ref()
        .and_then(rational_f64)
        .filter(|v| *v > 0.0);
    meta.focal_mm = exif
        .focal_length
        .as_ref()
        .and_then(rational_f64)
        .filter(|v| *v > 0.0);
    meta.lens = md
        .lens
        .as_ref()
        .map(|l| l.lens_name.clone())
        .or_else(|| exif.lens_model.clone())
        .filter(|s| !s.is_empty());
    meta.captured_at = exif
        .date_time_original
        .as_deref()
        .and_then(|dt| exif_datetime_to_iso8601(dt, exif.offset_time_original.as_deref()));
    meta
}

/// Convert EXIF "YYYY:MM:DD HH:MM:SS" to ISO 8601 "YYYY-MM-DDTHH:MM:SS",
/// appending a "+HH:MM"/"-HH:MM"/"Z" offset when a well-formed one is given.
/// Returns None for malformed strings and for the all-zero date some cameras
/// write when their clock was never set.
fn exif_datetime_to_iso8601(dt: &str, offset: Option<&str>) -> Option<String> {
    let dt = dt.trim().trim_end_matches('\0');
    let bytes = dt.as_bytes();
    if bytes.len() != 19 || bytes[10] != b' ' {
        return None;
    }
    let (date, time) = (&bytes[..10], &bytes[11..19]);
    let digits_ok = |b: &[u8], seps: &[usize]| {
        b.iter()
            .enumerate()
            .all(|(i, c)| seps.contains(&i) || c.is_ascii_digit())
    };
    // Date separators are ':' per EXIF; tolerate '-' from non-conforming writers.
    let date_sep_ok = |c: u8| c == b':' || c == b'-';
    if !(digits_ok(date, &[4, 7]) && date_sep_ok(date[4]) && date_sep_ok(date[7])) {
        return None;
    }
    if !(digits_ok(time, &[2, 5]) && time[2] == b':' && time[5] == b':') {
        return None;
    }
    if &date[..4] == b"0000" {
        return None; // clock never set
    }
    let mut iso = format!("{}-{}-{}T{}", &dt[..4], &dt[5..7], &dt[8..10], &dt[11..19]);
    if let Some(off) = offset.map(str::trim).filter(|o| valid_utc_offset(o)) {
        iso.push_str(off);
    }
    Some(iso)
}

/// Accept "Z", "+HH:MM" or "-HH:MM" (EXIF OffsetTime format).
fn valid_utc_offset(off: &str) -> bool {
    if off == "Z" {
        return true;
    }
    let b = off.as_bytes();
    b.len() == 6
        && (b[0] == b'+' || b[0] == b'-')
        && b[1].is_ascii_digit()
        && b[2].is_ascii_digit()
        && b[3] == b':'
        && b[4].is_ascii_digit()
        && b[5].is_ascii_digit()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_metadata_serializes_nulls() {
        let meta = build_meta(None, "Canon", "EOS 5D Mark II");
        let json = serde_json::to_string(&meta).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["camera_make"], "Canon");
        assert_eq!(v["camera_model"], "EOS 5D Mark II");
        assert!(v["iso"].is_null());
        assert!(v["exposure_time_s"].is_null());
        assert!(v["f_number"].is_null());
        assert!(v["focal_mm"].is_null());
        assert!(v["lens"].is_null());
        assert!(v["captured_at"].is_null());
    }

    #[test]
    fn captured_at_iso8601_conversion() {
        assert_eq!(
            exif_datetime_to_iso8601("2017:01:05 13:52:55", None).as_deref(),
            Some("2017-01-05T13:52:55")
        );
        assert_eq!(
            exif_datetime_to_iso8601("2017:01:05 13:52:55", Some("+02:00")).as_deref(),
            Some("2017-01-05T13:52:55+02:00")
        );
        assert_eq!(
            exif_datetime_to_iso8601("2017:01:05 13:52:55", Some("Z")).as_deref(),
            Some("2017-01-05T13:52:55Z")
        );
        // Malformed offsets are dropped, not propagated.
        assert_eq!(
            exif_datetime_to_iso8601("2017:01:05 13:52:55", Some("+2:00")).as_deref(),
            Some("2017-01-05T13:52:55")
        );
        // Non-conforming but common date separator.
        assert_eq!(
            exif_datetime_to_iso8601("2017-01-05 13:52:55", None).as_deref(),
            Some("2017-01-05T13:52:55")
        );
        assert_eq!(exif_datetime_to_iso8601("0000:00:00 00:00:00", None), None);
        assert_eq!(exif_datetime_to_iso8601("garbage", None), None);
        assert_eq!(exif_datetime_to_iso8601("2017:01:05", None), None);
        assert_eq!(exif_datetime_to_iso8601("", None), None);
    }

    #[test]
    fn exif_fields_mapped() {
        use rawler::formats::tiff::Rational;
        let mut md = RawMetadata {
            make: "FUJIFILM".into(),
            model: "X-T4".into(),
            ..Default::default()
        };
        md.exif.iso_speed_ratings = Some(400);
        md.exif.exposure_time = Some(Rational::new(1, 250));
        md.exif.fnumber = Some(Rational::new(28, 10));
        md.exif.focal_length = Some(Rational::new(35, 1));
        md.exif.lens_model = Some("XF35mmF1.4 R".into());
        md.exif.date_time_original = Some("2020:06:15 09:30:00".into());
        let meta = build_meta(Some(&md), "", "");
        assert_eq!(meta.iso, Some(400));
        assert_eq!(meta.captured_at.as_deref(), Some("2020-06-15T09:30:00"));
        assert!((meta.exposure_time_s.unwrap() - 0.004).abs() < 1e-9);
        assert!((meta.f_number.unwrap() - 2.8).abs() < 1e-9);
        assert!((meta.focal_mm.unwrap() - 35.0).abs() < 1e-9);
        assert_eq!(meta.lens.as_deref(), Some("XF35mmF1.4 R"));
    }
}
