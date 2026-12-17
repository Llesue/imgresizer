//! DCT-scaled JPEG decode path (1/2, 1/4, 1/8) for huge photos and
//! high-resolution tile bundles. Avoids decoding 200-300 MP JPEGs at full
//! resolution when only a preview/base/target output is needed.

use std::io::Cursor;

use image::{DynamicImage, RgbImage};
use jpeg_decoder::{Decoder, PixelFormat};
use moxcms::{ColorProfile, DataColorSpace, Layout, TransformOptions};
use serde_json::{json, Value};

use crate::tile_bundle::TileBundle;
use crate::{
    apply_orientation, compute_dims, finalize_image, read_orientation, resize_image, CoreError,
    ProcessOptions, MAX_OUTPUT_PIXELS, MAX_PIXELS,
};

const MAX_TILE_DECODE_PIXELS: u64 = 64_000_000;

pub fn is_jpeg_magic(input: &[u8]) -> bool {
    input.len() >= 3 && input[0] == 0xFF && input[1] == 0xD8 && input[2] == 0xFF
}

pub enum JpegOutcome {
    Done { meta: Value, payload: Vec<u8> },
    Fallback,
}

fn scaled_dim(len: u16, scale: usize) -> u16 {
    (((len as u32 * scale as u32) - 1) / 8 + 1) as u16
}

struct RawDecoded {
    img: DynamicImage,
}

fn decode_raw(input: &[u8], req_w: u32, req_h: u32) -> Result<RawDecoded, String> {
    let mut decoder = Decoder::new(Cursor::new(input));
    decoder.read_info().map_err(|e| e.to_string())?;
    let info = decoder.info().ok_or_else(|| "缺少 JPEG 信息".to_string())?;
    let full_w = info.width.max(1);
    let full_h = info.height.max(1);
    // `scale` picks the smallest supported DCT scale (1/8, 1/4, 1/2, full)
    // whose output still covers the requested dimensions.
    let req_w = req_w.clamp(1, full_w as u32) as u16;
    let req_h = req_h.clamp(1, full_h as u32) as u16;
    let (out_w, out_h) = decoder.scale(req_w, req_h).map_err(|e| e.to_string())?;
    let mut pixels = decoder.decode().map_err(|e| e.to_string())?;
    // Read ICC AFTER decode: APP2 markers after SOF are only parsed while
    // decoding entropy-coded data, so calling icc_profile() right after
    // read_info() silently dropped valid profiles.
    let icc = decoder.icc_profile();
    let pixel_format = decoder
        .info()
        .map(|i| i.pixel_format)
        .unwrap_or(info.pixel_format);
    let w = out_w as usize;
    let h = out_h as usize;
    let pixels_len = w.checked_mul(h).ok_or_else(|| "JPEG 像素数溢出".to_string())?;
    let img = match pixel_format {
        PixelFormat::RGB24 => {
            rgb_to_srgb(&mut pixels, w, h, icc.as_deref());
            let buf = RgbImage::from_raw(out_w as u32, out_h as u32, pixels)
                .ok_or_else(|| "JPEG RGB 数据长度不匹配".to_string())?;
            DynamicImage::ImageRgb8(buf)
        }
        PixelFormat::L8 => {
            if pixels.len() < pixels_len {
                return Err("JPEG 灰度数据长度不匹配".into());
            }
            let rgb_len = pixels_len.checked_mul(3).ok_or_else(|| "JPEG 灰度缓冲过大".to_string())?;
            let mut rgb = Vec::new();
            rgb.try_reserve_exact(rgb_len).map_err(|_| "JPEG 灰度缓冲内存不足".to_string())?;
            rgb.resize(rgb_len, 0);
            for (dst, &g) in rgb.chunks_exact_mut(3).zip(pixels.iter()) {
                dst[0] = g;
                dst[1] = g;
                dst[2] = g;
            }
            let buf = RgbImage::from_raw(out_w as u32, out_h as u32, rgb)
                .ok_or_else(|| "JPEG 灰度数据长度不匹配".to_string())?;
            DynamicImage::ImageRgb8(buf)
        }
        PixelFormat::CMYK32 => {
            let cmyk_len = pixels_len.checked_mul(4).ok_or_else(|| "JPEG CMYK 缓冲过大".to_string())?;
            if pixels.len() < cmyk_len {
                return Err("JPEG CMYK 数据长度不匹配".into());
            }
            let rgb = cmyk_to_rgb(&pixels, w, h, icc.as_deref());
            let buf = RgbImage::from_raw(out_w as u32, out_h as u32, rgb)
                .ok_or_else(|| "JPEG CMYK 数据长度不匹配".to_string())?;
            DynamicImage::ImageRgb8(buf)
        }
        other => return Err(format!("不支持的 JPEG 像素格式：{other:?}")),
    };
    Ok(RawDecoded { img })
}

fn rgb_to_srgb(pixels: &mut [u8], w: usize, h: usize, icc: Option<&[u8]>) {
    let Some(profile) = icc else { return };
    let Ok(src) = ColorProfile::new_from_slice(profile) else {
        return;
    };
    if src.color_space != DataColorSpace::Rgb {
        return;
    }
    let dst = ColorProfile::new_srgb();
    let Ok(transform) = src.create_transform_8bit(
        Layout::Rgb,
        &dst,
        Layout::Rgb,
        TransformOptions::default(),
    ) else {
        return;
    };
    let Some(row_len) = w.checked_mul(3) else { return; };
    let Some(total) = row_len.checked_mul(h) else { return; };
    if row_len == 0 || pixels.len() < total {
        return;
    }
    let mut tmp = vec![0u8; row_len];
    for y in 0..h {
        let start = y * row_len;
        if transform
            .transform(&pixels[start..start + row_len], &mut tmp)
            .is_ok()
        {
            pixels[start..start + row_len].copy_from_slice(&tmp);
        }
    }
}

fn cmyk_to_rgb(cmyk: &[u8], w: usize, h: usize, icc: Option<&[u8]>) -> Vec<u8> {
    if let Some(profile) = icc {
        if let Ok(src) = ColorProfile::new_from_slice(profile) {
            if src.color_space == DataColorSpace::Cmyk {
                let dst = ColorProfile::new_srgb();
                if let Ok(transform) = src.create_transform_8bit(
                    Layout::Rgba,
                    &dst,
                    Layout::Rgb,
                    TransformOptions::default(),
                ) {
                    let Some(out_len) = w.checked_mul(h).and_then(|n| n.checked_mul(3)) else {
                        return Vec::new();
                    };
                    let Some(row_out) = w.checked_mul(3) else { return Vec::new(); };
                    let mut out = Vec::new();
                    if out.try_reserve_exact(out_len).is_err() {
                        return Vec::new();
                    }
                    out.resize(out_len, 0);
                    let mut tmp = vec![0u8; row_out];
                    let mut failed = false;
                    for y in 0..h {
                        let row = &cmyk[y * w * 4..(y + 1) * w * 4];
                        if transform.transform(row, &mut tmp).is_err() {
                            failed = true;
                            break;
                        }
                        out[y * row_out..(y + 1) * row_out].copy_from_slice(&tmp);
                    }
                    if !failed {
                        return out;
                    }
                    // Any row failure aborts the whole profile conversion and
                    // recomputes every row naively, so one image never mixes
                    // ICC-converted and naive rows.
                }
            }
        }
    }
    let Some(out_len) = w.checked_mul(h).and_then(|n| n.checked_mul(3)) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if out.try_reserve_exact(out_len).is_err() {
        return Vec::new();
    }
    out.resize(out_len, 0);
    let row_out = w * 3;
    for y in 0..h {
        naive_cmyk_row(
            &cmyk[y * w * 4..(y + 1) * w * 4],
            &mut out[y * row_out..(y + 1) * row_out],
        );
    }
    out
}

fn naive_cmyk_row(src: &[u8], dst: &mut [u8]) {
    for (px, out) in src.chunks_exact(4).zip(dst.chunks_exact_mut(3)) {
        let c = px[0] as f32 / 255.0;
        let m = px[1] as f32 / 255.0;
        let y = px[2] as f32 / 255.0;
        let k = 1.0 - px[3] as f32 / 255.0;
        out[0] = (((1.0 - c) * k) * 255.0 + 0.5) as u8;
        out[1] = (((1.0 - m) * k) * 255.0 + 0.5) as u8;
        out[2] = (((1.0 - y) * k) * 255.0 + 0.5) as u8;
    }
}

pub fn process_jpeg(
    input: &[u8],
    opts: &ProcessOptions,
) -> Result<JpegOutcome, CoreError> {
    let mut decoder = Decoder::new(Cursor::new(input));
    if decoder.read_info().is_err() {
        return Ok(JpegOutcome::Fallback);
    }
    let Some(info) = decoder.info() else {
        return Ok(JpegOutcome::Fallback);
    };
    let raw_w = info.width as u32;
    let raw_h = info.height as u32;
    if raw_w == 0 || raw_h == 0 {
        return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
    }
    let orientation = read_orientation(input);
    let (in_w, in_h) = if (5..=8).contains(&orientation) {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };
    let (out_w, out_h) = compute_dims(in_w, in_h, opts);
    let out_pixels = out_w as u64 * out_h as u64;
    if out_pixels > MAX_OUTPUT_PIXELS {
        let mp = (out_pixels as f64 / 1_000_000.0).round() as u64;
        return Err(CoreError::new(
            "output_too_large",
            format!(
                "输出尺寸 {out_w}×{out_h}（约 {mp} MP）超过浏览器版 100 MP 上限，请设置更小的目标尺寸"
            ),
        )
        .with_args(json!({ "w": out_w, "h": out_h, "mp": mp })));
    }
    let (req_raw_w, req_raw_h) = if (5..=8).contains(&orientation) {
        (out_h, out_w)
    } else {
        (out_w, out_h)
    };
    let decoded = match decode_raw(input, req_raw_w, req_raw_h) {
        Ok(d) => d,
        Err(e) => {
            if raw_w as u64 * raw_h as u64 <= MAX_PIXELS {
                return Ok(JpegOutcome::Fallback);
            }
            return Err(CoreError::new(
                "decode_failed",
                format!("JPEG 解码失败（{e}）"),
            )
            .with_args(json!({ "detail": e })));
        }
    };
    let mut img = apply_orientation(decoded.img, orientation);
    let dec_pixels = img.width() as u64 * img.height() as u64;
    if dec_pixels > MAX_PIXELS {
        // DCT scale granularity can decode up to ~4x the target pixels; refuse
        // instead of risking a wasm32 OOM in resize/encode.
        return Err(CoreError::new(
            "decode_too_large",
            format!("JPEG 解码缓冲约 {} MP，超过安全上限，请减小目标尺寸", (dec_pixels as f64 / 1_000_000.0).round() as u64),
        ));
    }
    if img.width() != out_w || img.height() != out_h {
        // #98: an extreme aspect ratio can make the DCT scale undershoot one
        // axis. For decodable images fall back to the generic path; otherwise
        // clamp to the decoded size rather than upscaling.
        if img.width() < out_w || img.height() < out_h {
            if raw_w as u64 * raw_h as u64 <= MAX_PIXELS {
                return Ok(JpegOutcome::Fallback);
            }
            let cw = img.width().min(out_w);
            let ch = img.height().min(out_h);
            if img.width() != cw || img.height() != ch {
                img = resize_image(img, cw, ch)?;
            }
        } else {
            img = resize_image(img, out_w, out_h)?;
        }
    }
    let resized = (out_w, out_h) != (in_w, in_h);
    let (meta, payload) = finalize_image(
        img,
        "jpeg",
        orientation,
        opts,
        in_w,
        in_h,
        out_w,
        out_h,
        resized,
    )?;
    Ok(JpegOutcome::Done { meta, payload })
}

struct DecodedForTiles {
    img: DynamicImage,
    src_w: u32,
    src_h: u32,
}

fn decode_for_tiles(input: &[u8]) -> Result<DecodedForTiles, CoreError> {
    let mut decoder = Decoder::new(Cursor::new(input));
    decoder.read_info().map_err(|e| {
        let detail = e.to_string();
        CoreError::new("decode_failed", format!("JPEG 解码失败：{detail}"))
            .with_args(json!({ "detail": detail }))
    })?;
    let info = decoder
        .info()
        .ok_or_else(|| CoreError::new("decode_failed", "缺少 JPEG 信息"))?;
    let raw_w = info.width as u32;
    let raw_h = info.height as u32;
    if raw_w == 0 || raw_h == 0 {
        return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
    }
    let orientation = read_orientation(input);
    let (src_w, src_h) = if (5..=8).contains(&orientation) {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };
    let raw_pixels = raw_w as u64 * raw_h as u64;
    let mut req_raw_w = raw_w;
    let mut req_raw_h = raw_h;
    if raw_pixels > MAX_TILE_DECODE_PIXELS {
        // Pick the largest supported DCT scale whose decoded pixel buffer fits
        // the tile build budget: prefer 1/2, then 1/4, then 1/8.
        let dims_at = |scale: usize| -> (u16, u16) {
            (scaled_dim(info.width, scale), scaled_dim(info.height, scale))
        };
        let mut chosen = 1usize;
        let mut fits = false;
        for &scale in &[4usize, 2, 1] {
            let (sw, sh) = dims_at(scale);
            if sw as u64 * sh as u64 <= MAX_TILE_DECODE_PIXELS {
                chosen = scale;
                fits = true;
                break;
            }
        }
        if !fits {
            return Err(CoreError::new(
                "tile_too_large",
                "图片过大，无法在内存预算内生成高清瓦片",
            ));
        }
        match chosen {
            4 => {
                // Request just above the 1/4 output size to force at least 1/2.
                let (qw, qh) = dims_at(2);
                req_raw_w = (qw as u32).saturating_add(1).min(raw_w);
                req_raw_h = (qh as u32).saturating_add(1).min(raw_h);
            }
            2 => {
                let (ew, eh) = dims_at(1);
                req_raw_w = (ew as u32).saturating_add(1).min(raw_w);
                req_raw_h = (eh as u32).saturating_add(1).min(raw_h);
            }
            _ => {
                req_raw_w = 1;
                req_raw_h = 1;
            }
        }
    }
    let decoded_img = match decode_raw(input, req_raw_w, req_raw_h) {
        Ok(d) => d.img,
        Err(e) => {
            // Arithmetic coding / 16-bit grayscale etc. can fail the DCT path
            // but decode fine through the generic image crate when <=100MP.
            if raw_pixels <= MAX_PIXELS {
                let img = image::load_from_memory(input).map_err(|ge| {
                    CoreError::new("decode_failed", format!("JPEG 解码失败：{ge}"))
                        .with_args(json!({ "detail": ge.to_string() }))
                })?;
                let img = apply_orientation(img, orientation);
                return Ok(DecodedForTiles { img, src_w, src_h });
            }
            return Err(CoreError::new("decode_failed", format!("JPEG 解码失败：{e}"))
                .with_args(json!({ "detail": e })));
        }
    };
    let img = apply_orientation(decoded_img, orientation);
    Ok(DecodedForTiles { img, src_w, src_h })
}

/// Build high-resolution display tiles from a JPEG. For very large images we
/// decode at the largest DCT scale that keeps the decoded buffer bounded
/// (1/2 for ~200-300 MP) and record the decoded vs source dimensions so the
/// renderer maps tiles correctly.
pub fn jpeg_tiles(
    input: &[u8],
    tile: u32,
    quality: u8,
) -> Result<TileBundle, CoreError> {
    let decoded = decode_for_tiles(input)?;
    TileBundle::from_dynamic_image(decoded.img, decoded.src_w, decoded.src_h, tile, quality)
        .map_err(|e| CoreError::new("encode_failed", format!("瓦片编码失败：{e}")))
}

struct JpegTileSession {
    src_w: u32,
    src_h: u32,
    dec_w: u32,
    dec_h: u32,
    tile: u32,
    quality: u8,
    cols: u32,
    rows: u32,
    img: image::RgbImage,
}

static mut JPEG_TILE_SESSION: Option<JpegTileSession> = None;

fn tile_session_slot() -> &'static mut Option<JpegTileSession> {
    unsafe { &mut *std::ptr::addr_of_mut!(JPEG_TILE_SESSION) }
}

pub fn reset_tile_session() {
    *tile_session_slot() = None;
}

pub fn has_tile_session() -> bool {
    tile_session_slot().is_some()
}

/// Decode a JPEG once and keep the display-oriented RGB pixels in WASM memory
/// so the viewer can request only the tile rows needed for the current viewport.
pub fn open_tile_session(input: &[u8], tile: u32, quality: u8) -> Result<Value, CoreError> {
    reset_tile_session();
    let decoded = decode_for_tiles(input)?;
    let img = decoded.img.into_rgb8();
    let dec_w = img.width();
    let dec_h = img.height();
    if dec_w == 0 || dec_h == 0 {
        return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
    }
    let tile = tile.clamp(64, 2048);
    let quality = quality.clamp(1, 100);
    let cols = dec_w.div_ceil(tile).max(1);
    let rows = dec_h.div_ceil(tile).max(1);
    *tile_session_slot() = Some(JpegTileSession {
        src_w: decoded.src_w,
        src_h: decoded.src_h,
        dec_w,
        dec_h,
        tile,
        quality,
        cols,
        rows,
        img,
    });
    Ok(json!({
        "ok": true,
        "format": "tiles",
        "tile": tile,
        "src_w": decoded.src_w,
        "src_h": decoded.src_h,
        "dec_w": dec_w,
        "dec_h": dec_h,
        "cols": cols,
        "rows": rows,
        "alpha": false,
        "codec": "jpeg",
        "mime": "image/jpeg",
        "tiles": []
    }))
}

/// Encode only tile rows in `row_range` from the decoded JPEG session.
pub fn tile_session_range(row_range: Option<(u32, u32)>) -> Result<TileBundle, CoreError> {
    let Some(s) = tile_session_slot().as_ref() else {
        return Err(CoreError::new("tile_session", "瓦片会话尚未打开"));
    };
    let (ra, rb) = match row_range {
        Some((a, b)) => (a.min(s.rows), b.min(s.rows)),
        None => (0, s.rows),
    };
    if rb <= ra {
        return Err(CoreError::new("invalid_range", "无效的瓦片范围"));
    }
    let mut bundle = TileBundle::new(s.src_w, s.src_h, s.dec_w, s.dec_h, s.tile, false);
    let raw = s.img.as_raw();
    let stride = s.dec_w as usize * 3;
    for ty in ra..rb {
        let y = ty * s.tile;
        let th = (s.dec_h - y).min(s.tile);
        for tx in 0..s.cols {
            let x = tx * s.tile;
            let tw = (s.dec_w - x).min(s.tile);
            let mut buf = vec![0u8; tw as usize * th as usize * 3];
            for row in 0..th as usize {
                let src = (y as usize + row) * stride + x as usize * 3;
                let dst = row * tw as usize * 3;
                buf[dst..dst + tw as usize * 3]
                    .copy_from_slice(&raw[src..src + tw as usize * 3]);
            }
            bundle
                .push_rgb_tile(x, y, tw, th, &buf, s.quality)
                .map_err(|e| CoreError::new("encode_failed", format!("瓦片编码失败：{e}")))?;
        }
    }
    Ok(bundle)
}
