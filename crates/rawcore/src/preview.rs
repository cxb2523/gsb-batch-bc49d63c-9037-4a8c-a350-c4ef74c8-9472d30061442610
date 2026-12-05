//! Fast embedded-preview and metadata extraction from RAW files without a
//! full decode. Only container headers (TIFF IFD chains, BMFF box trees) are
//! parsed; CFA data is never touched.
//!
//! Preview discovery covers the common container layouts:
//! - TIFF-family (CR2/NEF/ARW/DNG): every reachable IFD (root chain, SubIFDs,
//!   DNG PreviewIFD entries) is checked for `JPEGInterchangeFormat` pointers
//!   and single-strip old/new-JPEG compressed images.
//! - CR3 (BMFF): the full-size JPEG sample of the preview trak plus the PRVW
//!   box inside the top-level Canon uuid box.
//!
//! Every candidate must parse as a baseline/extended/progressive DCT JPEG
//! (SOI..SOS marker walk). This rejects the lossless SOF3 streams that hold
//! actual CFA data in CR2/DNG, which would otherwise win on size.

use std::io::Cursor;

use rawler::decoders::RawDecodeParams;
use rawler::formats::bmff::FileBox;
use rawler::formats::tiff::IFD;
use rawler::rawsource::RawSource;
use rawler::tags::{ExifTag, TiffCommonTag};

use crate::meta::{self, ImageMeta};

/// Canon CR3 top-level uuid box that wraps the PRVW (preview JPEG) box.
const CR3_PRVW_UUID: [u8; 16] = [
    0xea, 0xf4, 0x2b, 0x5e, 0x1c, 0x98, 0x4b, 0x88, 0xb9, 0xfb, 0xb7, 0xdc, 0x40, 0x6e, 0x4d, 0x16,
];

/// TIFF photometric interpretations that mark sensor data, never a preview.
const RAW_PHOTOMETRICS: [usize; 3] = [32803, 34892, 34893]; // CFA, LinearRaw, Depth

/// Extract the largest embedded preview JPEG. Empty when the file has none.
pub fn extract_preview_jpeg(data: &[u8]) -> Vec<u8> {
    best_preview(data).map(<[u8]>::to_vec).unwrap_or_default()
}

/// Metadata from header parsing alone (same schema as the decode path).
pub fn extract_meta(data: &[u8]) -> ImageMeta {
    let source = RawSource::new_from_slice(data);
    let Ok(decoder) = rawler::get_decoder(&source) else {
        return ImageMeta::default();
    };
    let md = decoder
        .raw_metadata(&source, &RawDecodeParams::default())
        .ok();
    meta::build_meta(md.as_ref(), "", "")
}

fn best_preview(data: &[u8]) -> Option<&[u8]> {
    if data.len() < 16 {
        return None;
    }
    if &data[4..8] == b"ftyp" {
        return bmff_preview(data);
    }
    if matches!(&data[0..4], b"II*\0" | b"MM\0*") {
        return tiff_preview(data);
    }
    None
}

/// Keep `candidate` if it is a valid DCT JPEG larger than the current best.
fn offer<'a>(best: &mut Option<&'a [u8]>, candidate: &'a [u8]) {
    if let Some(jpeg) = validate_dct_jpeg(candidate) {
        if best.is_none_or(|b| jpeg.len() > b.len()) {
            *best = Some(jpeg);
        }
    }
}

// ---------------------------------------------------------------------------
// TIFF-family containers (CR2, NEF, ARW, DNG)
// ---------------------------------------------------------------------------

fn tiff_preview(data: &[u8]) -> Option<&[u8]> {
    let root = IFD::new_root(&mut Cursor::new(data), 0).ok()?;
    let mut best = None;
    walk_ifd(&root, data, &mut best);
    best
}

/// Visit an IFD, its chained IFDs and all parsed sub-IFDs.
fn walk_ifd<'a>(ifd: &IFD, data: &'a [u8], best: &mut Option<&'a [u8]>) {
    consider_ifd(ifd, data, best);
    for subs in ifd.sub.values() {
        for sub in subs {
            walk_ifd(sub, data, best);
        }
    }
    for chained in &ifd.chain {
        walk_ifd(chained, data, best);
    }
}

fn ifd_usize(ifd: &IFD, tag: impl Into<u16> + Copy, idx: usize) -> Option<usize> {
    ifd.get_entry(tag.into())
        .and_then(|e| e.value.get_usize(idx).ok().flatten())
}

fn consider_ifd<'a>(ifd: &IFD, data: &'a [u8], best: &mut Option<&'a [u8]>) {
    // Old-style EXIF preview pointer pair (thumbnail IFDs, NEF/ARW previews).
    if let (Some(offset), Some(len)) = (
        ifd_usize(ifd, ExifTag::JPEGInterchangeFormat, 0),
        ifd_usize(ifd, ExifTag::JPEGInterchangeFormatLength, 0),
    ) {
        if let Some(slice) = slice_checked(data, offset, len) {
            offer(best, slice);
        }
    }
    // Single-strip JPEG-compressed image (CR2 IFD0 preview, DNG PreviewIFD).
    // Compression 6 = old JPEG, 7 = new JPEG. Sensor-data photometrics are
    // excluded; the DCT validation below additionally rejects lossless SOF3.
    let compression = ifd_usize(ifd, TiffCommonTag::Compression, 0).unwrap_or(0);
    if compression == 6 || compression == 7 {
        if let Some(photometric) = ifd_usize(ifd, TiffCommonTag::PhotometricInt, 0) {
            if RAW_PHOTOMETRICS.contains(&photometric) {
                return;
            }
        }
        let strip_count = ifd
            .get_entry(TiffCommonTag::StripOffsets)
            .map(|e| e.count())
            .unwrap_or(0);
        if strip_count == 1 {
            if let (Some(offset), Some(len)) = (
                ifd_usize(ifd, TiffCommonTag::StripOffsets, 0),
                ifd_usize(ifd, TiffCommonTag::StripByteCounts, 0),
            ) {
                if let Some(slice) = slice_checked(data, offset, len) {
                    offer(best, slice);
                }
            }
        }
    }
}

fn slice_checked(data: &[u8], offset: usize, len: usize) -> Option<&[u8]> {
    data.get(offset..offset.checked_add(len)?)
}

// ---------------------------------------------------------------------------
// CR3 (BMFF)
// ---------------------------------------------------------------------------

fn bmff_preview(data: &[u8]) -> Option<&[u8]> {
    let filebox = FileBox::parse(&mut Cursor::new(data)).ok()?;
    let mut best = None;
    // Track samples: trak 0 carries the full-size JPEG preview in CR3. Other
    // traks hold CRAW/CTMD payloads, which fail JPEG validation and drop out.
    for trak in &filebox.moov.traks {
        let stbl = &trak.mdia.minf.stbl;
        let Some(co64) = stbl.co64.as_ref() else {
            continue;
        };
        let Some(&offset) = co64.entries.first() else {
            continue;
        };
        let len = stbl.stsz.sample_size(1) as usize;
        if let Some(slice) = slice_checked(data, offset as usize, len) {
            offer(&mut best, slice);
        }
    }
    // PRVW box inside the Canon preview uuid box (fallback for HDR-PQ files
    // whose trak 0 is HEVC). The box wraps one JPEG; locate it by SOI scan so
    // minor layout revisions cannot break extraction.
    for vendor in &filebox.vendor {
        if vendor.header.uuid.map(uuid::Uuid::into_bytes) == Some(CR3_PRVW_UUID) {
            let start = vendor.header.offset as usize;
            let end = (vendor.header.offset + vendor.header.size) as usize;
            if let Some(region) = data.get(start..end.min(data.len())) {
                if let Some(soi) = region.windows(3).position(|w| w == [0xFF, 0xD8, 0xFF]) {
                    offer(&mut best, &region[soi..]);
                }
            }
        }
    }
    best
}

// ---------------------------------------------------------------------------
// JPEG validation
// ---------------------------------------------------------------------------

/// Validate that `slice` starts a baseline/extended/progressive DCT JPEG and
/// return it trimmed to its EOI marker. Rejects lossless (SOF3) and other
/// non-DCT frame types, which is what separates real previews from the
/// JPEG-framed sensor data of CR2/DNG raw IFDs.
fn validate_dct_jpeg(slice: &[u8]) -> Option<&[u8]> {
    if slice.len() < 4 || slice[0] != 0xFF || slice[1] != 0xD8 {
        return None;
    }
    let mut pos = 2usize;
    let mut have_dct_sof = false;
    while pos + 4 <= slice.len() {
        if slice[pos] != 0xFF {
            return None;
        }
        let marker = slice[pos + 1];
        match marker {
            0xFF => pos += 1,                                              // fill byte
            0x01 | 0xD0..=0xD8 => pos += 2,                                // standalone markers
            0xD9 => return None,                                           // EOI before any scan
            0xDA => return have_dct_sof.then(|| trim_to_eoi(slice, pos))?, // SOS
            _ => {
                let seg_len = u16::from_be_bytes([slice[pos + 2], slice[pos + 3]]) as usize;
                if seg_len < 2 || pos + 2 + seg_len > slice.len() {
                    return None;
                }
                if let 0xC0..=0xCF = marker {
                    if !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
                        // A frame header: accept DCT types only.
                        if !matches!(marker, 0xC0..=0xC2) {
                            return None;
                        }
                        have_dct_sof = true;
                    }
                }
                pos += 2 + seg_len;
            }
        }
    }
    None
}

/// Trim to the last EOI marker after the scan start (writers may pad the tail).
fn trim_to_eoi(slice: &[u8], scan_pos: usize) -> Option<&[u8]> {
    let eoi = slice.windows(2).rposition(|w| w == [0xFF, 0xD9])?;
    if eoi <= scan_pos {
        return None;
    }
    Some(&slice[..eoi + 2])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Minimal valid DCT JPEG: SOI, SOF0 (1x1 grey), SOS, entropy byte, EOI.
    fn tiny_jpeg(sof_marker: u8, entropy_len: usize) -> Vec<u8> {
        let mut j = vec![0xFF, 0xD8];
        j.extend_from_slice(&[0xFF, sof_marker, 0x00, 0x0B, 8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
        j.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x08, 1, 1, 0, 0, 0x3F, 0]);
        j.extend(std::iter::repeat_n(0x55, entropy_len));
        j.extend_from_slice(&[0xFF, 0xD9]);
        j
    }

    /// Build a little-endian TIFF whose IFD0 carries a strip-JPEG preview,
    /// chained to an IFD1 with a JPEGInterchangeFormat thumbnail, plus a
    /// lossless (SOF3) decoy that must never win despite being largest.
    fn synthetic_tiff(preview: &[u8], thumb: &[u8], decoy: &[u8]) -> (Vec<u8>, usize, usize) {
        let mut out = vec![0x49, 0x49, 0x2A, 0x00, 0, 0, 0, 0]; // header, IFD0 offset patched below
        let preview_off = out.len();
        out.extend_from_slice(preview);
        let thumb_off = out.len();
        out.extend_from_slice(thumb);
        let decoy_off = out.len();
        out.extend_from_slice(decoy);
        while out.len() % 2 != 0 {
            out.push(0);
        }

        let entry = |tag: u16, typ: u16, count: u32, value: u32| -> Vec<u8> {
            let mut e = Vec::with_capacity(12);
            e.extend_from_slice(&tag.to_le_bytes());
            e.extend_from_slice(&typ.to_le_bytes());
            e.extend_from_slice(&count.to_le_bytes());
            e.extend_from_slice(&value.to_le_bytes());
            e
        };

        // IFD0: strip JPEG preview (compression 6), like a CR2 IFD0.
        let ifd0_off = out.len();
        let ifd1_off = ifd0_off + 2 + 3 * 12 + 4;
        let mut ifd0 = Vec::new();
        ifd0.extend_from_slice(&3u16.to_le_bytes());
        ifd0.extend(entry(0x0103, 3, 1, 6)); // Compression = old JPEG
        ifd0.extend(entry(0x0111, 4, 1, preview_off as u32)); // StripOffsets
        ifd0.extend(entry(0x0117, 4, 1, preview.len() as u32)); // StripByteCounts
        ifd0.extend_from_slice(&(ifd1_off as u32).to_le_bytes());
        out.extend_from_slice(&ifd0);

        // IFD1: JPEGInterchangeFormat thumbnail plus a lossless strip decoy
        // (compression 7 + SOF3 stream, like DNG/CR2 sensor data).
        let mut ifd1 = Vec::new();
        ifd1.extend_from_slice(&5u16.to_le_bytes());
        ifd1.extend(entry(0x0103, 3, 1, 7));
        ifd1.extend(entry(0x0111, 4, 1, decoy_off as u32));
        ifd1.extend(entry(0x0117, 4, 1, decoy.len() as u32));
        ifd1.extend(entry(0x0201, 4, 1, thumb_off as u32)); // JPEGInterchangeFormat
        ifd1.extend(entry(0x0202, 4, 1, thumb.len() as u32)); // ...Length
        ifd1.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&ifd1);

        out[4..8].copy_from_slice(&(ifd0_off as u32).to_le_bytes());
        (out, preview_off, thumb_off)
    }

    #[test]
    fn validates_and_trims_dct_jpeg() {
        let mut j = tiny_jpeg(0xC0, 16);
        j.extend_from_slice(&[0, 0, 0, 0]); // trailing pad after EOI
        let v = validate_dct_jpeg(&j).expect("valid jpeg");
        assert_eq!(&v[v.len() - 2..], &[0xFF, 0xD9]);
        assert_eq!(v.len(), j.len() - 4, "pad must be trimmed");
    }

    #[test]
    fn rejects_lossless_and_garbage() {
        assert!(validate_dct_jpeg(&tiny_jpeg(0xC3, 16)).is_none(), "SOF3");
        assert!(
            validate_dct_jpeg(&[0xFF, 0xD8, 0xFF, 0xD9]).is_none(),
            "no scan"
        );
        assert!(validate_dct_jpeg(b"not a jpeg").is_none());
        let mut truncated = tiny_jpeg(0xC0, 16);
        truncated.truncate(truncated.len() - 2); // strip EOI
        assert!(validate_dct_jpeg(&truncated).is_none());
    }

    #[test]
    fn ifd_walker_picks_largest_valid_jpeg() {
        let preview = tiny_jpeg(0xC0, 4096);
        let thumb = tiny_jpeg(0xC0, 64);
        let decoy = tiny_jpeg(0xC3, 100_000); // lossless, largest, must lose
        let (tiff, _, _) = synthetic_tiff(&preview, &thumb, &decoy);
        let got = extract_preview_jpeg(&tiff);
        assert_eq!(got, preview, "largest DCT JPEG (IFD0 strip) must win");
    }

    #[test]
    fn ifd_walker_falls_back_to_interchange_thumb() {
        let broken = vec![0u8; 512]; // preview strip is not a JPEG
        let thumb = tiny_jpeg(0xC0, 64);
        let decoy = tiny_jpeg(0xC3, 1024);
        let (tiff, _, _) = synthetic_tiff(&broken, &thumb, &decoy);
        let got = extract_preview_jpeg(&tiff);
        assert_eq!(
            got, thumb,
            "JPEGInterchangeFormat thumb is the only valid candidate"
        );
    }

    #[test]
    fn non_container_data_yields_empty() {
        assert!(extract_preview_jpeg(&[]).is_empty());
        assert!(extract_preview_jpeg(&[0u8; 64]).is_empty());
        assert!(extract_preview_jpeg(b"GIF89a-not-a-raw-file-at-all").is_empty());
    }

    #[test]
    fn extract_meta_on_garbage_is_default() {
        let m = extract_meta(&[0u8; 32]);
        assert!(m.camera_make.is_empty());
        assert!(m.captured_at.is_none());
    }
}
