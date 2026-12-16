use std::io::Cursor;
use std::slice;

use fast_image_resize::images::Image as FirImage;
use fast_image_resize::{IntoImageView, PixelType, ResizeOptions, Resizer};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{DynamicImage, ImageEncoder, ImageFormat, RgbImage};
use serde_json::{json, Value};

/// Hard cap on decoded pixels. A 100 MP image is ~400 MB as RGBA8, which is
/// already close to what a browser tab comfortably handles.
const MAX_PIXELS: u64 = 100_000_000;

static mut RESULT: Vec<u8> = Vec::new();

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
pub extern "C" fn result_ptr() -> *const u8 {
    unsafe { (*std::ptr::addr_of!(RESULT)).as_ptr() }
}

#[no_mangle]
pub extern "C" fn result_len() -> usize {
    unsafe { (*std::ptr::addr_of!(RESULT)).len() }
}

/// Inspect an image header (first ~256 KB is enough). Result is stored in
/// RESULT as [meta_len u32][payload_len u32][meta JSON][payload].
#[no_mangle]
pub extern "C" fn inspect(ptr: *const u8, len: usize) -> u32 {
    let input = if ptr.is_null() || len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let meta = inspect_inner(input);
    set_result(&meta, &[]);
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
    set_result(&meta, &[]);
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
    set_result(&meta, &payload);
    0
}

fn set_result(meta: &Value, payload: &[u8]) {
    let meta_bytes = serde_json::to_vec(meta)
        .unwrap_or_else(|_| br#"{"ok":false,"error":"failed to serialize result"}"#.to_vec());
    let mut out = Vec::with_capacity(8 + meta_bytes.len() + payload.len());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(payload);
    unsafe {
        *std::ptr::addr_of_mut!(RESULT) = out;
    }
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

fn inspect_inner(input: &[u8]) -> Value {
    if input.is_empty() {
        return error_meta("图片为空");
    }
    let reader = match image::ImageReader::new(Cursor::new(input)).with_guessed_format() {
        Ok(r) => r,
        Err(e) => return error_meta(&format!("读取图片头失败：{e}")),
    };
    let format = match reader.format() {
        Some(f) => f,
        None => return error_meta("无法识别的图片格式"),
    };
    let (raw_w, raw_h) = match reader.into_dimensions() {
        Ok(d) => d,
        Err(e) => return error_meta(&format!("读取图片尺寸失败：{e}")),
    };
    let orientation = read_orientation(input);
    let (width, height) = if (5..=8).contains(&orientation) {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };
    json!({
        "ok": true,
        "format": format_name(format),
        "width": width,
        "height": height,
        "orientation": orientation,
        "pixels": width as u64 * height as u64
    })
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
            let text = String::from_utf8_lossy(&rest[..end]).trim().to_string();
            if !text.is_empty() {
                return text;
            }
        } else if prefix.starts_with(b"UNICODE") {
            let mut units: Vec<u16> = rest
                .chunks_exact(2)
                .map(|c| u16::from_be_bytes([c[0], c[1]]))
                .take_while(|&u| u != 0)
                .collect();
            if units.first() == Some(&0xFEFF) {
                units.remove(0);
            }
            let text = String::from_utf16_lossy(&units).trim().to_string();
            if !text.is_empty() {
                return text;
            }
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

struct ProcessOptions {
    mode: String,
    value: f64,
    width: Option<u32>,
    height: Option<u32>,
    format: String,
    quality: u8,
    background: [u8; 3],
    no_upscale: bool,
    png_compression: String,
}

fn parse_options(bytes: &[u8]) -> Result<ProcessOptions, String> {
    let v: Value = serde_json::from_slice(bytes).map_err(|e| format!("参数解析失败：{e}"))?;
    let mode = v
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("none")
        .to_string();
    if !matches!(
        mode.as_str(),
        "none" | "short_edge" | "long_edge" | "fit" | "percent"
    ) {
        return Err(format!("未知的缩放模式：{mode}"));
    }
    let value = v.get("value").and_then(Value::as_f64).unwrap_or(0.0);
    let width = v
        .get("width")
        .and_then(Value::as_u64)
        .filter(|n| *n > 0)
        .map(|n| n.min(u32::MAX as u64) as u32);
    let height = v
        .get("height")
        .and_then(Value::as_u64)
        .filter(|n| *n > 0)
        .map(|n| n.min(u32::MAX as u64) as u32);
    if mode == "fit" && width.is_none() && height.is_none() {
        return Err("限定框模式至少需要宽度或高度".into());
    }
    if matches!(mode.as_str(), "short_edge" | "long_edge") && value < 1.0 {
        return Err("目标像素必须大于 0".into());
    }
    if mode == "percent" && (value <= 0.0 || value > 1000.0) {
        return Err("缩放百分比必须在 0 到 1000 之间".into());
    }
    let format = v
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("keep")
        .to_string();
    if !matches!(format.as_str(), "keep" | "jpeg" | "png" | "webp") {
        return Err(format!("未知的输出格式：{format}"));
    }
    let quality = v
        .get("quality")
        .and_then(Value::as_u64)
        .unwrap_or(82)
        .clamp(1, 100) as u8;
    let background = v
        .get("background")
        .and_then(Value::as_array)
        .and_then(|arr| {
            if arr.len() == 3 {
                Some([
                    arr[0].as_u64()?.min(255) as u8,
                    arr[1].as_u64()?.min(255) as u8,
                    arr[2].as_u64()?.min(255) as u8,
                ])
            } else {
                None
            }
        })
        .unwrap_or([255, 255, 255]);
    let no_upscale = v.get("noUpscale").and_then(Value::as_bool).unwrap_or(true);
    let png_compression = v
        .get("pngCompression")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();
    if !matches!(png_compression.as_str(), "default" | "fast" | "best") {
        return Err(format!("未知的 PNG 压缩档位：{png_compression}"));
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
        return (error_meta("输入数据不完整"), Vec::new());
    }
    let opts_len = u32::from_le_bytes([input[0], input[1], input[2], input[3]]) as usize;
    if input.len() < 4 + opts_len {
        return (error_meta("参数数据不完整"), Vec::new());
    }
    let opts = match parse_options(&input[4..4 + opts_len]) {
        Ok(o) => o,
        Err(e) => return (error_meta(&e), Vec::new()),
    };
    let image_bytes = &input[4 + opts_len..];
    if image_bytes.is_empty() {
        return (error_meta("图片为空"), Vec::new());
    }

    match run_pipeline(image_bytes, &opts) {
        Ok((meta, payload)) => (meta, payload),
        Err(e) => (error_meta(&e), Vec::new()),
    }
}

fn run_pipeline(image_bytes: &[u8], opts: &ProcessOptions) -> Result<(Value, Vec<u8>), String> {
    // 1. Identify format and guard against absurdly large images before decode.
    let reader = image::ImageReader::new(Cursor::new(image_bytes))
        .with_guessed_format()
        .map_err(|e| format!("读取图片头失败：{e}"))?;
    let input_format = reader.format().ok_or_else(|| "无法识别的图片格式".to_string())?;
    let (raw_w, raw_h) = reader
        .into_dimensions()
        .map_err(|e| format!("读取图片尺寸失败：{e}"))?;
    if raw_w == 0 || raw_h == 0 {
        return Err("图片尺寸为 0".into());
    }
    if raw_w as u64 * raw_h as u64 > MAX_PIXELS {
        let mp = (raw_w as f64 * raw_h as f64 / 1_000_000.0).round();
        return Err(format!(
            "图片像素过大（约 {mp:.0} MP），浏览器版单张上限约 100 MP"
        ));
    }

    // 2. Decode, then apply EXIF orientation before anything else.
    let mut img = image::load_from_memory_with_format(image_bytes, input_format)
        .map_err(|e| format!("解码失败：{e}"))?;
    let orientation = read_orientation(image_bytes);
    img = apply_orientation(img, orientation);

    // Normalise to 8-bit RGB / RGBA. This also drops EXIF/XMP/ICC: the output
    // is encoded from raw pixels, so no metadata is carried over.
    let has_alpha = img.color().has_alpha();
    img = if has_alpha {
        DynamicImage::ImageRgba8(img.into_rgba8())
    } else {
        DynamicImage::ImageRgb8(img.into_rgb8())
    };

    let (in_w, in_h) = (img.width(), img.height());

    // 3. Resize (Lanczos3, alpha-aware). Never upscale unless asked.
    let (out_w, out_h) = compute_dims(in_w, in_h, opts);
    let resized = (out_w, out_h) != (in_w, in_h);
    if resized {
        let pixel_type = img
            .pixel_type()
            .ok_or_else(|| "不支持的像素类型".to_string())?;
        let mut dst = FirImage::new(out_w, out_h, pixel_type);
        let mut resizer = Resizer::new();
        resizer
            .resize(&img, &mut dst, &ResizeOptions::default())
            .map_err(|e| format!("缩放失败：{e}"))?;
        let buffer = dst.into_vec();
        img = match pixel_type {
            PixelType::U8x4 => DynamicImage::ImageRgba8(
                image::RgbaImage::from_raw(out_w, out_h, buffer)
                    .ok_or_else(|| "缩放结果缓冲区异常".to_string())?,
            ),
            PixelType::U8x3 => DynamicImage::ImageRgb8(
                RgbImage::from_raw(out_w, out_h, buffer)
                    .ok_or_else(|| "缩放结果缓冲区异常".to_string())?,
            ),
            _ => return Err("不支持的像素类型".into()),
        };
    }

    let in_fmt = format_name(input_format);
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

    // 4. Encode.
    let (payload_kind, payload) = match out_fmt.as_str() {
        "jpeg" => {
            let rgb = flatten_to_rgb(&img, opts.background);
            let mut out = Vec::new();
            let mut encoder = JpegEncoder::new_with_quality(&mut out, opts.quality);
            encoder
                .encode_image(&DynamicImage::ImageRgb8(rgb))
                .map_err(|e| format!("JPEG 编码失败：{e}"))?;
            ("encoded", out)
        }
        "png" => {
            let mut out = Vec::new();
            {
                let compression = match opts.png_compression.as_str() {
                    "fast" => CompressionType::Fast,
                    "best" => CompressionType::Best,
                    _ => CompressionType::Default,
                };
                let encoder = PngEncoder::new_with_quality(
                    &mut out,
                    compression,
                    FilterType::Adaptive,
                );
                encoder
                    .write_image(img.as_bytes(), out_w, out_h, img.color().into())
                    .map_err(|e| format!("PNG 编码失败：{e}"))?;
            }
            ("encoded", out)
        }
        "webp" => {
            // Pure-Rust WASM has no lossy WebP encoder; hand raw RGBA to the
            // worker, which uses OffscreenCanvas.convertToBlob('image/webp').
            // `into_rgba8` consumes the image without cloning an RGBA buffer.
            let rgba = img.into_rgba8();
            ("rgba", rgba.into_raw())
        }
        other => return Err(format!("不支持的输出格式：{other}")),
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

fn compute_dims(w: u32, h: u32, opts: &ProcessOptions) -> (u32, u32) {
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

fn flatten_to_rgb(img: &DynamicImage, bg: [u8; 3]) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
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

fn read_orientation(bytes: &[u8]) -> u32 {
    let mut cursor = Cursor::new(bytes);
    let Ok(data) = exif::Reader::new().read_from_container(&mut cursor) else {
        return 1;
    };
    data.get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|field| field.value.get_uint(0))
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1)
}

fn apply_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate90().flipv(),
        8 => img.rotate270(),
        _ => img,
    }
}
