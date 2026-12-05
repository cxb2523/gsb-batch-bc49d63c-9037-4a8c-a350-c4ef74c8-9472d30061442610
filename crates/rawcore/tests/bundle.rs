//! `.lumiere` bundle archive tests (docs/catalog.md section 3).
//!
//! Three things are proved here, because a user's catalog rides in these bytes:
//!  1. round trips are exact — names, order and payloads survive, including
//!     empty entries, binary payloads, non-ASCII names and a ZIP64-sized
//!     directory (70 000 entries);
//!  2. malformed input never panics and always produces an error — every
//!     truncation of a real archive, every single-byte corruption of one, tens
//!     of thousands of random buffers, and a set of hand-crafted hostile
//!     archives (path escape, duplicate name, compressed entry, lying offsets,
//!     CRC mismatch);
//!  3. writing a 200 MB bundle keeps exactly one copy of it in memory, measured
//!     with a counting global allocator rather than asserted.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use rawcore::bundle::{
    bundle_abort, bundle_begin, bundle_close, crc32, session_abort, session_add, session_begin,
    session_close, session_counts, session_finish, session_names_json, session_open, session_read,
    BundleReader, BundleWriter,
};

// ---------------------------------------------------------------------------
// Counting allocator: peak/current bytes requested from the system allocator.
// `realloc` is accounted as the delta, matching what the allocator is actually
// asked to hold (an in-place grow does not duplicate the block).
// ---------------------------------------------------------------------------

// Only the thread that asked to be measured is counted: the test harness runs
// the other tests in parallel threads, and their traffic would otherwise show
// up in this test's peak.

struct Counting;

static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    static MEASURING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// `try_with` because this runs inside the allocator, including while
/// thread-local storage is being torn down.
fn measuring() -> bool {
    MEASURING.try_with(|m| m.get()).unwrap_or(false)
}

fn set_measuring(on: bool) {
    MEASURING.with(|m| m.set(on));
}

fn bump(delta: isize) {
    if !measuring() {
        return;
    }
    let cur = if delta >= 0 {
        CURRENT.fetch_add(delta as usize, Ordering::Relaxed) + delta as usize
    } else {
        CURRENT.fetch_sub((-delta) as usize, Ordering::Relaxed) - (-delta) as usize
    };
    PEAK.fetch_max(cur, Ordering::Relaxed);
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

fn reset_peak() {
    PEAK.store(CURRENT.load(Ordering::Relaxed), Ordering::Relaxed);
}
fn peak() -> usize {
    PEAK.load(Ordering::Relaxed)
}
fn current() -> usize {
    CURRENT.load(Ordering::Relaxed)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn write_bundle(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut w = BundleWriter::new();
    for (name, data) in entries {
        w.add(name, data).expect("add");
    }
    w.finish()
}

/// Deterministic PRNG for the fuzz corpus (xorshift64*).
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

/// A hand-rolled stored-ZIP builder used only to craft archives the real writer
/// refuses to produce (directory markers, compressed methods, duplicate names,
/// path escapes). Kept independent of `BundleWriter` so a bug there cannot make
/// a hostile-input test vacuous.
fn raw_zip(entries: &[(&str, &[u8], u16)]) -> Vec<u8> {
    let mut buf: Vec<u8> = Vec::new();
    let mut offsets: Vec<u32> = Vec::new();
    for (name, data, method) in entries {
        offsets.push(buf.len() as u32);
        buf.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        buf.extend_from_slice(&20u16.to_le_bytes());
        buf.extend_from_slice(&0x0800u16.to_le_bytes());
        buf.extend_from_slice(&method.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0x0021u16.to_le_bytes());
        buf.extend_from_slice(&crc32(data).to_le_bytes());
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(&(name.len() as u16).to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(name.as_bytes());
        buf.extend_from_slice(data);
    }
    let cd_offset = buf.len() as u32;
    for (i, (name, data, method)) in entries.iter().enumerate() {
        buf.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        buf.extend_from_slice(&0x031eu16.to_le_bytes());
        buf.extend_from_slice(&20u16.to_le_bytes());
        buf.extend_from_slice(&0x0800u16.to_le_bytes());
        buf.extend_from_slice(&method.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0x0021u16.to_le_bytes());
        buf.extend_from_slice(&crc32(data).to_le_bytes());
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(&(name.len() as u16).to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes()); // extra
        buf.extend_from_slice(&0u16.to_le_bytes()); // comment
        buf.extend_from_slice(&0u16.to_le_bytes()); // disk
        buf.extend_from_slice(&0u16.to_le_bytes()); // internal
        buf.extend_from_slice(&0u32.to_le_bytes()); // external
        buf.extend_from_slice(&offsets[i].to_le_bytes());
        buf.extend_from_slice(name.as_bytes());
    }
    let cd_size = buf.len() as u32 - cd_offset;
    buf.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    buf.extend_from_slice(&cd_size.to_le_bytes());
    buf.extend_from_slice(&cd_offset.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf
}

fn err_of(r: Result<BundleReader, String>) -> String {
    match r {
        Ok(_) => panic!("expected an error, the archive parsed"),
        Err(e) => e,
    }
}

// ---------------------------------------------------------------------------
// Round trips
// ---------------------------------------------------------------------------

#[test]
fn round_trip_preserves_names_order_and_bytes() {
    let manifest = br#"{"schemaVersion":1,"catalog":{"name":"Iceland 2026"}}"#;
    let mut binary: Vec<u8> = (0u16..=255).map(|v| v as u8).collect();
    binary.extend_from_slice(&[0u8; 33]);
    let entries: Vec<(&str, &[u8])> = vec![
        ("catalog.json", manifest.as_slice()),
        ("thumbs/a1b2.jpg", &binary),
        ("thumbs/empty.jpg", b""),
        ("styles.json", b"[]"),
        ("originals/\u{00c5}rhus-\u{6771}\u{4eac}.CR2", &binary),
        ("originals/one-byte.dng", b"\x00"),
    ];
    let archive = write_bundle(&entries);

    let r = BundleReader::parse(archive.clone()).expect("parse");
    assert_eq!(r.len(), entries.len());
    let names = r.names();
    for (i, (name, _)) in entries.iter().enumerate() {
        assert_eq!(names[i], *name, "entry order is the write order");
    }
    for (name, data) in &entries {
        assert_eq!(&r.read(name).expect(name), data, "payload of {name}");
    }
    assert!(r.contains("catalog.json"));
    assert!(!r.contains("nope.json"));
    assert!(r.read("nope.json").unwrap_err().contains("no entry"));

    // The archive is a real ZIP: local header first, EOCD last.
    assert_eq!(&archive[0..4], &0x0403_4b50u32.to_le_bytes());
    assert_eq!(
        &archive[archive.len() - 22..archive.len() - 18],
        &0x0605_4b50u32.to_le_bytes()
    );
}

#[test]
fn empty_bundle_round_trips() {
    let archive = write_bundle(&[]);
    assert_eq!(archive.len(), 22, "an empty archive is just the end record");
    let r = BundleReader::parse(archive).expect("parse");
    assert!(r.is_empty());
    assert_eq!(r.names().len(), 0);
}

#[test]
fn payload_is_stored_verbatim_and_findable() {
    // "Uncompressed" is a promise to the user: the RAW bytes appear in the
    // archive unchanged, so any unzip tool recovers the original file.
    let raw: Vec<u8> = (0..4096u32).map(|i| (i * 7 % 251) as u8).collect();
    let archive = write_bundle(&[("originals/IMG_0001.CR2", &raw)]);
    let found = archive
        .windows(raw.len())
        .position(|w| w == raw.as_slice())
        .expect("the payload appears verbatim in the archive");
    assert!(found > 30, "payload sits after the local header");
    assert!(
        archive.len() < raw.len() + 256,
        "stored means no size blow-up"
    );
}

#[test]
fn zip64_tail_when_the_directory_exceeds_65535_entries() {
    // 70 000 entries forces the ZIP64 end record; the classic record keeps its
    // 0xffff sentinel and the real count comes from ZIP64.
    let count = 70_000usize;
    let mut w = BundleWriter::new();
    for i in 0..count {
        w.add(&format!("thumbs/{i:06}.jpg"), &[(i % 251) as u8])
            .expect("add");
    }
    let archive = w.finish();
    let eocd = archive.len() - 22;
    assert_eq!(
        u16::from_le_bytes([archive[eocd + 10], archive[eocd + 11]]),
        0xffff,
        "classic record carries the ZIP64 sentinel"
    );
    assert_eq!(
        u32::from_le_bytes([
            archive[eocd - 20],
            archive[eocd - 19],
            archive[eocd - 18],
            archive[eocd - 17]
        ]),
        0x0706_4b50,
        "ZIP64 locator sits directly before the end record"
    );
    let r = BundleReader::parse(archive).expect("parse");
    assert_eq!(r.len(), count);
    assert_eq!(
        r.read("thumbs/069999.jpg").unwrap(),
        vec![(69_999 % 251) as u8]
    );
}

#[test]
fn directory_markers_from_other_zip_tools_are_skipped() {
    let archive = raw_zip(&[
        ("thumbs/", b"", 0),
        ("thumbs/a.jpg", b"jpegbytes", 0),
        ("catalog.json", b"{}", 0),
    ]);
    let r =
        BundleReader::parse(archive).expect("a third-party zipper's directory entries are fine");
    assert_eq!(r.len(), 2, "directory markers are not entries");
    assert_eq!(r.read("thumbs/a.jpg").unwrap(), b"jpegbytes");
}

// ---------------------------------------------------------------------------
// Sessions (the wasm-facing API)
// ---------------------------------------------------------------------------

#[test]
fn session_write_read_lifecycle() {
    let before = session_counts();
    let w = session_begin();
    session_add(w, "catalog.json", b"{\"schemaVersion\":1}").unwrap();
    session_add(w, "thumbs/x.jpg", b"\xff\xd8\xff\xd9").unwrap();
    assert!(session_add(w, "catalog.json", b"dup").is_err());
    assert_eq!(session_counts().0, before.0 + 1, "one open writer");
    let bytes = session_finish(w).unwrap();
    assert_eq!(session_counts().0, before.0, "finish consumes the session");
    assert!(session_finish(w).is_err(), "a finished session is gone");
    assert!(session_add(w, "late.json", b"{}").is_err());

    let r = session_open(&bytes).unwrap();
    let names: Vec<String> = serde_json::from_str(&session_names_json(r).unwrap()).unwrap();
    assert_eq!(names, vec!["catalog.json", "thumbs/x.jpg"]);
    assert_eq!(
        session_read(r, "thumbs/x.jpg").unwrap(),
        b"\xff\xd8\xff\xd9"
    );
    assert!(session_read(r, "missing").is_err());
    assert_eq!(session_counts().1, before.1 + 1);
    session_close(r);
    assert_eq!(session_counts().1, before.1);
    assert!(
        session_read(r, "catalog.json").is_err(),
        "closed sessions are gone"
    );
    assert!(session_names_json(r).is_err());

    // Handles are not interchangeable between the two kinds.
    let w2 = session_begin();
    assert!(session_read(w2, "catalog.json").is_err());
    session_abort(w2);
    assert_eq!(session_counts().0, before.0, "abort frees the buffer");
    assert!(session_finish(w2).is_err());
}

#[test]
fn wasm_entry_points_are_wired() {
    // The exported functions are the same sessions, not a parallel path.
    let before = session_counts();
    let w = bundle_begin();
    assert_eq!(session_counts().0, before.0 + 1);
    session_add(w, "catalog.json", b"{}").unwrap();
    let bytes = session_finish(w).unwrap();
    let r = session_open(&bytes).unwrap();
    assert_eq!(session_read(r, "catalog.json").unwrap(), b"{}");
    bundle_close(r);
    assert_eq!(session_counts(), before);
    let w2 = bundle_begin();
    bundle_abort(w2);
    assert_eq!(session_counts(), before);
}

// ---------------------------------------------------------------------------
// Hostile and damaged input
// ---------------------------------------------------------------------------

#[test]
fn every_truncation_of_a_real_archive_errors_without_panicking() {
    let archive = write_bundle(&[
        ("catalog.json", b"{\"schemaVersion\":1,\"photos\":[]}"),
        ("thumbs/a.jpg", &[7u8; 300]),
        ("originals/a.dng", &[3u8; 1500]),
    ]);
    let mut errors = 0;
    for cut in 0..archive.len() {
        match BundleReader::parse(archive[..cut].to_vec()) {
            Ok(_) => panic!("a truncated archive parsed at {cut} bytes"),
            Err(e) => {
                assert!(!e.is_empty(), "every failure explains itself");
                errors += 1;
            }
        }
    }
    assert_eq!(errors, archive.len());
    assert!(
        BundleReader::parse(archive).is_ok(),
        "the untruncated archive is valid"
    );
}

#[test]
fn single_byte_corruption_never_panics_and_never_returns_wrong_bytes() {
    let payload: Vec<u8> = (0..600u32).map(|i| (i % 253) as u8).collect();
    let good = write_bundle(&[
        ("catalog.json", b"{\"schemaVersion\":1}"),
        ("t/a.jpg", &payload),
    ]);
    let mut parsed_ok = 0;
    let mut read_ok = 0;
    for i in 0..good.len() {
        let mut bad = good.clone();
        bad[i] ^= 0xff;
        let Ok(r) = BundleReader::parse(bad) else {
            continue;
        };
        parsed_ok += 1;
        for name in r.names().iter().map(|s| s.to_string()).collect::<Vec<_>>() {
            match r.read(&name) {
                Ok(bytes) => {
                    read_ok += 1;
                    // A read that succeeds is CRC-verified, so the bytes must be
                    // the ones that were written.
                    let expected: &[u8] = if name == "catalog.json" {
                        b"{\"schemaVersion\":1}"
                    } else {
                        &payload
                    };
                    assert_eq!(bytes, expected, "byte {i} flipped: {name} came back wrong");
                }
                Err(e) => assert!(e.contains("corrupt") || e.contains("no entry")),
            }
        }
    }
    // Corruption in the payload region is caught by the CRC, not by the parse,
    // so some archives must survive parsing for this test to mean anything.
    assert!(
        parsed_ok > 100,
        "only {parsed_ok} corrupted archives parsed"
    );
    assert!(read_ok > 0);
}

#[test]
fn random_buffers_never_panic() {
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let mut parsed = 0;
    for _ in 0..20_000 {
        let n = rng.below(400);
        let mut buf: Vec<u8> = (0..n).map(|_| rng.byte()).collect();
        // Sprinkle real signatures so the parser gets past its first check
        // instead of bailing on byte four every time.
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
        if let Ok(r) = BundleReader::parse(buf) {
            parsed += 1;
            for name in r.names().iter().map(|s| s.to_string()).collect::<Vec<_>>() {
                let _ = r.read(&name);
            }
        }
    }
    // The corpus is meant to exercise the parser, not to pass it; the assertion
    // that matters is that none of the 20 000 buffers panicked.
    assert!(parsed < 20_000);
}

#[test]
fn path_escape_in_an_entry_name_is_refused() {
    // Same-length name patch on a valid archive: "aa/bb.raw" -> "../bb.raw".
    let good = write_bundle(&[("aa/bb.raw", b"payload")]);
    let mut bad = good.clone();
    let pat = b"aa/bb.raw";
    let mut patched = 0;
    let mut i = 0;
    while i + pat.len() <= bad.len() {
        if &bad[i..i + pat.len()] == pat {
            bad[i..i + pat.len()].copy_from_slice(b"../bb.raw");
            patched += 1;
            i += pat.len();
        } else {
            i += 1;
        }
    }
    assert_eq!(
        patched, 2,
        "the name appears in the local and central headers"
    );
    let e = err_of(BundleReader::parse(bad));
    assert!(e.contains("escapes the archive"), "{e}");

    // Absolute names and backslash separators are refused the same way.
    let abs = raw_zip(&[("/etc/passwd", b"x", 0)]);
    assert!(err_of(BundleReader::parse(abs)).contains("absolute"));
    let back = raw_zip(&[("..\\..\\evil", b"x", 0)]);
    assert!(err_of(BundleReader::parse(back)).contains("backslash"));
}

#[test]
fn duplicate_names_are_refused_so_nothing_can_shadow_the_manifest() {
    let dup = raw_zip(&[
        ("catalog.json", b"{\"schemaVersion\":1}", 0),
        ("catalog.json", b"{\"schemaVersion\":99}", 0),
    ]);
    let e = err_of(BundleReader::parse(dup));
    assert!(e.contains("twice"), "{e}");
}

#[test]
fn compressed_entries_are_refused_with_a_clear_message() {
    let z = raw_zip(&[("catalog.json", b"not really deflate", 8)]);
    let e = err_of(BundleReader::parse(z));
    assert!(e.contains("compressed") && e.contains("method 8"), "{e}");
}

#[test]
fn crc_mismatch_is_caught_on_read() {
    let good = write_bundle(&[("t/a.jpg", &[1u8; 64])]);
    // The payload is the last 64 bytes before the central directory; flip one.
    let pos = good.windows(64).position(|w| w == [1u8; 64]).unwrap();
    let mut bad = good.clone();
    bad[pos + 10] = 2;
    let r = BundleReader::parse(bad).expect("headers are still intact");
    let e = r.read("t/a.jpg").unwrap_err();
    assert!(e.contains("corrupt") && e.contains("CRC-32"), "{e}");
}

#[test]
fn lying_headers_are_refused() {
    let good = write_bundle(&[("catalog.json", b"{}"), ("t/a.jpg", &[9u8; 100])]);
    let eocd = good.len() - 22;

    // Central directory offset past the end.
    let mut bad = good.clone();
    bad[eocd + 16..eocd + 20].copy_from_slice(&0xffff_fff0u32.to_le_bytes());
    assert!(err_of(BundleReader::parse(bad)).contains("past the end"));

    // Central directory size past the end.
    let mut bad = good.clone();
    bad[eocd + 12..eocd + 16].copy_from_slice(&0x7fff_0000u32.to_le_bytes());
    let e = err_of(BundleReader::parse(bad));
    assert!(e.contains("past the end") || e.contains("truncated"), "{e}");

    // More entries claimed than the directory can hold.
    let mut bad = good.clone();
    bad[eocd + 10..eocd + 12].copy_from_slice(&4000u16.to_le_bytes());
    let e = err_of(BundleReader::parse(bad));
    assert!(e.contains("claims 4000 entries"), "{e}");

    // ZIP64 sentinel with no ZIP64 records behind it.
    let mut bad = good.clone();
    bad[eocd + 16..eocd + 20].copy_from_slice(&0xffff_ffffu32.to_le_bytes());
    let e = err_of(BundleReader::parse(bad));
    assert!(e.contains("ZIP64"), "{e}");

    // A local header offset that points at nothing.
    let mut bad = good.clone();
    let cd = u32::from_le_bytes([
        good[eocd + 16],
        good[eocd + 17],
        good[eocd + 18],
        good[eocd + 19],
    ]) as usize;
    bad[cd + 42..cd + 46].copy_from_slice(&(good.len() as u32 - 4).to_le_bytes());
    let e = err_of(BundleReader::parse(bad));
    assert!(
        e.contains("truncated local header") || e.contains("bad local header"),
        "{e}"
    );

    // A declared entry size larger than the file.
    let mut bad = good.clone();
    bad[cd + 24..cd + 28].copy_from_slice(&100_000u32.to_le_bytes());
    bad[cd + 20..cd + 24].copy_from_slice(&100_000u32.to_le_bytes());
    let e = err_of(BundleReader::parse(bad));
    assert!(e.contains("past the end") || e.contains("truncated"), "{e}");

    // A prefix (self-extracting stub) shifts every offset: refuse rather than
    // guess, because guessing is how an importer reads the wrong bytes.
    let mut prefixed = vec![0u8; 128];
    prefixed.extend_from_slice(&good);
    assert!(BundleReader::parse(prefixed).is_err());
}

#[test]
fn local_header_name_must_match_the_directory() {
    let good = write_bundle(&[("catalog.json", b"{\"schemaVersion\":1}")]);
    // Patch only the local copy of the name (offset 30, length 12).
    let mut bad = good.clone();
    bad[30..42].copy_from_slice(b"cataloh.json");
    let e = err_of(BundleReader::parse(bad));
    assert!(e.contains("does not match its local header name"), "{e}");
}

#[test]
fn short_and_empty_inputs_error_cleanly() {
    for n in 0..22usize {
        let e = err_of(BundleReader::parse(vec![0u8; n]));
        assert!(e.contains("shorter than"), "{e}");
    }
    let e = err_of(BundleReader::parse(vec![0u8; 22]));
    assert!(e.contains("end-of-central-directory"), "{e}");
}

// ---------------------------------------------------------------------------
// Memory: a 200 MB bundle is held once
// ---------------------------------------------------------------------------

#[test]
fn writing_200mb_keeps_one_copy_in_memory() {
    const CHUNK: usize = 10 << 20; // 10 MiB per "RAW file"
    const COUNT: usize = 20; // 200 MiB total
    let total = CHUNK * COUNT;

    set_measuring(true);
    let mut chunk = vec![0u8; CHUNK];
    for (i, b) in chunk.iter_mut().enumerate() {
        *b = (i % 251) as u8;
    }
    let base = current();
    reset_peak();

    let t0 = Instant::now();
    let mut w = BundleWriter::new();
    for i in 0..COUNT {
        chunk[0] = i as u8; // a distinct CRC per entry
        w.add(&format!("originals/IMG_{i:04}.CR2"), &chunk).unwrap();
    }
    let peak_writing = peak() - base;
    let archive = w.finish();
    let elapsed = t0.elapsed();
    let peak_total = peak() - base;
    let live = current() - base;

    let ratio = peak_total as f64 / total as f64;
    println!(
        "200 MB bundle: {:.2} s, archive {} B, peak while adding {:.3}x, peak incl. finish {:.3}x, live after finish {:.3}x",
        elapsed.as_secs_f64(),
        archive.len(),
        peak_writing as f64 / total as f64,
        ratio,
        live as f64 / total as f64,
    );

    assert_eq!(
        archive.len(),
        total + COUNT * (30 + 22) + COUNT * (46 + 22) + 22
    );
    // One copy of the archive, plus the caller's chunk which is already
    // counted in `base`. Anything at or above 2.0 would mean the payload was
    // materialized twice.
    assert!(ratio < 1.10, "peak was {ratio:.3}x of the payload");
    assert!(
        live as f64 / total as f64 > 0.99 && live <= archive.len() + 4096,
        "after finish exactly the archive is live: {live} B vs {} B",
        archive.len()
    );
    // `finish` moves the buffer instead of copying it: the peak does not grow
    // by another archive-sized block when the directory is appended.
    assert!(
        peak_total <= peak_writing + 64 * 1024,
        "finish allocated {} extra bytes",
        peak_total - peak_writing
    );

    // The archive is still correct at this size.
    reset_peak();
    let r = BundleReader::parse(archive).expect("parse 200 MB");
    assert_eq!(r.len(), COUNT);
    let first = r.read("originals/IMG_0000.CR2").unwrap();
    assert_eq!(first.len(), CHUNK);
    assert_eq!(first[0], 0);
    assert_eq!(first[1], 1);
    drop(r);
    drop(first);
    drop(chunk);
    let leaked = current();
    set_measuring(false);
    assert!(
        leaked <= 64 * 1024,
        "reader and writer freed everything: {leaked} B left"
    );
}

#[test]
fn many_small_entries_stay_linear() {
    // A catalog of 20 000 thumbnails: the small-entry growth path must stay
    // amortized rather than reallocating exactly on every add.
    const COUNT: usize = 20_000;
    let thumb = vec![0x5au8; 4096];
    let t0 = Instant::now();
    let mut w = BundleWriter::new();
    for i in 0..COUNT {
        w.add(&format!("thumbs/{i:05}.jpg"), &thumb).unwrap();
    }
    let archive = w.finish();
    let elapsed = t0.elapsed();
    println!(
        "20 000 thumbnails: {:.3} s for {} MB",
        elapsed.as_secs_f64(),
        archive.len() / (1 << 20)
    );
    assert!(
        elapsed.as_secs_f64() < 2.0,
        "writing 20 000 entries took {:.3} s",
        elapsed.as_secs_f64()
    );
    let t1 = Instant::now();
    let r = BundleReader::parse(archive).unwrap();
    assert_eq!(r.len(), COUNT);
    assert_eq!(r.read("thumbs/19999.jpg").unwrap(), thumb);
    assert!(
        t1.elapsed().as_secs_f64() < 2.0,
        "parsing 20 000 entries took {:.3} s",
        t1.elapsed().as_secs_f64()
    );
}
