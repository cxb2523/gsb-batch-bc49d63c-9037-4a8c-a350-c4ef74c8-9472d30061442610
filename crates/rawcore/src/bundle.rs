//! bundle — the `.lumiere` archive (docs/catalog.md section 3).
//!
//! A bundle is a plain ZIP with **stored** (uncompressed) entries: no
//! compression time on a 20 GB catalog, and the archive is written in one
//! forward pass so it can be streamed straight to a file. The format is
//! deliberately the boring one — a user can unzip a bundle with any tool and
//! read `catalog.json` without this application (docs/product.md finding 1).
//!
//! Why hand-rolled instead of a ZIP crate: the workspace has no zip dependency
//! and the ones on crates.io bring a deflate implementation, a time crate and a
//! seek-based reader we do not want in a wasm binary that already ships a RAW
//! decoder. Stored-only ZIP is a fixed-layout format of three record types; the
//! whole reader and writer below is smaller than the dependency's feature
//! flags, and the reader can then be strict in the way untrusted input demands.
//!
//! Reading is hostile-input territory: every offset and length that comes out
//! of the archive is bounds-checked against the buffer before it is used, every
//! entry's CRC-32 is verified on read, entry names are rejected if they are
//! absolute, contain `..`, a backslash, a NUL or a control character, and
//! duplicate names are refused so a crafted archive cannot shadow
//! `catalog.json`. Nothing in this module panics on malformed input; it
//! returns `Err` with a message that says what is wrong.
//!
//! Memory: the writer keeps exactly one copy of the archive. `add` appends the
//! caller's bytes into the archive buffer (one copy, unavoidable — it is the
//! archive), and `finish` moves that buffer out rather than copying it. Large
//! entries reserve exactly what they need so the buffer never doubles into a
//! second full-size allocation; small entries use amortized growth so a catalog
//! with tens of thousands of thumbnails stays O(n).
//!
//! ZIP64 is written when it is needed (more than 65 535 entries, or a size or
//! offset that does not fit in 32 bits) and understood on read.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use wasm_bindgen::prelude::*;

// -- constants ---------------------------------------------------------------

const SIG_LOCAL: u32 = 0x0403_4b50;
const SIG_CENTRAL: u32 = 0x0201_4b50;
const SIG_EOCD: u32 = 0x0605_4b50;
const SIG_ZIP64_EOCD: u32 = 0x0606_4b50;
const SIG_ZIP64_LOCATOR: u32 = 0x0706_4b50;

const LOCAL_HEADER_LEN: usize = 30;
const CENTRAL_HEADER_LEN: usize = 46;
const EOCD_LEN: usize = 22;
const ZIP64_EOCD_LEN: usize = 56;
const ZIP64_LOCATOR_LEN: usize = 20;

const U32_MAX: u64 = 0xffff_ffff;
/// DOS date for 1980-01-01. Bundles are byte-deterministic: the timestamps that
/// matter live in `catalog.json`, not in the archive metadata.
const DOS_DATE: u16 = 0x0021;
/// Version 4.5 — the minimum that understands ZIP64 records.
const VERSION_ZIP64: u16 = 45;
/// Version 2.0 — stored entries, no ZIP64.
const VERSION_BASE: u16 = 20;
/// General-purpose flag bit 11: names are UTF-8.
const FLAG_UTF8: u16 = 0x0800;

/// Longest accepted entry name in bytes. Real names are `originals/<file>`;
/// anything past this in an untrusted archive is a probe, not a photograph.
pub const MAX_ENTRY_NAME: usize = 1024;
/// Entries above this reserve exactly, below it grow amortized. 4 MiB sits
/// above every thumbnail and below every RAW file.
const EXACT_RESERVE_THRESHOLD: usize = 4 << 20;

// -- CRC-32 (IEEE) -----------------------------------------------------------

const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
}
static CRC_TABLE: [u32; 256] = crc_table();

/// CRC-32 (IEEE 802.3, the ZIP variant) of `data`.
pub fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in data {
        c = CRC_TABLE[((c ^ b as u32) & 0xff) as usize] ^ (c >> 8);
    }
    c ^ 0xffff_ffff
}

// -- name validation ---------------------------------------------------------

/// Reject anything that must never become a path on the importing machine.
/// Returns `Ok(true)` for a directory marker (`some/dir/`), which callers skip.
fn check_name(name: &str) -> Result<bool, String> {
    if name.is_empty() {
        return Err("archive entry with an empty name".to_string());
    }
    if name.len() > MAX_ENTRY_NAME {
        return Err(format!(
            "archive entry name is {} bytes, the limit is {MAX_ENTRY_NAME}",
            name.len()
        ));
    }
    for ch in name.chars() {
        if (ch as u32) < 0x20 || ch == '\u{7f}' {
            return Err(format!(
                "archive entry name contains a control character: {name:?}"
            ));
        }
        if ch == '\\' {
            return Err(format!("archive entry name contains a backslash: {name:?}"));
        }
    }
    if name.starts_with('/') {
        return Err(format!("archive entry name is absolute: {name:?}"));
    }
    let is_dir = name.ends_with('/');
    let body = if is_dir {
        &name[..name.len() - 1]
    } else {
        name
    };
    if body.is_empty() {
        return Err("archive entry with an empty name".to_string());
    }
    for part in body.split('/') {
        if part.is_empty() {
            return Err(format!(
                "archive entry name has an empty path segment: {name:?}"
            ));
        }
        if part == ".." {
            return Err(format!("archive entry name escapes the archive: {name:?}"));
        }
    }
    Ok(is_dir)
}

// -- little-endian writing ---------------------------------------------------

fn put_u16(buf: &mut Vec<u8>, v: u16) {
    buf.extend_from_slice(&v.to_le_bytes());
}
fn put_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}
fn put_u64(buf: &mut Vec<u8>, v: u64) {
    buf.extend_from_slice(&v.to_le_bytes());
}

// -- writer ------------------------------------------------------------------

struct WrittenEntry {
    name: String,
    crc: u32,
    size: u64,
    local_offset: u64,
}

impl WrittenEntry {
    /// Sizes and offset that do not fit a u32 move into a ZIP64 extra field.
    fn needs_zip64(&self) -> bool {
        self.size >= U32_MAX || self.local_offset >= U32_MAX
    }
    fn central_extra_len(&self) -> usize {
        if !self.needs_zip64() {
            return 0;
        }
        let mut fields = 0usize;
        if self.size >= U32_MAX {
            fields += 2; // uncompressed + compressed
        }
        if self.local_offset >= U32_MAX {
            fields += 1;
        }
        4 + fields * 8
    }
}

/// Forward-only writer for a stored ZIP.
///
/// The buffer holds only the bytes that have not been handed out yet: a stored
/// ZIP is never back-patched, so every byte an `add` appends is final the
/// moment it is written and [`BundleWriter::drain`] can move it out. A caller
/// that drains after every entry keeps the archive itself out of wasm memory
/// entirely — the peak is one entry plus whatever the last drain left behind.
pub struct BundleWriter {
    buf: Vec<u8>,
    /// Bytes already handed to the caller by `drain`; `drained + buf.len()` is
    /// the archive offset of the next byte, which is what the ZIP records store.
    drained: u64,
    entries: Vec<WrittenEntry>,
    names: HashMap<String, ()>,
}

impl Default for BundleWriter {
    fn default() -> Self {
        Self::new()
    }
}

impl BundleWriter {
    pub fn new() -> Self {
        BundleWriter {
            buf: Vec::new(),
            drained: 0,
            entries: Vec::new(),
            names: HashMap::new(),
        }
    }

    /// Bytes of archive written so far (headers plus payload), including the
    /// ones already drained.
    pub fn bytes_written(&self) -> u64 {
        self.drained + self.buf.len() as u64
    }

    /// Bytes waiting in the writer's buffer for the next `drain`.
    pub fn pending_bytes(&self) -> usize {
        self.buf.len()
    }

    /// Hand out up to `max_bytes` of the completed archive prefix. The bytes
    /// leave the writer: the caller owns them and must keep them in order.
    pub fn drain(&mut self, max_bytes: usize) -> Vec<u8> {
        if max_bytes == 0 || self.buf.is_empty() {
            return Vec::new();
        }
        if max_bytes >= self.buf.len() {
            self.drained += self.buf.len() as u64;
            // The common case, and O(1): the whole allocation moves out.
            return std::mem::take(&mut self.buf);
        }
        self.drained += max_bytes as u64;
        let rest = self.buf.split_off(max_bytes);
        std::mem::replace(&mut self.buf, rest)
    }

    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// Reserve without ever letting a large append double the buffer: a big
    /// entry asks for exactly what it needs (peak stays at one copy of the
    /// archive), a small one uses amortized growth (peak is bounded by the
    /// usual factor, cost stays O(1) per entry).
    fn reserve_for(&mut self, extra: usize) {
        if extra >= EXACT_RESERVE_THRESHOLD {
            self.buf.reserve_exact(extra);
        } else {
            self.buf.reserve(extra);
        }
    }

    /// Append one stored entry. The data is copied into the archive buffer
    /// exactly once.
    pub fn add(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        if check_name(name)? {
            return Err(format!(
                "bundle entries are files, not directories: {name:?}"
            ));
        }
        if self.names.contains_key(name) {
            return Err(format!("duplicate bundle entry: {name:?}"));
        }
        let local_offset = self.bytes_written();
        let size = data.len() as u64;
        let zip64 = size >= U32_MAX;
        let extra_len = if zip64 { 20usize } else { 0 };

        self.reserve_for(LOCAL_HEADER_LEN + name.len() + extra_len + data.len());
        put_u32(&mut self.buf, SIG_LOCAL);
        put_u16(
            &mut self.buf,
            if zip64 { VERSION_ZIP64 } else { VERSION_BASE },
        );
        put_u16(&mut self.buf, FLAG_UTF8);
        put_u16(&mut self.buf, 0); // stored
        put_u16(&mut self.buf, 0); // time
        put_u16(&mut self.buf, DOS_DATE);
        let crc = crc32(data);
        put_u32(&mut self.buf, crc);
        if zip64 {
            put_u32(&mut self.buf, U32_MAX as u32);
            put_u32(&mut self.buf, U32_MAX as u32);
        } else {
            put_u32(&mut self.buf, size as u32);
            put_u32(&mut self.buf, size as u32);
        }
        put_u16(&mut self.buf, name.len() as u16);
        put_u16(&mut self.buf, extra_len as u16);
        self.buf.extend_from_slice(name.as_bytes());
        if zip64 {
            put_u16(&mut self.buf, 0x0001);
            put_u16(&mut self.buf, 16);
            put_u64(&mut self.buf, size);
            put_u64(&mut self.buf, size);
        }
        self.buf.extend_from_slice(data);

        self.names.insert(name.to_string(), ());
        self.entries.push(WrittenEntry {
            name: name.to_string(),
            crc,
            size,
            local_offset,
        });
        Ok(())
    }

    /// Append the central directory and hand over what is left of the archive.
    /// The payload is moved, never copied: the returned `Vec` is the same
    /// allocation the entries were appended into.
    ///
    /// When nothing was drained this is the whole archive. When the caller has
    /// been draining, it is the remaining tail — the concatenation of every
    /// drained chunk followed by this one is the archive, in that order.
    pub fn finish(mut self) -> Vec<u8> {
        let cd_offset = self.bytes_written();
        let mut cd_size = 0usize;
        for e in &self.entries {
            cd_size += CENTRAL_HEADER_LEN + e.name.len() + e.central_extra_len();
        }
        let zip64_tail =
            self.entries.len() > 0xffff || cd_offset >= U32_MAX || cd_size as u64 >= U32_MAX;
        let tail = cd_size
            + EOCD_LEN
            + if zip64_tail {
                ZIP64_EOCD_LEN + ZIP64_LOCATOR_LEN
            } else {
                0
            };
        // One exact reservation: appending the directory must not double a
        // multi-gigabyte payload buffer.
        self.buf.reserve_exact(tail);

        let entries = std::mem::take(&mut self.entries);
        for e in &entries {
            let extra_len = e.central_extra_len();
            put_u32(&mut self.buf, SIG_CENTRAL);
            put_u16(&mut self.buf, 0x031e); // made by: unix, 3.0
            put_u16(
                &mut self.buf,
                if extra_len > 0 {
                    VERSION_ZIP64
                } else {
                    VERSION_BASE
                },
            );
            put_u16(&mut self.buf, FLAG_UTF8);
            put_u16(&mut self.buf, 0); // stored
            put_u16(&mut self.buf, 0); // time
            put_u16(&mut self.buf, DOS_DATE);
            put_u32(&mut self.buf, e.crc);
            let size32 = if e.size >= U32_MAX {
                U32_MAX as u32
            } else {
                e.size as u32
            };
            put_u32(&mut self.buf, size32);
            put_u32(&mut self.buf, size32);
            put_u16(&mut self.buf, e.name.len() as u16);
            put_u16(&mut self.buf, extra_len as u16);
            put_u16(&mut self.buf, 0); // comment length
            put_u16(&mut self.buf, 0); // disk number start
            put_u16(&mut self.buf, 0); // internal attributes
            put_u32(&mut self.buf, 0o644 << 16); // external attributes
            put_u32(
                &mut self.buf,
                if e.local_offset >= U32_MAX {
                    U32_MAX as u32
                } else {
                    e.local_offset as u32
                },
            );
            self.buf.extend_from_slice(e.name.as_bytes());
            if extra_len > 0 {
                put_u16(&mut self.buf, 0x0001);
                put_u16(&mut self.buf, (extra_len - 4) as u16);
                if e.size >= U32_MAX {
                    put_u64(&mut self.buf, e.size);
                    put_u64(&mut self.buf, e.size);
                }
                if e.local_offset >= U32_MAX {
                    put_u64(&mut self.buf, e.local_offset);
                }
            }
        }

        let count = entries.len() as u64;
        if zip64_tail {
            let z64_offset = self.bytes_written();
            put_u32(&mut self.buf, SIG_ZIP64_EOCD);
            put_u64(&mut self.buf, (ZIP64_EOCD_LEN - 12) as u64);
            put_u16(&mut self.buf, 0x031e);
            put_u16(&mut self.buf, VERSION_ZIP64);
            put_u32(&mut self.buf, 0); // this disk
            put_u32(&mut self.buf, 0); // disk with the central directory
            put_u64(&mut self.buf, count);
            put_u64(&mut self.buf, count);
            put_u64(&mut self.buf, cd_size as u64);
            put_u64(&mut self.buf, cd_offset);

            put_u32(&mut self.buf, SIG_ZIP64_LOCATOR);
            put_u32(&mut self.buf, 0);
            put_u64(&mut self.buf, z64_offset);
            put_u32(&mut self.buf, 1);
        }
        put_u32(&mut self.buf, SIG_EOCD);
        put_u16(&mut self.buf, 0);
        put_u16(&mut self.buf, 0);
        let count16 = if count > 0xffff { 0xffff } else { count as u16 };
        put_u16(&mut self.buf, count16);
        put_u16(&mut self.buf, count16);
        put_u32(
            &mut self.buf,
            if cd_size as u64 >= U32_MAX {
                U32_MAX as u32
            } else {
                cd_size as u32
            },
        );
        put_u32(
            &mut self.buf,
            if cd_offset >= U32_MAX {
                U32_MAX as u32
            } else {
                cd_offset as u32
            },
        );
        put_u16(&mut self.buf, 0); // comment length
        self.buf
    }
}

// -- reader ------------------------------------------------------------------

struct ReadEntry {
    name: String,
    data_start: usize,
    size: usize,
    crc: u32,
}

/// Parsed, fully bounds-checked view of an archive held in memory.
pub struct BundleReader {
    data: Vec<u8>,
    entries: Vec<ReadEntry>,
    index: HashMap<String, usize>,
}

fn rd_u16(d: &[u8], at: usize) -> Result<u16, String> {
    let end = at
        .checked_add(2)
        .ok_or_else(|| "archive offset overflow".to_string())?;
    if end > d.len() {
        return Err(format!(
            "truncated archive: wanted 2 bytes at {at}, have {}",
            d.len()
        ));
    }
    Ok(u16::from_le_bytes([d[at], d[at + 1]]))
}

fn rd_u32(d: &[u8], at: usize) -> Result<u32, String> {
    let end = at
        .checked_add(4)
        .ok_or_else(|| "archive offset overflow".to_string())?;
    if end > d.len() {
        return Err(format!(
            "truncated archive: wanted 4 bytes at {at}, have {}",
            d.len()
        ));
    }
    Ok(u32::from_le_bytes([d[at], d[at + 1], d[at + 2], d[at + 3]]))
}

fn rd_u64(d: &[u8], at: usize) -> Result<u64, String> {
    let end = at
        .checked_add(8)
        .ok_or_else(|| "archive offset overflow".to_string())?;
    if end > d.len() {
        return Err(format!(
            "truncated archive: wanted 8 bytes at {at}, have {}",
            d.len()
        ));
    }
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[at..end]);
    Ok(u64::from_le_bytes(b))
}

/// Convert an archive-declared u64 into an in-memory offset, refusing anything
/// that cannot address this buffer.
fn as_offset(v: u64, len: usize, what: &str) -> Result<usize, String> {
    if v > len as u64 {
        return Err(format!(
            "{what} points past the end of the archive ({v} > {len})"
        ));
    }
    Ok(v as usize)
}

impl BundleReader {
    /// Parse an archive. Every subsequent operation is a lookup: all offsets
    /// are validated here, so `read` cannot fail on bounds.
    pub fn parse(data: Vec<u8>) -> Result<BundleReader, String> {
        let len = data.len();
        if len < EOCD_LEN {
            return Err(format!(
                "not a lumiere bundle: {len} bytes is shorter than a ZIP end record"
            ));
        }
        // End-of-central-directory: scan back over the (max 64 KiB) comment.
        let scan_start = len.saturating_sub(EOCD_LEN + 0xffff);
        let mut eocd = None;
        let mut pos = len - EOCD_LEN;
        loop {
            if rd_u32(&data, pos)? == SIG_EOCD {
                let comment_len = rd_u16(&data, pos + 20)? as usize;
                if pos + EOCD_LEN + comment_len == len {
                    eocd = Some(pos);
                    break;
                }
            }
            if pos == scan_start {
                break;
            }
            pos -= 1;
        }
        let eocd = eocd.ok_or_else(|| {
            "not a lumiere bundle: no ZIP end-of-central-directory record".to_string()
        })?;

        let mut count = rd_u16(&data, eocd + 10)? as u64;
        let mut cd_size = rd_u32(&data, eocd + 12)? as u64;
        let mut cd_offset = rd_u32(&data, eocd + 16)? as u64;

        // ZIP64: sentinels in the classic record mean the real values live in
        // the ZIP64 end record, found through the locator just before it.
        if count == 0xffff || cd_size == U32_MAX || cd_offset == U32_MAX {
            if eocd < ZIP64_LOCATOR_LEN {
                return Err("archive claims ZIP64 but has no ZIP64 locator".to_string());
            }
            let loc = eocd - ZIP64_LOCATOR_LEN;
            if rd_u32(&data, loc)? != SIG_ZIP64_LOCATOR {
                return Err("archive claims ZIP64 but the ZIP64 locator is missing".to_string());
            }
            let z64 = as_offset(rd_u64(&data, loc + 8)?, len, "ZIP64 end record")?;
            if z64 + ZIP64_EOCD_LEN > len || rd_u32(&data, z64)? != SIG_ZIP64_EOCD {
                return Err(
                    "archive has no valid ZIP64 end-of-central-directory record".to_string()
                );
            }
            count = rd_u64(&data, z64 + 32)?;
            cd_size = rd_u64(&data, z64 + 40)?;
            cd_offset = rd_u64(&data, z64 + 48)?;
        }

        let cd_start = as_offset(cd_offset, len, "central directory")?;
        let cd_len = as_offset(cd_size, len, "central directory size")?;
        let cd_end = cd_start
            .checked_add(cd_len)
            .ok_or_else(|| "central directory offset overflow".to_string())?;
        if cd_end > len {
            return Err(format!(
                "truncated archive: central directory ends at {cd_end}, file is {len} bytes"
            ));
        }
        // A central header is at least 46 bytes, so the directory size is a
        // hard cap on the entry count — a crafted count cannot make us
        // allocate.
        let max_entries = (cd_len / CENTRAL_HEADER_LEN) as u64;
        if count > max_entries {
            return Err(format!(
                "archive claims {count} entries but the central directory only holds {max_entries}"
            ));
        }

        let mut entries: Vec<ReadEntry> = Vec::with_capacity(count as usize);
        let mut index: HashMap<String, usize> = HashMap::with_capacity(count as usize);
        let mut at = cd_start;
        for i in 0..count {
            if at + CENTRAL_HEADER_LEN > cd_end {
                return Err(format!(
                    "central directory entry {i} runs past the directory"
                ));
            }
            if rd_u32(&data, at)? != SIG_CENTRAL {
                return Err(format!("central directory entry {i} has a bad signature"));
            }
            let method = rd_u16(&data, at + 10)?;
            let crc = rd_u32(&data, at + 16)?;
            let mut csize = rd_u32(&data, at + 20)? as u64;
            let mut usize_ = rd_u32(&data, at + 24)? as u64;
            let name_len = rd_u16(&data, at + 28)? as usize;
            let extra_len = rd_u16(&data, at + 30)? as usize;
            let comment_len = rd_u16(&data, at + 32)? as usize;
            let mut local_offset = rd_u32(&data, at + 42)? as u64;

            let name_at = at + CENTRAL_HEADER_LEN;
            let extra_at = name_at
                .checked_add(name_len)
                .ok_or_else(|| "central directory overflow".to_string())?;
            let next = extra_at
                .checked_add(extra_len)
                .and_then(|v| v.checked_add(comment_len))
                .ok_or_else(|| "central directory overflow".to_string())?;
            if next > cd_end {
                return Err(format!(
                    "central directory entry {i} runs past the directory"
                ));
            }

            // ZIP64 extra field: the sentinel fields appear in a fixed order.
            let mut ex = extra_at;
            let ex_end = extra_at + extra_len;
            while ex + 4 <= ex_end {
                let id = rd_u16(&data, ex)?;
                let size = rd_u16(&data, ex + 2)? as usize;
                let body = ex + 4;
                if body + size > ex_end {
                    return Err(format!("entry {i} has a malformed extra field"));
                }
                if id == 0x0001 {
                    let mut p = body;
                    if usize_ == U32_MAX {
                        if p + 8 > body + size {
                            return Err(format!("entry {i} has a truncated ZIP64 extra field"));
                        }
                        usize_ = rd_u64(&data, p)?;
                        p += 8;
                    }
                    if csize == U32_MAX {
                        if p + 8 > body + size {
                            return Err(format!("entry {i} has a truncated ZIP64 extra field"));
                        }
                        csize = rd_u64(&data, p)?;
                        p += 8;
                    }
                    if local_offset == U32_MAX {
                        if p + 8 > body + size {
                            return Err(format!("entry {i} has a truncated ZIP64 extra field"));
                        }
                        local_offset = rd_u64(&data, p)?;
                    }
                }
                ex = body + size;
            }

            let name = std::str::from_utf8(&data[name_at..name_at + name_len])
                .map_err(|_| format!("entry {i} has a name that is not valid UTF-8"))?
                .to_string();
            let is_dir = check_name(&name)?;
            at = next;
            if is_dir {
                continue; // directory marker from a third-party zipper
            }
            if method != 0 {
                return Err(format!(
                    "entry {name:?} is compressed (method {method}); lumiere bundles store entries uncompressed"
                ));
            }
            if csize != usize_ {
                return Err(format!(
                    "entry {name:?} declares different stored and real sizes ({csize} vs {usize_})"
                ));
            }
            if index.contains_key(&name) {
                return Err(format!("archive contains {name:?} twice"));
            }

            // Resolve the payload through the local header: its name and extra
            // lengths are independent of the central copy.
            let lo = as_offset(local_offset, len, &format!("entry {name:?}"))?;
            if lo + LOCAL_HEADER_LEN > len {
                return Err(format!("entry {name:?} has a truncated local header"));
            }
            if rd_u32(&data, lo)? != SIG_LOCAL {
                return Err(format!("entry {name:?} has a bad local header signature"));
            }
            if rd_u16(&data, lo + 8)? != 0 {
                return Err(format!("entry {name:?} is compressed in its local header"));
            }
            let l_name_len = rd_u16(&data, lo + 26)? as usize;
            let l_extra_len = rd_u16(&data, lo + 28)? as usize;
            let l_name_at = lo + LOCAL_HEADER_LEN;
            let data_start = l_name_at
                .checked_add(l_name_len)
                .and_then(|v| v.checked_add(l_extra_len))
                .ok_or_else(|| format!("entry {name:?} has an overflowing local header"))?;
            if data_start > len {
                return Err(format!("entry {name:?} has a local header past the end"));
            }
            if l_name_len != name_len || &data[l_name_at..l_name_at + l_name_len] != name.as_bytes()
            {
                return Err(format!(
                    "entry {name:?} does not match its local header name"
                ));
            }
            let size = as_offset(usize_, len, &format!("entry {name:?} size"))?;
            let data_end = data_start
                .checked_add(size)
                .ok_or_else(|| format!("entry {name:?} overflows the archive"))?;
            if data_end > len {
                return Err(format!(
                    "truncated archive: entry {name:?} needs bytes {data_start}..{data_end} of {len}"
                ));
            }

            index.insert(name.clone(), entries.len());
            entries.push(ReadEntry {
                name,
                data_start,
                size,
                crc,
            });
        }

        Ok(BundleReader {
            data,
            entries,
            index,
        })
    }

    pub fn names(&self) -> Vec<&str> {
        self.entries.iter().map(|e| e.name.as_str()).collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn contains(&self, name: &str) -> bool {
        self.index.contains_key(name)
    }

    /// Bytes of one entry, CRC-verified. The offsets were validated at parse
    /// time; the slice below cannot be out of range.
    pub fn read(&self, name: &str) -> Result<Vec<u8>, String> {
        let i = *self
            .index
            .get(name)
            .ok_or_else(|| format!("bundle has no entry {name:?}"))?;
        let e = &self.entries[i];
        let bytes = &self.data[e.data_start..e.data_start + e.size];
        let actual = crc32(bytes);
        if actual != e.crc {
            return Err(format!(
                "entry {name:?} is corrupt: CRC-32 is {actual:08x}, the archive says {:08x}",
                e.crc
            ));
        }
        Ok(bytes.to_vec())
    }
}

// -- range-backed reader -----------------------------------------------------
//
// `BundleReader` needs the whole archive in wasm memory, which caps an import
// at what wasm32 can address and holds the bundle twice (the JS File plus the
// wasm copy). The reader below never holds the archive at all: it is a pull
// parser that names the byte range it needs next, the caller reads that range
// out of a File/Blob and feeds it back, and what stays resident is the central
// directory plus one small window. Entry payloads are never fed through it —
// `entry_range` tells the caller where an entry lives so it can slice the file
// directly, and `verify` CRC-checks the bytes it read.
//
// Everything a crafted archive can say is bounds-checked against `total` (the
// real file length, which the archive cannot influence) before it is used, and
// every window read goes through `Window`, which refuses anything outside the
// bytes actually fed. Nothing here panics on malformed input.

/// Bytes of the file tail requested first: the end record, its maximum 64 KiB
/// comment, and the ZIP64 locator and end record that precede it.
const TAIL_WINDOW: u64 =
    EOCD_LEN as u64 + 0xffff + ZIP64_LOCATOR_LEN as u64 + ZIP64_EOCD_LEN as u64;
/// A central directory larger than this is refused rather than pulled into
/// memory: 64 MiB is roughly 800 000 entries, far past MAX_PHOTOS.
const MAX_CD_BYTES: u64 = 64 << 20;
/// Local headers are fetched in windows of at most this size, so a run of small
/// entries costs one read instead of one read each.
const LOCAL_BATCH: u64 = 1 << 20;

/// A fed byte range, addressed in absolute archive offsets. Every accessor is
/// bounds-checked against what was actually fed.
struct Window<'a> {
    base: u64,
    data: &'a [u8],
}

impl Window<'_> {
    fn end(&self) -> u64 {
        self.base + self.data.len() as u64
    }

    fn slice(&self, at: u64, len: usize) -> Result<&[u8], String> {
        let end = at
            .checked_add(len as u64)
            .ok_or_else(|| "archive offset overflow".to_string())?;
        if at < self.base || end > self.end() {
            return Err(format!(
                "archive read at {at}..{end} is outside the {}..{} bytes provided",
                self.base,
                self.end()
            ));
        }
        let from = (at - self.base) as usize;
        Ok(&self.data[from..from + len])
    }

    fn u16(&self, at: u64) -> Result<u16, String> {
        let b = self.slice(at, 2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    fn u32(&self, at: u64) -> Result<u32, String> {
        let b = self.slice(at, 4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn u64(&self, at: u64) -> Result<u64, String> {
        let b = self.slice(at, 8)?;
        let mut v = [0u8; 8];
        v.copy_from_slice(b);
        Ok(u64::from_le_bytes(v))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    /// Waiting for the file tail (end-of-central-directory).
    Tail,
    /// Waiting for a ZIP64 end record that lay outside the tail window.
    Zip64,
    /// Waiting for the central directory.
    Central,
    /// Waiting for a batch of local headers.
    Locals,
    /// Parsed: names and entry ranges are available.
    Ready,
}

struct RangeEntry {
    name: String,
    /// Byte offset of the local header, as the central directory records it.
    local_offset: u64,
    /// Name length from the central header; the local copy must agree.
    name_len: usize,
    size: u64,
    crc: u32,
    /// Offset of the entry payload, known once the local header was read.
    data_start: Option<u64>,
}

/// Pull parser over an archive the caller reads in ranges.
pub struct RangeReader {
    total: u64,
    phase: Phase,
    /// The range the caller must feed next: (offset, length).
    want: Option<(u64, u64)>,
    cd_offset: u64,
    cd_size: u64,
    cd_count: u64,
    entries: Vec<RangeEntry>,
    index: HashMap<String, usize>,
    /// Entry indices sorted by local offset, and how far the local-header pass
    /// has got through them.
    order: Vec<usize>,
    next_local: usize,
}

impl RangeReader {
    /// Start reading an archive of `total` bytes. Nothing is read yet: the
    /// caller drives the parse with [`RangeReader::need`] and
    /// [`RangeReader::feed`].
    pub fn new(total: u64) -> Result<RangeReader, String> {
        if total < EOCD_LEN as u64 {
            return Err(format!(
                "not a lumiere bundle: {total} bytes is shorter than a ZIP end record"
            ));
        }
        let len = TAIL_WINDOW.min(total);
        Ok(RangeReader {
            total,
            phase: Phase::Tail,
            want: Some((total - len, len)),
            cd_offset: 0,
            cd_size: 0,
            cd_count: 0,
            entries: Vec::new(),
            index: HashMap::new(),
            order: Vec::new(),
            next_local: 0,
        })
    }

    /// The byte range the parser needs next, or `None` once it is ready.
    pub fn need(&self) -> Option<(u64, u64)> {
        self.want
    }

    pub fn is_ready(&self) -> bool {
        self.phase == Phase::Ready
    }

    pub fn total_len(&self) -> u64 {
        self.total
    }

    /// Feed exactly the range [`RangeReader::need`] asked for. Returns true
    /// once the archive is parsed.
    pub fn feed(&mut self, offset: u64, bytes: &[u8]) -> Result<bool, String> {
        let (want_at, want_len) = self
            .want
            .ok_or_else(|| "this archive is already parsed; nothing more to feed".to_string())?;
        if offset != want_at || bytes.len() as u64 != want_len {
            return Err(format!(
                "wrong range fed: wanted {want_len} bytes at {want_at}, got {} at {offset}",
                bytes.len()
            ));
        }
        let w = Window {
            base: offset,
            data: bytes,
        };
        match self.phase {
            Phase::Tail => self.on_tail(&w)?,
            Phase::Zip64 => self.on_zip64(&w)?,
            Phase::Central => self.on_central(&w)?,
            Phase::Locals => self.on_locals(&w)?,
            Phase::Ready => unreachable!("want is None when ready"),
        }
        Ok(self.phase == Phase::Ready)
    }

    fn on_tail(&mut self, w: &Window) -> Result<(), String> {
        // Scan back over the (max 64 KiB) comment for the end record.
        let mut pos = self.total - EOCD_LEN as u64;
        let mut eocd = None;
        loop {
            if w.u32(pos)? == SIG_EOCD {
                let comment_len = w.u16(pos + 20)? as u64;
                if pos + EOCD_LEN as u64 + comment_len == self.total {
                    eocd = Some(pos);
                    break;
                }
            }
            if pos == w.base {
                break;
            }
            pos -= 1;
        }
        let eocd = eocd.ok_or_else(|| {
            "not a lumiere bundle: no ZIP end-of-central-directory record".to_string()
        })?;

        self.cd_count = w.u16(eocd + 10)? as u64;
        self.cd_size = w.u32(eocd + 12)? as u64;
        self.cd_offset = w.u32(eocd + 16)? as u64;

        if self.cd_count == 0xffff || self.cd_size == U32_MAX || self.cd_offset == U32_MAX {
            if eocd < ZIP64_LOCATOR_LEN as u64 {
                return Err("archive claims ZIP64 but has no ZIP64 locator".to_string());
            }
            let loc = eocd - ZIP64_LOCATOR_LEN as u64;
            if w.u32(loc)? != SIG_ZIP64_LOCATOR {
                return Err("archive claims ZIP64 but the ZIP64 locator is missing".to_string());
            }
            let z64 = w.u64(loc + 8)?;
            if z64
                .checked_add(ZIP64_EOCD_LEN as u64)
                .is_none_or(|end| end > self.total)
            {
                return Err("ZIP64 end record points past the end of the archive".to_string());
            }
            if z64 >= w.base && z64 + ZIP64_EOCD_LEN as u64 <= w.end() {
                return self.parse_zip64(w, z64);
            }
            self.phase = Phase::Zip64;
            self.want = Some((z64, ZIP64_EOCD_LEN as u64));
            return Ok(());
        }
        self.request_central()
    }

    /// The ZIP64 end record arrived in its own window, which starts at it.
    fn on_zip64(&mut self, w: &Window) -> Result<(), String> {
        self.parse_zip64(w, w.base)
    }

    fn parse_zip64(&mut self, w: &Window, z64: u64) -> Result<(), String> {
        if w.u32(z64)? != SIG_ZIP64_EOCD {
            return Err("archive has no valid ZIP64 end-of-central-directory record".to_string());
        }
        self.cd_count = w.u64(z64 + 32)?;
        self.cd_size = w.u64(z64 + 40)?;
        self.cd_offset = w.u64(z64 + 48)?;
        self.request_central()
    }

    fn request_central(&mut self) -> Result<(), String> {
        let end = self
            .cd_offset
            .checked_add(self.cd_size)
            .ok_or_else(|| "central directory offset overflow".to_string())?;
        if end > self.total {
            return Err(format!(
                "truncated archive: central directory ends at {end}, file is {} bytes",
                self.total
            ));
        }
        if self.cd_size > MAX_CD_BYTES {
            return Err(format!(
                "central directory is {} bytes, the limit is {MAX_CD_BYTES}",
                self.cd_size
            ));
        }
        let max_entries = self.cd_size / CENTRAL_HEADER_LEN as u64;
        if self.cd_count > max_entries {
            return Err(format!(
                "archive claims {} entries but the central directory only holds {max_entries}",
                self.cd_count
            ));
        }
        if self.cd_size == 0 {
            // A legal empty archive: no entries, nothing more to read.
            self.phase = Phase::Ready;
            self.want = None;
            return Ok(());
        }
        self.phase = Phase::Central;
        self.want = Some((self.cd_offset, self.cd_size));
        Ok(())
    }

    fn on_central(&mut self, w: &Window) -> Result<(), String> {
        let cd_end = self.cd_offset + self.cd_size;
        let mut at = self.cd_offset;
        self.entries = Vec::with_capacity(self.cd_count as usize);
        self.index = HashMap::with_capacity(self.cd_count as usize);
        for i in 0..self.cd_count {
            if at + CENTRAL_HEADER_LEN as u64 > cd_end {
                return Err(format!(
                    "central directory entry {i} runs past the directory"
                ));
            }
            if w.u32(at)? != SIG_CENTRAL {
                return Err(format!("central directory entry {i} has a bad signature"));
            }
            let method = w.u16(at + 10)?;
            let crc = w.u32(at + 16)?;
            let mut csize = w.u32(at + 20)? as u64;
            let mut usize_ = w.u32(at + 24)? as u64;
            let name_len = w.u16(at + 28)? as u64;
            let extra_len = w.u16(at + 30)? as u64;
            let comment_len = w.u16(at + 32)? as u64;
            let mut local_offset = w.u32(at + 42)? as u64;

            let name_at = at + CENTRAL_HEADER_LEN as u64;
            let extra_at = name_at + name_len;
            let next = extra_at + extra_len + comment_len;
            if next > cd_end {
                return Err(format!(
                    "central directory entry {i} runs past the directory"
                ));
            }

            let mut ex = extra_at;
            let ex_end = extra_at + extra_len;
            while ex + 4 <= ex_end {
                let id = w.u16(ex)?;
                let size = w.u16(ex + 2)? as u64;
                let body = ex + 4;
                if body + size > ex_end {
                    return Err(format!("entry {i} has a malformed extra field"));
                }
                if id == 0x0001 {
                    let mut p = body;
                    if usize_ == U32_MAX {
                        if p + 8 > body + size {
                            return Err(format!("entry {i} has a truncated ZIP64 extra field"));
                        }
                        usize_ = w.u64(p)?;
                        p += 8;
                    }
                    if csize == U32_MAX {
                        if p + 8 > body + size {
                            return Err(format!("entry {i} has a truncated ZIP64 extra field"));
                        }
                        csize = w.u64(p)?;
                        p += 8;
                    }
                    if local_offset == U32_MAX {
                        if p + 8 > body + size {
                            return Err(format!("entry {i} has a truncated ZIP64 extra field"));
                        }
                        local_offset = w.u64(p)?;
                    }
                }
                ex = body + size;
            }

            let name = std::str::from_utf8(w.slice(name_at, name_len as usize)?)
                .map_err(|_| format!("entry {i} has a name that is not valid UTF-8"))?
                .to_string();
            let is_dir = check_name(&name)?;
            at = next;
            if is_dir {
                continue;
            }
            if method != 0 {
                return Err(format!(
                    "entry {name:?} is compressed (method {method}); lumiere bundles store entries uncompressed"
                ));
            }
            if csize != usize_ {
                return Err(format!(
                    "entry {name:?} declares different stored and real sizes ({csize} vs {usize_})"
                ));
            }
            if self.index.contains_key(&name) {
                return Err(format!("archive contains {name:?} twice"));
            }
            // Bound the entry against the real file length before anything is
            // stored: the payload cannot start past the header we must read.
            if local_offset
                .checked_add(LOCAL_HEADER_LEN as u64 + name_len)
                .is_none_or(|end| end > self.total)
            {
                return Err(format!("entry {name:?} has a truncated local header"));
            }
            if usize_ > self.total {
                return Err(format!(
                    "entry {name:?} claims {usize_} bytes but the archive is {} bytes",
                    self.total
                ));
            }
            self.index.insert(name.clone(), self.entries.len());
            self.entries.push(RangeEntry {
                name,
                local_offset,
                name_len: name_len as usize,
                size: usize_,
                crc,
                data_start: None,
            });
        }

        self.order = (0..self.entries.len()).collect();
        self.order
            .sort_by_key(|&i| (self.entries[i].local_offset, i));
        self.next_local = 0;
        self.request_locals()
    }

    /// Ask for the next window of local headers, coalescing every header that
    /// starts within `LOCAL_BATCH` of the first pending one.
    fn request_locals(&mut self) -> Result<(), String> {
        if self.next_local >= self.order.len() {
            self.phase = Phase::Ready;
            self.want = None;
            return Ok(());
        }
        let first = &self.entries[self.order[self.next_local]];
        let start = first.local_offset;
        let mut end = start + LOCAL_HEADER_LEN as u64 + first.name_len as u64;
        for &i in &self.order[self.next_local + 1..] {
            let e = &self.entries[i];
            let need = e.local_offset + LOCAL_HEADER_LEN as u64 + e.name_len as u64;
            if need <= start + LOCAL_BATCH && need > end {
                end = need;
            } else if need > start + LOCAL_BATCH {
                break;
            }
        }
        if end > self.total {
            return Err("truncated archive: a local header runs past the end".to_string());
        }
        self.phase = Phase::Locals;
        self.want = Some((start, end - start));
        Ok(())
    }

    fn on_locals(&mut self, w: &Window) -> Result<(), String> {
        while self.next_local < self.order.len() {
            let i = self.order[self.next_local];
            let (lo, name_len, size) = {
                let e = &self.entries[i];
                (e.local_offset, e.name_len, e.size)
            };
            if lo + LOCAL_HEADER_LEN as u64 + name_len as u64 > w.end() {
                break; // belongs to the next window
            }
            let name = self.entries[i].name.clone();
            if w.u32(lo)? != SIG_LOCAL {
                return Err(format!("entry {name:?} has a bad local header signature"));
            }
            if w.u16(lo + 8)? != 0 {
                return Err(format!("entry {name:?} is compressed in its local header"));
            }
            let l_name_len = w.u16(lo + 26)? as u64;
            let l_extra_len = w.u16(lo + 28)? as u64;
            if l_name_len != name_len as u64
                || w.slice(lo + LOCAL_HEADER_LEN as u64, name_len)? != name.as_bytes()
            {
                return Err(format!(
                    "entry {name:?} does not match its local header name"
                ));
            }
            let data_start = lo + LOCAL_HEADER_LEN as u64 + l_name_len + l_extra_len;
            let data_end = data_start
                .checked_add(size)
                .ok_or_else(|| format!("entry {name:?} overflows the archive"))?;
            if data_end > self.total {
                return Err(format!(
                    "truncated archive: entry {name:?} needs bytes {data_start}..{data_end} of {}",
                    self.total
                ));
            }
            self.entries[i].data_start = Some(data_start);
            self.next_local += 1;
        }
        self.request_locals()
    }

    fn ready_entry(&self, name: &str) -> Result<&RangeEntry, String> {
        if self.phase != Phase::Ready {
            return Err("this archive is not parsed yet".to_string());
        }
        let i = *self
            .index
            .get(name)
            .ok_or_else(|| format!("bundle has no entry {name:?}"))?;
        Ok(&self.entries[i])
    }

    pub fn names(&self) -> Vec<&str> {
        self.entries.iter().map(|e| e.name.as_str()).collect()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn contains(&self, name: &str) -> bool {
        self.index.contains_key(name)
    }

    /// Where one entry's payload lives in the file: (offset, length). The
    /// caller slices its own File/Blob there — the bytes never enter wasm.
    pub fn entry_range(&self, name: &str) -> Result<(u64, u64), String> {
        let e = self.ready_entry(name)?;
        let start = e
            .data_start
            .ok_or_else(|| format!("entry {name:?} has no resolved payload"))?;
        Ok((start, e.size))
    }

    /// CRC-32 check the bytes the caller read for `name`. The size must match
    /// the directory exactly, so a short read is an error rather than a
    /// silently truncated photograph.
    pub fn verify(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        let e = self.ready_entry(name)?;
        if bytes.len() as u64 != e.size {
            return Err(format!(
                "entry {name:?} is {} bytes in the archive but {} were read",
                e.size,
                bytes.len()
            ));
        }
        let actual = crc32(bytes);
        if actual != e.crc {
            return Err(format!(
                "entry {name:?} is corrupt: CRC-32 is {actual:08x}, the archive says {:08x}",
                e.crc
            ));
        }
        Ok(())
    }
}

// -- sessions ----------------------------------------------------------------
//
// wasm32-unknown-unknown is single-threaded, so a thread-local registry gives
// interior mutability without locks, exactly like the image registry in lib.rs.
// Writers and readers share one handle space: a handle is either, never both,
// and the JS side never has to know which kind it holds.

thread_local! {
    static WRITERS: RefCell<HashMap<u32, BundleWriter>> = RefCell::new(HashMap::new());
    static READERS: RefCell<HashMap<u32, BundleReader>> = RefCell::new(HashMap::new());
    static RANGES: RefCell<HashMap<u32, RangeReader>> = RefCell::new(HashMap::new());
    static NEXT_SESSION: Cell<u32> = const { Cell::new(1) };
}

fn next_session() -> u32 {
    NEXT_SESSION.with(|n| {
        let h = n.get();
        n.set(h.wrapping_add(1).max(1));
        h
    })
}

pub fn session_begin() -> u32 {
    let h = next_session();
    WRITERS.with(|w| w.borrow_mut().insert(h, BundleWriter::new()));
    h
}

pub fn session_add(session: u32, name: &str, data: &[u8]) -> Result<(), String> {
    WRITERS.with(|w| {
        let mut map = w.borrow_mut();
        let writer = map
            .get_mut(&session)
            .ok_or_else(|| format!("bundle session {session} is not open for writing"))?;
        writer.add(name, data)
    })
}

pub fn session_bytes_written(session: u32) -> Result<u64, String> {
    WRITERS.with(|w| {
        w.borrow()
            .get(&session)
            .map(|writer| writer.bytes_written())
            .ok_or_else(|| format!("bundle session {session} is not open for writing"))
    })
}

/// Move up to `max_bytes` of finished archive prefix out of the writer.
pub fn session_drain(session: u32, max_bytes: usize) -> Result<Vec<u8>, String> {
    WRITERS.with(|w| {
        let mut map = w.borrow_mut();
        let writer = map
            .get_mut(&session)
            .ok_or_else(|| format!("bundle session {session} is not open for writing"))?;
        Ok(writer.drain(max_bytes))
    })
}

pub fn session_finish(session: u32) -> Result<Vec<u8>, String> {
    let writer = WRITERS
        .with(|w| w.borrow_mut().remove(&session))
        .ok_or_else(|| format!("bundle session {session} is not open for writing"))?;
    Ok(writer.finish())
}

pub fn session_abort(session: u32) {
    WRITERS.with(|w| {
        w.borrow_mut().remove(&session);
    });
}

pub fn session_open(data: &[u8]) -> Result<u32, String> {
    let reader = BundleReader::parse(data.to_vec())?;
    let h = next_session();
    READERS.with(|r| r.borrow_mut().insert(h, reader));
    Ok(h)
}

pub fn session_names_json(session: u32) -> Result<String, String> {
    let from_memory = READERS.with(|r| {
        r.borrow()
            .get(&session)
            .map(|reader| serde_json::to_string(&reader.names()))
    });
    let json = match from_memory {
        Some(v) => v,
        None => RANGES
            .with(|r| {
                r.borrow()
                    .get(&session)
                    .map(|reader| serde_json::to_string(&reader.names()))
            })
            .ok_or_else(|| format!("bundle session {session} is not open for reading"))?,
    };
    json.map_err(|e| format!("entry names could not be serialized: {e}"))
}

// -- range-reader sessions ---------------------------------------------------

fn with_range<T>(
    session: u32,
    f: impl FnOnce(&mut RangeReader) -> Result<T, String>,
) -> Result<T, String> {
    RANGES.with(|r| {
        let mut map = r.borrow_mut();
        let reader = map
            .get_mut(&session)
            .ok_or_else(|| format!("bundle session {session} is not open as a range reader"))?;
        f(reader)
    })
}

/// Open a range-backed read session over a file of `total_len` bytes.
pub fn session_open_size(total_len: u64) -> Result<u32, String> {
    let reader = RangeReader::new(total_len)?;
    let h = next_session();
    RANGES.with(|r| r.borrow_mut().insert(h, reader));
    Ok(h)
}

/// The next byte range the parser needs, as JSON `{"offset":n,"length":n}`, or
/// `null` once the archive is parsed.
pub fn session_need_json(session: u32) -> Result<String, String> {
    with_range(session, |r| {
        Ok(match r.need() {
            Some((offset, length)) => format!("{{\"offset\":{offset},\"length\":{length}}}"),
            None => "null".to_string(),
        })
    })
}

/// Feed the requested range. Returns true once the archive is parsed.
pub fn session_feed(session: u32, offset: u64, bytes: &[u8]) -> Result<bool, String> {
    with_range(session, |r| r.feed(offset, bytes))
}

/// Where an entry's payload lives, as JSON `{"offset":n,"length":n}`.
pub fn session_entry_range_json(session: u32, name: &str) -> Result<String, String> {
    with_range(session, |r| {
        let (offset, length) = r.entry_range(name)?;
        Ok(format!("{{\"offset\":{offset},\"length\":{length}}}"))
    })
}

/// CRC-32 verify bytes the caller read for one entry.
pub fn session_verify(session: u32, name: &str, bytes: &[u8]) -> Result<(), String> {
    with_range(session, |r| r.verify(name, bytes))
}

pub fn session_read(session: u32, name: &str) -> Result<Vec<u8>, String> {
    READERS.with(|r| {
        let map = r.borrow();
        let reader = map
            .get(&session)
            .ok_or_else(|| format!("bundle session {session} is not open for reading"))?;
        reader.read(name)
    })
}

pub fn session_close(session: u32) {
    READERS.with(|r| {
        r.borrow_mut().remove(&session);
    });
    RANGES.with(|r| {
        r.borrow_mut().remove(&session);
    });
}

/// Open write and read sessions, for leak checks in tests and in the app's
/// teardown path. Range readers count as readers.
pub fn session_counts() -> (usize, usize) {
    (
        WRITERS.with(|w| w.borrow().len()),
        READERS.with(|r| r.borrow().len()) + RANGES.with(|r| r.borrow().len()),
    )
}

// -- wasm API ----------------------------------------------------------------

/// Begin writing a `.lumiere` bundle; returns a session handle.
#[wasm_bindgen]
pub fn bundle_begin() -> u32 {
    session_begin()
}

/// Append one stored entry. Names are POSIX-style relative paths
/// (`thumbs/<id>.jpg`); absolute names, `..`, backslashes, control characters
/// and duplicates are refused.
#[wasm_bindgen]
pub fn bundle_add(session: u32, name: &str, data: &[u8]) -> Result<(), JsError> {
    session_add(session, name, data).map_err(|e| JsError::new(&e))
}

/// Archive bytes written so far, drained ones included — progress without a
/// second accounting path. Saturates at `u32::MAX`; use
/// [`bundle_total_bytes`] for an archive that can pass 4 GB.
#[wasm_bindgen]
pub fn bundle_size(session: u32) -> Result<u32, JsError> {
    session_bytes_written(session)
        .map(|v| v.min(u32::MAX as u64) as u32)
        .map_err(|e| JsError::new(&e))
}

/// Archive bytes written so far as an f64 — exact up to 2^53, so a 20 GB
/// catalog reports real progress.
#[wasm_bindgen]
pub fn bundle_total_bytes(session: u32) -> Result<f64, JsError> {
    session_bytes_written(session)
        .map(|v| v as f64)
        .map_err(|e| JsError::new(&e))
}

/// Move up to `max_bytes` of finished archive prefix out of the writer. The
/// bytes leave wasm memory: the caller must keep every drained chunk, in order,
/// and append what [`bundle_finish`] returns at the end. A writer that is
/// drained after every entry never holds more than one entry.
#[wasm_bindgen]
pub fn bundle_drain(session: u32, max_bytes: u32) -> Result<Vec<u8>, JsError> {
    session_drain(session, max_bytes as usize).map_err(|e| JsError::new(&e))
}

/// Close the archive and hand over its bytes. The session is consumed.
#[wasm_bindgen]
pub fn bundle_finish(session: u32) -> Result<Vec<u8>, JsError> {
    session_finish(session).map_err(|e| JsError::new(&e))
}

/// Discard a write session and its buffer (cancelled export).
#[wasm_bindgen]
pub fn bundle_abort(session: u32) {
    session_abort(session);
}

/// Parse an archive from memory; returns a read session handle. Fails with a
/// description of what is wrong rather than accepting a damaged archive.
#[wasm_bindgen]
pub fn bundle_open(data: &[u8]) -> Result<u32, JsError> {
    session_open(data).map_err(|e| JsError::new(&e))
}

/// Entry names of an open archive as a JSON array of strings.
#[wasm_bindgen]
pub fn bundle_entry_names(session: u32) -> Result<String, JsError> {
    session_names_json(session).map_err(|e| JsError::new(&e))
}

/// Bytes of one entry, CRC-verified.
#[wasm_bindgen]
pub fn bundle_read(session: u32, name: &str) -> Result<Vec<u8>, JsError> {
    session_read(session, name).map_err(|e| JsError::new(&e))
}

/// Open a range-backed read session over a file of `total_len` bytes (an f64
/// so a JS `File.size` past 4 GB survives the boundary). Nothing is read here:
/// the caller drives the parse with [`bundle_need`] and [`bundle_feed`], so the
/// archive is never resident in wasm memory.
#[wasm_bindgen]
pub fn bundle_open_size(total_len: f64) -> Result<u32, JsError> {
    if !total_len.is_finite() || total_len < 0.0 || total_len.fract() != 0.0 {
        return Err(JsError::new(&format!(
            "archive length {total_len} is not a whole number of bytes"
        )));
    }
    if total_len > 9_007_199_254_740_991.0 {
        return Err(JsError::new(
            "archive length is past the exact integer range",
        ));
    }
    session_open_size(total_len as u64).map_err(|e| JsError::new(&e))
}

/// The byte range the parser needs next as JSON `{"offset":n,"length":n}`, or
/// `null` when the archive is parsed and entries can be read.
#[wasm_bindgen]
pub fn bundle_need(session: u32) -> Result<String, JsError> {
    session_need_json(session).map_err(|e| JsError::new(&e))
}

/// Feed exactly the range [`bundle_need`] asked for. Returns true once the
/// archive is parsed. Any other range, a short read or a hostile archive is an
/// error, never a panic.
#[wasm_bindgen]
pub fn bundle_feed(session: u32, offset: f64, bytes: &[u8]) -> Result<bool, JsError> {
    if !offset.is_finite() || offset < 0.0 || offset.fract() != 0.0 {
        return Err(JsError::new(&format!(
            "archive offset {offset} is not a whole number of bytes"
        )));
    }
    session_feed(session, offset as u64, bytes).map_err(|e| JsError::new(&e))
}

/// Where one entry's payload lives in the file, as JSON
/// `{"offset":n,"length":n}`. The caller slices its own File/Blob there; the
/// payload never enters wasm memory.
#[wasm_bindgen]
pub fn bundle_entry_range(session: u32, name: &str) -> Result<String, JsError> {
    session_entry_range_json(session, name).map_err(|e| JsError::new(&e))
}

/// CRC-32 verify the bytes the caller read for one entry. A wrong length or a
/// wrong CRC is an error: an entry is either intact or refused.
#[wasm_bindgen]
pub fn bundle_verify(session: u32, name: &str, bytes: &[u8]) -> Result<(), JsError> {
    session_verify(session, name, bytes).map_err(|e| JsError::new(&e))
}

/// Open bundle sessions, writers plus readers — a leak check the app's own
/// tests and the JS selftests can assert on.
#[wasm_bindgen]
pub fn bundle_open_sessions() -> u32 {
    let (w, r) = session_counts();
    (w + r) as u32
}

/// Release a read session (in-memory or range-backed) and its buffers.
#[wasm_bindgen]
pub fn bundle_close(session: u32) {
    session_close(session);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_matches_known_vectors() {
        // The canonical ZIP/PNG CRC-32 check values.
        assert_eq!(crc32(b""), 0x0000_0000);
        assert_eq!(crc32(b"123456789"), 0xcbf4_3926);
        assert_eq!(
            crc32(b"The quick brown fox jumps over the lazy dog"),
            0x414f_a339
        );
    }

    #[test]
    fn names_are_checked() {
        assert!(check_name("catalog.json").is_ok());
        assert!(check_name("originals/IMG_0001.CR2").is_ok());
        assert!(
            check_name("thumbs/").unwrap(),
            "trailing slash = directory marker"
        );
        assert!(check_name("").is_err());
        assert!(check_name("/etc/passwd").is_err());
        assert!(check_name("../escape").is_err());
        assert!(check_name("a/../../b").is_err());
        assert!(check_name("a//b").is_err());
        assert!(check_name("a\\b").is_err());
        assert!(check_name("a\u{7}b").is_err());
        assert!(check_name(&"x".repeat(MAX_ENTRY_NAME + 1)).is_err());
    }

    #[test]
    fn writer_rejects_bad_entries() {
        let mut w = BundleWriter::new();
        assert!(w.add("catalog.json", b"{}").is_ok());
        assert!(w.add("catalog.json", b"{}").is_err(), "duplicate name");
        assert!(w.add("../evil", b"x").is_err());
        assert!(
            w.add("thumbs/", b"").is_err(),
            "directories are not entries"
        );
        assert_eq!(w.entry_count(), 1);
    }
}
