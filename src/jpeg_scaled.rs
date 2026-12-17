//! DCT-scaled JPEG decode path (1/2, 1/4, 1/8) for huge photos and
//! high-resolution tile bundles. Avoids decoding 200-300 MP JPEGs at full
//! resolution when only a preview/base/target output is needed.

use image::{DynamicImage, RgbImage};
use libjpeg_turbo_rs::{ColorSpace, Decoder, PixelFormat, ScalingFactor};
use moxcms::{ColorProfile, DataColorSpace, Layout, TransformOptions};
use serde_json::{json, Value};

use crate::jpeg_roi::RoiJpegSession;
use crate::tile_bundle::TileBundle;
use crate::{
    apply_orientation, compute_dims, finalize_image, read_orientation, resize_image, CoreError,
    ProcessOptions, MAX_OUTPUT_PIXELS, MAX_PIXELS,
};

// Legacy whole-bundle helper budget. The interactive 100% tile path uses
// `tiles_decode_session` / `jpeg_roi` and has no such resolution cap.
const MAX_BATCH_BUNDLE_DECODE_PIXELS: u64 = 64_000_000;
// Full-frame raster sessions are cheap below this size; anything larger uses
// the on-demand full-resolution ROI session instead of a downscaled decode.
const MAX_RASTER_TILE_SESSION_PIXELS: u64 = 400_000;

pub fn is_jpeg_magic(input: &[u8]) -> bool {
    input.len() >= 3 && input[0] == 0xFF && input[1] == 0xD8 && input[2] == 0xFF
}

pub enum JpegOutcome {
    Done { meta: Value, payload: Vec<u8> },
    Fallback,
}

fn scaled_dim(len: usize, scale: usize) -> u16 {
    (((len as u64 * scale as u64).saturating_sub(1)) / 8 + 1).min(u16::MAX as u64) as u16
}

struct RawDecoded {
    img: DynamicImage,
}

fn choose_scale(full_w: u32, full_h: u32, req_w: u32, req_h: u32) -> ScalingFactor {
    let fw = full_w.max(1) as usize;
    let fh = full_h.max(1) as usize;
    let rw = req_w.clamp(1, full_w.max(1)) as usize;
    let rh = req_h.clamp(1, full_h.max(1)) as usize;
    // Largest downscale whose output still covers both requested axes.
    const FACTORS: [(u32, u32); 4] = [(1, 8), (1, 4), (1, 2), (1, 1)];
    for (num, den) in FACTORS {
        if let Ok(sf) = ScalingFactor::try_new(num, den) {
            if sf.scale_dim(fw) >= rw && sf.scale_dim(fh) >= rh {
                return sf;
            }
        }
    }
    ScalingFactor::default()
}

fn decode_raw(input: &[u8], req_w: u32, req_h: u32) -> Result<RawDecoded, String> {
    let mut decoder = Decoder::new(input).map_err(|e| e.to_string())?;
    let (full_w, full_h) = {
        let hdr = decoder.header();
        (hdr.width() as u32, hdr.height() as u32)
    };
    if full_w == 0 || full_h == 0 {
        return Err("缺少 JPEG 信息".into());
    }
    let scale = choose_scale(full_w, full_h, req_w, req_h);
    decoder.set_scale(scale);
    let is_cmyk = matches!(decoder.jpeg_color_space(), ColorSpace::Cmyk | ColorSpace::Ycck);
    decoder.set_output_format(if is_cmyk { PixelFormat::Cmyk } else { PixelFormat::Rgb });
    let image = decoder.decode_image().map_err(|e| e.to_string())?;
    let out_w = image.width as u32;
    let out_h = image.height as u32;
    if out_w == 0 || out_h == 0 {
        return Err("缺少 JPEG 信息".into());
    }
    let w = out_w as usize;
    let h = out_h as usize;
    let icc = image.icc_profile;
    let pixels_len = w.checked_mul(h).ok_or_else(|| "JPEG 像素数溢出".to_string())?;
    let img = match image.pixel_format {
        PixelFormat::Rgb => {
            let mut pixels = image.data;
            let rgb_len = pixels_len
                .checked_mul(3)
                .ok_or_else(|| "JPEG RGB 缓冲过大".to_string())?;
            if pixels.len() < rgb_len {
                return Err("JPEG RGB 数据长度不匹配".into());
            }
            if pixels.len() > rgb_len {
                pixels.truncate(rgb_len);
            }
            rgb_to_srgb(&mut pixels, w, h, icc.as_deref());
            let buf = RgbImage::from_raw(out_w, out_h, pixels)
                .ok_or_else(|| "JPEG RGB 数据长度不匹配".to_string())?;
            DynamicImage::ImageRgb8(buf)
        }
        PixelFormat::Grayscale => {
            let pixels = image.data;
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
            let buf = RgbImage::from_raw(out_w, out_h, rgb)
                .ok_or_else(|| "JPEG 灰度数据长度不匹配".to_string())?;
            DynamicImage::ImageRgb8(buf)
        }
        PixelFormat::Cmyk => {
            let mut pixels = image.data;
            let cmyk_len = pixels_len.checked_mul(4).ok_or_else(|| "JPEG CMYK 缓冲过大".to_string())?;
            if pixels.len() < cmyk_len {
                return Err("JPEG CMYK 数据长度不匹配".into());
            }
            if pixels.len() > cmyk_len {
                pixels.truncate(cmyk_len);
            }
            // libjpeg-turbo exposes JPEG CMYK/YCCK samples in JPEG's
            // complement convention (0 = full ink); our ICC/naive paths use
            // LittleCMS/TIFF ink convention (0 = no ink, 255 = full ink).
            for v in &mut pixels {
                *v = 255 - *v;
            }
            let rgb = cmyk_to_rgb(&pixels, w, h, icc.as_deref());
            let buf = RgbImage::from_raw(out_w, out_h, rgb)
                .ok_or_else(|| "JPEG CMYK 数据长度不匹配".to_string())?;
            DynamicImage::ImageRgb8(buf)
        }
        other => return Err(format!("不支持的 JPEG 像素格式：{other:?}")),
    };
    Ok(RawDecoded { img })
}

pub(crate) fn rgb_to_srgb(pixels: &mut [u8], w: usize, h: usize, icc: Option<&[u8]>) {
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

pub(crate) fn cmyk_to_rgb(cmyk: &[u8], w: usize, h: usize, icc: Option<&[u8]>) -> Vec<u8> {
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
    let info = match libjpeg_turbo_rs::probe(input) {
        Ok(v) => v,
        Err(_) => return Ok(JpegOutcome::Fallback),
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
    let raw_pixels = raw_w as u64 * raw_h as u64;
    let big_progressive = info.progressive
        && !info.arithmetic
        && !info.lossless
        && info.precision == 8
        && raw_pixels > 8_000_000;
    let mut used_dc_preview = false;
    let decoded = if big_progressive {
        // Huge progressive JPEGs would otherwise make libjpeg-turbo-rs
        // allocate full-frame coefficient buffers (multiple GB for 200-300 MP).
        // For preview/small targets (up to ~1.5x the 1/8 DC resolution), decode
        // only DC scans at 1/8 scale; this is exact for full-sampling images
        // and bounded to a few dozen MB for the rest.
        let dc_w = (raw_w as u64).div_ceil(8);
        let dc_h = (raw_h as u64).div_ceil(8);
        let limit_w = dc_w + dc_w / 2 + 1;
        let limit_h = dc_h + dc_h / 2 + 1;
        let covers = req_raw_w as u64 <= dc_w && req_raw_h as u64 <= dc_h;
        // For >100 MP sources an exact 1/8 preview is still far better than
        // letting the full-frame coefficient decode exhaust WASM memory; allow
        // a slightly larger canonical-preview box (e.g. 2048 vs 1500/1772)
        // and keep the actual preview dimensions without upscaling.
        let bounded_fallback = raw_pixels > MAX_PIXELS
            && req_raw_w as u64 <= limit_w
            && req_raw_h as u64 <= limit_h;
        if covers || bounded_fallback {
            match crate::jpeg_roi::progressive_dc_preview(input)? {
                Some(img) => {
                    used_dc_preview = true;
                    RawDecoded { img }
                }
                None => match decode_raw(input, req_raw_w, req_raw_h) {
                    Ok(d) => d,
                    Err(e) => {
                        if raw_pixels <= MAX_PIXELS {
                            return Ok(JpegOutcome::Fallback);
                        }
                        return Err(CoreError::new(
                            "decode_failed",
                            format!("JPEG 解码失败（{e}）"),
                        )
                        .with_args(json!({ "detail": e })));
                    }
                },
            }
        } else if raw_pixels > MAX_PIXELS {
            return Err(CoreError::new(
                "decode_too_large",
                "超大渐进式 JPEG 的预览/输出目标过大，请减小目标尺寸",
            ));
        } else {
            match decode_raw(input, req_raw_w, req_raw_h) {
                Ok(d) => d,
                Err(_) => return Ok(JpegOutcome::Fallback),
            }
        }
    } else {
        match decode_raw(input, req_raw_w, req_raw_h) {
            Ok(d) => d,
            Err(e) => {
                if raw_pixels <= MAX_PIXELS {
                    return Ok(JpegOutcome::Fallback);
                }
                return Err(CoreError::new(
                    "decode_failed",
                    format!("JPEG 解码失败（{e}）"),
                )
                .with_args(json!({ "detail": e })));
            }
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
    let mut final_w = out_w;
    let mut final_h = out_h;
    if img.width() != out_w || img.height() != out_h {
        // #98: an extreme aspect ratio can make the DCT scale undershoot one
        // axis. For decodable images fall back to the generic path; otherwise
        // clamp to the decoded size rather than upscaling.
        if img.width() < out_w || img.height() < out_h {
            if used_dc_preview {
                // Keep the bounded DC preview resolution instead of upscaling
                // a 1/8 source beyond its real detail.
                final_w = img.width();
                final_h = img.height();
            } else if raw_pixels <= MAX_PIXELS {
                return Ok(JpegOutcome::Fallback);
            } else {
                final_w = img.width().min(out_w);
                final_h = img.height().min(out_h);
                if img.width() != final_w || img.height() != final_h {
                    img = resize_image(img, final_w, final_h)?;
                }
            }
        } else {
            img = resize_image(img, out_w, out_h)?;
        }
    }
    let resized = (final_w, final_h) != (in_w, in_h);
    let (meta, payload) = finalize_image(
        img,
        "jpeg",
        orientation,
        opts,
        in_w,
        in_h,
        final_w,
        final_h,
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
    let info = libjpeg_turbo_rs::probe(input).map_err(|e| {
        let detail = e.to_string();
        CoreError::new("decode_failed", format!("JPEG 解码失败：{detail}"))
            .with_args(json!({ "detail": detail }))
    })?;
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
    if raw_pixels > MAX_BATCH_BUNDLE_DECODE_PIXELS {
        // Pick the largest supported DCT scale whose decoded pixel buffer fits
        // the tile build budget: prefer 1/2, then 1/4, then 1/8.
        let dims_at = |scale: usize| -> (u16, u16) {
            (scaled_dim(info.width, scale), scaled_dim(info.height, scale))
        };
        let mut chosen = 1usize;
        let mut fits = false;
        for &scale in &[4usize, 2, 1] {
            let (sw, sh) = dims_at(scale);
            if sw as u64 * sh as u64 <= MAX_BATCH_BUNDLE_DECODE_PIXELS {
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
            // Reuse the shared raster path so ICC profiles and orientation are
            // handled identically to normal processing/tiles.
            if raw_pixels <= MAX_PIXELS {
                let decoded = crate::decode_raster_oriented_srgb(input).map_err(|ge| {
                    CoreError::new(ge.code, format!("JPEG 解码失败：{}", ge.message))
                        .with_args(ge.args)
                })?;
                return Ok(DecodedForTiles { img: decoded.img, src_w, src_h });
            }
            return Err(CoreError::new("decode_failed", format!("JPEG 解码失败：{e}"))
                .with_args(json!({ "detail": e })));
        }
    };
    let img = apply_orientation(decoded_img, orientation);
    Ok(DecodedForTiles { img, src_w, src_h })
}

/// Build a complete JPEG tile bundle in one call. This legacy helper keeps
/// the whole decoded frame in memory and therefore bounds very large frames
/// with a DCT scale; interactive 100% views use the on-demand 1:1 ROI tile
/// session (`open_tile_session` / `RoiJpegSession`) instead.
pub fn jpeg_tiles(
    input: &[u8],
    tile: u32,
    quality: u8,
) -> Result<TileBundle, CoreError> {
    let decoded = decode_for_tiles(input)?;
    TileBundle::from_dynamic_image(decoded.img, decoded.src_w, decoded.src_h, tile, quality)
        .map_err(|e| CoreError::new("encode_failed", format!("瓦片编码失败：{e}")))
}

enum JpegTileSessionKind {
    Raster { img: image::RgbImage },
    Roi(RoiJpegSession),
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
    kind: JpegTileSessionKind,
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

/// Prepare a JPEG tile session. Small/medium JPEGs decode once into RGB for
/// fast raster crops; huge JPEGs keep the compressed stream in the caller's
/// retained input buffer and decode only requested ROI rectangles at 1:1
/// source resolution (no whole-frame downscale or 64 MP resolution cap).
pub fn open_tile_session(input: &[u8], tile: u32, quality: u8) -> Result<Value, CoreError> {
    reset_tile_session();
    let info = libjpeg_turbo_rs::probe(input).map_err(|e| {
        let detail = e.to_string();
        CoreError::new("decode_failed", format!("JPEG 解码失败：{detail}"))
            .with_args(json!({ "detail": detail }))
    })?;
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
    let tile = tile.clamp(64, 2048);
    let quality = quality.clamp(1, 100);
    let raw_pixels = raw_w as u64 * raw_h as u64;

    if raw_pixels <= MAX_RASTER_TILE_SESSION_PIXELS {
        let decoded = decode_for_tiles(input)?;
        let img = decoded.img.into_rgb8();
        let dec_w = img.width();
        let dec_h = img.height();
        if dec_w == 0 || dec_h == 0 {
            return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
        }
        let cols = dec_w.div_ceil(tile).max(1);
        let rows = dec_h.div_ceil(tile).max(1);
        let meta = json!({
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
            "tiles": [],
            "retainsInput": false,
            "fullResolution": true,
            "mode": "raster"
        });
        *tile_session_slot() = Some(JpegTileSession {
            src_w: decoded.src_w,
            src_h: decoded.src_h,
            dec_w,
            dec_h,
            tile,
            quality,
            cols,
            rows,
            kind: JpegTileSessionKind::Raster { img },
        });
        return Ok(meta);
    }

    let roi = RoiJpegSession::open(input.as_ptr(), input.len(), input, tile, quality)?;
    let meta = roi.meta_json();
    let src_w = meta.get("src_w").and_then(Value::as_u64).unwrap_or(src_w as u64) as u32;
    let src_h = meta.get("src_h").and_then(Value::as_u64).unwrap_or(src_h as u64) as u32;
    let cols = meta.get("cols").and_then(Value::as_u64).unwrap_or(1) as u32;
    let rows = meta.get("rows").and_then(Value::as_u64).unwrap_or(1) as u32;
    *tile_session_slot() = Some(JpegTileSession {
        src_w,
        src_h,
        dec_w: src_w,
        dec_h: src_h,
        tile,
        quality,
        cols,
        rows,
        kind: JpegTileSessionKind::Roi(roi),
    });
    Ok(meta)
}

/// Encode tiles intersecting `[ty_start, ty_end)` and `[tx_start, tx_end)`.
/// Ranges are clamped to the session grid; an empty clamped range is rejected.
pub fn tile_session_rect(
    row_range: Option<(u32, u32)>,
    col_range: Option<(u32, u32)>,
) -> Result<TileBundle, CoreError> {
    let Some(s) = tile_session_slot().as_ref() else {
        return Err(CoreError::new("tile_session", "瓦片会话尚未打开"));
    };
    let (ra, rb) = match row_range {
        Some((a, b)) => (a.min(s.rows), b.min(s.rows)),
        None => (0, s.rows),
    };
    let (ca, cb) = match col_range {
        Some((a, b)) => (a.min(s.cols), b.min(s.cols)),
        None => (0, s.cols),
    };
    if rb <= ra || cb <= ca {
        return Err(CoreError::new("invalid_range", "无效的瓦片范围"));
    }
    match &s.kind {
        JpegTileSessionKind::Raster { img } => {
            let mut bundle = TileBundle::new(s.src_w, s.src_h, s.dec_w, s.dec_h, s.tile, false);
            let raw = img.as_raw();
            let stride = s.dec_w as usize * 3;
            for ty in ra..rb {
                let y = ty * s.tile;
                let th = (s.dec_h - y).min(s.tile);
                for tx in ca..cb {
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
        JpegTileSessionKind::Roi(roi) => roi.render_tiles(ca, ra, cb - 1, rb - 1),
    }
}
