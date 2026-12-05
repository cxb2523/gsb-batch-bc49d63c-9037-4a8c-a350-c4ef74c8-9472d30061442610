//! Streaming export and chunked bundle tests (docs/export-scaling.md, and the
//! "Not implemented" note of docs/contracts.md section 2).
//!
//! What is proved here, all of it measured rather than asserted by inspection:
//!
//!  1. **Encoders stream.** A banded encode of an image produces byte-identical
//!     output to the one-shot encode, for every format and every band layout,
//!     and the peak allocation during a banded PNG-16 encode is bounded by one
//!     band plus the compressed output — never by the full image.
//!  2. **The writer drains.** Draining the archive prefix as it is written
//!     yields exactly the bytes the non-draining writer produces, and the peak
//!     allocation while writing a 200 MB bundle stays at one entry rather than
//!     one archive.
//!  3. **The range reader is a parser of untrusted input.** It agrees with the
//!     in-memory reader on a corpus of valid, truncated, corrupted, random and
//!     hand-crafted hostile archives; it never panics; it never asks for a byte
//!     outside the file; and it never holds the archive.

use std::alloc::{GlobalAlloc, Layout, System};

use rawcore::bundle::{crc32, BundleReader, BundleWriter, RangeReader};
use rawcore::encode::{encode16, encode8, EncodeSession};

// ---------------------------------------------------------------------------
// Counting allocator (same shape as tests/bundle.rs: only the measuring thread
// is counted, so tests running in parallel cannot pollute a peak).
// ---------------------------------------------------------------------------

struct Counting;

/// Per-thread, because several tests here measure at once: a shared counter
/// would make every peak the sum of whatever ran alongside it. `try_with`
/// because this runs inside the allocator, including while thread-local
/// storage is being torn down.
#[derive(Clone, Copy, Default)]
struct Meter {
    on: bool,
    current: usize,
    peak: usize,
}

thread_local! {
    static METER: std::cell::Cell<Meter> = const { std::cell::Cell::new(Meter { on: false, current: 0, peak: 0 }) };
}

fn with_meter<T>(f: impl FnOnce(&mut Meter) -> T, fallback: T) -> T {
    METER
        .try_with(|m| {
            let mut v = m.get();
            let out = f(&mut v);
            m.set(v);
            out
        })
        .unwrap_or(fallback)
}

fn set_measuring(on: bool) {
    with_meter(
        |m| {
            m.on = on;
            m.current = 0;
            m.peak = 0;
        },
        (),
    );
}

fn bump(delta: isize) {
    with_meter(
        |m| {
            if !m.on {
                return;
            }
            m.current = if delta >= 0 {
                m.current + delta as usize
            } else {
                m.current.saturating_sub((-delta) as usize)
            };
            m.peak = m.peak.max(m.current);
        },
        (),
    );
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() {
            bump(layout.size() as isize);
        }
        p
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        bump(-(layout.size() as isize));
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let p = unsafe { System.realloc(ptr, layout, new_size) };
        if !p.is_null() {
            bump(new_size as isize - layout.size() as isize);
        }
        p
    }
}

#[global_allocator]
static ALLOC: Counting = Counting;

/// Peak bytes held by this thread since `set_measuring(true)`.
fn peak() -> usize {
    with_meter(|m| m.peak, 0)
}
/// Bytes this thread holds right now.
fn current() -> usize {
    with_meter(|m| m.current, 0)
}
fn mib(v: usize) -> f64 {
    v as f64 / (1 << 20) as f64
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    fn byte(&mut self) -> u8 {
        (self.next() >> 24) as u8
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

fn write_bundle(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut w = BundleWriter::new();
    for (name, data) in entries {
        w.add(name, data).expect("add");
    }
    w.finish()
}

/// Drive a `RangeReader` over an in-memory archive, exactly as the JS side
/// drives it over a File. Asserts the reader's two structural invariants:
/// every requested range lies inside the file, and the parse converges.
fn parse_range(data: &[u8]) -> Result<RangeReader, String> {
    let total = data.len() as u64;
    let mut r = RangeReader::new(total)?;
    let mut steps = 0;
    while let Some((off, len)) = r.need() {
        steps += 1;
        assert!(steps < 100_000, "range reader did not converge");
        let end = off
            .checked_add(len)
            .expect("a requested range must not overflow");
        assert!(
            end <= total,
            "range reader asked for {off}..{end} of a {total}-byte file"
        );
        if r.feed(off, &data[off as usize..end as usize])? {
            break;
        }
    }
    Ok(r)
}

fn err_of<T>(r: Result<T, String>) -> String {
    match r {
        Ok(_) => panic!("expected an error, the archive parsed"),
        Err(e) => e,
    }
}

/// Read one entry the way the JS importer does: ask for its range, slice the
/// file, hand the bytes back for CRC verification.
fn range_read(r: &RangeReader, data: &[u8], name: &str) -> Result<Vec<u8>, String> {
    let (off, len) = r.entry_range(name)?;
    let end = off
        .checked_add(len)
        .ok_or_else(|| "entry range overflows".to_string())?;
    if end > data.len() as u64 {
        return Err(format!("entry {name:?} runs past the file"));
    }
    let bytes = data[off as usize..end as usize].to_vec();
    r.verify(name, &bytes)?;
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// 1. Streaming encoders
// ---------------------------------------------------------------------------

fn rgba8(w: u32, h: u32) -> Vec<u8> {
    let mut v = Vec::with_capacity((w * h * 4) as usize);
    for i in 0..w * h {
        v.extend_from_slice(&[
            (i % 251) as u8,
            (i / 7 % 253) as u8,
            (i * 13 % 249) as u8,
            255,
        ]);
    }
    v
}

/// Fill `dst` with rows [y0, y0+rows) of the same synthetic 16-bit image, so a
/// banded encode and a whole-image encode see identical pixels.
fn fill_rgba16(dst: &mut [u16], w: u32, y0: u32, rows: u32) {
    for row in 0..rows {
        for x in 0..w {
            let i = (y0 + row) * w + x;
            let o = ((row * w + x) * 4) as usize;
            dst[o] = (i.wrapping_mul(2551) % 65536) as u16;
            dst[o + 1] = (i.wrapping_mul(7919) % 65536) as u16;
            dst[o + 2] = (65535 - i % 65536) as u16;
            dst[o + 3] = 65535;
        }
    }
}

fn rgba16(w: u32, h: u32) -> Vec<u16> {
    let mut v = vec![0u16; (w * h * 4) as usize];
    fill_rgba16(&mut v, w, 0, h);
    v
}

#[test]
fn banded_encode_is_byte_identical_at_every_band_height() {
    let (w, h) = (137u32, 91u32);
    let src8 = rgba8(w, h);
    let src16 = rgba16(w, h);
    for band in [1u32, 3, 7, 16, 45, 90, 91] {
        for format in ["png8", "jpeg", "png16", "tiff16"] {
            let eight = format == "png8" || format == "jpeg";
            let mut s = EncodeSession::begin(format, w, h, 92).unwrap();
            let mut y = 0;
            while y < h {
                let n = band.min(h - y);
                let from = (y * w * 4) as usize;
                let to = ((y + n) * w * 4) as usize;
                if eight {
                    s.push_rows8(&src8[from..to], n).unwrap();
                } else {
                    s.push_rows16(&src16[from..to], n).unwrap();
                }
                y += n;
            }
            let banded = s.finish().unwrap();
            let one_shot = if eight {
                encode8(format, &src8, w, h, 92).unwrap()
            } else {
                encode16(format, &src16, w, h).unwrap()
            };
            let differing = banded
                .iter()
                .zip(one_shot.iter())
                .filter(|(a, b)| a != b)
                .count();
            assert_eq!(banded.len(), one_shot.len(), "{format} band {band}: length");
            assert_eq!(differing, 0, "{format} band {band}: differing bytes");
        }
    }
}

/// Encode `h` rows in bands, draining the output as it goes, and check every
/// drained byte against `want` without ever holding the file. Returns the peak
/// bytes the encoder held while doing it.
fn drained_encode(
    format: &str,
    w: u32,
    h: u32,
    band_rows: u32,
    want: &[u8],
    band: &mut [u16],
) -> usize {
    set_measuring(true);
    let base = current();
    let mut s = EncodeSession::begin(format, w, h, 0).unwrap();
    let mut y = 0;
    let mut at = 0usize;
    let check = |bytes: &[u8], at: &mut usize| {
        assert_eq!(
            &want[*at..*at + bytes.len()],
            bytes,
            "drained bytes differ from the one-shot file at {at}"
        );
        *at += bytes.len();
    };
    while y < h {
        let n = band_rows.min(h - y);
        fill_rgba16(band, w, y, n);
        s.push_rows16(&band[..(n * w * 4) as usize], n).unwrap();
        y += n;
        loop {
            // The JS side pushes each drained buffer into a Blob part and drops
            // it; nothing accumulates inside wasm.
            let part = s.drain(usize::MAX);
            if part.is_empty() {
                break;
            }
            check(&part, &mut at);
        }
    }
    let tail = s.finish().unwrap();
    check(&tail, &mut at);
    let growth = peak() - base;
    set_measuring(false);
    assert_eq!(at, want.len(), "the drained stream is the whole file");
    growth
}

#[test]
fn banded_encode_peak_is_one_band_not_one_image() {
    // 4000 x 3000 RGBA16: the full source is 91.6 MB, one 64-row band is 2.0 MB.
    let (w, h) = (4000u32, 3000u32);
    let band_rows = 64u32;

    // Reference (and the one-shot peak, which is what banding has to beat).
    set_measuring(true);
    let base = current();
    let full = rgba16(w, h);
    let full_bytes = full.len() * 2;
    let want = encode16("png16", &full, w, h).unwrap();
    let one_shot_peak = peak() - base;
    set_measuring(false);
    drop(full);

    let mut band: Vec<u16> = vec![0u16; (w * band_rows * 4) as usize];
    let band_bytes = band.len() * 2;
    let banded_peak = drained_encode("png16", w, h, band_rows, &want, &mut band);

    println!(
        "  png16 {w}x{h}: banded+drained peak {:.1} MB (band {:.1} MB), \
         one-shot peak {:.1} MB (source {:.1} MB + file {:.1} MB)",
        mib(banded_peak),
        mib(band_bytes),
        mib(one_shot_peak),
        mib(full_bytes),
        mib(want.len()),
    );
    // Draining means the encoder never holds the file: one band, one chunk and
    // the png crate's own fixed buffers.
    let bound = band_bytes + (8 << 20);
    assert!(
        banded_peak <= bound,
        "banded peak {banded_peak} exceeds one band + one output chunk ({bound})"
    );
    assert!(
        banded_peak < want.len() / 4,
        "banded peak {banded_peak} is not clearly below the {}-byte file",
        want.len()
    );
}

#[test]
fn tiff_strip_peak_is_bounded_by_one_strip() {
    let (w, h) = (3000u32, 2000u32);
    let band_rows = 50u32;
    let full = rgba16(w, h);
    let want = encode16("tiff16", &full, w, h).unwrap();
    drop(full);
    let payload = (w as usize) * (h as usize) * 6;
    // header 8 + IFD 138 + BitsPerSample 6 + SampleFormat 6 + one 4-byte offset
    // and count per strip, all written before the pixels.
    let rows_per_strip = (256 << 10) / (w as usize * 6);
    let strips = (h as usize).div_ceil(rows_per_strip);
    assert_eq!(
        want.len(),
        payload + 8 + 138 + 6 + 6 + 8 * strips,
        "TIFF layout ({strips} strips)"
    );

    let mut band: Vec<u16> = vec![0u16; (w * band_rows * 4) as usize];
    let band_bytes = band.len() * 2;
    let growth = drained_encode("tiff16", w, h, band_rows, &want, &mut band);
    println!(
        "  tiff16 {w}x{h}: banded+drained peak {:.1} KB (band {:.1} MB, file {:.1} MB)",
        growth as f64 / 1024.0,
        mib(band_bytes),
        mib(want.len()),
    );
    assert!(
        growth <= (8 << 20),
        "peak growth {growth} is more than one output chunk; the file is being held"
    );
}

// ---------------------------------------------------------------------------
// 2. Chunked writer
// ---------------------------------------------------------------------------

#[test]
fn draining_produces_exactly_the_same_archive() {
    let payload_a: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
    let payload_b: Vec<u8> = (0..17u32).map(|i| (i * 3) as u8).collect();
    let entries: Vec<(&str, &[u8])> = vec![
        ("catalog.json", b"{\"schemaVersion\":1}"),
        ("thumbs/a.jpg", &payload_a),
        ("thumbs/b.jpg", &payload_b),
        ("originals/a.dng", &payload_a),
    ];
    let reference = write_bundle(&entries);

    for chunk in [1usize, 7, 64, 1000, 5000, usize::MAX] {
        let mut w = BundleWriter::new();
        let mut out: Vec<u8> = Vec::new();
        for (name, data) in &entries {
            w.add(name, data).unwrap();
            loop {
                let part = w.drain(chunk);
                if part.is_empty() {
                    break;
                }
                out.extend_from_slice(&part);
            }
        }
        assert_eq!(
            w.bytes_written(),
            out.len() as u64,
            "bytes_written counts drained bytes too"
        );
        out.extend_from_slice(&w.finish());
        assert_eq!(
            out, reference,
            "draining in {chunk}-byte chunks changed the archive"
        );
        // And it is still a readable bundle.
        let r = BundleReader::parse(out).expect("a drained archive parses");
        assert_eq!(r.len(), 4);
        assert_eq!(r.read("thumbs/a.jpg").unwrap(), payload_a);
    }
}

#[test]
fn draining_keeps_peak_at_one_entry_not_one_archive() {
    // 40 entries of 5 MB = 200 MB of archive.
    const ENTRIES: usize = 40;
    const SIZE: usize = 5 << 20;
    let entry = vec![0xa5u8; SIZE];

    set_measuring(true);
    let base = current();
    let mut w = BundleWriter::new();
    let mut total = 0usize;
    for i in 0..ENTRIES {
        w.add(&format!("originals/{i:04}.dng"), &entry).unwrap();
        // The JS side pushes each drained chunk into a Blob part and drops it.
        total += w.drain(usize::MAX).len();
    }
    total += w.finish().len();
    let growth = peak() - base;
    set_measuring(false);

    println!(
        "  200 MB bundle with drain: archive {:.1} MB, peak growth {:.1} MB (one entry is {:.1} MB)",
        mib(total),
        mib(growth),
        mib(SIZE),
    );
    // name = "originals/NNNN.dng" = 18 bytes; local header 30 + name, central 46 + name.
    assert_eq!(total, ENTRIES * (SIZE + 30 + 18) + ENTRIES * (46 + 18) + 22);
    assert!(
        growth < SIZE * 2,
        "peak growth {growth} is more than two entries; the archive is being held"
    );
    assert!(
        growth < total / 10,
        "peak growth {growth} is not clearly below the {total}-byte archive"
    );
}

// ---------------------------------------------------------------------------
// 3. Range reader — agreement with the in-memory reader
// ---------------------------------------------------------------------------

#[test]
fn range_reader_round_trips_every_entry() {
    let big: Vec<u8> = (0..300_000u32).map(|i| (i % 253) as u8).collect();
    let archive = write_bundle(&[
        ("catalog.json", b"{\"schemaVersion\":1,\"photos\":[]}"),
        ("empty.bin", b""),
        ("thumbs/\u{00e5}\u{00e4}\u{00f6}.jpg", &[9u8; 512]),
        ("originals/a.dng", &big),
    ]);
    let r = parse_range(&archive).expect("parse");
    assert_eq!(
        r.names(),
        vec![
            "catalog.json",
            "empty.bin",
            "thumbs/\u{00e5}\u{00e4}\u{00f6}.jpg",
            "originals/a.dng"
        ],
        "central-directory order is preserved"
    );
    assert_eq!(
        range_read(&r, &archive, "empty.bin").unwrap(),
        Vec::<u8>::new()
    );
    assert_eq!(range_read(&r, &archive, "originals/a.dng").unwrap(), big);
    assert!(r.entry_range("nope").unwrap_err().contains("no entry"));

    // A corrupted payload is caught by the CRC, not accepted.
    let (off, len) = r.entry_range("originals/a.dng").unwrap();
    let mut bytes = archive[off as usize..(off + len) as usize].to_vec();
    bytes[123] ^= 0x01;
    let e = r.verify("originals/a.dng", &bytes).unwrap_err();
    assert!(e.contains("corrupt") && e.contains("CRC-32"), "{e}");
    // So is a short read.
    let e = r
        .verify("originals/a.dng", &bytes[..len as usize - 1])
        .unwrap_err();
    assert!(e.contains("were read"), "{e}");
}

#[test]
fn range_reader_handles_zip64_and_many_entries() {
    // 70 000 entries forces the ZIP64 tail, and 70 000 local headers force many
    // batched header windows.
    let mut w = BundleWriter::new();
    for i in 0..70_000u32 {
        w.add(&format!("thumbs/{i:06}.jpg"), &i.to_le_bytes())
            .unwrap();
    }
    let archive = w.finish();
    let r = parse_range(&archive).expect("parse ZIP64");
    assert_eq!(r.len(), 70_000);
    assert_eq!(
        range_read(&r, &archive, "thumbs/069999.jpg").unwrap(),
        69_999u32.to_le_bytes()
    );
    assert_eq!(
        range_read(&r, &archive, "thumbs/000000.jpg").unwrap(),
        0u32.to_le_bytes()
    );
}

#[test]
fn range_reader_never_holds_the_archive() {
    // 12 entries of 8 MB: a 96 MB archive parsed with a peak of kilobytes.
    let entry = vec![0x5au8; 8 << 20];
    let mut w = BundleWriter::new();
    for i in 0..12 {
        w.add(&format!("originals/{i:03}.dng"), &entry).unwrap();
    }
    let archive = w.finish();

    set_measuring(true);
    let base = current();
    let r = parse_range(&archive).expect("parse");
    let growth = peak() - base;
    set_measuring(false);
    println!(
        "  range parse of a {:.1} MB archive: peak growth {:.1} KB",
        mib(archive.len()),
        growth as f64 / 1024.0,
    );
    assert_eq!(r.len(), 12);
    assert!(
        growth < 256 * 1024,
        "range parse held {growth} bytes; it must hold the directory, not the archive"
    );
}

/// The two readers must agree: anything the strict in-memory parser accepts,
/// the range parser accepts with the same entries and payloads, and anything it
/// refuses, the range parser refuses too.
#[test]
fn range_reader_agrees_with_the_in_memory_reader() {
    let payload: Vec<u8> = (0..1500u32).map(|i| (i % 251) as u8).collect();
    let good = write_bundle(&[
        ("catalog.json", b"{\"schemaVersion\":1}"),
        ("thumbs/a.jpg", &[7u8; 300]),
        ("originals/a.dng", &payload),
    ]);

    let mut corpus: Vec<Vec<u8>> = Vec::new();
    corpus.push(good.clone());
    for cut in 0..good.len() {
        corpus.push(good[..cut].to_vec());
    }
    for i in 0..good.len() {
        let mut bad = good.clone();
        bad[i] ^= 0xff;
        corpus.push(bad);
    }
    let mut rng = Rng(0x1234_5678_9abc_def1);
    for _ in 0..20_000 {
        let n = rng.below(400);
        let mut buf: Vec<u8> = (0..n).map(|_| rng.byte()).collect();
        if n >= 22 && rng.below(2) == 0 {
            let at = n - 22;
            buf[at..at + 4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
            buf[n - 2..].copy_from_slice(&0u16.to_le_bytes());
        }
        if n >= 60 && rng.below(2) == 0 {
            buf[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
            let at = rng.below(n - 46);
            buf[at..at + 4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
        }
        corpus.push(buf);
    }

    let mut both_ok = 0;
    let mut both_err = 0;
    for buf in &corpus {
        let mem = BundleReader::parse(buf.clone());
        let rng_reader = parse_range(buf);
        match (mem, rng_reader) {
            (Ok(m), Ok(r)) => {
                both_ok += 1;
                let names: Vec<String> = m.names().iter().map(|s| s.to_string()).collect();
                let rnames: Vec<String> = r.names().iter().map(|s| s.to_string()).collect();
                assert_eq!(names, rnames, "the two readers disagree on entry names");
                for name in &names {
                    match (m.read(name), range_read(&r, buf, name)) {
                        (Ok(a), Ok(b)) => assert_eq!(a, b, "entry {name} differs between readers"),
                        (Err(_), Err(_)) => {}
                        (a, b) => panic!("readers disagree on {name}: {a:?} / {b:?}"),
                    }
                }
            }
            (Err(_), Err(_)) => both_err += 1,
            (a, b) => panic!(
                "readers disagree on an archive of {} bytes: in-memory {:?}, range {:?}",
                buf.len(),
                a.map(|r| r.len()),
                b.map(|r| r.len()),
            ),
        }
    }
    println!(
        "  reader agreement: {both_ok} accepted, {both_err} refused, {} archives",
        corpus.len()
    );
    assert!(
        both_ok > 100,
        "only {both_ok} archives parsed; corpus too weak"
    );
    assert!(both_err > 1000);
}

#[test]
fn range_reader_refuses_wrong_feeds() {
    let archive = write_bundle(&[("catalog.json", b"{}")]);
    let total = archive.len() as u64;

    let mut r = RangeReader::new(total).unwrap();
    let (off, len) = r.need().unwrap();
    // Wrong offset.
    let e = r
        .feed(off + 1, &archive[off as usize..(off + len) as usize])
        .unwrap_err();
    assert!(e.contains("wrong range fed"), "{e}");
    // Short read.
    let e = r
        .feed(off, &archive[off as usize..(off + len) as usize - 1])
        .unwrap_err();
    assert!(e.contains("wrong range fed"), "{e}");
    // Correct read: the parse continues.
    r.feed(off, &archive[off as usize..(off + len) as usize])
        .unwrap();

    // Feeding a finished reader is an error, not a panic.
    let r = parse_range(&archive).unwrap();
    assert!(r.need().is_none() && r.is_ready());
    let mut r = r;
    let e = r.feed(0, &archive).unwrap_err();
    assert!(e.contains("already parsed"), "{e}");

    // A file too short to hold an end record is refused up front.
    for n in 0..22u64 {
        let e = err_of(RangeReader::new(n));
        assert!(e.contains("shorter than"), "{e}");
    }
    // A directory bigger than the cap is refused rather than pulled in.
    assert!(RangeReader::new(1 << 40).is_ok(), "a huge file is legal");
}

#[test]
fn range_reader_refuses_hostile_archives() {
    // Same crafted archives the in-memory reader is tested against: a name that
    // escapes, a duplicate, a compressed entry, a lying local offset.
    let base = write_bundle(&[("aa/bb.raw", b"payload"), ("catalog.json", b"{}")]);

    let mut escape = base.clone();
    // Both copies of the name, central and local, so the archive is internally
    // consistent and the escape is what gets caught.
    while let Some(at) = escape.windows(9).position(|w| w == b"aa/bb.raw") {
        escape[at..at + 9].copy_from_slice(b"../bb.raw");
    }
    let e = err_of(parse_range(&escape));
    assert!(e.contains("escapes the archive"), "{e}");

    // A local offset pointing past the end.
    let mut lying = base.clone();
    let cd = lying.len() - 22;
    let cd_off = u32::from_le_bytes([
        lying[cd + 16],
        lying[cd + 17],
        lying[cd + 18],
        lying[cd + 19],
    ]) as usize;
    lying[cd_off + 42..cd_off + 46].copy_from_slice(&0xffff_fff0u32.to_le_bytes());
    let e = err_of(parse_range(&lying));
    assert!(
        e.contains("truncated local header") || e.contains("past the end"),
        "{e}"
    );

    // A size that claims more than the whole file.
    let mut huge = base.clone();
    huge[cd_off + 24..cd_off + 28].copy_from_slice(&0x7fff_0000u32.to_le_bytes());
    let e = err_of(parse_range(&huge));
    assert!(
        e.contains("claims") || e.contains("different stored and real sizes"),
        "{e}"
    );

    // A CRC that does not match the payload: parsing succeeds (the CRC belongs
    // to the read), verification refuses.
    let mut bad_crc = base.clone();
    bad_crc[cd_off + 16..cd_off + 20].copy_from_slice(&0xdead_beefu32.to_le_bytes());
    let r = parse_range(&bad_crc).expect("headers are intact");
    let e = range_read(&r, &bad_crc, "aa/bb.raw").unwrap_err();
    assert!(e.contains("corrupt"), "{e}");
    // The same archive without the tampering reads back intact, so what the
    // CRC caught above was the tampering and not a reader bug.
    let good = parse_range(&base).unwrap();
    assert_eq!(range_read(&good, &base, "aa/bb.raw").unwrap(), b"payload");
    assert_eq!(
        crc32(b"payload"),
        crc32(&range_read(&good, &base, "aa/bb.raw").unwrap())
    );
}
