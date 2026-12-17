//! On-demand full-resolution JPEG ROI decoding for huge 100% tile views.
//!
//! Large JPEGs (well beyond the browser's comfortable full-frame decode
//! memory) are never decoded whole. The tile session keeps the compressed
//! stream alive in WASM and decodes only the viewport/ring rectangle needed
//! for each tile request:
//!   * baseline (single-scan Huffman) uses libjpeg-turbo-rs raw iMCU strips,
//!     which stream component planes one strip at a time;
//!   * progressive Huffman streams get a sparse coefficient decoder: all
//!     entropy symbols are consumed so bitstream state stays exact, but only
//!     ROI blocks keep their 64 coefficients; all other blocks retain a
//!     64-bit non-zero mask needed to consume refinement correction bits.
//! Both paths produce 1:1 source pixels for the requested tiles and apply
//! the same orientation, ICC and CMYK/YCCK conversion as the normal decoder.

use libjpeg_turbo_rs::common::huffman_table::HuffmanTable;
use libjpeg_turbo_rs::common::icc::reassemble_icc_profile;
use libjpeg_turbo_rs::common::quant_table::ZIGZAG_ORDER;
use libjpeg_turbo_rs::common::types::ColorSpace;
use libjpeg_turbo_rs::decode::bitstream::BitReader;
use libjpeg_turbo_rs::decode::color::ycbcr_to_rgb_pixel;
use libjpeg_turbo_rs::decode::huffman;
use libjpeg_turbo_rs::decode::idct::idct_8x8;
use libjpeg_turbo_rs::decode::marker::{JpegMetadata, MarkerReader};
use libjpeg_turbo_rs::{Decoder, JpegError};

use crate::jpeg_scaled::{cmyk_to_rgb, rgb_to_srgb};
use crate::tile_bundle::TileBundle;
use crate::CoreError;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RoiMode {
    Baseline,
    Progressive,
}

pub struct RoiJpegSession {
    input_ptr: *const u8,
    input_len: usize,
    raw_w: u32,
    raw_h: u32,
    src_w: u32,
    src_h: u32,
    orientation: u32,
    mode: RoiMode,
    color_space: ColorSpace,
    icc: Option<Vec<u8>>,
    tile: u32,
    quality: u8,
    cols: u32,
    rows: u32,
    meta: JpegMetadata,
}

struct RawRoiRgb {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    data: Vec<u8>,
}

fn jpeg_err(e: JpegError) -> CoreError {
    let detail = e.to_string();
    CoreError::new("decode_failed", format!("JPEG 瓦片解码失败：{detail}"))
        .with_args(serde_json::json!({ "detail": detail }))
}

fn roi_err(msg: impl Into<String>) -> CoreError {
    let msg = msg.into();
    CoreError::new("decode_failed", format!("JPEG 瓦片解码失败：{msg}"))
        .with_args(serde_json::json!({ "detail": msg }))
}

fn try_filled<T: Clone>(len: usize, value: T, what: &str) -> Result<Vec<T>, CoreError> {
    let mut v = Vec::new();
    v.try_reserve_exact(len)
        .map_err(|_| CoreError::new("out_of_memory", format!("内存不足（{what}）")))?;
    v.resize(len, value);
    Ok(v)
}

fn classify_color_space(meta: &JpegMetadata) -> ColorSpace {
    let comps = &meta.frame.components;
    match comps.len() {
        1 => ColorSpace::Grayscale,
        3 => {
            let ids = [comps[0].id, comps[1].id, comps[2].id];
            if meta.saw_jfif_marker_at_first_sos {
                ColorSpace::YCbCr
            } else if let Some(t) = meta.adobe_transform_at_first_sos {
                if t == 0 { ColorSpace::Rgb } else { ColorSpace::YCbCr }
            } else if ids == *b"RGB" {
                ColorSpace::Rgb
            } else {
                ColorSpace::YCbCr
            }
        }
        4 => match meta.adobe_transform_at_first_sos {
            Some(0) | None => ColorSpace::Cmyk,
            Some(_) => ColorSpace::Ycck,
        },
        _ => ColorSpace::YCbCr,
    }
}

impl RoiJpegSession {
    pub fn open(
        input_ptr: *const u8,
        input_len: usize,
        input: &[u8],
        tile: u32,
        quality: u8,
    ) -> Result<Self, CoreError> {
        let mut reader = MarkerReader::new(input);
        let meta = reader.read_markers().map_err(jpeg_err)?;
        let frame = &meta.frame;
        let raw_w = frame.width as u32;
        let raw_h = frame.height as u32;
        if raw_w == 0 || raw_h == 0 {
            return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
        }
        if frame.precision != 8 {
            return Err(roi_err(format!(
                "仅支持 8 位 JPEG 高清瓦片（当前 {} 位）",
                frame.precision
            )));
        }
        if frame.is_lossless || meta.is_arithmetic {
            return Err(roi_err("此 JPEG 编码模式暂不支持全分辨率瓦片"));
        }
        let mode = if frame.is_progressive {
            RoiMode::Progressive
        } else {
            // Raw strips stream single-scan interleaved Huffman streams. A
            // multi-scan baseline (non-interleaved components) would fall back
            // to a whole-frame decode inside the raw reader, which is exactly
            // what this path must avoid for huge files.
            let single_interleaved = meta.scans.len() <= 1
                && meta.scan.components.len() == frame.components.len();
            if !single_interleaved {
                return Err(roi_err("此 JPEG 扫描布局暂不支持全分辨率瓦片"));
            }
            RoiMode::Baseline
        };
        let orientation = crate::read_orientation(input);
        let (src_w, src_h) = if (5..=8).contains(&orientation) {
            (raw_h, raw_w)
        } else {
            (raw_w, raw_h)
        };
        let color_space = classify_color_space(&meta);
        let icc = reassemble_icc_profile(&meta.icc_chunks);
        let tile = tile.clamp(64, 2048);
        let quality = quality.clamp(1, 100);
        let cols = src_w.div_ceil(tile).max(1);
        let rows = src_h.div_ceil(tile).max(1);
        Ok(Self {
            input_ptr,
            input_len,
            raw_w,
            raw_h,
            src_w,
            src_h,
            orientation,
            mode,
            color_space,
            icc,
            tile,
            quality,
            cols,
            rows,
            meta,
        })
    }

    pub fn meta_json(&self) -> serde_json::Value {
        serde_json::json!({
            "ok": true,
            "format": "tiles",
            "tile": self.tile,
            "src_w": self.src_w,
            "src_h": self.src_h,
            "dec_w": self.src_w,
            "dec_h": self.src_h,
            "cols": self.cols,
            "rows": self.rows,
            "alpha": false,
            "codec": "jpeg",
            "mime": "image/jpeg",
            "tiles": [],
            "retainsInput": true,
            "fullResolution": true,
            "mode": if self.mode == RoiMode::Progressive { "progressive-roi" } else { "baseline-roi" }
        })
    }

    pub fn render_tiles(
        &self,
        tx0: u32,
        ty0: u32,
        tx1: u32,
        ty1: u32,
    ) -> Result<TileBundle, CoreError> {
        let tile = self.tile;
        let ox0 = tx0 * tile;
        let oy0 = ty0 * tile;
        let ox1 = ((tx1 + 1).saturating_mul(tile)).min(self.src_w);
        let oy1 = ((ty1 + 1).saturating_mul(tile)).min(self.src_h);
        if ox1 <= ox0 || oy1 <= oy0 {
            return Err(CoreError::new("invalid_range", "无效的瓦片范围"));
        }
        let (rx0, ry0, rx1, ry1) = map_oriented_rect_to_raw(
            self.orientation,
            self.raw_w,
            self.raw_h,
            ox0,
            oy0,
            ox1,
            oy1,
        );
        // SAFETY: the tile worker keeps the compressed input allocation alive
        // for the lifetime of this session (meta.retainsInput = true) and only
        // deallocates it after tiles_reset/tile-close drops the session.
        let input: &[u8] = unsafe { std::slice::from_raw_parts(self.input_ptr, self.input_len) };
        let raw = match self.mode {
            RoiMode::Baseline => decode_baseline_rect(
                input,
                &self.meta,
                self.color_space,
                self.icc.as_deref(),
                rx0,
                ry0,
                rx1,
                ry1,
            )?,
            RoiMode::Progressive => decode_progressive_rect(
                input,
                &self.meta,
                self.color_space,
                self.icc.as_deref(),
                rx0,
                ry0,
                rx1,
                ry1,
            )?,
        };
        let mut bundle = TileBundle::new(
            self.src_w,
            self.src_h,
            self.src_w,
            self.src_h,
            tile,
            false,
        );
        build_oriented_tiles(
            &raw,
            self.orientation,
            self.raw_w,
            self.raw_h,
            self.src_w,
            self.src_h,
            tile,
            self.quality,
            tx0,
            ty0,
            tx1,
            ty1,
            ox1,
            oy1,
            &mut bundle,
        )?;
        Ok(bundle)
    }
}

// ---------------------------------------------------------------------------
// Geometry / orientation helpers
// ---------------------------------------------------------------------------

fn oriented_to_raw(
    orientation: u32,
    raw_w: u32,
    raw_h: u32,
    ox: u32,
    oy: u32,
) -> (i64, i64) {
    let rw = raw_w as i64;
    let rh = raw_h as i64;
    let x = ox as i64;
    let y = oy as i64;
    match orientation {
        2 => (rw - 1 - x, y),
        3 => (rw - 1 - x, rh - 1 - y),
        4 => (x, rh - 1 - y),
        5 => (y, x),
        6 => (y, rh - 1 - x),
        7 => (rw - 1 - y, rh - 1 - x),
        8 => (rw - 1 - y, x),
        _ => (x, y),
    }
}

fn raw_to_oriented(
    orientation: u32,
    raw_w: u32,
    raw_h: u32,
    rx: u32,
    ry: u32,
) -> (u32, u32) {
    let rw = raw_w;
    let rh = raw_h;
    match orientation {
        2 => (rw - 1 - rx, ry),
        3 => (rw - 1 - rx, rh - 1 - ry),
        4 => (rx, rh - 1 - ry),
        5 => (ry, rx),
        6 => (rh - 1 - ry, rx),
        7 => (rh - 1 - ry, rw - 1 - rx),
        8 => (ry, rw - 1 - rx),
        _ => (rx, ry),
    }
}

fn map_oriented_rect_to_raw(
    orientation: u32,
    raw_w: u32,
    raw_h: u32,
    ox0: u32,
    oy0: u32,
    ox1: u32,
    oy1: u32,
) -> (u32, u32, u32, u32) {
    // ox1/oy1 are exclusive and within display dimensions.
    let corners = [
        (ox0, oy0),
        (ox1 - 1, oy0),
        (ox0, oy1 - 1),
        (ox1 - 1, oy1 - 1),
    ];
    let mut min_x = i64::MAX;
    let mut min_y = i64::MAX;
    let mut max_x = i64::MIN;
    let mut max_y = i64::MIN;
    for (ox, oy) in corners {
        let (rx, ry) = oriented_to_raw(orientation, raw_w, raw_h, ox, oy);
        min_x = min_x.min(rx);
        min_y = min_y.min(ry);
        max_x = max_x.max(rx);
        max_y = max_y.max(ry);
    }
    (
        min_x.max(0) as u32,
        min_y.max(0) as u32,
        (max_x + 1).min(raw_w as i64) as u32,
        (max_y + 1).min(raw_h as i64) as u32,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_oriented_tiles(
    raw: &RawRoiRgb,
    orientation: u32,
    raw_w: u32,
    raw_h: u32,
    src_w: u32,
    src_h: u32,
    tile: u32,
    quality: u8,
    tx0: u32,
    ty0: u32,
    tx1: u32,
    ty1: u32,
    ox1: u32,
    oy1: u32,
    bundle: &mut TileBundle,
) -> Result<(), CoreError> {
    let nx = (tx1 - tx0 + 1) as usize;
    let ny = (ty1 - ty0 + 1) as usize;
    if orientation == 1 {
        for ty in ty0..=ty1 {
            for tx in tx0..=tx1 {
                let px = tx * tile;
                let py = ty * tile;
                let tw = (src_w - px).min(tile);
                let th = (src_h - py).min(tile);
                let mut buf = try_filled((tw as usize) * (th as usize) * 3, 0u8, "JPEG 瓦片像素")?;
                let copy_w = tw as usize * 3;
                let sx = (px - raw.x) as usize;
                let sy = (py - raw.y) as usize;
                let src_stride = raw.w as usize * 3;
                for row in 0..th as usize {
                    let s = (sy + row) * src_stride + sx * 3;
                    let d = row * copy_w;
                    if s + copy_w > raw.data.len() || d + copy_w > buf.len() {
                        return Err(roi_err("JPEG 瓦片裁剪越界"));
                    }
                    buf[d..d + copy_w].copy_from_slice(&raw.data[s..s + copy_w]);
                }
                bundle
                    .push_rgb_tile(px, py, tw, th, &buf, quality)
                    .map_err(|e| CoreError::new("encode_failed", format!("瓦片编码失败：{e}")))?;
            }
        }
        return Ok(());
    }

    // General EXIF orientations: scatter raw pixels through the same
    // raw->display mapping as apply_orientation().
    let mut tiles: Vec<Vec<u8>> = Vec::with_capacity(nx * ny);
    let mut sizes: Vec<(u32, u32, u32, u32)> = Vec::with_capacity(nx * ny);
    for ty in ty0..=ty1 {
        for tx in tx0..=tx1 {
            let px = tx * tile;
            let py = ty * tile;
            let tw = (src_w - px).min(tile);
            let th = (src_h - py).min(tile);
            tiles.push(try_filled((tw as usize) * (th as usize) * 3, 0u8, "JPEG 瓦片像素")?);
            sizes.push((px, py, tw, th));
        }
    }
    let raw_stride = raw.w as usize * 3;
    for ry_rel in 0..raw.h {
        let ry = raw.y + ry_rel;
        let row_base = ry_rel as usize * raw_stride;
        for rx_rel in 0..raw.w {
            let rx = raw.x + rx_rel;
            let (dx, dy) = raw_to_oriented(orientation, raw_w, raw_h, rx, ry);
            if dx < tx0 * tile || dx >= ox1 || dy < ty0 * tile || dy >= oy1 {
                continue;
            }
            let tx = dx / tile;
            let ty = dy / tile;
            let ti = ((ty - ty0) as usize) * nx + ((tx - tx0) as usize);
            let (px, py, tw, th) = sizes[ti];
            let lx = dx - px;
            let ly = dy - py;
            if lx >= tw || ly >= th {
                continue;
            }
            let dst = (ly as usize * tw as usize + lx as usize) * 3;
            let src = row_base + (rx_rel as usize) * 3;
            tiles[ti][dst..dst + 3].copy_from_slice(&raw.data[src..src + 3]);
        }
    }
    for (ti, buf) in tiles.iter().enumerate() {
        let (px, py, tw, th) = sizes[ti];
        bundle
            .push_rgb_tile(px, py, tw, th, buf, quality)
            .map_err(|e| CoreError::new("encode_failed", format!("瓦片编码失败：{e}")))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Baseline (single-scan Huffman) via streaming raw strips
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn decode_baseline_rect(
    input: &[u8],
    meta: &JpegMetadata,
    color_space: ColorSpace,
    icc: Option<&[u8]>,
    rx0: u32,
    ry0: u32,
    rx1: u32,
    ry1: u32,
) -> Result<RawRoiRgb, CoreError> {
    let decoder = Decoder::new(input).map_err(jpeg_err)?;
    let mut reader = decoder.into_raw_strips().map_err(jpeg_err)?;
    let geom = reader.geometry().clone();
    let strip_h = geom.strip_height.max(1);
    let max_h = meta
        .frame
        .components
        .iter()
        .map(|c| c.horizontal_sampling as usize)
        .max()
        .unwrap_or(1);
    let max_v = meta
        .frame
        .components
        .iter()
        .map(|c| c.vertical_sampling as usize)
        .max()
        .unwrap_or(1);
    let rw = (rx1 - rx0) as usize;
    let rh = (ry1 - ry0) as usize;
    let ncomp = geom.components.len();
    let mut rgb = try_filled(rw * rh * 3, 0u8, "JPEG ROI RGB")?;
    let mut cmyk: Vec<u8> = if ncomp == 4 {
        try_filled(rw * rh * 4, 0u8, "JPEG ROI CMYK")?
    } else {
        Vec::new()
    };

    while let Some(strip) = reader.next_strip().map_err(jpeg_err)? {
        let strip_y0 = strip.index() * strip_h;
        let strip_y1 = (strip_y0 + strip_h).min(geom.height);
        if strip_y0 >= ry1 as usize {
            break;
        }
        if strip_y1 <= ry0 as usize {
            continue;
        }
        let mut planes = Vec::with_capacity(ncomp);
        for p in strip.planes() {
            planes.push(p);
        }
        let y_start = (ry0 as usize).max(strip_y0);
        let y_end = (ry1 as usize).min(strip_y1);
        for y in y_start..y_end {
            let local_y = y - strip_y0;
            let row_out = (y - ry0 as usize) * rw;
            let mut rows: Vec<(&[u8], usize)> = Vec::with_capacity(ncomp);
            for ci in 0..ncomp {
                let plane = &planes[ci];
                let vs = geom.components[ci].vertical_sampling;
                let cy = if vs == max_v { local_y } else { (local_y * vs) / max_v };
                let stride = plane.padded_width();
                let data = plane.padded_data();
                let off = (cy * stride).min(data.len().saturating_sub(plane.width()));
                rows.push((&data[off..off + plane.width()], geom.components[ci].horizontal_sampling));
            }
            if ncomp == 4 {
                let dst = &mut cmyk[row_out * 4..(row_out + rw) * 4];
                let (r0, _) = rows[0];
                let (r1, _) = rows[1];
                let (r2, _) = rows[2];
                let (r3, _) = rows[3];
                let h0 = geom.components[0].horizontal_sampling;
                let h1 = geom.components[1].horizontal_sampling;
                let h2 = geom.components[2].horizontal_sampling;
                let h3 = geom.components[3].horizontal_sampling;
                let ycck = color_space == ColorSpace::Ycck;
                for xi in 0..rw {
                    let x = rx0 as usize + xi;
                    let a = sample_nearest(r0, x, h0, max_h);
                    let b = sample_nearest(r1, x, h1, max_h);
                    let c = sample_nearest(r2, x, h2, max_h);
                    let d = sample_nearest(r3, x, h3, max_h);
                    let o = xi * 4;
                    if ycck {
                        let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                        dst[o] = rr;
                        dst[o + 1] = gg;
                        dst[o + 2] = bb;
                        dst[o + 3] = 255 - d;
                    } else {
                        dst[o] = 255 - a;
                        dst[o + 1] = 255 - b;
                        dst[o + 2] = 255 - c;
                        dst[o + 3] = 255 - d;
                    }
                }
            } else {
                let dst = &mut rgb[row_out * 3..(row_out + rw) * 3];
                if ncomp == 1 {
                    let (r0, _) = rows[0];
                    let h0 = geom.components[0].horizontal_sampling;
                    for xi in 0..rw {
                        let x = rx0 as usize + xi;
                        let g = sample_nearest(r0, x, h0, max_h);
                        let o = xi * 3;
                        dst[o] = g;
                        dst[o + 1] = g;
                        dst[o + 2] = g;
                    }
                } else {
                    let (r0, _) = rows[0];
                    let (r1, _) = rows[1];
                    let (r2, _) = rows[2];
                    let h0 = geom.components[0].horizontal_sampling;
                    let h1 = geom.components[1].horizontal_sampling;
                    let h2 = geom.components[2].horizontal_sampling;
                    let direct_rgb = color_space == ColorSpace::Rgb;
                    for xi in 0..rw {
                        let x = rx0 as usize + xi;
                        let a = sample_nearest(r0, x, h0, max_h);
                        let b = sample_nearest(r1, x, h1, max_h);
                        let c = sample_nearest(r2, x, h2, max_h);
                        let o = xi * 3;
                        if direct_rgb {
                            dst[o] = a;
                            dst[o + 1] = b;
                            dst[o + 2] = c;
                        } else {
                            let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                            dst[o] = rr;
                            dst[o + 1] = gg;
                            dst[o + 2] = bb;
                        }
                    }
                }
            }
        }
    }

    let data = if ncomp == 4 {
        let out = cmyk_to_rgb(&cmyk, rw, rh, icc);
        if out.len() != rw * rh * 3 {
            return Err(roi_err("JPEG CMYK 色彩转换失败"));
        }
        out
    } else {
        if ncomp == 3 {
            rgb_to_srgb(&mut rgb, rw, rh, icc);
        }
        rgb
    };
    Ok(RawRoiRgb {
        x: rx0,
        y: ry0,
        w: rx1 - rx0,
        h: ry1 - ry0,
        data,
    })
}

fn sample_nearest(row: &[u8], x: usize, h_samp: usize, max_h: usize) -> u8 {
    if row.is_empty() {
        return 128;
    }
    let cx = if h_samp == max_h { x } else { (x * h_samp) / max_h };
    row[cx.min(row.len() - 1)]
}

// ---------------------------------------------------------------------------
// Progressive (SOF2) sparse ROI coefficient decoding
// ---------------------------------------------------------------------------

struct ProgComp {
    h_samp: usize,
    v_samp: usize,
    blocks_x: usize,
    width_in_blocks: usize,
    height_in_blocks: usize,
    active_w: usize,
    active_h: usize,
    quant: [u16; 64],
    mask: Vec<u64>,
    bx0: usize,
    by0: usize,
    bw: usize,
    bh: usize,
    coeffs: Vec<[i16; 64]>,
    plane_w: usize,
    plane_h: usize,
    plane: Vec<u8>,
}

fn extend_dc(value: u16, size: u8) -> i16 {
    if !(1..=15).contains(&size) {
        return value as i16;
    }
    let half = 1u16 << (size - 1);
    let mask = if value < half { -1i32 } else { 0 };
    let offset = (((1i32 << size).wrapping_sub(1)) & mask) as i16;
    (value as i16).wrapping_sub(offset)
}

fn ac_first_sparse(
    reader: &mut BitReader,
    table: &HuffmanTable,
    ss: u8,
    se: u8,
    al: u8,
    eob_run: &mut u16,
    mask: &mut u64,
    mut coeffs: Option<&mut [i16; 64]>,
) -> Result<(), JpegError> {
    if ss < 1 || se < ss || se > 63 {
        return Err(JpegError::CorruptData(format!(
            "progressive AC-first scan bounds: ss={ss} se={se}"
        )));
    }
    if *eob_run > 0 {
        *eob_run -= 1;
        return Ok(());
    }
    let se_usize = se as usize;
    let mut k = ss as usize;
    while k <= se_usize {
        let peek = reader.peek_bits(16);
        let (ac_entry, symbol, code_len) = table.lookup_combined(peek);
        if ac_entry != 0 {
            let total_bits = (ac_entry & 0x0f) as u8;
            let run = ((ac_entry >> 4) & 0x0f) as usize;
            let coeff = (ac_entry >> 8) << al;
            k += run;
            reader.skip_bits(total_bits);
            if k >= 64 {
                *mask |= 1u64 << 63;
                if let Some(cf) = coeffs.as_deref_mut() {
                    cf[63] = coeff;
                }
                break;
            }
            *mask |= 1u64 << k;
            if let Some(cf) = coeffs.as_deref_mut() {
                cf[ZIGZAG_ORDER[k]] = coeff;
            }
            k += 1;
            continue;
        }
        let (symbol, code_len) = if code_len > 0 {
            (symbol, code_len)
        } else {
            table.lookup(peek)?
        };
        reader.skip_bits(code_len);
        let run_length = (symbol >> 4) as usize;
        let bit_size = symbol & 0x0f;
        if bit_size != 0 {
            k += run_length;
            let extra = reader.read_bits(bit_size);
            let coeff = extend_dc(extra, bit_size);
            if k >= 64 {
                *mask |= 1u64 << 63;
                if let Some(cf) = coeffs.as_deref_mut() {
                    cf[63] = coeff << al;
                }
                break;
            }
            *mask |= 1u64 << k;
            if let Some(cf) = coeffs.as_deref_mut() {
                cf[ZIGZAG_ORDER[k]] = coeff << al;
            }
            k += 1;
        } else if run_length == 15 {
            k += 16;
        } else {
            *eob_run = (1u16 << run_length) - 1;
            if run_length > 0 {
                *eob_run += reader.read_bits(run_length as u8);
            }
            return Ok(());
        }
    }
    Ok(())
}

fn apply_refine_bit(reader: &mut BitReader, coeff: &mut i16, p1: i16) {
    let bit = reader.read_bits(1);
    if bit != 0 && (*coeff & p1) == 0 {
        if *coeff > 0 {
            *coeff = coeff.wrapping_add(p1);
        } else {
            *coeff = coeff.wrapping_sub(p1);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn ac_refine_sparse(
    reader: &mut BitReader,
    table: &HuffmanTable,
    ss: u8,
    se: u8,
    al: u8,
    eob_run: &mut u16,
    mask: &mut u64,
    mut coeffs: Option<&mut [i16; 64]>,
) -> Result<(), JpegError> {
    if ss < 1 || se < ss || se > 63 {
        return Err(JpegError::CorruptData(format!(
            "progressive AC-refine scan bounds: ss={ss} se={se}"
        )));
    }
    let p1: i16 = 1i16 << al;
    let m1: i16 = (-1i16) << al;
    let se = se as usize;
    let mut k = ss as usize;
    if *eob_run == 0 {
        while k <= se {
            let peek = reader.peek_bits(16);
            let (symbol, code_len) = {
                let (s, l) = table.lookup_fast(peek);
                if l > 0 {
                    (s, l)
                } else {
                    table.lookup(peek)?
                }
            };
            reader.skip_bits(code_len);
            let mut r = (symbol >> 4) as i32;
            let s = symbol & 0x0f;
            let new_val: i16;
            if s != 0 {
                let sign_bit = reader.read_bits(1);
                new_val = if sign_bit != 0 { p1 } else { m1 };
            } else {
                new_val = 0;
                if r != 15 {
                    *eob_run = 1u16 << r;
                    if r > 0 {
                        *eob_run += reader.read_bits(r as u8);
                    }
                    break;
                }
            }
            loop {
                if k > se {
                    break;
                }
                if (*mask & (1u64 << k)) != 0 {
                    if let Some(cf) = coeffs.as_deref_mut() {
                        let natural = ZIGZAG_ORDER[k];
                        apply_refine_bit(reader, &mut cf[natural], p1);
                    } else {
                        let _ = reader.read_bits(1);
                    }
                } else {
                    r -= 1;
                    if r < 0 {
                        break;
                    }
                }
                k += 1;
            }
            if new_val != 0 {
                if k < 64 {
                    *mask |= 1u64 << k;
                    if let Some(cf) = coeffs.as_deref_mut() {
                        cf[ZIGZAG_ORDER[k]] = new_val;
                    }
                } else if k < 80 {
                    *mask |= 1u64 << 63;
                    if let Some(cf) = coeffs.as_deref_mut() {
                        cf[63] = new_val;
                    }
                }
            }
            k += 1;
        }
    }
    if *eob_run > 0 {
        let highest = if *mask == 0 {
            0
        } else {
            63 - mask.leading_zeros() as usize
        };
        let bound = se.min(highest);
        while k <= bound {
            if (*mask & (1u64 << k)) != 0 {
                if let Some(cf) = coeffs.as_deref_mut() {
                    let natural = ZIGZAG_ORDER[k];
                    apply_refine_bit(reader, &mut cf[natural], p1);
                } else {
                    let _ = reader.read_bits(1);
                }
            }
            k += 1;
        }
        *eob_run -= 1;
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct ScanCompSel {
    comp_idx: usize,
    dc_table_idx: usize,
    ac_table_idx: usize,
}

fn resolve_scan_comps(meta: &JpegMetadata, scan_idx: usize) -> Result<Vec<ScanCompSel>, CoreError> {
    let scan = &meta.scans[scan_idx];
    let mut out = Vec::with_capacity(scan.header.components.len());
    for sc in &scan.header.components {
        let ci = meta
            .frame
            .components
            .iter()
            .position(|fc| fc.id == sc.component_id)
            .ok_or_else(|| roi_err("SOS 引用了不存在的颜色分量"))?;
        out.push(ScanCompSel {
            comp_idx: ci,
            dc_table_idx: sc.dc_table_index as usize,
            ac_table_idx: sc.ac_table_index as usize,
        });
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn decode_progressive_rect(
    input: &[u8],
    meta: &JpegMetadata,
    color_space: ColorSpace,
    icc: Option<&[u8]>,
    rx0: u32,
    ry0: u32,
    rx1: u32,
    ry1: u32,
) -> Result<RawRoiRgb, CoreError> {
    let frame = &meta.frame;
    let raw_w = frame.width as usize;
    let raw_h = frame.height as usize;
    let ncomp = frame.components.len();
    if ncomp == 0 || ncomp > 4 {
        return Err(roi_err("不支持的 JPEG 颜色分量数量"));
    }
    let max_h = frame
        .components
        .iter()
        .map(|c| c.horizontal_sampling as usize)
        .max()
        .unwrap_or(1);
    let max_v = frame
        .components
        .iter()
        .map(|c| c.vertical_sampling as usize)
        .max()
        .unwrap_or(1);
    let mcus_x = raw_w.div_ceil(max_h * 8);
    let mcus_y = raw_h.div_ceil(max_v * 8);
    let rx0u = rx0 as usize;
    let ry0u = ry0 as usize;
    let rx1u = rx1 as usize;
    let ry1u = ry1 as usize;

    let mut comps: Vec<ProgComp> = Vec::with_capacity(ncomp);
    for comp in &frame.components {
        let h_samp = comp.horizontal_sampling as usize;
        let v_samp = comp.vertical_sampling as usize;
        let blocks_x = mcus_x * h_samp;
        let blocks_y = mcus_y * v_samp;
        let width_in_blocks = (raw_w * h_samp).div_ceil(max_h * 8);
        let height_in_blocks = (raw_h * v_samp).div_ceil(max_v * 8);
        let active_w = (raw_w * h_samp).div_ceil(max_h);
        let active_h = (raw_h * v_samp).div_ceil(max_v);
        let quant = meta
            .quant_tables
            .get(comp.quant_table_index as usize)
            .and_then(|q| q.as_ref())
            .ok_or_else(|| roi_err("JPEG 量化表缺失"))?
            .values;
        // Block rect covering the target raw rectangle plus two component
        // samples of interpolation margin on each side.
        let sx0 = ((rx0u * h_samp) / max_h).saturating_sub(2);
        let sx1 = (((rx1u * h_samp).div_ceil(max_h)) + 2).min(active_w);
        let sy0 = ((ry0u * v_samp) / max_v).saturating_sub(2);
        let sy1 = (((ry1u * v_samp).div_ceil(max_v)) + 2).min(active_h);
        let bx0 = (sx0 / 8).min(blocks_x.saturating_sub(1));
        let by0 = (sy0 / 8).min(blocks_y.saturating_sub(1));
        let bx1 = ((sx1 + 7) / 8).clamp(bx0 + 1, blocks_x);
        let by1 = ((sy1 + 7) / 8).clamp(by0 + 1, blocks_y);
        let bw = bx1 - bx0;
        let bh = by1 - by0;
        let mask_len = blocks_x
            .checked_mul(blocks_y)
            .ok_or_else(|| roi_err("JPEG 块网格溢出"))?;
        let mask = try_filled(mask_len, 0u64, "JPEG 渐进式掩码")?;
        let coeffs = try_filled(bw * bh, [0i16; 64], "JPEG 渐进式系数")?;
        comps.push(ProgComp {
            h_samp,
            v_samp,
            blocks_x,
            width_in_blocks,
            height_in_blocks,
            active_w,
            active_h,
            quant,
            mask,
            bx0,
            by0,
            bw,
            bh,
            coeffs,
            plane_w: 0,
            plane_h: 0,
            plane: Vec::new(),
        });
    }

    for scan_idx in 0..meta.scans.len() {
        let scan_info = &meta.scans[scan_idx];
        let scan = &scan_info.header;
        let ss = scan.spec_start;
        let se = scan.spec_end;
        let ah = scan.succ_high;
        let al = scan.succ_low;
        let is_dc = ss == 0 && se == 0;
        let sels = resolve_scan_comps(meta, scan_idx)?;
        let entropy = input
            .get(scan_info.data_offset..)
            .ok_or_else(|| roi_err("JPEG 扫描偏移越界"))?;
        let mut reader = BitReader::new(entropy);
        let restart_interval = scan_info.restart_interval as u32;

        if sels.len() > 1 {
            if !is_dc {
                return Err(roi_err("不支持的渐进式交错 AC 扫描"));
            }
            let dc_tables: Vec<Option<&HuffmanTable>> = if ah == 0 {
                sels
                    .iter()
                    .map(|s| {
                        scan_info.dc_huffman_tables[s.dc_table_idx]
                            .as_deref()
                            .map(Some)
                            .ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))
                    })
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                vec![None; sels.len()]
            };
            let mut dc_preds = [0i16; 4];
            let mut restart_countdown = restart_interval;
            for mcu_y in 0..mcus_y {
                for mcu_x in 0..mcus_x {
                    if restart_interval > 0 {
                        if restart_countdown == 0 {
                            reader.reset();
                            dc_preds = [0i16; 4];
                            restart_countdown = restart_interval;
                        }
                        restart_countdown -= 1;
                    }
                    for (si, sel) in sels.iter().enumerate() {
                        let ci = sel.comp_idx;
                        let (h_samp, v_samp, blocks_x) = {
                            let c = &comps[ci];
                            (c.h_samp, c.v_samp, c.blocks_x)
                        };
                        for v in 0..v_samp {
                            for h in 0..h_samp {
                                let bx = mcu_x * h_samp + h;
                                let by = mcu_y * v_samp + v;
                                let block_idx = by * blocks_x + bx;
                                let comp = &mut comps[ci];
                                let roi_idx = if bx >= comp.bx0
                                    && bx < comp.bx0 + comp.bw
                                    && by >= comp.by0
                                    && by < comp.by0 + comp.bh
                                {
                                    Some((by - comp.by0) * comp.bw + (bx - comp.bx0))
                                } else {
                                    None
                                };
                                if ah == 0 {
                                    let table = dc_tables[si].ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))?;
                                    let diff = huffman::decode_dc_coefficient(&mut reader, table)
                                        .map_err(jpeg_err)?;
                                    dc_preds[ci] = dc_preds[ci].wrapping_add(diff);
                                    let val = dc_preds[ci].wrapping_shl(al as u32);
                                    if let Some(idx) = roi_idx {
                                        comp.coeffs[idx][0] = val;
                                        if val != 0 {
                                            comp.mask[block_idx] |= 1;
                                        }
                                    }
                                } else {
                                    let bit = reader.read_bits(1);
                                    if let Some(idx) = roi_idx {
                                        if bit != 0 {
                                            comp.coeffs[idx][0] |= 1i16 << al;
                                            comp.mask[block_idx] |= 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        } else {
            let sel = sels[0];
            let ci = sel.comp_idx;
            let scan_blocks_x = comps[ci].width_in_blocks;
            let scan_blocks_y = comps[ci].height_in_blocks;
            let stride = comps[ci].blocks_x;
            let dc_table = if is_dc && ah == 0 {
                Some(
                    scan_info.dc_huffman_tables[sel.dc_table_idx]
                        .as_deref()
                        .ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))?,
                )
            } else {
                None
            };
            let ac_table = if !is_dc {
                Some(
                    scan_info.ac_huffman_tables[sel.ac_table_idx]
                        .as_deref()
                        .ok_or_else(|| roi_err("JPEG AC 霍夫曼表缺失"))?,
                )
            } else {
                None
            };
            let mut dc_pred = 0i16;
            let mut eob_run = 0u16;
            let mut restart_countdown = restart_interval;
            let ProgComp {
                mask,
                coeffs,
                bx0,
                by0,
                bw,
                bh,
                ..
            } = &mut comps[ci];
            let bx0 = *bx0;
            let by0 = *by0;
            let bw = *bw;
            let bh = *bh;
            for by in 0..scan_blocks_y {
                for bx in 0..scan_blocks_x {
                    if restart_interval > 0 {
                        if restart_countdown == 0 {
                            reader.reset();
                            dc_pred = 0;
                            eob_run = 0;
                            restart_countdown = restart_interval;
                        }
                        restart_countdown -= 1;
                    }
                    let block_idx = by * stride + bx;
                    if block_idx >= mask.len() {
                        return Err(roi_err("JPEG 块索引越界"));
                    }
                    let roi_idx = if bx >= bx0 && bx < bx0 + bw && by >= by0 && by < by0 + bh {
                        Some((by - by0) * bw + (bx - bx0))
                    } else {
                        None
                    };
                    let m = &mut mask[block_idx];
                    if is_dc {
                        if ah == 0 {
                            let table = dc_table.ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))?;
                            let diff = huffman::decode_dc_coefficient(&mut reader, table)
                                .map_err(jpeg_err)?;
                            dc_pred = dc_pred.wrapping_add(diff);
                            let val = dc_pred.wrapping_shl(al as u32);
                            if let Some(idx) = roi_idx {
                                coeffs[idx][0] = val;
                                if val != 0 {
                                    *m |= 1;
                                }
                            }
                        } else {
                            let bit = reader.read_bits(1);
                            if let Some(idx) = roi_idx {
                                if bit != 0 {
                                    coeffs[idx][0] |= 1i16 << al;
                                    *m |= 1;
                                }
                            }
                        }
                    } else if ah == 0 {
                        let table = ac_table.ok_or_else(|| roi_err("JPEG AC 霍夫曼表缺失"))?;
                        match roi_idx {
                            Some(idx) => {
                                ac_first_sparse(
                                    &mut reader,
                                    table,
                                    ss,
                                    se,
                                    al,
                                    &mut eob_run,
                                    m,
                                    Some(&mut coeffs[idx]),
                                )
                                .map_err(jpeg_err)?;
                            }
                            None => {
                                ac_first_sparse(
                                    &mut reader,
                                    table,
                                    ss,
                                    se,
                                    al,
                                    &mut eob_run,
                                    m,
                                    None,
                                )
                                .map_err(jpeg_err)?;
                            }
                        }
                    } else {
                        let table = ac_table.ok_or_else(|| roi_err("JPEG AC 霍夫曼表缺失"))?;
                        match roi_idx {
                            Some(idx) => {
                                ac_refine_sparse(
                                    &mut reader,
                                    table,
                                    ss,
                                    se,
                                    al,
                                    &mut eob_run,
                                    m,
                                    Some(&mut coeffs[idx]),
                                )
                                .map_err(jpeg_err)?;
                            }
                            None => {
                                ac_refine_sparse(
                                    &mut reader,
                                    table,
                                    ss,
                                    se,
                                    al,
                                    &mut eob_run,
                                    m,
                                    None,
                                )
                                .map_err(jpeg_err)?;
                            }
                        }
                    }
                }
            }
        }
    }

    // Coefficients for the ROI are complete. Release the whole-frame masks
    // first, then run IDCT only for ROI blocks into compact component planes.
    for comp in &mut comps {
        comp.mask = Vec::new();
        let pw = comp.bw * 8;
        let ph = comp.bh * 8;
        let mut plane = try_filled(pw * ph, 0u8, "JPEG 渐进式平面")?;
        for ly in 0..comp.bh {
            for lx in 0..comp.bw {
                let src_block = &comp.coeffs[ly * comp.bw + lx];
                let mut dequant = [0i16; 64];
                for i in 0..64 {
                    dequant[i] = src_block[i].wrapping_mul(comp.quant[i] as i16);
                }
                let block = idct_8x8(&dequant);
                for r in 0..8 {
                    let dst_row = (ly * 8 + r) * pw + lx * 8;
                    for c in 0..8 {
                        let v = (block[r * 8 + c] as i32 + 128).clamp(0, 255) as u8;
                        plane[dst_row + c] = v;
                    }
                }
            }
        }
        comp.coeffs = Vec::new();
        comp.plane_w = pw;
        comp.plane_h = ph;
        comp.plane = plane;
    }

    let rw = rx1u - rx0u;
    let rh = ry1u - ry0u;
    let all_full_sampling = comps
        .iter()
        .all(|c| c.h_samp == max_h && c.v_samp == max_v);
    let ncomp = comps.len();
    let mut rgb = try_filled(rw * rh * 3, 0u8, "JPEG ROI RGB")?;
    let mut cmyk = if ncomp == 4 {
        try_filled(rw * rh * 4, 0u8, "JPEG ROI CMYK")?
    } else {
        Vec::new()
    };
    for y_rel in 0..rh {
        let y = ry0u + y_rel;
        let row_out = y_rel * rw;
        if ncomp == 4 {
            let dst = &mut cmyk[row_out * 4..(row_out + rw) * 4];
            let ycck = color_space == ColorSpace::Ycck;
            if all_full_sampling {
                let c0 = &comps[0];
                let c1 = &comps[1];
                let c2 = &comps[2];
                let c3 = &comps[3];
                let ly0 = (y - c0.by0 * 8) as usize;
                let ly1 = (y - c1.by0 * 8) as usize;
                let ly2 = (y - c2.by0 * 8) as usize;
                let ly3 = (y - c3.by0 * 8) as usize;
                let row0 = ly0.min(c0.plane_h - 1) * c0.plane_w;
                let row1 = ly1.min(c1.plane_h - 1) * c1.plane_w;
                let row2 = ly2.min(c2.plane_h - 1) * c2.plane_w;
                let row3 = ly3.min(c3.plane_h - 1) * c3.plane_w;
                for x_rel in 0..rw {
                    let x = rx0u + x_rel;
                    let lx0 = (x - c0.bx0 * 8).min(c0.plane_w - 1);
                    let lx1 = (x - c1.bx0 * 8).min(c1.plane_w - 1);
                    let lx2 = (x - c2.bx0 * 8).min(c2.plane_w - 1);
                    let lx3 = (x - c3.bx0 * 8).min(c3.plane_w - 1);
                    let a = c0.plane[row0 + lx0];
                    let b = c1.plane[row1 + lx1];
                    let c = c2.plane[row2 + lx2];
                    let d = c3.plane[row3 + lx3];
                    let o = x_rel * 4;
                    if ycck {
                        let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                        dst[o] = rr;
                        dst[o + 1] = gg;
                        dst[o + 2] = bb;
                        dst[o + 3] = 255 - d;
                    } else {
                        dst[o] = 255 - a;
                        dst[o + 1] = 255 - b;
                        dst[o + 2] = 255 - c;
                        dst[o + 3] = 255 - d;
                    }
                }
            } else {
                for x_rel in 0..rw {
                    let x = rx0u + x_rel;
                    let a = sample_bilinear(&comps[0], x, y, max_h, max_v);
                    let b = sample_bilinear(&comps[1], x, y, max_h, max_v);
                    let c = sample_bilinear(&comps[2], x, y, max_h, max_v);
                    let d = sample_bilinear(&comps[3], x, y, max_h, max_v);
                    let o = x_rel * 4;
                    if ycck {
                        let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                        dst[o] = rr;
                        dst[o + 1] = gg;
                        dst[o + 2] = bb;
                        dst[o + 3] = 255 - d;
                    } else {
                        dst[o] = 255 - a;
                        dst[o + 1] = 255 - b;
                        dst[o + 2] = 255 - c;
                        dst[o + 3] = 255 - d;
                    }
                }
            }
        } else if ncomp == 1 {
            let dst = &mut rgb[row_out * 3..(row_out + rw) * 3];
            for x_rel in 0..rw {
                let x = rx0u + x_rel;
                let a = if all_full_sampling {
                    let c = &comps[0];
                    let ly = (y - c.by0 * 8).min(c.plane_h - 1);
                    let lx = (x - c.bx0 * 8).min(c.plane_w - 1);
                    c.plane[ly * c.plane_w + lx]
                } else {
                    sample_bilinear(&comps[0], x, y, max_h, max_v)
                };
                let o = x_rel * 3;
                dst[o] = a;
                dst[o + 1] = a;
                dst[o + 2] = a;
            }
        } else {
            let dst = &mut rgb[row_out * 3..(row_out + rw) * 3];
            let direct_rgb = color_space == ColorSpace::Rgb;
            if all_full_sampling {
                let c0 = &comps[0];
                let c1 = &comps[1];
                let c2 = &comps[2];
                let row0 = (y - c0.by0 * 8).min(c0.plane_h - 1) * c0.plane_w;
                let row1 = (y - c1.by0 * 8).min(c1.plane_h - 1) * c1.plane_w;
                let row2 = (y - c2.by0 * 8).min(c2.plane_h - 1) * c2.plane_w;
                for x_rel in 0..rw {
                    let x = rx0u + x_rel;
                    let a = c0.plane[row0 + (x - c0.bx0 * 8).min(c0.plane_w - 1)];
                    let b = c1.plane[row1 + (x - c1.bx0 * 8).min(c1.plane_w - 1)];
                    let c = c2.plane[row2 + (x - c2.bx0 * 8).min(c2.plane_w - 1)];
                    let o = x_rel * 3;
                    if direct_rgb {
                        dst[o] = a;
                        dst[o + 1] = b;
                        dst[o + 2] = c;
                    } else {
                        let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                        dst[o] = rr;
                        dst[o + 1] = gg;
                        dst[o + 2] = bb;
                    }
                }
            } else {
                for x_rel in 0..rw {
                    let x = rx0u + x_rel;
                    let a = sample_bilinear(&comps[0], x, y, max_h, max_v);
                    let b = sample_bilinear(&comps[1], x, y, max_h, max_v);
                    let c = sample_bilinear(&comps[2], x, y, max_h, max_v);
                    let o = x_rel * 3;
                    if direct_rgb {
                        dst[o] = a;
                        dst[o + 1] = b;
                        dst[o + 2] = c;
                    } else {
                        let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                        dst[o] = rr;
                        dst[o + 1] = gg;
                        dst[o + 2] = bb;
                    }
                }
            }
        }
    }
    let data = if comps.len() == 4 {
        let out = cmyk_to_rgb(&cmyk, rw, rh, icc);
        if out.len() != rw * rh * 3 {
            return Err(roi_err("JPEG CMYK 色彩转换失败"));
        }
        out
    } else {
        if comps.len() == 3 {
            rgb_to_srgb(&mut rgb, rw, rh, icc);
        }
        rgb
    };
    Ok(RawRoiRgb {
        x: rx0,
        y: ry0,
        w: rx1 - rx0,
        h: ry1 - ry0,
        data,
    })
}

fn sample_bilinear(comp: &ProgComp, x: usize, y: usize, max_h: usize, max_v: usize) -> u8 {
    if comp.active_w == 0 || comp.active_h == 0 || comp.plane_w == 0 || comp.plane_h == 0 {
        return 128;
    }
    let sx = ((x as f32 + 0.5) * comp.h_samp as f32 / max_h as f32 - 0.5)
        .clamp(0.0, (comp.active_w - 1) as f32);
    let sy = ((y as f32 + 0.5) * comp.v_samp as f32 / max_v as f32 - 0.5)
        .clamp(0.0, (comp.active_h - 1) as f32);
    let lx = (sx - (comp.bx0 * 8) as f32).clamp(0.0, (comp.plane_w - 1) as f32);
    let ly = (sy - (comp.by0 * 8) as f32).clamp(0.0, (comp.plane_h - 1) as f32);
    let x0 = lx.floor() as usize;
    let y0 = ly.floor() as usize;
    let x1 = (x0 + 1).min(comp.plane_w - 1);
    let y1 = (y0 + 1).min(comp.plane_h - 1);
    let fx = lx - x0 as f32;
    let fy = ly - y0 as f32;
    let p = |xx: usize, yy: usize| comp.plane[yy * comp.plane_w + xx] as f32;
    let top = p(x0, y0) * (1.0 - fx) + p(x1, y0) * fx;
    let bot = p(x0, y1) * (1.0 - fx) + p(x1, y1) * fx;
    (top * (1.0 - fy) + bot * fy + 0.5).clamp(0.0, 255.0) as u8
}

// ---------------------------------------------------------------------------
// Huge progressive preview: DC-only 1/8-scale decode
// ---------------------------------------------------------------------------

struct PreviewComp {
    h_samp: usize,
    v_samp: usize,
    blocks_x: usize,
    plane_w: usize,
    plane_h: usize,
    quant0: u16,
    dc: Vec<i16>,
    plane: Vec<u8>,
}

/// Fast, bounded-memory preview source for huge progressive JPEGs.
///
/// Runs only DC scans (and their refinement scans) across the entropy stream,
/// keeping one i16 per 8x8 block, then reconstructs 1x1 IDCT samples. This is
/// the same resolution as libjpeg's 1/8 DCT-scaled output for full-sampling
/// components, without allocating progressive coefficient buffers for every
/// block. Returns `None` for non-progressive/unsupported streams.
pub fn progressive_dc_preview(input: &[u8]) -> Result<Option<image::DynamicImage>, CoreError> {
    let mut marker_reader = MarkerReader::new(input);
    let meta = marker_reader.read_markers().map_err(jpeg_err)?;
    let frame = &meta.frame;
    if !frame.is_progressive
        || frame.precision != 8
        || frame.is_lossless
        || meta.is_arithmetic
    {
        return Ok(None);
    }
    let raw_w = frame.width as usize;
    let raw_h = frame.height as usize;
    let ncomp = frame.components.len();
    if raw_w == 0 || raw_h == 0 || ncomp == 0 || ncomp > 4 {
        return Err(roi_err("不支持的 JPEG 预览尺寸"));
    }
    let max_h = frame
        .components
        .iter()
        .map(|c| c.horizontal_sampling as usize)
        .max()
        .unwrap_or(1);
    let max_v = frame
        .components
        .iter()
        .map(|c| c.vertical_sampling as usize)
        .max()
        .unwrap_or(1);
    let mcus_x = raw_w.div_ceil(max_h * 8);
    let mcus_y = raw_h.div_ceil(max_v * 8);
    let mut comps: Vec<PreviewComp> = Vec::with_capacity(ncomp);
    for comp in &frame.components {
        let h_samp = comp.horizontal_sampling as usize;
        let v_samp = comp.vertical_sampling as usize;
        let blocks_x = mcus_x * h_samp;
        let blocks_y = mcus_y * v_samp;
        let plane_w = (raw_w * h_samp).div_ceil(max_h * 8);
        let plane_h = (raw_h * v_samp).div_ceil(max_v * 8);
        let quant = meta
            .quant_tables
            .get(comp.quant_table_index as usize)
            .and_then(|q| q.as_ref())
            .ok_or_else(|| roi_err("JPEG 量化表缺失"))?;
        let dc = try_filled(blocks_x * blocks_y, 0i16, "JPEG 预览 DC")?;
        comps.push(PreviewComp {
            h_samp,
            v_samp,
            blocks_x,
            plane_w,
            plane_h,
            quant0: quant.values[0],
            dc,
            plane: Vec::new(),
        });
    }

    for scan_idx in 0..meta.scans.len() {
        let scan_info = &meta.scans[scan_idx];
        let scan = &scan_info.header;
        if !(scan.spec_start == 0 && scan.spec_end == 0) {
            // AC scans do not contribute to the 1/8 (DC-only) preview.
            continue;
        }
        let ah = scan.succ_high;
        let al = scan.succ_low;
        let sels = resolve_scan_comps(&meta, scan_idx)?;
        let entropy = input
            .get(scan_info.data_offset..)
            .ok_or_else(|| roi_err("JPEG 扫描偏移越界"))?;
        let mut reader = BitReader::new(entropy);
        let restart_interval = scan_info.restart_interval as u32;
        if sels.len() > 1 {
            let dc_tables: Vec<Option<&HuffmanTable>> = if ah == 0 {
                sels.iter()
                    .map(|s| {
                        scan_info.dc_huffman_tables[s.dc_table_idx]
                            .as_deref()
                            .map(Some)
                            .ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))
                    })
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                vec![None; sels.len()]
            };
            let mut dc_preds = [0i16; 4];
            let mut restart_countdown = restart_interval;
            for mcu_y in 0..mcus_y {
                for mcu_x in 0..mcus_x {
                    if restart_interval > 0 {
                        if restart_countdown == 0 {
                            reader.reset();
                            dc_preds = [0i16; 4];
                            restart_countdown = restart_interval;
                        }
                        restart_countdown -= 1;
                    }
                    for (si, sel) in sels.iter().enumerate() {
                        let ci = sel.comp_idx;
                        let (h_samp, v_samp, blocks_x) = {
                            let c = &comps[ci];
                            (c.h_samp, c.v_samp, c.blocks_x)
                        };
                        for v in 0..v_samp {
                            for h in 0..h_samp {
                                let bx = mcu_x * h_samp + h;
                                let by = mcu_y * v_samp + v;
                                let idx = by * blocks_x + bx;
                                if ah == 0 {
                                    let table =
                                        dc_tables[si].ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))?;
                                    let diff = huffman::decode_dc_coefficient(&mut reader, table)
                                        .map_err(jpeg_err)?;
                                    dc_preds[ci] = dc_preds[ci].wrapping_add(diff);
                                    comps[ci].dc[idx] = dc_preds[ci].wrapping_shl(al as u32);
                                } else {
                                    let bit = reader.read_bits(1);
                                    if bit != 0 {
                                        comps[ci].dc[idx] |= 1i16 << al;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        } else {
            let sel = sels[0];
            let ci = sel.comp_idx;
            let (plane_w, plane_h, stride) = {
                let c = &comps[ci];
                (c.plane_w, c.plane_h, c.blocks_x)
            };
            let dc_table = if ah == 0 {
                Some(
                    scan_info.dc_huffman_tables[sel.dc_table_idx]
                        .as_deref()
                        .ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))?,
                )
            } else {
                None
            };
            let mut dc_pred = 0i16;
            let mut restart_countdown = restart_interval;
            for by in 0..plane_h {
                for bx in 0..plane_w {
                    if restart_interval > 0 {
                        if restart_countdown == 0 {
                            reader.reset();
                            dc_pred = 0;
                            restart_countdown = restart_interval;
                        }
                        restart_countdown -= 1;
                    }
                    let idx = by * stride + bx;
                    if ah == 0 {
                        let table = dc_table.ok_or_else(|| roi_err("JPEG DC 霍夫曼表缺失"))?;
                        let diff = huffman::decode_dc_coefficient(&mut reader, table)
                            .map_err(jpeg_err)?;
                        dc_pred = dc_pred.wrapping_add(diff);
                        comps[ci].dc[idx] = dc_pred.wrapping_shl(al as u32);
                    } else {
                        let bit = reader.read_bits(1);
                        if bit != 0 {
                            comps[ci].dc[idx] |= 1i16 << al;
                        }
                    }
                }
            }
        }
    }

    for comp in &mut comps {
        let n = comp.plane_w * comp.plane_h;
        let mut plane = try_filled(n, 0u8, "JPEG 预览平面")?;
        let stride = comp.blocks_x;
        let q0 = comp.quant0 as i32;
        for y in 0..comp.plane_h {
            for x in 0..comp.plane_w {
                let dc = comp.dc[y * stride + x] as i32 * q0;
                let val = (dc.wrapping_add(4) >> 3).saturating_add(128).clamp(0, 255) as u8;
                plane[y * comp.plane_w + x] = val;
            }
        }
        comp.plane = plane;
        comp.dc = Vec::new();
    }

    let out_w = raw_w.div_ceil(8);
    let out_h = raw_h.div_ceil(8);
    let color_space = classify_color_space(&meta);
    let icc = reassemble_icc_profile(&meta.icc_chunks);
    let sample = |ci: usize, x: usize, y: usize| -> u8 {
        let c = &comps[ci];
        let sx = if c.plane_w == out_w && c.plane_h == out_h {
            x.min(c.plane_w - 1)
        } else {
            ((x * c.plane_w) / out_w).min(c.plane_w - 1)
        };
        let sy = if c.plane_w == out_w && c.plane_h == out_h {
            y.min(c.plane_h - 1)
        } else {
            ((y * c.plane_h) / out_h).min(c.plane_h - 1)
        };
        c.plane[sy * c.plane_w + sx]
    };
    let rgb = if ncomp == 4 {
        let mut cmyk = try_filled(out_w * out_h * 4, 0u8, "JPEG 预览 CMYK")?;
        let ycck = color_space == ColorSpace::Ycck;
        for y in 0..out_h {
            for x in 0..out_w {
                let a = sample(0, x, y);
                let b = sample(1, x, y);
                let c = sample(2, x, y);
                let d = sample(3, x, y);
                let o = (y * out_w + x) * 4;
                if ycck {
                    let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                    cmyk[o] = rr;
                    cmyk[o + 1] = gg;
                    cmyk[o + 2] = bb;
                    cmyk[o + 3] = 255 - d;
                } else {
                    cmyk[o] = 255 - a;
                    cmyk[o + 1] = 255 - b;
                    cmyk[o + 2] = 255 - c;
                    cmyk[o + 3] = 255 - d;
                }
            }
        }
        let out = cmyk_to_rgb(&cmyk, out_w, out_h, icc.as_deref());
        if out.len() != out_w * out_h * 3 {
            return Err(roi_err("JPEG CMYK 色彩转换失败"));
        }
        out
    } else if ncomp == 1 {
        let mut rgb = try_filled(out_w * out_h * 3, 0u8, "JPEG 预览 RGB")?;
        for y in 0..out_h {
            for x in 0..out_w {
                let a = sample(0, x, y);
                let o = (y * out_w + x) * 3;
                rgb[o] = a;
                rgb[o + 1] = a;
                rgb[o + 2] = a;
            }
        }
        rgb
    } else {
        let mut rgb = try_filled(out_w * out_h * 3, 0u8, "JPEG 预览 RGB")?;
        let direct_rgb = color_space == ColorSpace::Rgb;
        for y in 0..out_h {
            for x in 0..out_w {
                let a = sample(0, x, y);
                let b = sample(1, x, y);
                let c = sample(2, x, y);
                let o = (y * out_w + x) * 3;
                if direct_rgb {
                    rgb[o] = a;
                    rgb[o + 1] = b;
                    rgb[o + 2] = c;
                } else {
                    let (rr, gg, bb) = ycbcr_to_rgb_pixel(a, b, c);
                    rgb[o] = rr;
                    rgb[o + 1] = gg;
                    rgb[o + 2] = bb;
                }
            }
        }
        rgb_to_srgb(&mut rgb, out_w, out_h, icc.as_deref());
        rgb
    };
    let buf = image::RgbImage::from_raw(out_w as u32, out_h as u32, rgb)
        .ok_or_else(|| roi_err("JPEG 预览缓冲长度不匹配"))?;
    Ok(Some(image::DynamicImage::ImageRgb8(buf)))
}
