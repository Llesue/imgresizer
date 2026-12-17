//! Extract an embedded preview/thumbnail (JPEG) from JPEG EXIF/Photoshop
//! metadata or from TIFF metadata (Photoshop image resource 1036, EXIF IFD1 /
//! JPEGInterchangeFormat, secondary reduced-resolution IFDs).
//!
//! The web worker feeds a prefix of the file here before doing a full decode.
//! Everything is bounds-checked against the prefix buffer; failures simply
//! return `None` and callers fall back to the normal decode path.

use std::collections::VecDeque;

const MAX_IFD_ENTRIES: u64 = 1024;
const MAX_IFDS: usize = 16;
const MAX_THUMB_BYTES: usize = 4 * 1024 * 1024;
const MAX_THUMB_SIDE: u32 = 4096;

pub struct EmbeddedThumb {
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub orientation: u32,
    pub source: &'static str,
}

pub fn extract(input: &[u8]) -> Option<EmbeddedThumb> {
    if input.len() >= 3 && input[0] == 0xFF && input[1] == 0xD8 && input[2] == 0xFF {
        return extract_from_jpeg(input);
    }
    if TiffReader::looks_like_tiff(input) {
        return extract_from_tiff(input).and_then(|r| r.thumb);
    }
    None
}

fn extract_from_jpeg(input: &[u8]) -> Option<EmbeddedThumb> {
    let mut pos = 2usize;
    let mut orientation = 1u32;
    let mut orientation_seen = false;
    let mut thumb: Option<EmbeddedThumb> = None;
    let mut thumb_needs_main_orientation = false;

    while pos + 2 <= input.len() {
        if input[pos] != 0xFF {
            break;
        }
        pos += 1;
        while pos < input.len() && input[pos] == 0xFF {
            pos += 1;
        }
        if pos >= input.len() {
            break;
        }
        let marker = input[pos];
        pos += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if pos + 2 > input.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([input[pos], input[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > input.len() {
            break;
        }
        let payload = &input[pos + 2..pos + seg_len];
        if marker == 0xE1 && payload.starts_with(b"Exif\0\0") {
            if let Some(res) = extract_from_tiff(&payload[6..]) {
                if !orientation_seen {
                    if let Some(o) = res.orientation {
                        if (1..=8).contains(&o) {
                            orientation = o;
                            orientation_seen = true;
                        }
                    }
                }
                if thumb.is_none() {
                    if let Some(t) = res.thumb {
                        // extract_from_tiff already resolved the thumbnail's
                        // own IFD orientation (falling back to IFD0).
                        thumb = Some(t);
                        thumb_needs_main_orientation = false;
                    }
                }
            }
        } else if marker == 0xED && payload.starts_with(b"Photoshop 3.0\0") {
            if thumb.is_none() {
                if let Some(jpg) = parse_photoshop_resources(&payload[14..]) {
                    thumb = make_thumb(jpg, 1, "photoshop");
                    thumb_needs_main_orientation = thumb.is_some();
                }
            }
        }
        pos += seg_len;
    }

    if let Some(mut t) = thumb {
        if thumb_needs_main_orientation {
            t.orientation = orientation;
        }
        Some(t)
    } else {
        None
    }
}

struct TiffExtract {
    thumb: Option<EmbeddedThumb>,
    orientation: Option<u32>,
}

fn extract_from_tiff(data: &[u8]) -> Option<TiffExtract> {
    let reader = TiffReader::new(data)?;
    let first_offset = reader.first_ifd_offset()?;
    let primary = reader.ifd(first_offset)?;
    let orientation = primary
        .orientation
        .filter(|v| (1..=8).contains(v));
    let orientation_val = orientation.unwrap_or(1);
    let main_w = primary.width.unwrap_or(0);
    let main_h = primary.height.unwrap_or(0);

    if let Some(thumb) = candidate_from_ifd(&reader, &primary, true, orientation_val, main_w, main_h) {
        return Some(TiffExtract {
            thumb: Some(thumb),
            orientation,
        });
    }

    let mut queue = VecDeque::new();
    let mut visited = Vec::new();
    visited.push(first_offset);
    if let Some(next) = primary.next_ifd {
        queue.push_back(next);
    }
    for sub in &primary.sub_ifds {
        queue.push_back(*sub);
    }
    if let Some(exif) = primary.exif_ifd {
        queue.push_back(exif);
    }

    while let Some(offset) = queue.pop_front() {
        if offset == 0 || visited.contains(&offset) || visited.len() >= MAX_IFDS {
            continue;
        }
        visited.push(offset);
        let Some(ifd) = reader.ifd(offset) else {
            continue;
        };
        if let Some(thumb) =
            candidate_from_ifd(&reader, &ifd, false, orientation_val, main_w, main_h)
        {
            return Some(TiffExtract {
                thumb: Some(thumb),
                orientation,
            });
        }
        if let Some(next) = ifd.next_ifd {
            queue.push_back(next);
        }
        for sub in &ifd.sub_ifds {
            queue.push_back(*sub);
        }
        if let Some(exif) = ifd.exif_ifd {
            queue.push_back(exif);
        }
    }

    Some(TiffExtract {
        thumb: None,
        orientation,
    })
}

fn candidate_from_ifd(
    reader: &TiffReader<'_>,
    ifd: &IfdInfo,
    is_primary: bool,
    orientation: u32,
    main_w: u32,
    main_h: u32,
) -> Option<EmbeddedThumb> {
    // A secondary IFD explicitly marked as a full-size page (NewSubfileType
    // bit 0 clear) is another document page, not a reduced thumbnail.
    if !is_primary {
        if let Some(st) = ifd.subfile_type {
            if (st & 1) == 0 {
                return None;
            }
        }
    }
    let thumb_orientation = ifd
        .orientation
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(orientation);
    if let (Some(off), Some(len)) = (ifd.jpeg_offset, ifd.jpeg_len) {
        if len > 0 && len <= MAX_THUMB_BYTES as u64 {
            if let Some(slice) = slice_at(reader.data, off, len) {
                if let Some(t) = make_thumb(slice.to_vec(), thumb_orientation, "exif") {
                    return Some(t);
                }
            }
        }
    }
    if let Some((off, len)) = ifd.photoshop {
        if let Some(slice) = slice_at(reader.data, off as u64, len as u64) {
            if let Some(jpg) = parse_photoshop_resources(slice) {
                if let Some(t) = make_thumb(jpg, thumb_orientation, "photoshop") {
                    return Some(t);
                }
            }
        }
    }
    if !is_primary && ifd.strip_offsets.len() == 1 && !ifd.strip_counts.is_empty() {
        let off = ifd.strip_offsets[0];
        let len = ifd.strip_counts[0];
        if len > 0 && len <= MAX_THUMB_BYTES as u64 {
            if let Some(slice) = slice_at(reader.data, off, len) {
                if slice.starts_with(&[0xFF, 0xD8, 0xFF]) {
                    if let Some(t) = make_thumb(slice.to_vec(), thumb_orientation, "ifd") {
                        let (disp_w, disp_h) = if (5..=8).contains(&orientation) {
                            (main_h, main_w)
                        } else {
                            (main_w, main_h)
                        };
                        // Compare display-space dimensions: both the main
                        // image and the thumbnail may carry their own EXIF
                        // orientation.
                        let (thumb_w, thumb_h) = if (5..=8).contains(&thumb_orientation) {
                            (t.height, t.width)
                        } else {
                            (t.width, t.height)
                        };
                        let fits = (disp_w == 0 || thumb_w <= disp_w)
                            && (disp_h == 0 || thumb_h <= disp_h);
                        if fits {
                            return Some(t);
                        }
                    }
                }
            }
        }
    }
    None
}

fn make_thumb(mut bytes: Vec<u8>, orientation: u32, source: &'static str) -> Option<EmbeddedThumb> {
    if bytes.len() < 4 || bytes.len() > MAX_THUMB_BYTES {
        return None;
    }
    if bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    if let Some(end) = find_jpeg_end(&bytes) {
        bytes.truncate(end);
    } else {
        return None;
    }
    let (width, height) = jpeg_dimensions(&bytes)?;
    if width == 0 || height == 0 || width > MAX_THUMB_SIDE || height > MAX_THUMB_SIDE {
        return None;
    }
    Some(EmbeddedThumb {
        bytes,
        width,
        height,
        orientation: if (1..=8).contains(&orientation) {
            orientation
        } else {
            1
        },
        source,
    })
}

fn find_jpeg_end(data: &[u8]) -> Option<usize> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    'markers: while i < data.len() {
        if data[i] != 0xFF {
            return None;
        }
        while i < data.len() && data[i] == 0xFF {
            i += 1;
        }
        if i >= data.len() {
            return None;
        }
        let marker = data[i];
        i += 1;
        if marker == 0xD9 {
            return Some(i);
        }
        if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > data.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([data[i], data[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > data.len() {
            return None;
        }
        i += seg_len;
        if marker == 0xDA {
            // Entropy-coded scan: skip stuffed bytes (FF 00) and restart
            // markers (FF D0..D7). The next real marker resumes the marker
            // parser, so FF D9 inside APP/COM segment payloads never ends the
            // JPEG early.
            loop {
                if i >= data.len() {
                    return None;
                }
                if data[i] != 0xFF {
                    i += 1;
                    continue;
                }
                let marker_pos = i;
                while i < data.len() && data[i] == 0xFF {
                    i += 1;
                }
                if i >= data.len() {
                    return None;
                }
                let next = data[i];
                if next == 0x00 || (0xD0..=0xD7).contains(&next) {
                    i += 1;
                    continue;
                }
                i = marker_pos;
                continue 'markers;
            }
        }
    }
    None
}

fn jpeg_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 4 || data[0] != 0xFF || data[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    while i + 4 <= data.len() {
        if data[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < data.len() && data[i] == 0xFF {
            i += 1;
        }
        if i >= data.len() {
            break;
        }
        let marker = data[i];
        i += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > data.len() {
            break;
        }
        let len = u16::from_be_bytes([data[i], data[i + 1]]) as usize;
        if len < 2 || i + len > data.len() {
            break;
        }
        let is_sof = (0xC0..=0xC3).contains(&marker)
            || (0xC5..=0xC7).contains(&marker)
            || (0xC9..=0xCB).contains(&marker)
            || (0xCD..=0xCF).contains(&marker);
        if is_sof && len >= 7 {
            let height = u16::from_be_bytes([data[i + 3], data[i + 4]]) as u32;
            let width = u16::from_be_bytes([data[i + 5], data[i + 6]]) as u32;
            if width > 0 && height > 0 {
                return Some((width, height));
            }
        }
        i += len;
    }
    None
}

fn slice_at(data: &[u8], offset: u64, len: u64) -> Option<&[u8]> {
    let off = usize::try_from(offset).ok()?;
    let len = usize::try_from(len).ok()?;
    let end = off.checked_add(len)?;
    if end > data.len() {
        return None;
    }
    Some(&data[off..end])
}

pub fn scan_photoshop_thumbnail(data: &[u8]) -> Option<EmbeddedThumb> {
    let mut pos = 0usize;
    while pos + 12 <= data.len() {
        let rel = find_bytes(&data[pos..], b"8BIM")?;
        pos += rel;
        if let Some(jpg) = parse_photoshop_resources(&data[pos..]) {
            if let Some(t) = make_thumb(jpg, 1, "photoshop") {
                return Some(t);
            }
        }
        pos += 4;
    }
    None
}

fn parse_photoshop_resources(mut data: &[u8]) -> Option<Vec<u8>> {
    if data.starts_with(b"Photoshop 3.0\0") {
        data = &data[14..];
    }
    let mut pos = 0usize;
    let mut steps = 0usize;
    while pos + 12 <= data.len() && steps < 512 {
        if &data[pos..pos + 4] != b"8BIM" {
            // Allow a small gap before the first resource (some Adobe writers
            // include padding), but don't scan arbitrarily.
            if steps == 0 {
                if let Some(rel) = find_bytes(&data[pos + 1..], b"8BIM") {
                    pos = pos + 1 + rel;
                    continue;
                }
            }
            break;
        }
        let id = u16::from_be_bytes([data[pos + 4], data[pos + 5]]);
        let name_len = data[pos + 6] as usize;
        let name_field = 1 + name_len;
        let name_padded = (name_field + 1) & !1;
        let Some(mut p) = pos.checked_add(6 + name_padded) else {
            break;
        };
        if p + 4 > data.len() {
            break;
        }
        let size = u32::from_be_bytes([data[p], data[p + 1], data[p + 2], data[p + 3]]) as usize;
        p += 4;
        let Some(end) = p.checked_add(size) else {
            break;
        };
        if end > data.len() {
            break;
        }
        if id == 1036 || id == 1033 {
            if let Some(jpg) = extract_jpeg_from_resource(&data[p..end]) {
                return Some(jpg);
            }
        }
        pos = if end % 2 == 1 { end + 1 } else { end };
        steps += 1;
    }
    None
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn extract_jpeg_from_resource(block: &[u8]) -> Option<Vec<u8>> {
    // Photoshop thumbnail resource: 24/28-byte header followed by JFIF data.
    // Scan a small prefix for a JPEG SOI instead of trusting one header size.
    let scan = block.len().min(4096);
    for i in 0..scan.saturating_sub(3) {
        if block[i] == 0xFF && block[i + 1] == 0xD8 && block[i + 2] == 0xFF {
            // Stop at the JPEG EOI marker (marker-aware, so FF D9 inside a
            // segment payload is not mistaken for the end) instead of copying
            // arbitrary trailing Photoshop resource bytes.
            let tail = &block[i..];
            let end = find_jpeg_end(tail).unwrap_or(tail.len()).min(MAX_THUMB_BYTES);
            if end < 4 { continue; }
            let candidate = tail[..end].to_vec();
            if jpeg_dimensions(&candidate).is_some() {
                return Some(candidate);
            }
        }
    }
    None
}

struct TiffReader<'a> {
    data: &'a [u8],
    little: bool,
    bigtiff: bool,
}

struct IfdInfo {
    width: Option<u32>,
    height: Option<u32>,
    orientation: Option<u32>,
    subfile_type: Option<u64>,
    jpeg_offset: Option<u64>,
    jpeg_len: Option<u64>,
    photoshop: Option<(usize, usize)>,
    strip_offsets: Vec<u64>,
    strip_counts: Vec<u64>,
    exif_ifd: Option<u64>,
    sub_ifds: Vec<u64>,
    next_ifd: Option<u64>,
}

impl<'a> TiffReader<'a> {
    fn looks_like_tiff(data: &[u8]) -> bool {
        matches!(
            data.get(0..4),
            Some([b'I', b'I', 42, 0])
                | Some([b'M', b'M', 0, 42])
                | Some([b'I', b'I', 43, 0])
                | Some([b'M', b'M', 0, 43])
        )
    }

    fn new(data: &'a [u8]) -> Option<Self> {
        if data.len() < 8 {
            return None;
        }
        let little = match &data[0..2] {
            b"II" => true,
            b"MM" => false,
            _ => return None,
        };
        let version = match little {
            true => u16::from_le_bytes([data[2], data[3]]),
            false => u16::from_be_bytes([data[2], data[3]]),
        };
        match version {
            42 => Some(TiffReader {
                data,
                little,
                bigtiff: false,
            }),
            43 => Some(TiffReader {
                data,
                little,
                bigtiff: true,
            }),
            _ => None,
        }
    }

    fn first_ifd_offset(&self) -> Option<u64> {
        if self.bigtiff {
            if self.data.len() < 16 {
                return None;
            }
            let offset_size = match self.little {
                true => u16::from_le_bytes([self.data[4], self.data[5]]),
                false => u16::from_be_bytes([self.data[4], self.data[5]]),
            };
            if offset_size != 8 {
                return None;
            }
            self.u64_at(8)
        } else {
            self.u32_at(4).map(u64::from)
        }
    }

    fn u16_at(&self, off: usize) -> Option<u16> {
        let b = self.data.get(off..off + 2)?;
        Some(if self.little {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        })
    }

    fn u32_at(&self, off: usize) -> Option<u32> {
        let b = self.data.get(off..off + 4)?;
        Some(if self.little {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    }

    fn u64_at(&self, off: usize) -> Option<u64> {
        let b = self.data.get(off..off + 8)?;
        let arr = [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]];
        Some(if self.little {
            u64::from_le_bytes(arr)
        } else {
            u64::from_be_bytes(arr)
        })
    }

    fn ifd(&self, offset: u64) -> Option<IfdInfo> {
        let off = usize::try_from(offset).ok()?;
        if off >= self.data.len() {
            return None;
        }
        let (count, entries_off, entry_size) = if self.bigtiff {
            let count = self.u64_at(off)?;
            let entries_off = off.checked_add(8)?;
            (count, entries_off, 20usize)
        } else {
            let count = u64::from(self.u16_at(off)?);
            let entries_off = off.checked_add(2)?;
            (count, entries_off, 12usize)
        };
        if count > MAX_IFD_ENTRIES {
            return None;
        }
        let entries_end = entries_off.checked_add((count as usize).checked_mul(entry_size)?)?;
        if entries_end > self.data.len() {
            return None;
        }
        let next_ifd = if self.bigtiff {
            self.u64_at(entries_end).and_then(|v| if v == 0 { None } else { Some(v) })
        } else {
            self.u32_at(entries_end)
                .map(u64::from)
                .and_then(|v| if v == 0 { None } else { Some(v) })
        };

        let mut info = IfdInfo {
            width: None,
            height: None,
            orientation: None,
            subfile_type: None,
            jpeg_offset: None,
            jpeg_len: None,
            photoshop: None,
            strip_offsets: Vec::new(),
            strip_counts: Vec::new(),
            exif_ifd: None,
            sub_ifds: Vec::new(),
            next_ifd,
        };

        for i in 0..count as usize {
            let e = entries_off + i * entry_size;
            let tag = self.u16_at(e)?;
            let typ = self.u16_at(e + 2)?;
            let count_v = if self.bigtiff {
                self.u64_at(e + 4)?
            } else {
                u64::from(self.u32_at(e + 4)?)
            };
            let inline_size = if self.bigtiff { 8usize } else { 4usize };
            let value_field = e + if self.bigtiff { 12 } else { 8 };
            let Some(ts) = type_size(typ) else {
                continue;
            };
            let Some(total) = count_v.checked_mul(ts) else {
                continue;
            };
            let (data_off, bytes_len) = if total <= inline_size as u64 {
                (value_field, total as usize)
            } else {
                let raw_off = if self.bigtiff {
                    self.u64_at(value_field)?
                } else {
                    u64::from(self.u32_at(value_field)?)
                };
                let off_usize = usize::try_from(raw_off).ok()?;
                if off_usize.checked_add(usize::try_from(total).ok()?)? > self.data.len() {
                    continue;
                }
                (off_usize, usize::try_from(total).ok()?)
            };
            if data_off.checked_add(bytes_len)? > self.data.len() {
                continue;
            }
            let bytes = &self.data[data_off..data_off + bytes_len];
            match tag {
                254 => info.subfile_type = self.first_numeric(bytes, typ, count_v),
                256 => info.width = self.first_numeric(bytes, typ, count_v).and_then(|v| u32::try_from(v).ok()),
                257 => info.height = self.first_numeric(bytes, typ, count_v).and_then(|v| u32::try_from(v).ok()),
                274 => {
                    info.orientation = self
                        .first_numeric(bytes, typ, count_v)
                        .and_then(|v| u32::try_from(v).ok())
                        .filter(|v| (1..=8).contains(v));
                }
                513 => info.jpeg_offset = self.first_numeric(bytes, typ, count_v),
                514 => info.jpeg_len = self.first_numeric(bytes, typ, count_v),
                273 => info.strip_offsets = self.numeric_list(bytes, typ, count_v, 16),
                279 => info.strip_counts = self.numeric_list(bytes, typ, count_v, 16),
                330 => info.sub_ifds = self.numeric_list(bytes, typ, count_v, 16),
                34665 => info.exif_ifd = self.first_numeric(bytes, typ, count_v),
                34377 => info.photoshop = Some((data_off, bytes_len)),
                _ => {}
            }
        }
        Some(info)
    }

    fn first_numeric(&self, bytes: &[u8], typ: u16, count: u64) -> Option<u64> {
        self.numeric_list(bytes, typ, count, 1).into_iter().next()
    }

    fn numeric_list(&self, bytes: &[u8], typ: u16, count: u64, max: usize) -> Vec<u64> {
        let count = usize::try_from(count).unwrap_or(usize::MAX).min(max);
        if count == 0 {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(count);
        for i in 0..count {
            let v = match typ {
                1 | 7 => bytes.get(i).map(|&b| u64::from(b)),
                3 => {
                    let s = i * 2;
                    if s + 2 > bytes.len() {
                        None
                    } else {
                        Some(u64::from(if self.little {
                            u16::from_le_bytes([bytes[s], bytes[s + 1]])
                        } else {
                            u16::from_be_bytes([bytes[s], bytes[s + 1]])
                        }))
                    }
                }
                4 | 13 => {
                    let s = i * 4;
                    if s + 4 > bytes.len() {
                        None
                    } else {
                        Some(u64::from(if self.little {
                            u32::from_le_bytes([bytes[s], bytes[s + 1], bytes[s + 2], bytes[s + 3]])
                        } else {
                            u32::from_be_bytes([bytes[s], bytes[s + 1], bytes[s + 2], bytes[s + 3]])
                        }))
                    }
                }
                16 | 18 => {
                    let s = i * 8;
                    if s + 8 > bytes.len() {
                        None
                    } else {
                        let arr = [
                            bytes[s],
                            bytes[s + 1],
                            bytes[s + 2],
                            bytes[s + 3],
                            bytes[s + 4],
                            bytes[s + 5],
                            bytes[s + 6],
                            bytes[s + 7],
                        ];
                        Some(if self.little {
                            u64::from_le_bytes(arr)
                        } else {
                            u64::from_be_bytes(arr)
                        })
                    }
                }
                _ => None,
            };
            match v {
                Some(val) => out.push(val),
                None => break,
            }
        }
        out
    }
}

fn type_size(typ: u16) -> Option<u64> {
    match typ {
        1 | 2 | 6 | 7 => Some(1), // BYTE/ASCII/SBYTE/UNDEFINED
        3 | 8 => Some(2),         // SHORT/SSHORT
        4 | 9 | 11 | 13 => Some(4),
        5 | 10 | 12 => Some(8),
        16 | 17 | 18 => Some(8), // LONG8/SLONG8/IFD8
        _ => None,
    }
}
