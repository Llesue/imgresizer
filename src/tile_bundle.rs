//! High-resolution tile bundles returned by the WASM core for persistent
//! lightbox tiling. Tiles are independently encoded JPEG/PNG blobs packed
//! into one payload with a JSON metadata table.

use image::codecs::jpeg::JpegEncoder;
use libjpeg_turbo_rs::{compress as turbo_compress, PixelFormat, Subsampling};
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{DynamicImage, ExtendedColorType, ImageEncoder};
use serde_json::{json, Value};

pub struct TileRec {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub off: usize,
    pub len: usize,
}

pub struct TileBundle {
    pub src_w: u32,
    pub src_h: u32,
    pub dec_w: u32,
    pub dec_h: u32,
    pub tile: u32,
    pub cols: u32,
    pub rows: u32,
    pub alpha: bool,
    pub payload: Vec<u8>,
    pub tiles: Vec<TileRec>,
    /// True when a range request was answered with a complete full bundle.
    pub range_full_bundle: bool,
}

impl TileBundle {
    pub fn new(
        src_w: u32,
        src_h: u32,
        dec_w: u32,
        dec_h: u32,
        tile: u32,
        alpha: bool,
    ) -> Self {
        let tile = tile.clamp(64, 2048);
        let cols = dec_w.div_ceil(tile).max(1);
        let rows = dec_h.div_ceil(tile).max(1);
        TileBundle {
            src_w,
            src_h,
            dec_w,
            dec_h,
            tile,
            cols,
            rows,
            alpha,
            payload: Vec::new(),
            tiles: Vec::new(),
            range_full_bundle: false,
        }
    }

    pub fn push_rgb_tile(
        &mut self,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
        raw: &[u8],
        quality: u8,
    ) -> Result<(), String> {
        let need = (w as usize).checked_mul(h as usize).and_then(|n| n.checked_mul(3));
        if w == 0 || h == 0 || need.map_or(true, |n| raw.len() < n) {
            return Err("RGB tile buffer invalid".into());
        }
        let q = quality.clamp(1, 100);
        let out = match turbo_compress(
            raw,
            w as usize,
            h as usize,
            PixelFormat::Rgb,
            q,
            Subsampling::S420,
        ) {
            Ok(bytes) => bytes,
            Err(_) => {
                let mut fallback = Vec::new();
                let mut enc = JpegEncoder::new_with_quality(&mut fallback, q);
                enc.encode(raw, w, h, ExtendedColorType::Rgb8)
                    .map_err(|e| e.to_string())?;
                fallback
            }
        };
        if x.checked_add(w).map_or(true, |v| v > self.dec_w) || y.checked_add(h).map_or(true, |v| v > self.dec_h) {
            return Err("RGB tile out of bounds".into());
        }
        self.append(x, y, w, h, out);
        Ok(())
    }

    pub fn push_rgba_tile(
        &mut self,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
        raw: &[u8],
        compression: CompressionType,
    ) -> Result<(), String> {
        let need = (w as usize).checked_mul(h as usize).and_then(|n| n.checked_mul(4));
        if w == 0 || h == 0 || need.map_or(true, |n| raw.len() < n) {
            return Err("RGBA tile buffer invalid".into());
        }
        let mut out = Vec::new();
        let enc = PngEncoder::new_with_quality(&mut out, compression, FilterType::Adaptive);
        enc.write_image(raw, w, h, ExtendedColorType::Rgba8)
            .map_err(|e| e.to_string())?;
        if x.checked_add(w).map_or(true, |v| v > self.dec_w) || y.checked_add(h).map_or(true, |v| v > self.dec_h) {
            return Err("RGBA tile out of bounds".into());
        }
        self.append(x, y, w, h, out);
        Ok(())
    }

    fn append(&mut self, x: u32, y: u32, w: u32, h: u32, bytes: Vec<u8>) {
        let off = self.payload.len();
        let len = bytes.len();
        self.payload.extend_from_slice(&bytes);
        self.tiles.push(TileRec {
            x,
            y,
            w,
            h,
            off,
            len,
        });
    }

    pub fn to_meta(&self) -> Value {
        let codec = if self.alpha { "png" } else { "jpeg" };
        let mime = if self.alpha { "image/png" } else { "image/jpeg" };
        let tiles: Vec<Value> = self
            .tiles
            .iter()
            .map(|t| {
                json!({
                    "x": t.x,
                    "y": t.y,
                    "w": t.w,
                    "h": t.h,
                    "off": t.off,
                    "len": t.len
                })
            })
            .collect();
        json!({
            "ok": true,
            "format": "tiles",
            "tile": self.tile,
            "src_w": self.src_w,
            "src_h": self.src_h,
            "dec_w": self.dec_w,
            "dec_h": self.dec_h,
            "cols": self.cols,
            "rows": self.rows,
            "alpha": self.alpha,
            "codec": codec,
            "mime": mime,
            "tiles": tiles,
            "range_full_bundle": self.range_full_bundle
        })
    }

    /// Slice an already decoded display-oriented image into tiles.
    pub fn from_dynamic_image(
        img: DynamicImage,
        src_w: u32,
        src_h: u32,
        tile: u32,
        quality: u8,
    ) -> Result<Self, String> {
        let dec_w = img.width();
        let dec_h = img.height();
        let alpha = img.color().has_alpha();
        let mut bundle = TileBundle::new(src_w, src_h, dec_w, dec_h, tile, alpha);
        let tile = bundle.tile;
        if alpha {
            let rgba = img.into_rgba8();
            let stride = dec_w as usize * 4;
            let raw = rgba.as_raw();
            for ty in 0..bundle.rows {
                let y = ty * tile;
                let th = (dec_h - y).min(tile);
                for tx in 0..bundle.cols {
                    let x = tx * tile;
                    let tw = (dec_w - x).min(tile);
                    let mut buf = vec![0u8; tw as usize * th as usize * 4];
                    for row in 0..th as usize {
                        let src = (y as usize + row) * stride + x as usize * 4;
                        let dst = row * tw as usize * 4;
                        buf[dst..dst + tw as usize * 4]
                            .copy_from_slice(&raw[src..src + tw as usize * 4]);
                    }
                    bundle.push_rgba_tile(x, y, tw, th, &buf, CompressionType::Default)?;
                }
            }
        } else {
            let rgb = img.into_rgb8();
            let stride = dec_w as usize * 3;
            let raw = rgb.as_raw();
            for ty in 0..bundle.rows {
                let y = ty * tile;
                let th = (dec_h - y).min(tile);
                for tx in 0..bundle.cols {
                    let x = tx * tile;
                    let tw = (dec_w - x).min(tile);
                    let mut buf = vec![0u8; tw as usize * th as usize * 3];
                    for row in 0..th as usize {
                        let src = (y as usize + row) * stride + x as usize * 3;
                        let dst = row * tw as usize * 3;
                        buf[dst..dst + tw as usize * 3]
                            .copy_from_slice(&raw[src..src + tw as usize * 3]);
                    }
                    bundle.push_rgb_tile(x, y, tw, th, &buf, quality)?;
                }
            }
        }
        Ok(bundle)
    }
}

