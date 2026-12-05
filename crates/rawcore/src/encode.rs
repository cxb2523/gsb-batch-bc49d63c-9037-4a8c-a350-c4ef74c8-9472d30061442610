//! Image encoders. Input is display-referred sRGB-encoded RGBA (from the GPU
//! export render); output encodes RGB with the alpha channel dropped.
//!
//! Everything here is a **streaming session**: rows go in, compressed bytes
//! accumulate, and the one-shot `encode8` / `encode16` entry points are thin
//! wrappers that open a session, push every row at once and finish it. That is
//! what lets a 100 MP export exist at all (docs/export-scaling.md): the caller
//! renders one band at a time and never materializes the full output image.
//!
//! Peak memory per format:
//!
//! | format | resident while encoding                                   |
//! |--------|-----------------------------------------------------------|
//! | png8   | one scanline (w*3 B) + the compressed output              |
//! | png16  | one scanline (w*6 B) + the compressed output              |
//! | tiff16 | one strip (<= 256 KiB) + the output                       |
//! | jpeg   | the full 8-bit RGB frame (w*h*3 B) + the output           |
//!
//! JPEG is the documented exception: baseline JPEG interleaves MCU rows, and
//! the encoder in the `image` crate takes a whole frame, so a full 3 B/px
//! buffer is accepted for it (still a third of the RGBA input, and JPEG is
//! never the format someone exports 100 MP of print masters in).
//!
//! TIFF is written by hand rather than through the `tiff` crate: that crate's
//! `ImageEncoder` borrows its `TiffEncoder` (a self-referential struct once it
//! has to live inside a session) and seeks backwards to patch strip offsets.
//! A stored, strip-per-256-KiB TIFF is a fixed-layout format written in one
//! forward pass with a single 4-byte header patch at the end, which is both
//! simpler and independent of how the caller banded its rows.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::io::Write;
use std::rc::Rc;

use image::codecs::jpeg::JpegEncoder;
use image::{ExtendedColorType, ImageEncoder};
use wasm_bindgen::prelude::*;

/// Target size of one TIFF strip. Fixed rather than "one band" so the encoded
/// bytes do not depend on how the caller chose to band its render.
const TIFF_STRIP_BYTES: usize = 256 << 10;

fn check_dims(len: usize, w: u32, h: u32) -> Result<(), String> {
    if w == 0 || h == 0 {
        return Err(format!("invalid dimensions {w}x{h}"));
    }
    let expect = (w as usize)
        .checked_mul(h as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| format!("dimensions overflow: {w}x{h}"))?;
    if len != expect {
        return Err(format!(
            "buffer length {len} does not match {w}x{h} RGBA ({expect} expected)"
        ));
    }
    Ok(())
}

// -- format ------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Format {
    Jpeg,
    Png8,
    Png16,
    Tiff16,
}

impl Format {
    fn parse(name: &str) -> Result<Format, String> {
        match name {
            "jpeg" => Ok(Format::Jpeg),
            "png8" => Ok(Format::Png8),
            "png16" => Ok(Format::Png16),
            "tiff16" => Ok(Format::Tiff16),
            other => Err(format!(
                "unsupported format \"{other}\" (jpeg | png8 | png16 | tiff16)"
            )),
        }
    }

    /// 8 or 16 — which of `push_rows8` / `push_rows16` this format accepts.
    pub fn bit_depth(self) -> u8 {
        match self {
            Format::Jpeg | Format::Png8 => 8,
            Format::Png16 | Format::Tiff16 => 16,
        }
    }
}

// -- chunked output ----------------------------------------------------------

/// Size of one output chunk. The encoded file is kept as a list of these
/// rather than one growing buffer: on wasm32 the heap only ever grows, and a
/// buffer that has to be relocated while band scratch allocations sit above it
/// climbs to more than twice the file size (measured: 128 MB of wasm memory for
/// a 56 MB PNG). Fixed chunks never move, and `drain` hands them out as the
/// encode runs, so wasm holds neither the file nor a copy of it.
const CHUNK: usize = 4 << 20;

#[derive(Default)]
struct OutBuf {
    ready: std::collections::VecDeque<Vec<u8>>,
    cur: Vec<u8>,
    total: u64,
    drained: u64,
}

impl OutBuf {
    fn write(&mut self, mut data: &[u8]) {
        while !data.is_empty() {
            if self.cur.capacity() == 0 {
                self.cur.reserve_exact(CHUNK);
            }
            let room = self.cur.capacity() - self.cur.len();
            let n = room.min(data.len());
            self.cur.extend_from_slice(&data[..n]);
            data = &data[n..];
            self.total += n as u64;
            if self.cur.len() == self.cur.capacity() {
                self.ready.push_back(std::mem::take(&mut self.cur));
            }
        }
    }

    fn pending(&self) -> usize {
        self.ready.iter().map(|c| c.len()).sum::<usize>() + self.cur.len()
    }

    /// Hand out finished bytes, at most one internal chunk per call: whole
    /// chunks move rather than copy. Callers loop until it returns empty.
    fn drain(&mut self, max_bytes: usize) -> Vec<u8> {
        if max_bytes == 0 {
            return Vec::new();
        }
        let out = if let Some(front) = self.ready.front_mut() {
            if front.len() <= max_bytes {
                self.ready.pop_front().unwrap_or_default()
            } else {
                let head = front[..max_bytes].to_vec();
                front.drain(..max_bytes);
                head
            }
        } else if self.cur.is_empty() {
            Vec::new()
        } else if self.cur.len() <= max_bytes {
            std::mem::take(&mut self.cur)
        } else {
            let head = self.cur[..max_bytes].to_vec();
            self.cur.drain(..max_bytes);
            head
        };
        self.drained += out.len() as u64;
        out
    }

    /// Everything not yet drained, as one buffer. This is what `finish`
    /// returns; when the caller never drained it is the whole file.
    fn take_all(&mut self) -> Vec<u8> {
        if self.ready.is_empty() {
            self.drained += self.cur.len() as u64;
            return std::mem::take(&mut self.cur);
        }
        if self.ready.len() == 1 && self.cur.is_empty() {
            let v = self.ready.pop_front().unwrap_or_default();
            self.drained += v.len() as u64;
            return v;
        }
        let mut out = Vec::with_capacity(self.pending());
        while let Some(c) = self.ready.pop_front() {
            out.extend_from_slice(&c);
        }
        out.extend_from_slice(&self.cur);
        self.cur = Vec::new();
        self.drained += out.len() as u64;
        out
    }
}

/// `png::StreamWriter` and `JpegEncoder` own their writer, so the output is
/// shared through an `Rc` the session also holds. wasm32 is single-threaded
/// and the native test build is single-threaded here too, so `Rc<RefCell<..>>`
/// is the right shape — there is no contention to lose.
#[derive(Clone)]
struct Sink(Rc<RefCell<OutBuf>>);

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.borrow_mut().write(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// -- TIFF strip writer -------------------------------------------------------

const TIFF_HEADER_LEN: u64 = 8;
/// 2 (entry count) + 11 * 12 (entries) + 4 (next-IFD pointer).
const TIFF_IFD_LEN: u64 = 138;
/// BitsPerSample and SampleFormat, three SHORTs each, out of line.
const TIFF_ARRAYS_LEN: u64 = 12;
/// Everything a classic (non-BigTIFF) file can address. In u64 because on
/// wasm32 a `usize` cannot even express the limit it is being checked against.
const TIFF_MAX: u64 = u32::MAX as u64;

/// A stored TIFF whose whole directory is written UP FRONT.
///
/// Every strip offset and byte count follows from the dimensions, so nothing
/// has to be patched afterwards: header, directory and arrays go out first,
/// then the pixel strips, in one forward pass. That is what lets the output be
/// drained while the encode is still running — a writer that patched its header
/// at the end could never hand out its first chunk.
struct TiffStripWriter {
    sink: Sink,
    width: u32,
    height: u32,
    rows_per_strip: u32,
    strip: Vec<u8>,
    strip_rows: u32,
}

impl TiffStripWriter {
    fn new(sink: Sink, width: u32, height: u32) -> Result<TiffStripWriter, String> {
        let row_bytes = width as u64 * 6;
        let rows_per_strip =
            ((TIFF_STRIP_BYTES as u64 / row_bytes.max(1)).clamp(1, height as u64)) as u32;
        let strips = height.div_ceil(rows_per_strip) as u64;
        let payload = width as u64 * height as u64 * 6;
        // Layout: header, IFD, BitsPerSample, SampleFormat, StripOffsets,
        // StripByteCounts, then the strips. Every offset below is even, so no
        // alignment padding is needed anywhere.
        let arrays = if strips > 1 { 8 * strips } else { 0 };
        let data_at = TIFF_HEADER_LEN + TIFF_IFD_LEN + TIFF_ARRAYS_LEN + arrays;
        let total = data_at + payload;
        if total > TIFF_MAX {
            return Err(format!(
                "a {width}x{height} 16-bit TIFF is {total} bytes; TIFF is limited to 4 GB, \
                 export this size as PNG-16 instead"
            ));
        }

        let bits_at = TIFF_HEADER_LEN + TIFF_IFD_LEN;
        let sample_at = bits_at + 6;
        let strip_off_at = sample_at + 6;
        let strip_cnt_at = strip_off_at + if strips > 1 { 4 * strips } else { 0 };
        let full_strip = rows_per_strip as u64 * row_bytes;
        let last_rows = height as u64 - (strips - 1) * rows_per_strip as u64;

        let mut head: Vec<u8> = Vec::with_capacity(data_at as usize);
        head.extend_from_slice(b"II");
        head.extend_from_slice(&42u16.to_le_bytes());
        head.extend_from_slice(&(TIFF_HEADER_LEN as u32).to_le_bytes()); // IFD right after

        const SHORT: u16 = 3;
        const LONG: u16 = 4;
        let mut entries = 0u16;
        let mut ifd: Vec<u8> = Vec::with_capacity(TIFF_IFD_LEN as usize);
        ifd.extend_from_slice(&11u16.to_le_bytes());
        let mut entry = |tag: u16, kind: u16, count: u32, value: u32| {
            ifd.extend_from_slice(&tag.to_le_bytes());
            ifd.extend_from_slice(&kind.to_le_bytes());
            ifd.extend_from_slice(&count.to_le_bytes());
            // A SHORT or LONG that fits inline sits in the low half of the
            // value field; anything longer holds an offset instead.
            ifd.extend_from_slice(&value.to_le_bytes());
            entries += 1;
        };
        entry(256, LONG, 1, width); // ImageWidth
        entry(257, LONG, 1, height); // ImageLength
        entry(258, SHORT, 3, bits_at as u32); // BitsPerSample
        entry(259, SHORT, 1, 1); // Compression = none
        entry(262, SHORT, 1, 2); // PhotometricInterpretation = RGB
        entry(
            273,
            LONG,
            strips as u32,
            if strips > 1 {
                strip_off_at as u32
            } else {
                data_at as u32
            },
        ); // StripOffsets
        entry(277, SHORT, 1, 3); // SamplesPerPixel
        entry(278, LONG, 1, rows_per_strip); // RowsPerStrip
        entry(
            279,
            LONG,
            strips as u32,
            if strips > 1 {
                strip_cnt_at as u32
            } else {
                (last_rows * row_bytes) as u32
            },
        ); // StripByteCounts
        entry(284, SHORT, 1, 1); // PlanarConfiguration = chunky
        entry(339, SHORT, 3, sample_at as u32); // SampleFormat = unsigned integer
        ifd.extend_from_slice(&0u32.to_le_bytes()); // no next IFD
        debug_assert_eq!(entries, 11);
        debug_assert_eq!(ifd.len() as u64, TIFF_IFD_LEN);
        head.extend_from_slice(&ifd);

        for _ in 0..3 {
            head.extend_from_slice(&16u16.to_le_bytes()); // BitsPerSample
        }
        for _ in 0..3 {
            head.extend_from_slice(&1u16.to_le_bytes()); // SampleFormat = uint
        }
        if strips > 1 {
            for i in 0..strips {
                head.extend_from_slice(&((data_at + i * full_strip) as u32).to_le_bytes());
            }
            for i in 0..strips {
                let rows = if i + 1 == strips {
                    last_rows
                } else {
                    rows_per_strip as u64
                };
                head.extend_from_slice(&((rows * row_bytes) as u32).to_le_bytes());
            }
        }
        debug_assert_eq!(head.len() as u64, data_at);

        let mut sink = sink;
        sink.write_all(&head)
            .map_err(|e| format!("TIFF encode failed: {e}"))?;
        Ok(TiffStripWriter {
            sink,
            width,
            height,
            rows_per_strip,
            strip: Vec::with_capacity((rows_per_strip as u64 * row_bytes) as usize),
            strip_rows: 0,
        })
    }

    /// One row of RGBA u16; alpha is dropped, samples are written little-endian
    /// to match the "II" header.
    fn push_row(&mut self, row: &[u16]) {
        for px in row.chunks_exact(4) {
            self.strip.extend_from_slice(&px[0].to_le_bytes());
            self.strip.extend_from_slice(&px[1].to_le_bytes());
            self.strip.extend_from_slice(&px[2].to_le_bytes());
        }
        self.strip_rows += 1;
        if self.strip_rows == self.rows_per_strip {
            self.flush_strip();
        }
    }

    fn flush_strip(&mut self) {
        if self.strip_rows == 0 {
            return;
        }
        // Writing into the chunked sink cannot fail.
        let _ = self.sink.write_all(&self.strip);
        self.strip.clear();
        self.strip_rows = 0;
    }

    fn finish(mut self) {
        self.flush_strip();
        debug_assert!(self.width > 0 && self.height > 0);
    }
}

// -- session -----------------------------------------------------------------

enum Inner {
    Png {
        writer: Box<png::StreamWriter<'static, Sink>>,
        row: Vec<u8>,
    },
    Tiff(TiffStripWriter),
    Jpeg {
        rgb: Vec<u8>,
    },
}

/// A row-at-a-time encoder. Rows are pushed top-down; `finish` refuses a
/// session that did not receive exactly `height` rows, so a truncated export
/// can never be mistaken for a complete file.
pub struct EncodeSession {
    format: Format,
    width: u32,
    height: u32,
    quality: u8,
    rows_written: u32,
    out: Rc<RefCell<OutBuf>>,
    inner: Inner,
}

impl EncodeSession {
    pub fn begin(format: &str, w: u32, h: u32, quality: u8) -> Result<EncodeSession, String> {
        let format = Format::parse(format)?;
        if w == 0 || h == 0 {
            return Err(format!("invalid dimensions {w}x{h}"));
        }
        // The largest per-format intermediate must be expressible as a usize.
        (w as usize)
            .checked_mul(h as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| format!("dimensions overflow: {w}x{h}"))?;

        let out = Rc::new(RefCell::new(OutBuf::default()));
        let inner = match format {
            Format::Png8 | Format::Png16 => {
                let mut enc = png::Encoder::new(Sink(Rc::clone(&out)), w, h);
                enc.set_color(png::ColorType::Rgb);
                enc.set_depth(if format == Format::Png16 {
                    png::BitDepth::Sixteen
                } else {
                    png::BitDepth::Eight
                });
                // The settings the `image` crate's PngEncoder defaults to, so
                // the bytes are the ones this app has always written.
                enc.set_compression(png::Compression::Fast);
                enc.set_filter(png::Filter::Adaptive);
                let writer = enc
                    .write_header()
                    .map_err(|e| format!("PNG encode failed: {e}"))?
                    .into_stream_writer()
                    .map_err(|e| format!("PNG encode failed: {e}"))?;
                let sample_bytes = if format == Format::Png16 { 6 } else { 3 };
                Inner::Png {
                    writer: Box::new(writer),
                    row: vec![0u8; w as usize * sample_bytes],
                }
            }
            Format::Tiff16 => Inner::Tiff(TiffStripWriter::new(Sink(Rc::clone(&out)), w, h)?),
            Format::Jpeg => Inner::Jpeg {
                rgb: Vec::with_capacity(w as usize * h as usize * 3),
            },
        };
        Ok(EncodeSession {
            format,
            width: w,
            height: h,
            quality,
            rows_written: 0,
            out,
            inner,
        })
    }

    pub fn format(&self) -> Format {
        self.format
    }

    pub fn rows_written(&self) -> u32 {
        self.rows_written
    }

    /// Rows still owed before `finish` will succeed.
    pub fn rows_remaining(&self) -> u32 {
        self.height - self.rows_written
    }

    fn check_band(&self, len: usize, rows: u32, depth: u8) -> Result<(), String> {
        if self.format.bit_depth() != depth {
            return Err(format!(
                "this session encodes {}-bit rows, not {depth}-bit",
                self.format.bit_depth()
            ));
        }
        if rows == 0 {
            return Err("a band must carry at least one row".to_string());
        }
        if rows > self.rows_remaining() {
            return Err(format!(
                "band of {rows} rows overruns the image: {} of {} rows already written",
                self.rows_written, self.height
            ));
        }
        let expect = (self.width as usize)
            .checked_mul(rows as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "band size overflow".to_string())?;
        if len != expect {
            return Err(format!(
                "band length {len} does not match {}x{rows} RGBA ({expect} expected)",
                self.width
            ));
        }
        Ok(())
    }

    /// Push `rows` rows of 8-bit RGBA (`rows * width * 4` samples).
    pub fn push_rows8(&mut self, rgba: &[u8], rows: u32) -> Result<(), String> {
        self.check_band(rgba.len(), rows, 8)?;
        let w = self.width as usize;
        match &mut self.inner {
            Inner::Png { writer, row, .. } => {
                for y in 0..rows as usize {
                    let src = &rgba[y * w * 4..(y + 1) * w * 4];
                    for (x, px) in src.chunks_exact(4).enumerate() {
                        row[x * 3] = px[0];
                        row[x * 3 + 1] = px[1];
                        row[x * 3 + 2] = px[2];
                    }
                    writer
                        .write_all(row)
                        .map_err(|e| format!("PNG encode failed: {e}"))?;
                }
            }
            Inner::Jpeg { rgb } => {
                for px in rgba.chunks_exact(4) {
                    rgb.extend_from_slice(&px[..3]);
                }
            }
            Inner::Tiff(_) => unreachable!("checked by check_band"),
        }
        self.rows_written += rows;
        Ok(())
    }

    /// Push `rows` rows of 16-bit RGBA (`rows * width * 4` samples).
    pub fn push_rows16(&mut self, rgba: &[u16], rows: u32) -> Result<(), String> {
        self.check_band(rgba.len(), rows, 16)?;
        let w = self.width as usize;
        match &mut self.inner {
            Inner::Png { writer, row, .. } => {
                for y in 0..rows as usize {
                    let src = &rgba[y * w * 4..(y + 1) * w * 4];
                    for (x, px) in src.chunks_exact(4).enumerate() {
                        // PNG samples are big-endian.
                        row[x * 6..x * 6 + 2].copy_from_slice(&px[0].to_be_bytes());
                        row[x * 6 + 2..x * 6 + 4].copy_from_slice(&px[1].to_be_bytes());
                        row[x * 6 + 4..x * 6 + 6].copy_from_slice(&px[2].to_be_bytes());
                    }
                    writer
                        .write_all(row)
                        .map_err(|e| format!("PNG encode failed: {e}"))?;
                }
            }
            Inner::Tiff(t) => {
                for y in 0..rows as usize {
                    t.push_row(&rgba[y * w * 4..(y + 1) * w * 4]);
                }
            }
            Inner::Jpeg { .. } => unreachable!("checked by check_band"),
        }
        self.rows_written += rows;
        Ok(())
    }

    /// Bytes encoded so far that the caller has not taken yet.
    pub fn pending_bytes(&self) -> usize {
        self.out.borrow().pending()
    }

    /// Total encoded bytes produced so far, drained ones included.
    pub fn bytes_written(&self) -> u64 {
        self.out.borrow().total
    }

    /// Hand out finished output bytes mid-encode, at most one internal chunk
    /// per call. The caller keeps every drained buffer, in order, and appends
    /// what `finish` returns; loop until this returns empty.
    pub fn drain(&mut self, max_bytes: usize) -> Vec<u8> {
        self.out.borrow_mut().drain(max_bytes)
    }

    /// Close the session and hand over what is left of the encoded file. When
    /// nothing was drained that is the whole file.
    pub fn finish(self) -> Result<Vec<u8>, String> {
        if self.rows_written != self.height {
            return Err(format!(
                "incomplete image: {} of {} rows were encoded",
                self.rows_written, self.height
            ));
        }
        match self.inner {
            Inner::Png { writer, .. } => {
                writer
                    .finish()
                    .map_err(|e| format!("PNG encode failed: {e}"))?;
            }
            Inner::Tiff(t) => t.finish(),
            Inner::Jpeg { rgb } => {
                JpegEncoder::new_with_quality(
                    Sink(Rc::clone(&self.out)),
                    self.quality.clamp(1, 100),
                )
                .write_image(&rgb, self.width, self.height, ExtendedColorType::Rgb8)
                .map_err(|e| format!("JPEG encode failed: {e}"))?;
            }
        }
        Ok(self.out.borrow_mut().take_all())
    }
}

// -- one-shot wrappers -------------------------------------------------------

pub fn encode8(format: &str, rgba: &[u8], w: u32, h: u32, quality: u8) -> Result<Vec<u8>, String> {
    let f = Format::parse(format)?;
    if f.bit_depth() != 8 {
        return Err(format!(
            "unsupported 8-bit format \"{format}\" (jpeg | png8)"
        ));
    }
    check_dims(rgba.len(), w, h)?;
    let mut session = EncodeSession::begin(format, w, h, quality)?;
    session.push_rows8(rgba, h)?;
    session.finish()
}

pub fn encode16(format: &str, rgba: &[u16], w: u32, h: u32) -> Result<Vec<u8>, String> {
    let f = Format::parse(format)?;
    if f.bit_depth() != 16 {
        return Err(format!(
            "unsupported 16-bit format \"{format}\" (png16 | tiff16)"
        ));
    }
    check_dims(rgba.len(), w, h)?;
    let mut session = EncodeSession::begin(format, w, h, 0)?;
    session.push_rows16(rgba, h)?;
    session.finish()
}

// -- sessions ----------------------------------------------------------------

thread_local! {
    static SESSIONS: RefCell<HashMap<u32, EncodeSession>> = RefCell::new(HashMap::new());
    static NEXT_SESSION: Cell<u32> = const { Cell::new(1) };
}

pub fn session_begin(format: &str, w: u32, h: u32, quality: u8) -> Result<u32, String> {
    let session = EncodeSession::begin(format, w, h, quality)?;
    let id = NEXT_SESSION.with(|n| {
        let v = n.get();
        n.set(v.wrapping_add(1).max(1));
        v
    });
    SESSIONS.with(|s| s.borrow_mut().insert(id, session));
    Ok(id)
}

fn with_session<T>(
    id: u32,
    f: impl FnOnce(&mut EncodeSession) -> Result<T, String>,
) -> Result<T, String> {
    SESSIONS.with(|s| {
        let mut map = s.borrow_mut();
        let session = map
            .get_mut(&id)
            .ok_or_else(|| format!("encode session {id} is not open"))?;
        f(session)
    })
}

pub fn session_rows8(id: u32, rgba: &[u8], rows: u32) -> Result<(), String> {
    with_session(id, |s| s.push_rows8(rgba, rows))
}

pub fn session_rows16(id: u32, rgba: &[u16], rows: u32) -> Result<(), String> {
    with_session(id, |s| s.push_rows16(rgba, rows))
}

pub fn session_drain(id: u32, max_bytes: usize) -> Result<Vec<u8>, String> {
    with_session(id, |s| Ok(s.drain(max_bytes)))
}

pub fn session_finish(id: u32) -> Result<Vec<u8>, String> {
    let session = SESSIONS
        .with(|s| s.borrow_mut().remove(&id))
        .ok_or_else(|| format!("encode session {id} is not open"))?;
    session.finish()
}

pub fn session_abort(id: u32) {
    SESSIONS.with(|s| {
        s.borrow_mut().remove(&id);
    });
}

/// Open encode sessions — a leak check for tests and teardown.
pub fn session_count() -> usize {
    SESSIONS.with(|s| s.borrow().len())
}

// -- wasm API ----------------------------------------------------------------

/// Open a streaming encode session for `format` ("jpeg" | "png8" | "png16" |
/// "tiff16") at `w` x `h`. `quality` applies to JPEG only. The format decides
/// which of `encode_rows8` / `encode_rows16` the session accepts.
#[wasm_bindgen]
pub fn encode_begin(format: &str, w: u32, h: u32, quality: u8) -> Result<u32, JsError> {
    session_begin(format, w, h, quality).map_err(|e| JsError::new(&e))
}

/// Push `rows` rows of 8-bit sRGB RGBA into an 8-bit session, top-down.
#[wasm_bindgen]
pub fn encode_rows8(session: u32, rgba: &[u8], rows: u32) -> Result<(), JsError> {
    session_rows8(session, rgba, rows).map_err(|e| JsError::new(&e))
}

/// Push `rows` rows of 16-bit sRGB RGBA into a 16-bit session, top-down.
#[wasm_bindgen]
pub fn encode_rows16(session: u32, rgba: &[u16], rows: u32) -> Result<(), JsError> {
    session_rows16(session, rgba, rows).map_err(|e| JsError::new(&e))
}

/// Hand out finished output bytes while the encode is still running, at most
/// one internal 4 MiB chunk per call (loop until it returns an empty array).
/// The caller keeps every drained buffer, in order, and appends what
/// [`encode_finish`] returns; a caller that drains never makes wasm hold the
/// file. A caller that does not drain gets the whole file from `encode_finish`,
/// which is what the one-shot `encode_image8` / `encode_image16` do.
#[wasm_bindgen]
pub fn encode_drain(session: u32, max_bytes: u32) -> Result<Vec<u8>, JsError> {
    session_drain(session, max_bytes as usize).map_err(|e| JsError::new(&e))
}

/// Encoded bytes produced so far, drained ones included.
#[wasm_bindgen]
pub fn encode_bytes_written(session: u32) -> Result<f64, JsError> {
    with_session(session, |s| Ok(s.bytes_written() as f64)).map_err(|e| JsError::new(&e))
}

/// Rows already encoded — progress without a second accounting path.
#[wasm_bindgen]
pub fn encode_rows_written(session: u32) -> Result<u32, JsError> {
    with_session(session, |s| Ok(s.rows_written())).map_err(|e| JsError::new(&e))
}

/// Close the session and hand over the encoded file. Fails (and still consumes
/// the session) when fewer than `h` rows were pushed.
#[wasm_bindgen]
pub fn encode_finish(session: u32) -> Result<Vec<u8>, JsError> {
    session_finish(session).map_err(|e| JsError::new(&e))
}

/// Discard a session and its buffers (cancelled export).
#[wasm_bindgen]
pub fn encode_abort(session: u32) {
    session_abort(session);
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::GenericImageView;

    fn rgba8_fixture(w: u32, h: u32) -> Vec<u8> {
        let mut v = Vec::with_capacity((w * h * 4) as usize);
        for i in 0..w * h {
            v.extend_from_slice(&[
                (i % 256) as u8,
                (i * 7 % 256) as u8,
                (i * 13 % 256) as u8,
                255,
            ]);
        }
        v
    }

    fn rgba16_fixture(w: u32, h: u32) -> Vec<u16> {
        let mut v = Vec::with_capacity((w * h * 4) as usize);
        for i in 0..w * h {
            v.extend_from_slice(&[
                (i.wrapping_mul(2551) % 65536) as u16,
                (i.wrapping_mul(7919) % 65536) as u16,
                (65535 - (i % 65536)) as u16,
                65535,
            ]);
        }
        v
    }

    #[test]
    fn png8_roundtrip_lossless() {
        let (w, h) = (17, 9);
        let rgba = rgba8_fixture(w, h);
        let bytes = encode8("png8", &rgba, w, h, 0).unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!(img.dimensions(), (w, h));
        let rgb = img.to_rgb8();
        for (i, px) in rgba.chunks_exact(4).enumerate() {
            assert_eq!(&rgb.as_raw()[i * 3..i * 3 + 3], &px[..3]);
        }
    }

    #[test]
    fn jpeg_encodes_and_decodes() {
        let (w, h) = (32, 24);
        let rgba = rgba8_fixture(w, h);
        let bytes = encode8("jpeg", &rgba, w, h, 90).unwrap();
        assert_eq!(&bytes[..2], &[0xFF, 0xD8], "JPEG SOI marker");
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!(img.dimensions(), (w, h));
    }

    #[test]
    fn png16_roundtrip_lossless() {
        let (w, h) = (5, 4);
        let mut rgba: Vec<u16> = Vec::new();
        for i in 0..(w * h) as u16 {
            rgba.extend_from_slice(&[i * 3001, i.wrapping_mul(7919), 65535 - i * 1000, 65535]);
        }
        let bytes = encode16("png16", &rgba, w, h).unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        let rgb16 = img.to_rgb16();
        for (i, px) in rgba.chunks_exact(4).enumerate() {
            assert_eq!(&rgb16.as_raw()[i * 3..i * 3 + 3], &px[..3], "pixel {i}");
        }
    }

    #[test]
    fn tiff16_roundtrip_lossless() {
        let (w, h) = (6, 3);
        let mut rgba: Vec<u16> = Vec::new();
        for i in 0..(w * h) as u16 {
            rgba.extend_from_slice(&[i * 2500, 30000 + i, 65535 - i * 700, 65535]);
        }
        let bytes = encode16("tiff16", &rgba, w, h).unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!(img.dimensions(), (w, h));
        let rgb16 = img.to_rgb16();
        for (i, px) in rgba.chunks_exact(4).enumerate() {
            assert_eq!(&rgb16.as_raw()[i * 3..i * 3 + 3], &px[..3], "pixel {i}");
        }
    }

    #[test]
    fn rejects_bad_input() {
        assert!(encode8("webp", &[0; 4], 1, 1, 80).is_err());
        assert!(encode8("jpeg", &[0; 5], 1, 1, 80).is_err());
        assert!(encode16("png16", &[0; 4], 2, 1).is_err());
        assert!(encode8("png8", &[], 0, 0, 80).is_err());
        // Depth is decided by the format, not by the caller.
        assert!(encode8("png16", &[0; 4], 1, 1, 80).is_err());
        assert!(encode16("jpeg", &[0; 4], 1, 1).is_err());
    }

    /// The whole point of the session API: rows in bands must produce the same
    /// file as one call with the same pixels.
    #[test]
    fn banded_matches_one_shot_byte_for_byte() {
        let (w, h) = (61, 47);
        let rgba8 = rgba8_fixture(w, h);
        let rgba16 = rgba16_fixture(w, h);
        for bands in [1usize, 2, 5, 16, 47] {
            let rows_per: u32 = h.div_ceil(bands as u32);
            for format in ["png8", "jpeg", "png16", "tiff16"] {
                let depth = Format::parse(format).unwrap().bit_depth();
                let mut s = EncodeSession::begin(format, w, h, 88).unwrap();
                let mut y = 0u32;
                while y < h {
                    let n = rows_per.min(h - y);
                    if depth == 8 {
                        let from = (y * w * 4) as usize;
                        let to = ((y + n) * w * 4) as usize;
                        s.push_rows8(&rgba8[from..to], n).unwrap();
                    } else {
                        let from = (y * w * 4) as usize;
                        let to = ((y + n) * w * 4) as usize;
                        s.push_rows16(&rgba16[from..to], n).unwrap();
                    }
                    y += n;
                }
                let banded = s.finish().unwrap();
                let one_shot = if depth == 8 {
                    encode8(format, &rgba8, w, h, 88).unwrap()
                } else {
                    encode16(format, &rgba16, w, h).unwrap()
                };
                assert_eq!(
                    banded.len(),
                    one_shot.len(),
                    "{format} in {bands} bands has a different length"
                );
                assert!(
                    banded == one_shot,
                    "{format} in {bands} bands differs from the one-shot encode"
                );
            }
        }
    }

    #[test]
    fn session_refuses_overruns_and_short_images() {
        let (w, h) = (8, 4);
        let rgba = rgba8_fixture(w, h);
        let mut s = EncodeSession::begin("png8", w, h, 90).unwrap();
        assert!(
            s.push_rows8(&rgba, h + 1).is_err(),
            "a band past the last row is refused"
        );
        assert!(
            s.push_rows8(&rgba[..(w * 4) as usize], 2).is_err(),
            "a band whose length disagrees with its row count is refused"
        );
        assert!(s.push_rows16(&[0; 32], 1).is_err(), "wrong depth refused");
        s.push_rows8(&rgba[..(w * 4 * 2) as usize], 2).unwrap();
        assert_eq!(s.rows_written(), 2);
        assert_eq!(s.rows_remaining(), 2);
        let err = s.finish().unwrap_err();
        assert!(err.contains("incomplete image"), "got {err}");
    }

    #[test]
    fn tiff_uses_multiple_strips_and_decodes() {
        // 900 rows x 200 px x 6 B = 1200 B/row -> ~218 rows per 256 KiB strip.
        let (w, h) = (200u32, 900u32);
        let rgba = rgba16_fixture(w, h);
        let mut s = EncodeSession::begin("tiff16", w, h, 0).unwrap();
        for y in 0..h {
            let from = (y * w * 4) as usize;
            s.push_rows16(&rgba[from..from + (w * 4) as usize], 1)
                .unwrap();
        }
        let bytes = s.finish().unwrap();
        let img = image::load_from_memory(&bytes).unwrap();
        assert_eq!(img.dimensions(), (w, h));
        let rgb16 = img.to_rgb16();
        for (i, px) in rgba.chunks_exact(4).enumerate() {
            assert_eq!(&rgb16.as_raw()[i * 3..i * 3 + 3], &px[..3], "pixel {i}");
        }
        let strips = h.div_ceil((TIFF_STRIP_BYTES / (w as usize * 6)) as u32);
        assert!(strips > 1, "the fixture must exercise multiple strips");
    }

    #[test]
    fn wasm_session_registry_is_leak_free() {
        let before = session_count();
        let id = session_begin("png8", 4, 2, 90).unwrap();
        assert_eq!(session_count(), before + 1);
        session_rows8(id, &rgba8_fixture(4, 2), 2).unwrap();
        let bytes = session_finish(id).unwrap();
        assert!(!bytes.is_empty());
        assert_eq!(session_count(), before, "finish consumes the session");
        assert!(session_finish(id).is_err(), "and it is gone afterwards");

        let id2 = session_begin("tiff16", 4, 2, 0).unwrap();
        session_abort(id2);
        assert_eq!(session_count(), before, "abort consumes the session");
        session_abort(id2); // idempotent
    }
}

#[cfg(test)]
mod parity_tests {
    use super::*;
    use image::codecs::png::PngEncoder;
    use std::io::Cursor;

    /// The streaming PNG writer must produce exactly the bytes the previous
    /// one-shot `image::codecs::png::PngEncoder` path produced — the shipped
    /// PNG export is byte-for-byte unchanged by the move to sessions.
    #[test]
    fn png_bytes_match_the_image_crate_encoder() {
        let (w, h) = (23u32, 15u32);
        let mut rgba8 = Vec::new();
        let mut rgb8 = Vec::new();
        let mut rgba16 = Vec::new();
        let mut be16 = Vec::new();
        for i in 0..w * h {
            let (r, g, b) = ((i % 251) as u8, (i * 7 % 253) as u8, (i * 13 % 249) as u8);
            rgba8.extend_from_slice(&[r, g, b, 255]);
            rgb8.extend_from_slice(&[r, g, b]);
            let (r16, g16, b16) = (
                (i * 37 % 65536) as u16,
                (i * 911 % 65536) as u16,
                (65535 - i % 65536) as u16,
            );
            rgba16.extend_from_slice(&[r16, g16, b16, 65535]);
            for v in [r16, g16, b16] {
                be16.extend_from_slice(&v.to_ne_bytes());
            }
        }
        let mut want8 = Cursor::new(Vec::new());
        PngEncoder::new(&mut want8)
            .write_image(&rgb8, w, h, ExtendedColorType::Rgb8)
            .unwrap();
        assert_eq!(
            encode8("png8", &rgba8, w, h, 0).unwrap(),
            want8.into_inner(),
            "png8 bytes changed"
        );

        let mut want16 = Cursor::new(Vec::new());
        PngEncoder::new(&mut want16)
            .write_image(&be16, w, h, ExtendedColorType::Rgb16)
            .unwrap();
        assert_eq!(
            encode16("png16", &rgba16, w, h).unwrap(),
            want16.into_inner(),
            "png16 bytes changed"
        );
    }
}
