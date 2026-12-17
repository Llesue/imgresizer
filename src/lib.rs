use std::io::Cursor;
use std::slice;

use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{IntoImageView, PixelType, ResizeOptions, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat, RgbImage};
use libjpeg_turbo_rs::{compress as turbo_jpeg_compress, PixelFormat, Subsampling};
use moxcms::{ColorProfile, DataColorSpace, Layout, TransformOptions};
use serde_json::{json, Value};

mod embedded_thumb;
mod jpeg_roi;
mod jpeg_scaled;
mod tile_bundle;
mod tiff_stream;

/// Hard cap on decoded pixels. A 100 MP image is ~400 MB as RGBA8, which is
/// already close to what a browser tab comfortably handles.
pub(crate) const MAX_PIXELS: u64 = 100_000_000;
/// Hard cap on output pixels (not raw input pixels) for the streaming TIFF
/// pipeline: a huge TIFF can be downscaled without ever materialising 100+ MP.
pub(crate) const MAX_OUTPUT_PIXELS: u64 = 100_000_000;

/// Structured core failure. `code` is a stable identifier localised by the
/// web UI; `message` is a Chinese fallback for tests / logs; `args` carries
/// template values (e.g. dimension numbers or an unsupported format kind).
pub struct CoreError {
    pub code: &'static str,
    pub message: String,
    pub args: Value,
}

impl CoreError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        CoreError {
            code,
            message: message.into(),
            args: json!({}),
        }
    }

    pub fn with_args(mut self, args: Value) -> Self {
        self.args = args;
        self
    }

    pub fn to_meta(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("ok".to_string(), Value::Bool(false));
        map.insert("error".to_string(), Value::String(self.message.clone()));
        map.insert("errorCode".to_string(), Value::String(self.code.to_string()));
        map.insert("errorArgs".to_string(), self.args.clone());
        Value::Object(map)
    }
}

static mut RESULT_META: Vec<u8> = Vec::new();
static mut RESULT_PAYLOAD: Vec<u8> = Vec::new();

// ---------------------------------------------------------------------------
// Raw WASM ABI
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len);
    let ptr = v.as_mut_ptr();
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    unsafe {
        let _ = Vec::from_raw_parts(ptr, len, len);
    }
}

#[no_mangle]
pub extern "C" fn result_meta_ptr() -> *const u8 {
    unsafe { (*std::ptr::addr_of!(RESULT_META)).as_ptr() }
}

#[no_mangle]
pub extern "C" fn result_meta_len() -> usize {
    unsafe { (*std::ptr::addr_of!(RESULT_META)).len() }
}

#[no_mangle]
pub extern "C" fn result_payload_ptr() -> *const u8 {
    unsafe { (*std::ptr::addr_of!(RESULT_PAYLOAD)).as_ptr() }
}

#[no_mangle]
pub extern "C" fn result_payload_len() -> usize {
    unsafe { (*std::ptr::addr_of!(RESULT_PAYLOAD)).len() }
}

/// Inspect an image header (first ~256 KB is enough). Result metadata and
/// payload are stored in separate buffers to avoid copying large payloads.
#[no_mangle]
pub extern "C" fn inspect(ptr: *const u8, len: usize) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let meta = inspect_inner(input);
    set_result(&meta, Vec::new());
    0
}

/// Read and export EXIF metadata as JSON (all standard fields, no MakerNote).
/// The whole file buffer is passed in; result is stored in RESULT.
#[no_mangle]
pub extern "C" fn exif(ptr: *const u8, len: usize) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let meta = exif_inner(input);
    set_result(&meta, Vec::new());
    0
}

/// Extract an embedded preview/thumbnail JPEG from a JPEG or TIFF header
/// prefix. Result protocol is the same as inspect/process: meta JSON + payload.
#[no_mangle]
pub extern "C" fn thumbnail(ptr: *const u8, len: usize) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    match embedded_thumb::extract(input) {
        Some(t) => {
            let meta = json!({
                "ok": true,
                "format": "jpeg",
                "width": t.width,
                "height": t.height,
                "orientation": t.orientation,
                "source": t.source
            });
            set_result(&meta, t.bytes);
        }
        None => {
            let meta = json!({ "ok": false, "error": "未找到内置缩略图", "errorCode": "no_embedded_thumbnail" });
            set_result(&meta, Vec::new());
        }
    }
    0
}

/// Scan a raw tail/metadata slice for a Photoshop thumbnail resource.
#[no_mangle]
pub extern "C" fn photoshop_thumbnail(ptr: *const u8, len: usize) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    match embedded_thumb::scan_photoshop_thumbnail(input) {
        Some(t) => {
            let meta = json!({
                "ok": true,
                "format": "jpeg",
                "width": t.width,
                "height": t.height,
                "orientation": t.orientation,
                "source": t.source
            });
            set_result(&meta, t.bytes);
        }
        None => {
            let meta = json!({ "ok": false, "error": "未找到内置缩略图", "errorCode": "no_embedded_thumbnail" });
            set_result(&meta, Vec::new());
        }
    }
    0
}

/// Process an image. Input buffer layout:
/// [options_len u32][options JSON][image bytes]
#[no_mangle]
pub extern "C" fn process(ptr: *const u8, len: usize) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let (meta, payload) = process_inner(input);
    set_result(&meta, payload);
    0
}

/// Build a high-resolution tile bundle for the persistent lightbox tile cache.
/// Input layout matches `process`: [opts_len u32][opts JSON][image bytes].
/// Options: `{ "tileSize": 1024, "quality": 85 }`.
#[no_mangle]
pub extern "C" fn tiles(ptr: *const u8, len: usize) -> u32 {
    tiles_common(ptr, len, None, None)
}

#[no_mangle]
pub extern "C" fn tiles_reset() -> u32 {
    jpeg_scaled::reset_tile_session();
    0
}

/// Prepare the persistent tile session for the current file. JPEG decodes
/// once into WASM memory; TIFF stays streaming (no decode yet).
#[no_mangle]
pub extern "C" fn tiles_decode_session(ptr: *const u8, len: usize) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    jpeg_scaled::reset_tile_session();
    let result = match parse_tiles_args(input) {
        Ok((tile_size, quality, image_bytes)) => {
            if tiff_stream::is_tiff_magic(image_bytes) {
                Ok(json!({ "ok": true, "format": "tiff" }))
            } else if jpeg_scaled::is_jpeg_magic(image_bytes) {
                jpeg_scaled::open_tile_session(image_bytes, tile_size, quality)
            } else {
                Err(CoreError::new(
                    "tile_unsupported",
                    "此格式暂不支持高分辨率瓦片缓存",
                ))
            }
        }
        Err(e) => Err(e),
    };
    match result {
        Ok(meta) => set_result(&meta, Vec::new()),
        Err(e) => set_result(&e.to_meta(), Vec::new()),
    }
    0
}

/// Build only tile rows [ty_start, ty_end) (full tile width). Retained for
/// callers that predate rectangular tile requests; new callers should use
/// `tiles_range_rect`.
#[no_mangle]
pub extern "C" fn tiles_range(ptr: *const u8, len: usize, ty_start: u32, ty_end: u32) -> u32 {
    tiles_range_common(ptr, len, Some((ty_start, ty_end)), None)
}

/// Build only tiles intersecting `[ty_start, ty_end)` rows and
/// `[tx_start, tx_end)` columns (JPEG session / upright strip TIFF; other
/// layouts fall back to a full bundle flagged with `range_full_bundle`).
#[no_mangle]
pub extern "C" fn tiles_range_rect(
    ptr: *const u8,
    len: usize,
    ty_start: u32,
    ty_end: u32,
    tx_start: u32,
    tx_end: u32,
) -> u32 {
    tiles_range_common(
        ptr,
        len,
        Some((ty_start, ty_end)),
        Some((tx_start, tx_end)),
    )
}

fn tiles_range_common(
    ptr: *const u8,
    len: usize,
    row_range: Option<(u32, u32)>,
    col_range: Option<(u32, u32)>,
) -> u32 {
    if jpeg_scaled::has_tile_session() {
        match jpeg_scaled::tile_session_rect(row_range, col_range) {
            Ok(bundle) => {
                let meta = bundle.to_meta();
                set_result(&meta, bundle.payload);
            }
            Err(e) => set_result(&e.to_meta(), Vec::new()),
        }
        return 0;
    }
    // Without an open JPEG tile session, JPEG input must be rejected so
    // callers do not accidentally decode all tiles when they asked for one
    // band. TIFF keeps streaming from the supplied buffer; generic rasters
    // return a full bundle flagged with range_full_bundle.
    if ptr.is_null() || len == 0 {
        let e = CoreError::new("tile_session_required", "瓦片会话尚未打开");
        set_result(&e.to_meta(), Vec::new());
        return 0;
    }
    let input = unsafe { slice::from_raw_parts(ptr, len) };
    match parse_tiles_args(input) {
        Err(e) => {
            set_result(&e.to_meta(), Vec::new());
            return 0;
        }
        Ok((_, _, image_bytes)) => {
            if jpeg_scaled::is_jpeg_magic(image_bytes) {
                let e = CoreError::new("tile_session_required", "瓦片会话尚未打开");
                set_result(&e.to_meta(), Vec::new());
                return 0;
            }
        }
    }
    tiles_common(ptr, len, row_range, col_range)
}

fn parse_tiles_args(input: &[u8]) -> Result<(u32, u8, &[u8]), CoreError> {
    if input.len() < 4 {
        return Err(CoreError::new("invalid_input", "输入数据不完整"));
    }
    let opts_len = u32::from_le_bytes([input[0], input[1], input[2], input[3]]) as usize;
    let opts_end = match 4usize.checked_add(opts_len) {
        Some(v) if v <= input.len() => v,
        _ => return Err(CoreError::new("invalid_input", "参数数据不完整")),
    };
    let v: Value = serde_json::from_slice(&input[4..opts_end])
        .map_err(|e| CoreError::new("invalid_options", format!("参数解析失败：{e}")))?;
    if !v.is_object() {
        return Err(CoreError::new("invalid_options", "参数必须是 JSON 对象"));
    }
    let tile_size = match v.get("tileSize") {
        Some(x) => x.as_u64().ok_or_else(|| CoreError::new("invalid_options", "tileSize 必须是整数"))?,
        None => 1024,
    };
    if tile_size == 0 || tile_size > u32::MAX as u64 {
        return Err(CoreError::new("invalid_options", "tileSize 超出范围"));
    }
    let tile_size = (tile_size as u32).clamp(64, 2048);
    let quality = match v.get("quality") {
        Some(x) => x.as_u64().ok_or_else(|| CoreError::new("invalid_options", "quality 必须是整数"))?,
        None => 85,
    };
    if quality < 1 || quality > 100 {
        return Err(CoreError::new("invalid_options", "quality 必须在 1 到 100 之间"));
    }
    let quality = quality as u8;
    let image_bytes = &input[opts_end..];
    if image_bytes.is_empty() {
        return Err(CoreError::new("empty", "图片为空"));
    }
    Ok((tile_size, quality, image_bytes))
}

fn tiles_common(
    ptr: *const u8,
    len: usize,
    row_range: Option<(u32, u32)>,
    col_range: Option<(u32, u32)>,
) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let (tile_size, quality, image_bytes) = match parse_tiles_args(input) {
        Ok(v) => v,
        Err(e) => {
            set_result(&e.to_meta(), Vec::new());
            return 0;
        }
    };
    if let Some((a, b)) = row_range {
        if a >= b {
            let e = CoreError::new("invalid_range", "无效的瓦片范围");
            set_result(&e.to_meta(), Vec::new());
            return 0;
        }
    }
    if let Some((a, b)) = col_range {
        if a >= b {
            let e = CoreError::new("invalid_range", "无效的瓦片范围");
            set_result(&e.to_meta(), Vec::new());
            return 0;
        }
    }
    let has_range = row_range.is_some() || col_range.is_some();
    let result = if tiff_stream::is_tiff_magic(image_bytes) {
        tiff_stream::process_tiff_tiles_range(image_bytes, tile_size, quality, row_range, col_range)
    } else if jpeg_scaled::is_jpeg_magic(image_bytes) {
        jpeg_scaled::jpeg_tiles(image_bytes, tile_size, quality)
    } else {
        // Generic raster fallback (PNG / WebP / GIF / BMP). Dimensions are
        // checked before decoding, and ICC/orientation handling matches the
        // normal process path so previews and tiles share the same colours.
        (|| -> Result<tile_bundle::TileBundle, CoreError> {
            let decoded = decode_raster_oriented_srgb(image_bytes)?;
            let (ow, oh) = (decoded.img.width(), decoded.img.height());
            if ow == 0 || oh == 0 {
                return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
            }
            let mut bundle =
                tile_bundle::TileBundle::from_dynamic_image(decoded.img, ow, oh, tile_size, quality)
                    .map_err(|e| CoreError::new("encode_failed", format!("瓦片编码失败：{e}")))?;
            if has_range {
                bundle.range_full_bundle = true;
            }
            Ok(bundle)
        })()
    };
    match result {
        Ok(bundle) => {
            let meta = bundle.to_meta();
            set_result(&meta, bundle.payload);
        }
        Err(e) => set_result(&e.to_meta(), Vec::new()),
    }
    0
}

fn set_result(meta: &Value, payload: Vec<u8>) {
    let meta_bytes = serde_json::to_vec(meta)
        .unwrap_or_else(|_| br#"{"ok":false,"error":"failed to serialize result"}"#.to_vec());
    unsafe {
        *std::ptr::addr_of_mut!(RESULT_META) = meta_bytes;
        *std::ptr::addr_of_mut!(RESULT_PAYLOAD) = payload;
    }
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

enum Sniffed {
    Image(ImageFormat),
    Tiff,
    Unsupported(&'static str),
    Unknown,
}

fn sniff_input(input: &[u8]) -> Sniffed {
    if input.len() >= 3 && input[0] == 0xFF && input[1] == 0xD8 && input[2] == 0xFF {
        return Sniffed::Image(ImageFormat::Jpeg);
    }
    if input.len() >= 4 && input[0..4] == [0x89, 0x50, 0x4E, 0x47] {
        return Sniffed::Image(ImageFormat::Png);
    }
    if input.len() >= 4 && &input[0..4] == b"GIF8" {
        return Sniffed::Image(ImageFormat::Gif);
    }
    if input.len() >= 12 && &input[0..4] == b"RIFF" && &input[8..12] == b"WEBP" {
        return Sniffed::Image(ImageFormat::WebP);
    }
    if input.len() >= 2 && &input[0..2] == b"BM" {
        return Sniffed::Image(ImageFormat::Bmp);
    }
    if tiff_stream::is_tiff_magic(input) {
        return Sniffed::Tiff;
    }
    if input.starts_with(b"8BPS") {
        return Sniffed::Unsupported("psd");
    }
    if input.len() >= 12 && &input[4..8] == b"ftyp" {
        let brand = &input[8..12];
        let heif = matches!(
            brand,
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"mif1" | b"msf1" | b"avif" | b"avis"
        );
        return Sniffed::Unsupported(if heif { "heif" } else { "isobmff" });
    }
    if input.starts_with(b"%PDF-") {
        return Sniffed::Unsupported("pdf");
    }
    if input.starts_with(b"PK\x03\x04")
        || input.starts_with(b"PK\x05\x06")
        || input.starts_with(b"PK\x07\x08")
        || input.starts_with(b"Rar!\x1a\x07")
        || input.starts_with(b"7z\xbc\xaf\x27\x1c")
        || input.starts_with(&[0x1F, 0x8B])
        || input.starts_with(b"BZh")
        || input.starts_with(&[0xFD, 0x37, 0x7A, 0x58, 0x5A, 0x00])
    {
        return Sniffed::Unsupported("archive");
    }
    if input.starts_with(&[0xFF, 0xFE]) || input.starts_with(&[0xFE, 0xFF]) {
        return Sniffed::Unsupported("text");
    }
    let body = input.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(input);
    let mut start = 0;
    while start < body.len() && body[start].is_ascii_whitespace() {
        start += 1;
    }
    if let Ok(text) = std::str::from_utf8(&body[start..]) {
        if text.chars().all(|c| c.is_whitespace() || !c.is_control()) {
            let head: String = text.chars().take(4096).collect();
            if head.to_ascii_lowercase().contains("<svg") {
                return Sniffed::Unsupported("svg");
            }
            return Sniffed::Unsupported("text");
        }
    }
    Sniffed::Unknown
}

fn unsupported_message(kind: &str) -> (&'static str, Value) {
    match kind {
        "psd" => (
            "暂不支持 PSD 文件，请先转换为 JPG / PNG / TIFF",
            json!({ "kind": "psd" }),
        ),
        "heif" => (
            "暂不支持 HEIC / AVIF 文件，请先转换为 JPG / PNG / TIFF",
            json!({ "kind": "heif" }),
        ),
        "isobmff" => (
            "暂不支持此容器格式，请先转换为 JPG / PNG / TIFF",
            json!({ "kind": "isobmff" }),
        ),
        "pdf" => ("这是 PDF 文档，不是图片", json!({ "kind": "pdf" })),
        "archive" => ("这是压缩包，不是图片", json!({ "kind": "archive" })),
        "svg" => (
            "暂不支持 SVG 矢量图，请先转换为 JPG / PNG / TIFF",
            json!({ "kind": "svg" }),
        ),
        _ => ("这是文本文件，不是图片", json!({ "kind": "text" })),
    }
}

fn inspect_error(code: &'static str, message: &str, args: Value) -> Value {
    CoreError::new(code, message).with_args(args).to_meta()
}

fn inspect_retry_error(code: &'static str, message: &str, args: Value) -> Value {
    let mut v = inspect_error(code, message, args);
    if let Value::Object(ref mut map) = v {
        map.insert("retry".to_string(), Value::Bool(true));
    }
    v
}

/// Detect JPEG progressive (SOF2/6/10/14) without decoding pixels.
/// The second value reports whether a real SOF marker was reached, so a
/// truncated prefix is not misreported as "baseline".
fn jpeg_progressive_status(input: &[u8]) -> (bool, bool) {
    if input.len() < 4 || input[0] != 0xFF || input[1] != 0xD8 {
        return (false, false);
    }
    let mut i = 2usize;
    while i + 3 < input.len() {
        if input[i] != 0xFF {
            i += 1;
            continue;
        }
        while i < input.len() && input[i] == 0xFF {
            i += 1;
        }
        if i >= input.len() { return (false, false); }
        let marker = input[i];
        i += 1;
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD9).contains(&marker) {
            if marker == 0xD9 { return (false, false); }
            continue;
        }
        if i + 2 > input.len() { return (false, false); }
        let len = u16::from_be_bytes([input[i], input[i + 1]]) as usize;
        if len < 2 || i + len > input.len() { return (false, false); }
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            return (matches!(marker, 0xC2 | 0xC6 | 0xCA | 0xCE), true);
        }
        if marker == 0xDA { return (false, false); }
        i += len;
    }
    (false, false)
}

fn inspect_ok(format: &str, raw_w: u32, raw_h: u32, orientation: u32) -> Value {
    let (width, height) = if (5..=8).contains(&orientation) {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };
    json!({
        "ok": true,
        "format": format,
        "width": width,
        "height": height,
        "orientation": orientation,
        "pixels": width as u64 * height as u64
    })
}

fn inspect_inner(input: &[u8]) -> Value {
    if input.is_empty() {
        return inspect_error("empty", "图片为空", json!({}));
    }
    match sniff_input(input) {
        Sniffed::Tiff => match tiff_stream::inspect_tiff(input) {
            Ok((raw_w, raw_h, orientation)) => inspect_ok("tiff", raw_w, raw_h, orientation),
            Err(detail) => inspect_retry_error(
                "header_truncated",
                "图片头部信息不完整或已损坏",
                json!({ "detail": detail }),
            ),
        },
        Sniffed::Image(format) => {
            let reader = image::ImageReader::with_format(Cursor::new(input), format);
            match reader.into_dimensions() {
                Ok((raw_w, raw_h)) => {
                    let orientation = read_orientation(input);
                    let mut meta = inspect_ok(format_name(format), raw_w, raw_h, orientation);
                    if format == ImageFormat::Jpeg {
                        if let Value::Object(ref mut map) = meta {
                            let (progressive, known) = jpeg_progressive_status(input);
                            map.insert("progressive".to_string(), Value::Bool(progressive));
                            map.insert("progressiveKnown".to_string(), Value::Bool(known));
                        }
                    }
                    meta
                }
                Err(e) => inspect_retry_error(
                    "header_truncated",
                    "图片头部信息不完整或已损坏",
                    json!({ "detail": e.to_string() }),
                ),
            }
        }
        Sniffed::Unsupported(kind) => {
            let (message, args) = unsupported_message(kind);
            inspect_error("unsupported_format", message, args)
        }
        Sniffed::Unknown => {
            inspect_error("unknown_format", "无法识别的图片格式", json!({}))
        }
    }
}

fn error_meta(message: &str) -> Value {
    json!({ "ok": false, "error": message })
}

// ---------------------------------------------------------------------------
// EXIF export
// ---------------------------------------------------------------------------

fn exif_inner(input: &[u8]) -> Value {
    if input.is_empty() {
        return error_meta("图片为空");
    }
    let data = match exif::Reader::new().read_from_container(&mut Cursor::new(input)) {
        Ok(d) => d,
        Err(e) => {
            return json!({
                "ok": true,
                "present": false,
                "reason": format!("{e}"),
                "fields": [],
                "skippedMakerNote": false
            });
        }
    };
    let mut fields: Vec<Value> = Vec::new();
    let mut skipped_maker = false;
    for f in data.fields() {
        if f.tag == exif::Tag::MakerNote {
            skipped_maker = true;
            continue;
        }
        let value = format_exif_field(&data, f);
        if value.is_empty() {
            continue;
        }
        fields.push(json!({
            "id": f.tag.number(),
            "tag": f.tag.to_string(),
            "ifd": f.ifd_num.index(),
            "value": value,
        }));
    }
    // Human-friendly decimal GPS coordinates (derived from the rational fields).
    if let Some(v) = gps_decimal(&data, exif::Tag::GPSLatitude, exif::Tag::GPSLatitudeRef, 'N', 'S') {
        fields.push(json!({ "id": 90001, "tag": "GPSLatitudeDecimal", "ifd": 0, "value": v }));
    }
    if let Some(v) = gps_decimal(&data, exif::Tag::GPSLongitude, exif::Tag::GPSLongitudeRef, 'E', 'W') {
        fields.push(json!({ "id": 90002, "tag": "GPSLongitudeDecimal", "ifd": 0, "value": v }));
    }
    json!({
        "ok": true,
        "present": true,
        "fields": fields,
        "skippedMakerNote": skipped_maker,
        "byteOrder": if data.little_endian() { "little" } else { "big" }
    })
}

fn format_exif_field(data: &exif::Exif, f: &exif::Field) -> String {
    let raw = match &f.value {
        exif::Value::Ascii(list) => {
            let parts: Vec<String> = list
                .iter()
                .map(|bytes| {
                    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
                    String::from_utf8_lossy(&bytes[..end])
                        .trim_matches(|c: char| c == '\0' || c.is_whitespace())
                        .to_string()
                })
                .filter(|s| !s.is_empty())
                .collect();
            parts.join(" / ")
        }
        exif::Value::Undefined(bytes, _) if f.tag == exif::Tag::UserComment => {
            decode_user_comment(bytes)
        }
        exif::Value::Undefined(bytes, _) => {
            let s = f.display_value().with_unit(data).to_string();
            if s.is_empty() {
                hex_preview(bytes)
            } else {
                s
            }
        }
        _ => f.display_value().with_unit(data).to_string(),
    };
    truncate_exif_value(&raw, 260)
}

fn decode_user_comment(bytes: &[u8]) -> String {
    if bytes.len() >= 8 {
        let prefix = &bytes[..8];
        let rest = &bytes[8..];
        if prefix.starts_with(b"ASCII") {
            let end = rest.iter().position(|&b| b == 0).unwrap_or(rest.len());
            // Empty ASCII payloads must not fall through and decode the
            // "ASCII" prefix itself as the comment text.
            return String::from_utf8_lossy(&rest[..end]).trim().to_string();
        } else if prefix.starts_with(b"UNICODE") {
            // UCS-2/UTF-16 comments carry an optional BOM; support both endian
            // orders instead of assuming UTF-16BE.
            let body = if rest.starts_with(&[0xFF, 0xFE]) || rest.starts_with(&[0xFE, 0xFF]) { &rest[2..] } else { rest };
            let le = rest.starts_with(&[0xFF, 0xFE]);
            let mut units: Vec<u16> = body
                .chunks_exact(2)
                .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
                .take_while(|&u| u != 0)
                .collect();
            if units.first() == Some(&0xFEFF) {
                units.remove(0);
            }
            return String::from_utf16_lossy(&units).trim().to_string();
        }
    }
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    let text = String::from_utf8_lossy(&bytes[..end]).trim().to_string();
    if text.is_empty() {
        hex_preview(&bytes[..bytes.len().min(48)])
    } else {
        text
    }
}

fn hex_preview(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let shown = bytes.len().min(32);
    let mut s = String::from("0x");
    for b in &bytes[..shown] {
        s.push_str(&format!("{b:02x}"));
    }
    if bytes.len() > shown {
        s.push('…');
    }
    s
}

fn truncate_exif_value(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out.trim().to_string()
}

fn gps_decimal(
    data: &exif::Exif,
    coord_tag: exif::Tag,
    ref_tag: exif::Tag,
    positive: char,
    negative: char,
) -> Option<String> {
    let coord = data.get_field(coord_tag, exif::In::PRIMARY)?;
    let vals: Vec<f64> = match &coord.value {
        exif::Value::Rational(v) if v.len() >= 3 => v[..3]
            .iter()
            .map(|r| if r.denom == 0 { 0.0 } else { r.num as f64 / r.denom as f64 })
            .collect(),
        _ => return None,
    };
    let mut dec = vals[0] + vals[1] / 60.0 + vals[2] / 3600.0;
    let reference = data
        .get_field(ref_tag, exif::In::PRIMARY)
        .and_then(|f| match &f.value {
            exif::Value::Ascii(list) => list
                .first()
                .and_then(|s| s.first().copied())
                .map(|b| (b as char).to_ascii_uppercase()),
            _ => None,
        });
    if reference == Some(negative) {
        dec = -dec;
    }
    let ref_char = reference.unwrap_or(positive);
    let suffix = if reference == Some(negative) || reference == Some(positive) {
        format!(" {ref_char}")
    } else {
        String::new()
    };
    Some(format!("{dec:.6}°{suffix}"))
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

pub(crate) struct ProcessOptions {
    pub(crate) mode: String,
    pub(crate) value: f64,
    pub(crate) width: Option<u32>,
    pub(crate) height: Option<u32>,
    pub(crate) format: String,
    pub(crate) quality: u8,
    pub(crate) background: [u8; 3],
    pub(crate) no_upscale: bool,
    pub(crate) png_compression: String,
}

fn invalid_option(msg: impl Into<String>) -> CoreError {
    CoreError::new("invalid_options", msg)
}

fn parse_options(bytes: &[u8]) -> Result<ProcessOptions, CoreError> {
    let v: Value = serde_json::from_slice(bytes)
        .map_err(|e| invalid_option(format!("参数解析失败：{e}")))?;
    if !v.is_object() {
        return Err(invalid_option("参数必须是 JSON 对象"));
    }
    let mode = match v.get("mode") {
        Some(x) => x.as_str().ok_or_else(|| invalid_option("mode 必须是字符串"))?.to_string(),
        None => "none".to_string(),
    };
    if !matches!(
        mode.as_str(),
        "none" | "short_edge" | "long_edge" | "fit" | "percent"
    ) {
        return Err(CoreError::new(
            "invalid_options",
            format!("未知的缩放模式：{mode}"),
        ));
    }
    let value = match v.get("value") {
        Some(x) => x.as_f64().ok_or_else(|| invalid_option("value 必须是数字"))?,
        None => 0.0,
    };
    let parse_dim = |key: &str| -> Result<Option<u32>, CoreError> {
        match v.get(key) {
            None => Ok(None),
            Some(x) => {
                let n = x.as_u64().ok_or_else(|| invalid_option(format!("{key} 必须是正整数")))?;
                if n == 0 || n > u32::MAX as u64 {
                    return Err(invalid_option(format!("{key} 必须在 1 到 4294967295 之间")));
                }
                Ok(Some(n as u32))
            }
        }
    };
    let width = parse_dim("width")?;
    let height = parse_dim("height")?;
    if mode == "fit" && width.is_none() && height.is_none() {
        return Err(CoreError::new(
            "invalid_options",
            "限定框模式至少需要宽度或高度",
        ));
    }
    if matches!(mode.as_str(), "short_edge" | "long_edge") && value < 1.0 {
        return Err(CoreError::new(
            "invalid_options",
            "目标像素必须大于 0",
        ));
    }
    if matches!(mode.as_str(), "short_edge" | "long_edge" | "fit" | "percent") && value > 100_000.0 {
        return Err(CoreError::new(
            "invalid_options",
            "目标像素不能超过 100000",
        ));
    }
    if mode == "percent" && (value <= 0.0 || value > 1000.0) {
        return Err(CoreError::new(
            "invalid_options",
            "缩放百分比必须在 0 到 1000 之间",
        ));
    }
    let format = v
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("keep")
        .to_string();
    if !matches!(format.as_str(), "keep" | "jpeg" | "png" | "webp") {
        return Err(CoreError::new(
            "invalid_options",
            format!("未知的输出格式：{format}"),
        ));
    }
    let quality = match v.get("quality") {
        Some(x) => {
            let q = x.as_u64().ok_or_else(|| invalid_option("quality 必须是 1 到 100 的整数"))?;
            if q < 1 || q > 100 {
                return Err(invalid_option("quality 必须在 1 到 100 之间"));
            }
            q as u8
        }
        None => 82,
    };
    let background = match v.get("background") {
        None => [255, 255, 255],
        Some(x) => {
            let arr = x.as_array().ok_or_else(|| invalid_option("background 必须是 3 个数字的数组"))?;
            if arr.len() != 3 {
                return Err(invalid_option("background 必须是 3 个数字的数组"));
            }
            let mut out = [255u8; 3];
            for (i, item) in arr.iter().enumerate() {
                let n = item.as_u64().ok_or_else(|| invalid_option("background 分量必须是 0 到 255 的整数"))?;
                if n > 255 {
                    return Err(invalid_option("background 分量必须在 0 到 255 之间"));
                }
                out[i] = n as u8;
            }
            out
        }
    };
    let no_upscale = match v.get("noUpscale") {
        Some(x) => x.as_bool().ok_or_else(|| invalid_option("noUpscale 必须是布尔值"))?,
        None => true,
    };
    let png_compression = match v.get("pngCompression") {
        Some(x) => x.as_str().ok_or_else(|| invalid_option("pngCompression 必须是字符串"))?.to_string(),
        None => "default".to_string(),
    };
    if !matches!(png_compression.as_str(), "default" | "fast" | "best") {
        return Err(CoreError::new(
            "invalid_options",
            format!("未知的 PNG 压缩档位：{png_compression}"),
        ));
    }
    Ok(ProcessOptions {
        mode,
        value,
        width,
        height,
        format,
        quality,
        background,
        no_upscale,
        png_compression,
    })
}

// ---------------------------------------------------------------------------
// Process
// ---------------------------------------------------------------------------

fn process_inner(input: &[u8]) -> (Value, Vec<u8>) {
    if input.len() < 4 {
        return (
            CoreError::new("invalid_input", "输入数据不完整").to_meta(),
            Vec::new(),
        );
    }
    let opts_len = u32::from_le_bytes([input[0], input[1], input[2], input[3]]) as usize;
    let opts_end = match 4usize.checked_add(opts_len) {
        Some(v) if v <= input.len() => v,
        _ => {
            return (
                CoreError::new("invalid_input", "参数数据不完整").to_meta(),
                Vec::new(),
            );
        }
    };
    let opts = match parse_options(&input[4..opts_end]) {
        Ok(o) => o,
        Err(e) => return (e.to_meta(), Vec::new()),
    };
    let image_bytes = &input[opts_end..];
    if image_bytes.is_empty() {
        return (CoreError::new("empty", "图片为空").to_meta(), Vec::new());
    }

    match run_pipeline(image_bytes, &opts) {
        Ok((meta, payload)) => (meta, payload),
        Err(e) => (e.to_meta(), Vec::new()),
    }
}

pub(crate) struct RasterDecoded {
    pub img: DynamicImage,
    pub format: ImageFormat,
    pub orientation: u32,
}

/// Decode a generic raster image (PNG / WebP / GIF / BMP and JPEG fallback)
/// after checking dimensions, applying EXIF orientation and converting any
/// embedded Rgb/Gray ICC profile to sRGB. ICC transforms run at the source
/// bit depth (8 or 16 bit) before the result is normalised to 8-bit for
/// resizing/tiling.
pub(crate) fn decode_raster_oriented_srgb(image_bytes: &[u8]) -> Result<RasterDecoded, CoreError> {
    let reader = image::ImageReader::new(Cursor::new(image_bytes))
        .with_guessed_format()
        .map_err(|e| {
            let detail = e.to_string();
            CoreError::new("read_header_failed", format!("读取图片头失败：{detail}"))
                .with_args(json!({ "detail": detail }))
        })?;
    let input_format = reader
        .format()
        .ok_or_else(|| CoreError::new("unknown_format", "无法识别的图片格式"))?;
    let (raw_w, raw_h) = reader.into_dimensions().map_err(|e| {
        let detail = e.to_string();
        CoreError::new("read_dimensions_failed", format!("读取图片尺寸失败：{detail}"))
            .with_args(json!({ "detail": detail }))
    })?;
    if raw_w == 0 || raw_h == 0 {
        return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
    }
    if raw_w as u64 * raw_h as u64 > MAX_PIXELS {
        let mp = (raw_w as f64 * raw_h as f64 / 1_000_000.0).round();
        return Err(
            CoreError::new(
                "too_large",
                format!("图片像素过大（约 {mp:.0} MP），浏览器版单张上限约 100 MP"),
            )
            .with_args(json!({ "mp": mp as u64 })),
        );
    }

    let mut decoder = image::ImageReader::with_format(Cursor::new(image_bytes), input_format)
        .into_decoder()
        .map_err(|e| {
            let detail = e.to_string();
            CoreError::new("decode_failed", format!("解码失败：{detail}"))
                .with_args(json!({ "detail": detail }))
        })?;
    let icc_profile = decoder.icc_profile().ok().flatten();
    let mut img = DynamicImage::from_decoder(decoder).map_err(|e| {
        let detail = e.to_string();
        CoreError::new("decode_failed", format!("解码失败：{detail}"))
            .with_args(json!({ "detail": detail }))
    })?;
    let orientation = read_orientation(image_bytes);
    img = apply_orientation(img, orientation);
    if let Some(profile) = icc_profile.as_deref() {
        img = apply_icc_profile_to_srgb(img, profile);
    }
    img = normalize_to_8bit(img);
    Ok(RasterDecoded {
        img,
        format: input_format,
        orientation,
    })
}

fn run_pipeline(
    image_bytes: &[u8],
    opts: &ProcessOptions,
) -> Result<(Value, Vec<u8>), CoreError> {
    // Streaming TIFF path: handles huge TIFFs without allocating full RGBA.
    if tiff_stream::is_tiff_magic(image_bytes) {
        match tiff_stream::process_tiff(image_bytes, opts)? {
            tiff_stream::TiffOutcome::Done { meta, payload } => return Ok((meta, payload)),
            tiff_stream::TiffOutcome::Fallback => {}
        }
    }
    // DCT-scaled JPEG path: decodes huge JPEGs near the target resolution
    // instead of materialising full 200-300 MP pixel buffers.
    if jpeg_scaled::is_jpeg_magic(image_bytes) {
        match jpeg_scaled::process_jpeg(image_bytes, opts)? {
            jpeg_scaled::JpegOutcome::Done { meta, payload } => return Ok((meta, payload)),
            jpeg_scaled::JpegOutcome::Fallback => {}
        }
    }

    // 1-2. Identify dimensions, decode, apply EXIF orientation and convert
    // any embedded ICC profile to sRGB at the source bit depth.
    let decoded = decode_raster_oriented_srgb(image_bytes)?;
    let input_format = decoded.format;
    let orientation = decoded.orientation;
    let mut img = decoded.img;

    let (in_w, in_h) = (img.width(), img.height());

    // 3. Resize (Lanczos3, alpha-aware). Never upscale unless asked.
    let (out_w, out_h) = compute_dims(in_w, in_h, opts);
    if out_w as u64 * out_h as u64 > MAX_OUTPUT_PIXELS {
        let mp = (out_w as f64 * out_h as f64 / 1_000_000.0).round();
        return Err(
            CoreError::new(
                "output_too_large",
                format!("输出尺寸 {out_w}×{out_h}（约 {mp:.0} MP）超过浏览器版 100 MP 上限，请设置更小的目标尺寸"),
            )
            .with_args(json!({ "w": out_w, "h": out_h, "mp": mp as u64 })),
        );
    }
    let resized = (out_w, out_h) != (in_w, in_h);
    if resized {
        img = resize_image(img, out_w, out_h)?;
    }
    let in_fmt = format_name(input_format);
    finalize_image(
        img, in_fmt, orientation, opts, in_w, in_h, out_w, out_h, resized,
    )
}

pub(crate) fn resize_image(
    img: DynamicImage,
    out_w: u32,
    out_h: u32,
) -> Result<DynamicImage, CoreError> {
    let pixel_type = img
        .pixel_type()
        .ok_or_else(|| CoreError::new("decode_failed", "不支持的像素类型"))?;
    let mut dst = FirImage::new(out_w, out_h, pixel_type);
    let mut resizer = Resizer::new();
    resizer
        .resize(&img, &mut dst, &ResizeOptions::default())
        .map_err(|e| CoreError::new("resize_failed", format!("缩放失败：{e}")))?;
    let buffer = dst.into_vec();
    match pixel_type {
        PixelType::U8x4 => Ok(DynamicImage::ImageRgba8(
            image::RgbaImage::from_raw(out_w, out_h, buffer)
                .ok_or_else(|| CoreError::new("decode_failed", "缩放结果缓冲区异常"))?,
        )),
        PixelType::U8x3 => Ok(DynamicImage::ImageRgb8(
            RgbImage::from_raw(out_w, out_h, buffer)
                .ok_or_else(|| CoreError::new("decode_failed", "缩放结果缓冲区异常"))?,
        )),
        _ => Err(CoreError::new("decode_failed", "不支持的像素类型")),
    }
}

fn encode_jpeg_rgb(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>, CoreError> {
    let q = quality.clamp(1, 100);
    if let Ok(bytes) = turbo_jpeg_compress(
        rgb.as_raw(),
        rgb.width() as usize,
        rgb.height() as usize,
        PixelFormat::Rgb,
        q,
        Subsampling::S420,
    ) {
        return Ok(bytes);
    }
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, q);
    encoder
        .encode(rgb.as_raw(), rgb.width(), rgb.height(), ExtendedColorType::Rgb8)
        .map_err(|e| CoreError::new("encode_failed", format!("JPEG 编码失败：{e}")))?;
    Ok(out)
}

pub(crate) fn encode_png_with_level(
    data: &[u8],
    width: u32,
    height: u32,
    color: ExtendedColorType,
    level: &str,
) -> Result<Vec<u8>, String> {
    fn encode(
        data: &[u8],
        width: u32,
        height: u32,
        color: ExtendedColorType,
        compression: CompressionType,
    ) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        let encoder = PngEncoder::new_with_quality(&mut out, compression, FilterType::Adaptive);
        encoder
            .write_image(data, width, height, color)
            .map_err(|e| e.to_string())?;
        Ok(out)
    }
    match level {
        "fast" => encode(data, width, height, color, CompressionType::Fast),
        "best" => {
            // Deflate level 9 is not guaranteed to beat level 6 on every
            // image/filter combination; compare both and keep the smaller.
            let best = encode(data, width, height, color, CompressionType::Best)?;
            let default = encode(data, width, height, color, CompressionType::Default)?;
            Ok(if default.len() < best.len() { default } else { best })
        }
        _ => encode(data, width, height, color, CompressionType::Default),
    }
}

pub(crate) fn finalize_image(
    img: DynamicImage,
    in_fmt: &str,
    orientation: u32,
    opts: &ProcessOptions,
    in_w: u32,
    in_h: u32,
    out_w: u32,
    out_h: u32,
    resized: bool,
) -> Result<(Value, Vec<u8>), CoreError> {
    let out_fmt = match opts.format.as_str() {
        "jpeg" => "jpeg".to_string(),
        "png" => "png".to_string(),
        "webp" => "webp".to_string(),
        _ => match in_fmt {
            "jpeg" | "png" | "webp" => in_fmt.to_string(),
            // BMP / GIF / TIFF have no simple lossless same-format path here;
            // keep = PNG so alpha and exact pixels survive.
            _ => "png".to_string(),
        },
    };
    let (payload_kind, payload) = match out_fmt.as_str() {
        "jpeg" => {
            let rgb = flatten_to_rgb(img, opts.background);
            let out = encode_jpeg_rgb(&rgb, opts.quality)?;
            ("encoded", out)
        }
        "png" => {
            let out = encode_png_with_level(
                img.as_bytes(),
                out_w,
                out_h,
                img.color().into(),
                &opts.png_compression,
            )
            .map_err(|e| CoreError::new("encode_failed", format!("PNG 编码失败：{e}")))?;
            ("encoded", out)
        }
        "webp" => {
            // Pure-Rust WASM has no lossy WebP encoder; hand raw RGBA to the
            // worker, which uses OffscreenCanvas.convertToBlob('image/webp').
            // `into_rgba8` consumes the image without cloning an RGBA buffer.
            let rgba = img.into_rgba8();
            ("rgba", rgba.into_raw())
        }
        other => {
            return Err(CoreError::new(
                "unsupported_output",
                format!("不支持的输出格式：{other}"),
            ))
        }
    };
    let meta = json!({
        "ok": true,
        "format_in": in_fmt,
        "format_out": out_fmt,
        "width_in": in_w,
        "height_in": in_h,
        "width_out": out_w,
        "height_out": out_h,
        "orientation": orientation,
        "resized": resized,
        "payload": payload_kind,
        "quality": opts.quality,
        "error": null
    });
    Ok((meta, payload))
}

pub(crate) fn compute_dims(w: u32, h: u32, opts: &ProcessOptions) -> (u32, u32) {
    let mut nw = w as f64;
    let mut nh = h as f64;
    match opts.mode.as_str() {
        "short_edge" => {
            let short = w.min(h) as f64;
            let target = opts.value;
            if target > 0.0 && (target < short || !opts.no_upscale) {
                let s = target / short;
                nw = w as f64 * s;
                nh = h as f64 * s;
            }
        }
        "long_edge" => {
            let long = w.max(h) as f64;
            let target = opts.value;
            if target > 0.0 && (target < long || !opts.no_upscale) {
                let s = target / long;
                nw = w as f64 * s;
                nh = h as f64 * s;
            }
        }
        "fit" => {
            let bw = opts.width.unwrap_or(0) as f64;
            let bh = opts.height.unwrap_or(0) as f64;
            let sx = if bw > 0.0 { bw / w as f64 } else { f64::INFINITY };
            let sy = if bh > 0.0 { bh / h as f64 } else { f64::INFINITY };
            let s = sx.min(sy);
            if s.is_finite() && s > 0.0 && (s < 1.0 || !opts.no_upscale) {
                nw = w as f64 * s;
                nh = h as f64 * s;
            }
        }
        "percent" => {
            let s = opts.value / 100.0;
            if s > 0.0 && (s < 1.0 || !opts.no_upscale) {
                nw = w as f64 * s;
                nh = h as f64 * s;
            }
        }
        _ => {}
    }
    let nw = (nw.round().max(1.0) as u32).max(1);
    let nh = (nh.round().max(1.0) as u32).max(1);
    (nw, nh)
}

fn flatten_to_rgb(img: DynamicImage, bg: [u8; 3]) -> RgbImage {
    if !img.color().has_alpha() {
        return img.into_rgb8();
    }
    let rgba = img.into_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = RgbImage::new(w, h);
    for (dst, src) in out.pixels_mut().zip(rgba.pixels()) {
        let a = src[3] as u32;
        let inv = 255 - a;
        dst[0] = ((src[0] as u32 * a + bg[0] as u32 * inv + 127) / 255) as u8;
        dst[1] = ((src[1] as u32 * a + bg[1] as u32 * inv + 127) / 255) as u8;
        dst[2] = ((src[2] as u32 * a + bg[2] as u32 * inv + 127) / 255) as u8;
    }
    out
}

fn normalize_to_8bit(img: DynamicImage) -> DynamicImage {
    fn scale_u16(v: u16) -> u8 {
        ((v as u32 * 255 + 32767) / 65535) as u8
    }
    match img {
        DynamicImage::ImageRgb16(buf) => {
            let (w, h) = buf.dimensions();
            let mut out = Vec::with_capacity(buf.as_raw().len());
            for &v in buf.as_raw() {
                out.push(scale_u16(v));
            }
            // The loop above already visits every u16 sample; each sample
            // maps to one byte, so the result length is exactly w*h*3.
            DynamicImage::ImageRgb8(
                RgbImage::from_raw(w, h, out)
                    .unwrap_or_else(|| RgbImage::new(1, 1)),
            )
        }
        DynamicImage::ImageRgba16(buf) => {
            let (w, h) = buf.dimensions();
            let mut out = Vec::with_capacity(buf.as_raw().len());
            for &v in buf.as_raw() {
                out.push(scale_u16(v));
            }
            DynamicImage::ImageRgba8(
                image::RgbaImage::from_raw(w, h, out)
                    .unwrap_or_else(|| image::RgbaImage::new(1, 1)),
            )
        }
        other => {
            if other.color().has_alpha() {
                DynamicImage::ImageRgba8(other.into_rgba8())
            } else {
                DynamicImage::ImageRgb8(other.into_rgb8())
            }
        }
    }
}

fn icc_rgb8_transform(
    src: &ColorProfile,
    layout: Layout,
    raw: Vec<u8>,
    w: u32,
    h: u32,
    channels: usize,
) -> Result<Vec<u8>, Vec<u8>> {
    let dst = ColorProfile::new_srgb();
    let Ok(transform) = src.create_transform_8bit(
        layout,
        &dst,
        layout,
        TransformOptions::default(),
    ) else {
        return Err(raw);
    };
    let Some(row_len) = (w as usize).checked_mul(channels) else {
        return Err(raw);
    };
    let Some(total) = row_len.checked_mul(h as usize) else {
        return Err(raw);
    };
    if row_len == 0 || raw.len() < total {
        return Err(raw);
    }
    let mut out = Vec::new();
    if out.try_reserve_exact(total).is_err() {
        return Err(raw);
    }
    out.resize(total, 0u8);
    for y in 0..h as usize {
        let range = y * row_len..(y + 1) * row_len;
        if transform.transform(&raw[range.clone()], &mut out[range]).is_err() {
            return Err(raw);
        }
    }
    Ok(out)
}

fn icc_rgb16_transform(
    src: &ColorProfile,
    layout: Layout,
    raw: Vec<u16>,
    w: u32,
    h: u32,
    channels: usize,
) -> Result<Vec<u16>, Vec<u16>> {
    let dst = ColorProfile::new_srgb();
    let Ok(transform) = src.create_transform_16bit(
        layout,
        &dst,
        layout,
        TransformOptions::default(),
    ) else {
        return Err(raw);
    };
    let Some(row_len) = (w as usize).checked_mul(channels) else {
        return Err(raw);
    };
    let Some(total) = row_len.checked_mul(h as usize) else {
        return Err(raw);
    };
    if row_len == 0 || raw.len() < total {
        return Err(raw);
    }
    let mut out = Vec::new();
    if out.try_reserve_exact(total).is_err() {
        return Err(raw);
    }
    out.resize(total, 0u16);
    for y in 0..h as usize {
        let range = y * row_len..(y + 1) * row_len;
        if transform.transform(&raw[range.clone()], &mut out[range]).is_err() {
            return Err(raw);
        }
    }
    Ok(out)
}

fn icc_gray8_transform(
    src: &ColorProfile,
    raw: Vec<u8>,
    w: u32,
    h: u32,
    has_alpha: bool,
) -> Result<Vec<u8>, Vec<u8>> {
    let dst = ColorProfile::new_srgb();
    let Ok(transform) = src.create_transform_8bit(
        Layout::Gray,
        &dst,
        Layout::Rgb,
        TransformOptions::default(),
    ) else {
        return Err(raw);
    };
    let ww = w as usize;
    let hh = h as usize;
    let in_ch = if has_alpha { 2 } else { 1 };
    let out_ch = if has_alpha { 4 } else { 3 };
    let Some(raw_len) = ww.checked_mul(hh).and_then(|n| n.checked_mul(in_ch)) else {
        return Err(raw);
    };
    let Some(out_len) = ww.checked_mul(hh).and_then(|n| n.checked_mul(out_ch)) else {
        return Err(raw);
    };
    let Some(row_rgb_len) = ww.checked_mul(3) else {
        return Err(raw);
    };
    let Some(row_out_len) = ww.checked_mul(out_ch) else {
        return Err(raw);
    };
    if ww == 0 || hh == 0 || raw.len() < raw_len {
        return Err(raw);
    }
    let mut out = Vec::new();
    if out.try_reserve_exact(out_len).is_err() {
        return Err(raw);
    }
    out.resize(out_len, 0u8);
    let mut gray = Vec::new();
    if gray.try_reserve_exact(ww).is_err() {
        return Err(raw);
    }
    gray.resize(ww, 0u8);
    let mut rgb = Vec::new();
    if rgb.try_reserve_exact(row_rgb_len).is_err() {
        return Err(raw);
    }
    rgb.resize(row_rgb_len, 0u8);
    for y in 0..hh {
        let in_row = &raw[y * ww * in_ch..(y + 1) * ww * in_ch];
        if has_alpha {
            for x in 0..ww {
                gray[x] = in_row[x * 2];
            }
        } else {
            gray.copy_from_slice(in_row);
        }
        if transform.transform(&gray, &mut rgb).is_err() {
            return Err(raw);
        }
        let out_row = &mut out[y * row_out_len..(y + 1) * row_out_len];
        if has_alpha {
            for x in 0..ww {
                out_row[x * 4] = rgb[x * 3];
                out_row[x * 4 + 1] = rgb[x * 3 + 1];
                out_row[x * 4 + 2] = rgb[x * 3 + 2];
                out_row[x * 4 + 3] = in_row[x * 2 + 1];
            }
        } else {
            out_row.copy_from_slice(&rgb);
        }
    }
    Ok(out)
}

fn icc_gray16_transform(
    src: &ColorProfile,
    raw: Vec<u16>,
    w: u32,
    h: u32,
    has_alpha: bool,
) -> Result<Vec<u16>, Vec<u16>> {
    let dst = ColorProfile::new_srgb();
    let Ok(transform) = src.create_transform_16bit(
        Layout::Gray,
        &dst,
        Layout::Rgb,
        TransformOptions::default(),
    ) else {
        return Err(raw);
    };
    let ww = w as usize;
    let hh = h as usize;
    let in_ch = if has_alpha { 2 } else { 1 };
    let out_ch = if has_alpha { 4 } else { 3 };
    let Some(raw_len) = ww.checked_mul(hh).and_then(|n| n.checked_mul(in_ch)) else {
        return Err(raw);
    };
    let Some(out_len) = ww.checked_mul(hh).and_then(|n| n.checked_mul(out_ch)) else {
        return Err(raw);
    };
    let Some(row_rgb_len) = ww.checked_mul(3) else {
        return Err(raw);
    };
    let Some(row_out_len) = ww.checked_mul(out_ch) else {
        return Err(raw);
    };
    if ww == 0 || hh == 0 || raw.len() < raw_len {
        return Err(raw);
    }
    let mut out = Vec::new();
    if out.try_reserve_exact(out_len).is_err() {
        return Err(raw);
    }
    out.resize(out_len, 0u16);
    let mut gray = Vec::new();
    if gray.try_reserve_exact(ww).is_err() {
        return Err(raw);
    }
    gray.resize(ww, 0u16);
    let mut rgb = Vec::new();
    if rgb.try_reserve_exact(row_rgb_len).is_err() {
        return Err(raw);
    }
    rgb.resize(row_rgb_len, 0u16);
    for y in 0..hh {
        let in_row = &raw[y * ww * in_ch..(y + 1) * ww * in_ch];
        if has_alpha {
            for x in 0..ww {
                gray[x] = in_row[x * 2];
            }
        } else {
            gray.copy_from_slice(in_row);
        }
        if transform.transform(&gray, &mut rgb).is_err() {
            return Err(raw);
        }
        let out_row = &mut out[y * row_out_len..(y + 1) * row_out_len];
        if has_alpha {
            for x in 0..ww {
                out_row[x * 4] = rgb[x * 3];
                out_row[x * 4 + 1] = rgb[x * 3 + 1];
                out_row[x * 4 + 2] = rgb[x * 3 + 2];
                out_row[x * 4 + 3] = in_row[x * 2 + 1];
            }
        } else {
            out_row.copy_from_slice(&rgb);
        }
    }
    Ok(out)
}

fn apply_icc_profile_to_srgb(img: DynamicImage, profile: &[u8]) -> DynamicImage {
    let Ok(src) = ColorProfile::new_from_slice(profile) else {
        return img;
    };
    if src.color_space == DataColorSpace::Rgb {
        return match img {
            DynamicImage::ImageRgb8(buf) => {
                let (w, h) = buf.dimensions();
                let out = icc_rgb8_transform(&src, Layout::Rgb, buf.into_raw(), w, h, 3)
                    .unwrap_or_else(|raw| raw);
                RgbImage::from_raw(w, h, out)
                    .map(DynamicImage::ImageRgb8)
                    .unwrap_or_else(|| DynamicImage::new_rgb8(1, 1))
            }
            DynamicImage::ImageRgba8(buf) => {
                let (w, h) = buf.dimensions();
                let out = icc_rgb8_transform(&src, Layout::Rgba, buf.into_raw(), w, h, 4)
                    .unwrap_or_else(|raw| raw);
                image::RgbaImage::from_raw(w, h, out)
                    .map(DynamicImage::ImageRgba8)
                    .unwrap_or_else(|| DynamicImage::new_rgba8(1, 1))
            }
            DynamicImage::ImageRgb16(buf) => {
                let (w, h) = buf.dimensions();
                let out = icc_rgb16_transform(&src, Layout::Rgb, buf.into_raw(), w, h, 3)
                    .unwrap_or_else(|raw| raw);
                match image::ImageBuffer::from_raw(w, h, out) {
                    Some(buf) => DynamicImage::ImageRgb16(buf),
                    None => DynamicImage::new_rgb16(w, h),
                }
            }
            DynamicImage::ImageRgba16(buf) => {
                let (w, h) = buf.dimensions();
                let out = icc_rgb16_transform(&src, Layout::Rgba, buf.into_raw(), w, h, 4)
                    .unwrap_or_else(|raw| raw);
                match image::ImageBuffer::from_raw(w, h, out) {
                    Some(buf) => DynamicImage::ImageRgba16(buf),
                    None => DynamicImage::new_rgba16(w, h),
                }
            }
            other => other,
        };
    }
    if src.color_space == DataColorSpace::Gray {
        return match img {
            DynamicImage::ImageLuma8(buf) => {
                let (w, h) = buf.dimensions();
                match icc_gray8_transform(&src, buf.into_raw(), w, h, false) {
                    Ok(out) => match RgbImage::from_raw(w, h, out) {
                        Some(buf) => DynamicImage::ImageRgb8(buf),
                        None => DynamicImage::new_rgb8(1, 1),
                    },
                    Err(raw) => image::GrayImage::from_raw(w, h, raw)
                        .map(DynamicImage::ImageLuma8)
                        .unwrap_or_else(|| DynamicImage::new_luma8(1, 1)),
                }
            }
            DynamicImage::ImageLumaA8(buf) => {
                let (w, h) = buf.dimensions();
                match icc_gray8_transform(&src, buf.into_raw(), w, h, true) {
                    Ok(out) => match image::RgbaImage::from_raw(w, h, out) {
                        Some(buf) => DynamicImage::ImageRgba8(buf),
                        None => DynamicImage::new_rgba8(1, 1),
                    },
                    Err(raw) => image::GrayAlphaImage::from_raw(w, h, raw)
                        .map(DynamicImage::ImageLumaA8)
                        .unwrap_or_else(|| DynamicImage::new_luma_a8(1, 1)),
                }
            }
            DynamicImage::ImageLuma16(buf) => {
                let (w, h) = buf.dimensions();
                match icc_gray16_transform(&src, buf.into_raw(), w, h, false) {
                    Ok(out) => match image::ImageBuffer::from_raw(w, h, out) {
                        Some(buf) => DynamicImage::ImageRgb16(buf),
                        None => DynamicImage::new_rgb16(1, 1),
                    },
                    Err(raw) => match image::ImageBuffer::from_raw(w, h, raw) {
                        Some(buf) => DynamicImage::ImageLuma16(buf),
                        None => DynamicImage::new_luma16(1, 1),
                    },
                }
            }
            DynamicImage::ImageLumaA16(buf) => {
                let (w, h) = buf.dimensions();
                match icc_gray16_transform(&src, buf.into_raw(), w, h, true) {
                    Ok(out) => match image::ImageBuffer::from_raw(w, h, out) {
                        Some(buf) => DynamicImage::ImageRgba16(buf),
                        None => DynamicImage::new_rgba16(1, 1),
                    },
                    Err(raw) => match image::ImageBuffer::from_raw(w, h, raw) {
                        Some(buf) => DynamicImage::ImageLumaA16(buf),
                        None => DynamicImage::new_luma_a16(1, 1),
                    },
                }
            }
            other => other,
        };
    }
    img
}

fn format_name(f: ImageFormat) -> &'static str {
    match f {
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::Png => "png",
        ImageFormat::WebP => "webp",
        ImageFormat::Bmp => "bmp",
        ImageFormat::Gif => "gif",
        ImageFormat::Tiff => "tiff",
        _ => "unknown",
    }
}

/// Minimal raw EXIF APP1 parser used as a fallback when the `exif` crate
/// fails to surface IFD0 orientation on unusual (but valid) JPEGs.
fn read_raw_exif_orientation(bytes: &[u8]) -> Option<u32> {
    let head = &bytes[..bytes.len().min(512 * 1024)];
    let marker = b"Exif\0\0";
    let pos = head.windows(marker.len()).position(|w| w == marker)?;
    let tiff = &head[pos + marker.len()..];
    if tiff.len() < 8 { return None; }
    let le = match &tiff[..2] { b"II" => true, b"MM" => false, _ => return None };
    let u16at = |off: usize| -> Option<u16> {
        let b = tiff.get(off..off + 2)?;
        Some(if le { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) })
    };
    let u32at = |off: usize| -> Option<u32> {
        let b = tiff.get(off..off + 4)?;
        Some(if le { u32::from_le_bytes([b[0], b[1], b[2], b[3]]) } else { u32::from_be_bytes([b[0], b[1], b[2], b[3]]) })
    };
    let ifd0 = u32at(4)? as usize;
    let n = u16at(ifd0)? as usize;
    for k in 0..n {
        let e = ifd0 + 2 + k * 12;
        let tag = u16at(e)?;
        if tag != 0x0112 { continue; }
        let typ = u16at(e + 2)?;
        let count = u32at(e + 4)? as usize;
        if count < 1 { return None; }
        let value = match typ {
            3 => {
                let raw = if count == 1 { u16at(e + 8)? as u32 } else { u32at(u32at(e + 8)? as usize)? };
                raw
            }
            4 => if count == 1 { u32at(e + 8)? } else { u32at(u32at(e + 8)? as usize)? },
            _ => return None,
        };
        if (1..=8).contains(&value) { return Some(value); }
    }
    None
}

fn read_xmp_orientation(bytes: &[u8]) -> Option<u32> {
    // Some desktop photo viewers write rotation to XMP (tiff:Orientation)
    // while leaving the EXIF tag at 1. Browsers honour that XMP value via
    // imageOrientation="from-image", so the WASM metadata must too.
    let head = &bytes[..bytes.len().min(256 * 1024)];
    let text = String::from_utf8_lossy(head);
    for marker in ["tiff:Orientation", "Orientation"] {
        let mut from = 0usize;
        while let Some(pos) = text[from..].find(marker) {
            let rest = &text[from + pos + marker.len()..];
            let digits: String = rest.chars().skip_while(|c| !c.is_ascii_digit())
                .take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(v) = digits.parse::<u32>() {
                if (1..=8).contains(&v) { return Some(v); }
            }
            from += pos + marker.len();
            if from >= text.len() { break; }
        }
    }
    None
}

pub(crate) fn read_orientation(bytes: &[u8]) -> u32 {
    if tiff_stream::is_tiff_magic(bytes) {
        if let Some(o) = tiff_stream::read_orientation(bytes) {
            return o;
        }
    }
    let mut cursor = Cursor::new(bytes);
    let exif_orientation = exif::Reader::new().read_from_container(&mut cursor)
        .ok()
        .and_then(|data| {
            data.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
                .and_then(|field| field.value.get_uint(0))
        })
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1);
    if exif_orientation != 1 {
        return exif_orientation;
    }
    if let Some(o) = read_raw_exif_orientation(bytes) { return o; }
    read_xmp_orientation(bytes).unwrap_or(1)
}

fn transpose_rgb8(src: image::RgbImage, anti: bool) -> image::RgbImage {
    let (w, h) = src.dimensions();
    let mut out = image::RgbImage::new(h, w);
    for y in 0..h {
        for x in 0..w {
            let p = *src.get_pixel(x, y);
            let (ox, oy) = if anti { (h - 1 - y, w - 1 - x) } else { (y, x) };
            out.put_pixel(ox, oy, p);
        }
    }
    out
}

fn transpose_rgba8(src: image::RgbaImage, anti: bool) -> image::RgbaImage {
    let (w, h) = src.dimensions();
    let mut out = image::RgbaImage::new(h, w);
    for y in 0..h {
        for x in 0..w {
            let p = *src.get_pixel(x, y);
            let (ox, oy) = if anti { (h - 1 - y, w - 1 - x) } else { (y, x) };
            out.put_pixel(ox, oy, p);
        }
    }
    out
}

pub(crate) fn apply_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => match img {
            DynamicImage::ImageRgb8(buf) => DynamicImage::ImageRgb8(transpose_rgb8(buf, false)),
            DynamicImage::ImageRgba8(buf) => DynamicImage::ImageRgba8(transpose_rgba8(buf, false)),
            other => other.rotate90().fliph(),
        },
        6 => img.rotate90(),
        7 => match img {
            DynamicImage::ImageRgb8(buf) => DynamicImage::ImageRgb8(transpose_rgb8(buf, true)),
            DynamicImage::ImageRgba8(buf) => DynamicImage::ImageRgba8(transpose_rgba8(buf, true)),
            other => other.rotate90().flipv(),
        },
        8 => img.rotate270(),
        _ => img,
    }
}
