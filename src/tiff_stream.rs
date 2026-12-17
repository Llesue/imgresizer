//! Streaming TIFF decode + resample pipeline.
//!
//! Large TIFFs (100 MP+) are decoded chunk by chunk (strip or tile band),
//! converted to premultiplied f32 RGBA one raw row at a time, downscaled with
//! separable streaming area/bilinear resampling and written straight into an
//! 8-bit output buffer. At no point is a full-resolution RGBA/f32 image held
//! in memory.

use std::io::Cursor;
use std::sync::Arc;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::CompressionType;
use image::ExtendedColorType;
use moxcms::{
    ColorProfile, DataColorSpace, Layout, Transform16BitExecutor, Transform8BitExecutor,
    TransformExecutor, TransformOptions,
};
use serde_json::{json, Value};
use tiff::decoder::ifd::Value as TiffValue;
use tiff::decoder::{ChunkType, Decoder, DecodingResult, Limits};
use tiff::tags::Tag;
use tiff::{ColorType, TiffResult};

use crate::tile_bundle::TileBundle;
use libjpeg_turbo_rs::{compress as turbo_compress, PixelFormat, Subsampling};
use crate::{compute_dims, CoreError, ProcessOptions, MAX_OUTPUT_PIXELS, MAX_PIXELS};

type TiffDecoder<'a> = Decoder<Cursor<&'a [u8]>>;

pub fn is_tiff_magic(input: &[u8]) -> bool {
    matches!(
        input.get(0..4),
        Some([b'I', b'I', 42, 0])
            | Some([b'M', b'M', 0, 42])
            | Some([b'I', b'I', 43, 0])
            | Some([b'M', b'M', 0, 43])
    )
}

fn new_decoder(input: &[u8]) -> TiffResult<TiffDecoder<'_>> {
    let mut limits = Limits::default();
    // A 120 MP RGB TIFF strip can legitimately be ~360 MB; raise the decode /
    // intermediate caps so chunk reads still fit, while staying well inside
    // the WASM 32-bit address space. IFD tag data gets a little more room too.
    limits.decoding_buffer_size = 512 * 1024 * 1024;
    limits.intermediate_buffer_size = 512 * 1024 * 1024;
    limits.ifd_value_size = 4 * 1024 * 1024;
    let decoder = Decoder::new(Cursor::new(input))?;
    Ok(decoder.with_limits(limits))
}

pub fn read_orientation(input: &[u8]) -> Option<u32> {
    let mut decoder = new_decoder(input).ok()?;
    let orientation = decoder
        .find_tag_unsigned::<u16>(Tag::Orientation)
        .ok()
        .flatten()
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1) as u32;
    Some(orientation)
}

/// Parse only the TIFF header/IFD needed by inspect. Returns raw (unoriented)
/// width/height and the orientation tag.
pub fn inspect_tiff(input: &[u8]) -> Result<(u32, u32, u32), String> {
    let mut decoder = new_decoder(input).map_err(|e| e.to_string())?;
    let (width, height) = decoder.dimensions().map_err(|e| e.to_string())?;
    let orientation = decoder
        .find_tag_unsigned::<u16>(Tag::Orientation)
        .map_err(|e| e.to_string())?
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1) as u32;
    Ok((width, height, orientation))
}

pub enum TiffOutcome {
    Done { meta: Value, payload: Vec<u8> },
    Fallback,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ColorMode {
    Gray,
    GrayA,
    Rgb,
    Rgba,
    Cmyk,
    CmykA,
    YCbCr,
}

impl ColorMode {
    fn has_alpha(self) -> bool {
        matches!(self, ColorMode::GrayA | ColorMode::Rgba | ColorMode::CmykA)
    }
}

enum IccTransform {
    Bit8(Arc<Transform8BitExecutor>),
    Bit16(Arc<Transform16BitExecutor>),
}

struct TiffSpec {
    raw_w: usize,
    raw_h: usize,
    mode: ColorMode,
    depth: u16,
    decoder_samples: usize,
    associated_alpha: bool,
    cmyk_icc: Option<IccTransform>,
    rgb_icc: Option<IccTransform>,
    gray_icc: Option<IccTransform>,
    ycbcr_coeffs: [f32; 3],
    ycbcr_ref_bw: [f32; 6],
}

#[allow(deprecated)]
fn tiff_value_number(value: &TiffValue) -> Option<f64> {
    match value {
        TiffValue::Byte(v) => Some(*v as f64),
        TiffValue::Short(v) => Some(*v as f64),
        TiffValue::SignedByte(v) => Some(*v as f64),
        TiffValue::SignedShort(v) => Some(*v as f64),
        TiffValue::Signed(v) => Some(*v as f64),
        TiffValue::SignedBig(v) => Some(*v as f64),
        TiffValue::Unsigned(v) => Some(*v as f64),
        TiffValue::UnsignedBig(v) => Some(*v as f64),
        TiffValue::Float(v) => Some(*v as f64),
        TiffValue::Double(v) => Some(*v),
        TiffValue::Rational(num, den) if *den != 0 => Some(*num as f64 / *den as f64),
        TiffValue::RationalBig(num, den) if *den != 0 => Some(*num as f64 / *den as f64),
        TiffValue::SRational(num, den) if *den != 0 => Some(*num as f64 / *den as f64),
        TiffValue::SRationalBig(num, den) if *den != 0 => Some(*num as f64 / *den as f64),
        _ => None,
    }
}

fn tiff_value_numbers(value: &TiffValue) -> Option<Vec<f64>> {
    match value {
        TiffValue::List(items) => items.iter().map(tiff_value_number).collect(),
        other => tiff_value_number(other).map(|v| vec![v]),
    }
}

fn load_ycbcr_params(
    decoder: &mut TiffDecoder<'_>,
    depth: u16,
) -> ([f32; 3], [f32; 6]) {
    let mut coeffs = [0.299f32, 0.587, 0.114];
    if let Ok(Some(value)) = decoder.find_tag(Tag::Unknown(529)) {
        if let Some(v) = tiff_value_numbers(&value) {
            if v.len() >= 3
                && v[..3].iter().all(|x| x.is_finite() && *x > 0.0 && *x < 1.0)
            {
                let sum = v[0] + v[1] + v[2];
                if sum.is_finite() && sum > 0.0 && (sum - 1.0).abs() < 0.05 {
                    coeffs = [v[0] as f32, v[1] as f32, v[2] as f32];
                }
            }
        }
    }
    let max_code = if depth >= 16 { 65535.0 } else { 255.0 };
    let scale = if depth >= 16 { 255.0 / 65535.0 } else { 1.0 };
    let defaults = [0.0f32, 255.0, 128.0, 255.0, 128.0, 255.0];
    let mut ref_bw = defaults;
    if let Ok(Some(value)) = decoder.find_tag(Tag::Unknown(532)) {
        if let Some(v) = tiff_value_numbers(&value) {
            if v.len() >= 6
                && v[..6].iter().all(|x| x.is_finite())
                && [[0usize, 1], [2, 3], [4, 5]]
                    .iter()
                    .all(|p| (v[p[1]] - v[p[0]]).abs() > 1e-6)
                && v[..6].iter().all(|x| *x >= 0.0 && *x <= max_code)
            {
                for i in 0..6 {
                    ref_bw[i] = (v[i] * scale) as f32;
                }
            }
        }
    }
    (coeffs, ref_bw)
}

fn load_icc_transform(
    decoder: &mut TiffDecoder<'_>,
    expected: DataColorSpace,
    src_layout: Layout,
    depth: u16,
) -> Result<Option<IccTransform>, String> {
    let Some(value) = decoder.find_tag(Tag::IccProfile).map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let bytes = value.into_u8_vec().map_err(|e| format!("ICC 数据读取失败：{e}"))?;
    if bytes.len() < 128 {
        return Err("ICC 配置过短".into());
    }
    let src = ColorProfile::new_from_slice(&bytes)
        .map_err(|e| format!("ICC 解析失败：{e}"))?;
    if src.color_space != expected {
        return Ok(None);
    }
    let dst = ColorProfile::new_srgb();
    if depth >= 16 {
        let transform = src.create_transform_16bit(
            src_layout,
            &dst,
            Layout::Rgb,
            TransformOptions::default(),
        ).map_err(|e| format!("ICC 转换创建失败：{e}"))?;
        Ok(Some(IccTransform::Bit16(transform)))
    } else {
        let transform = src.create_transform_8bit(
            src_layout,
            &dst,
            Layout::Rgb,
            TransformOptions::default(),
        ).map_err(|e| format!("ICC 转换创建失败：{e}"))?;
        Ok(Some(IccTransform::Bit8(transform)))
    }
}

fn load_cmyk_icc(decoder: &mut TiffDecoder<'_>, depth: u16) -> Result<Option<IccTransform>, String> {
    load_icc_transform(decoder, DataColorSpace::Cmyk, Layout::Rgba, depth)
}

fn load_rgb_icc(decoder: &mut TiffDecoder<'_>, depth: u16) -> Result<Option<IccTransform>, String> {
    load_icc_transform(decoder, DataColorSpace::Rgb, Layout::Rgb, depth)
}

fn load_gray_icc(decoder: &mut TiffDecoder<'_>, depth: u16) -> Result<Option<IccTransform>, String> {
    load_icc_transform(decoder, DataColorSpace::Gray, Layout::Gray, depth)
}

fn detect_spec(
    decoder: &mut TiffDecoder<'_>,
    raw_w: u32,
    raw_h: u32,
) -> Result<TiffSpec, String> {
    let planar = decoder
        .find_tag_unsigned::<u16>(Tag::PlanarConfiguration)
        .map_err(|e| e.to_string())?
        .unwrap_or(1);
    if planar != 1 {
        return Err("平面存储（PlanarConfiguration=2）".into());
    }
    let sample_format = decoder
        .find_tag_unsigned_vec::<u16>(Tag::SampleFormat)
        .map_err(|e| e.to_string())?
        .unwrap_or_else(|| vec![1]);
    if sample_format.iter().any(|&v| v != 1) {
        return Err("非无符号整数样本格式".into());
    }
    let photometric = decoder
        .find_tag_unsigned::<u16>(Tag::PhotometricInterpretation)
        .map_err(|e| e.to_string())?
        .unwrap_or(1);
    let extra = decoder
        .find_tag_unsigned_vec::<u16>(Tag::ExtraSamples)
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let first_extra = extra.first().copied();
    let extra_is_alpha = matches!(first_extra, Some(1) | Some(2));
    let associated_alpha = matches!(first_extra, Some(1));

    let color = decoder.colortype().map_err(|e| e.to_string())?;
    let depth = color.bit_depth() as u16;
    if depth != 8 && depth != 16 {
        return Err(format!("位深 {depth} bit"));
    }

    let (mode, decoder_samples) = match color {
        ColorType::Gray(_) => (ColorMode::Gray, 1),
        ColorType::RGB(_) => (ColorMode::Rgb, 3),
        ColorType::RGBA(_) => (ColorMode::Rgba, 4),
        ColorType::CMYK(_) => (ColorMode::Cmyk, 4),
        ColorType::CMYKA(_) => (ColorMode::CmykA, 5),
        ColorType::YCbCr(_) => {
            if !ycbcr_supported(decoder)? {
                return Err("YCbCr 子采样".into());
            }
            (ColorMode::YCbCr, 3)
        }
        ColorType::Multiband { num_samples, .. } => {
            if photometric == 0 {
                // tiff crate cannot invert WhiteIsZero for Multiband chunks.
                return Err("WhiteIsZero 多通道".into());
            }
            if photometric != 1 {
                return Err(format!("多通道光度解释 {photometric}"));
            }
            let n = usize::from(num_samples);
            if n == 0 {
                return Err("空多通道数据".into());
            }
            if extra_is_alpha {
                if n < 2 {
                    return Err("缺少透明通道样本".into());
                }
                (ColorMode::GrayA, n)
            } else if n == 2 && extra.is_empty() {
                // Legacy two-sample grayscale without an ExtraSamples tag.
                (ColorMode::GrayA, n)
            } else {
                // Feasible multiband: use the first sample as luminance and
                // ignore non-alpha auxiliary samples.
                (ColorMode::Gray, n)
            }
        }
        other => return Err(format!("色彩类型 {other:?}")),
    };

    if mode == ColorMode::GrayA && decoder_samples < 2 {
        return Err("缺少透明通道样本".into());
    }
    let cmyk_icc = if matches!(mode, ColorMode::Cmyk | ColorMode::CmykA) {
        load_cmyk_icc(decoder, depth).map_err(|e| format!("ICC 配置无效：{e}"))?
    } else {
        None
    };
    let rgb_icc = if matches!(mode, ColorMode::Rgb | ColorMode::Rgba) {
        load_rgb_icc(decoder, depth).map_err(|e| format!("ICC 配置无效：{e}"))?
    } else {
        None
    };
    let gray_icc = if matches!(mode, ColorMode::Gray | ColorMode::GrayA) {
        load_gray_icc(decoder, depth).map_err(|e| format!("ICC 配置无效：{e}"))?
    } else {
        None
    };
    let (ycbcr_coeffs, ycbcr_ref_bw) = if mode == ColorMode::YCbCr {
        load_ycbcr_params(decoder, depth)
    } else {
        ([0.299, 0.587, 0.114], [0.0, 255.0, 128.0, 255.0, 128.0, 255.0])
    };

    Ok(TiffSpec {
        raw_w: raw_w as usize,
        raw_h: raw_h as usize,
        mode,
        depth,
        decoder_samples,
        associated_alpha: associated_alpha && mode.has_alpha(),
        cmyk_icc,
        rgb_icc,
        gray_icc,
        ycbcr_coeffs,
        ycbcr_ref_bw,
    })
}

fn ycbcr_supported(decoder: &mut TiffDecoder<'_>) -> Result<bool, String> {
    // tiff 0.11 only accepts non-(1,1) chroma subsampling for ModernJPEG
    // chunks (zune-jpeg upsamples internally). Default ChromaSubsampling is
    // (2,2), so an absent tag only works for ModernJPEG.
    let compression = decoder
        .find_tag_unsigned::<u16>(Tag::Compression)
        .map_err(|e| e.to_string())?
        .unwrap_or(1);
    if compression == 7 {
        return Ok(true);
    }
    let sub = decoder
        .find_tag_unsigned_vec::<u16>(Tag::ChromaSubsampling)
        .map_err(|e| e.to_string())?;
    Ok(matches!(sub.as_deref(), Some([1, 1])))
}

fn decode_err(message: impl Into<String>) -> CoreError {
    CoreError::new("tiff_decode_failed", message.into())
}

fn decode_err_detail(e: impl std::fmt::Display) -> CoreError {
    let detail = e.to_string();
    CoreError::new("tiff_decode_failed", format!("TIFF 解码失败：{detail}"))
        .with_args(json!({ "detail": detail }))
}

pub fn process_tiff(
    input: &[u8],
    opts: &ProcessOptions,
) -> Result<TiffOutcome, CoreError> {
    let mut decoder = new_decoder(input).map_err(decode_err_detail)?;
    let (raw_w, raw_h) = decoder.dimensions().map_err(decode_err_detail)?;
    if raw_w == 0 || raw_h == 0 {
        return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
    }
    let orientation = decoder
        .find_tag_unsigned::<u16>(Tag::Orientation)
        .map_err(decode_err_detail)?
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1) as u32;

    let (in_w, in_h, raw_desc, x_rev, transposed) =
        orientation_layout(orientation, raw_w, raw_h);
    let (out_w, out_h) = compute_dims(
        u32::try_from(in_w).unwrap_or(u32::MAX),
        u32::try_from(in_h).unwrap_or(u32::MAX),
        opts,
    );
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

    let raw_pixels = raw_w as u64 * raw_h as u64;
    let spec = match detect_spec(&mut decoder, raw_w, raw_h) {
        Ok(spec) => spec,
        Err(reason) => {
            if raw_pixels <= MAX_PIXELS {
                return Ok(TiffOutcome::Fallback);
            }
            let mp = (raw_pixels as f64 / 1_000_000.0).round() as u64;
            return Err(CoreError::new(
                "tiff_unsupported_large",
                format!("此 TIFF 变体（{reason}）不支持流式处理，且图片约 {mp} MP 过大"),
            )
            .with_args(json!({ "mp": mp, "reason": reason })));
        }
    };

    let in_fmt = "tiff";
    let out_fmt = match opts.format.as_str() {
        "jpeg" => "jpeg",
        "png" => "png",
        "webp" => "webp",
        _ => "png",
    };
    let has_alpha = spec.mode.has_alpha();
    let sink_mode = match out_fmt {
        "jpeg" => SinkMode::JpegRgb,
        "webp" => SinkMode::WebpRgba,
        _ => {
            if has_alpha {
                SinkMode::PngRgba
            } else {
                SinkMode::PngRgb
            }
        }
    };
    let sink = OutputSink::new(
        sink_mode,
        out_w as usize,
        out_h as usize,
        opts.background,
    )?;

    let spec_for_chunks = spec;
    let mut pipeline = Pipeline::new(
        in_w,
        in_h,
        out_w as usize,
        out_h as usize,
        raw_desc,
        x_rev,
        transposed,
        Sink::Image(sink),
    )?;

    let chunk_res = process_chunks(&mut decoder, &spec_for_chunks, &mut pipeline);
    if let Err(err) = chunk_res {
        // Small unusual TIFFs get a second chance through the legacy image
        // crate pipeline; huge ones report the concrete structured error.
        if raw_pixels <= MAX_PIXELS {
            return Ok(TiffOutcome::Fallback);
        }
        return Err(err);
    }
    if pipeline.rows_processed != raw_h as usize {
        return Err(decode_err(format!(
            "TIFF 行数据不完整（{} / {}）",
            pipeline.rows_processed, raw_h
        )));
    }
    pipeline.finish();

    let data = match pipeline.sink {
        Sink::Image(s) => s.data,
        Sink::Tiles(_) => return Err(decode_err("内部输出管线类型错误")),
    };
    let (payload_kind, payload) = encode_output(
        out_fmt,
        sink_mode,
        data,
        out_w,
        out_h,
        opts,
    )?;

    let meta = json!({
        "ok": true,
        "format_in": in_fmt,
        "format_out": out_fmt,
        "width_in": in_w as u32,
        "height_in": in_h as u32,
        "width_out": out_w,
        "height_out": out_h,
        "orientation": orientation,
        "resized": (out_w as usize, out_h as usize) != (in_w, in_h),
        "payload": payload_kind,
        "quality": opts.quality,
        "error": null
    });
    Ok(TiffOutcome::Done { meta, payload })
}

pub fn process_tiff_tiles(
    input: &[u8],
    tile_size: u32,
    quality: u8,
) -> Result<TileBundle, CoreError> {
    let mut decoder = new_decoder(input).map_err(decode_err_detail)?;
    let (raw_w, raw_h) = decoder.dimensions().map_err(decode_err_detail)?;
    if raw_w == 0 || raw_h == 0 {
        return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
    }
    let orientation = decoder
        .find_tag_unsigned::<u16>(Tag::Orientation)
        .map_err(decode_err_detail)?
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1) as u32;
    let (in_w, in_h, raw_desc, x_rev, transposed) =
        orientation_layout(orientation, raw_w, raw_h);
    let full_pixels = in_w as u64 * in_h as u64;
    if full_pixels > 400_000_000 {
        return Err(CoreError::new(
            "output_too_large",
            "TIFF 全分辨率瓦片超过 400 MP 上限",
        ));
    }
    let raw_pixels = raw_w as u64 * raw_h as u64;
    let spec = match detect_spec(&mut decoder, raw_w, raw_h) {
        Ok(spec) => spec,
        Err(reason) => {
            if raw_pixels <= MAX_PIXELS {
                return Err(CoreError::new("tile_unsupported", reason));
            }
            let mp = (raw_pixels as f64 / 1_000_000.0).round() as u64;
            return Err(CoreError::new(
                "tiff_unsupported_large",
                format!("此 TIFF 变体（{reason}）不支持瓦片缓存，且图片约 {mp} MP 过大"),
            )
            .with_args(json!({ "mp": mp, "reason": reason })));
        }
    };
    let sink = TileBandSink::new(
        in_w,
        in_h,
        tile_size as usize,
        spec.mode.has_alpha(),
        quality,
        transposed,
    )?;
    let spec_for_chunks = spec;
    let mut pipeline = Pipeline::new(
        in_w,
        in_h,
        in_w,
        in_h,
        raw_desc,
        x_rev,
        transposed,
        Sink::Tiles(sink),
    )?;
    process_chunks(&mut decoder, &spec_for_chunks, &mut pipeline)?;
    if pipeline.rows_processed != raw_h as usize {
        return Err(decode_err(format!(
            "TIFF 行数据不完整（{} / {}）",
            pipeline.rows_processed, raw_h
        )));
    }
    pipeline.finish();
    let bundle = match pipeline.sink {
        Sink::Tiles(s) => {
            if let Some(e) = s.error {
                return Err(decode_err(e));
            }
            s.bundle
        }
        Sink::Image(_) => return Err(decode_err("内部输出管线类型错误")),
    };
    if bundle.tiles.is_empty() {
        return Err(decode_err("TIFF 瓦片编码失败"));
    }
    Ok(bundle)
}

/// Tile rows [tile_row_start, tile_row_end) for upright strip TIFFs.
/// Decodes only the strips overlapping that row band so the viewer can show
/// the visible viewport first and load other bands while panning.
pub fn process_tiff_tiles_range(
    input: &[u8],
    tile_size: u32,
    quality: u8,
    tile_row_range: Option<(u32, u32)>,
    tile_col_range: Option<(u32, u32)>,
) -> Result<TileBundle, CoreError> {
    let Some((row_a, row_b)) = tile_row_range else {
        return process_tiff_tiles(input, tile_size, quality);
    };
    // Reject invalid ranges consistently for every TIFF layout before any
    // full-bundle fallback path can hide the error.
    if row_a >= row_b {
        return Err(CoreError::new("invalid_range", "无效的瓦片范围"));
    }
    if let Some((ca, cb)) = tile_col_range {
        if ca >= cb {
            return Err(CoreError::new("invalid_range", "无效的瓦片范围"));
        }
    }
    let mut decoder = new_decoder(input).map_err(decode_err_detail)?;
    let (raw_w, raw_h) = decoder.dimensions().map_err(decode_err_detail)?;
    if raw_w == 0 || raw_h == 0 {
        return Err(CoreError::new("zero_dimensions", "图片尺寸为 0"));
    }
    let orientation = decoder
        .find_tag_unsigned::<u16>(Tag::Orientation)
        .map_err(decode_err_detail)?
        .filter(|v| (1..=8).contains(v))
        .unwrap_or(1) as u32;
    if orientation != 1 || decoder.get_chunk_type() != ChunkType::Strip {
        let mut full = process_tiff_tiles(input, tile_size, quality)?;
        full.range_full_bundle = true;
        return Ok(full);
    }
    let (in_w, in_h, raw_desc, x_rev, transposed) =
        orientation_layout(orientation, raw_w, raw_h);
    let full_pixels = in_w as u64 * in_h as u64;
    if full_pixels > 400_000_000 {
        return Err(CoreError::new(
            "output_too_large",
            "TIFF 全分辨率瓦片超过 400 MP 上限",
        ));
    }
    let tile = (tile_size as usize).clamp(64, 2048);
    let row_count = in_h.div_ceil(tile);
    let ty0 = (row_a as usize).min(row_count);
    let ty1 = (row_b as usize).min(row_count);
    if ty1 <= ty0 {
        return Err(CoreError::new("invalid_range", "无效的瓦片范围"));
    }
    let col_count = in_w.div_ceil(tile);
    let (tx0, tx1) = match tile_col_range {
        Some((a, b)) => ((a as usize).min(col_count), (b as usize).min(col_count)),
        None => (0, col_count),
    };
    if tx1 <= tx0 {
        return Err(CoreError::new("invalid_range", "无效的瓦片范围"));
    }
    let band_y0 = ty0 * tile;
    let band_y1 = ((ty1 * tile).min(in_h)).max(band_y0 + 1);
    let raw_pixels = raw_w as u64 * raw_h as u64;
    let spec = match detect_spec(&mut decoder, raw_w, raw_h) {
        Ok(spec) => spec,
        Err(reason) => {
            if raw_pixels <= MAX_PIXELS {
                return Err(CoreError::new("tile_unsupported", reason));
            }
            let mp = (raw_pixels as f64 / 1_000_000.0).round() as u64;
            return Err(CoreError::new(
                "tiff_unsupported_large",
                format!("此 TIFF 变体（{reason}）不支持瓦片缓存，且图片约 {mp} MP 过大"),
            )
            .with_args(json!({ "mp": mp, "reason": reason })));
        }
    };
    let mut sink = TileBandSink::new(
        in_w,
        in_h,
        tile,
        spec.mode.has_alpha(),
        quality,
        transposed,
    )?;
    sink.band_start = band_y0;
    sink.col_tx0 = tx0;
    sink.col_tx1 = tx1;
    let spec_for_chunks = spec;
    let strip_count = decoder.strip_count().map_err(decode_err_detail)?;
    precheck_chunk_budget(&mut decoder, &spec_for_chunks, strip_count)?;
    let mut pipeline = Pipeline::new(
        in_w,
        in_h,
        in_w,
        in_h,
        raw_desc,
        x_rev,
        transposed,
        Sink::Tiles(sink),
    )?;
    pipeline.rows_processed = band_y0;
    process_strips_band(
        &mut decoder,
        &spec_for_chunks,
        &mut pipeline,
        band_y0,
        band_y1,
    )?;
    if pipeline.rows_processed != band_y1 {
        return Err(decode_err(format!(
            "TIFF 行数据不完整（{} / {}）",
            pipeline.rows_processed, band_y1
        )));
    }
    pipeline.finish();
    let bundle = match pipeline.sink {
        Sink::Tiles(s) => {
            if let Some(e) = s.error {
                return Err(decode_err(e));
            }
            s.bundle
        }
        Sink::Image(_) => return Err(decode_err("内部输出管线类型错误")),
    };
    if bundle.tiles.is_empty() {
        return Err(decode_err("TIFF 瓦片编码失败"));
    }
    Ok(bundle)
}

struct IccScratch {
    u8_in: Vec<u8>,
    u8_out: Vec<u8>,
    u16_in: Vec<u16>,
    u16_out: Vec<u16>,
}

impl IccScratch {
    fn new(spec: &TiffSpec, width: usize) -> Result<Self, CoreError> {
        let mut scratch = IccScratch {
            u8_in: Vec::new(),
            u8_out: Vec::new(),
            u16_in: Vec::new(),
            u16_out: Vec::new(),
        };
        let active = [
            spec.cmyk_icc.as_ref(),
            spec.rgb_icc.as_ref(),
            spec.gray_icc.as_ref(),
        ];
        let need8 = active
            .iter()
            .flatten()
            .any(|t| matches!(t, IccTransform::Bit8(_)));
        let need16 = active
            .iter()
            .flatten()
            .any(|t| matches!(t, IccTransform::Bit16(_)));
        if need8 {
            let in_len = width
                .checked_mul(4)
                .ok_or_else(|| decode_err("TIFF 色彩转换缓冲区不足"))?;
            let out_len = width
                .checked_mul(3)
                .ok_or_else(|| decode_err("TIFF 色彩转换缓冲区不足"))?;
            scratch.u8_in.try_reserve_exact(in_len)
                .map_err(|_| decode_err("TIFF 色彩转换缓冲区不足"))?;
            scratch.u8_in.resize(in_len, 0u8);
            scratch.u8_out.try_reserve_exact(out_len)
                .map_err(|_| decode_err("TIFF 色彩转换缓冲区不足"))?;
            scratch.u8_out.resize(out_len, 0u8);
        }
        if need16 {
            let in_len = width
                .checked_mul(4)
                .ok_or_else(|| decode_err("TIFF 色彩转换缓冲区不足"))?;
            let out_len = width
                .checked_mul(3)
                .ok_or_else(|| decode_err("TIFF 色彩转换缓冲区不足"))?;
            scratch.u16_in.try_reserve_exact(in_len)
                .map_err(|_| decode_err("TIFF 色彩转换缓冲区不足"))?;
            scratch.u16_in.resize(in_len, 0u16);
            scratch.u16_out.try_reserve_exact(out_len)
                .map_err(|_| decode_err("TIFF 色彩转换缓冲区不足"))?;
            scratch.u16_out.resize(out_len, 0u16);
        }
        Ok(scratch)
    }
}

fn process_strips_band(
    decoder: &mut TiffDecoder<'_>,
    spec: &TiffSpec,
    pipeline: &mut Pipeline,
    band_y0: usize,
    band_y1: usize,
) -> Result<(), CoreError> {
    let raw_w = spec.raw_w;
    let row_len = raw_w.checked_mul(4).filter(|n| *n <= 256 * 1024 * 1024)
        .ok_or_else(|| decode_err("TIFF 行缓冲区过大"))?;
    let mut raw_rgba = Vec::new();
    raw_rgba
        .try_reserve_exact(row_len)
        .map_err(|_| decode_err("TIFF 行缓冲区内存不足"))?;
    raw_rgba.resize(row_len, 0.0f32);
    let scratch_width = raw_w;
    let mut icc_scratch = IccScratch::new(spec, scratch_width)?;
    let strip_count = decoder.strip_count().map_err(decode_err_detail)?;
    if strip_count == 0 {
        return Err(decode_err("TIFF 条带数量为 0"));
    }
    let mut y_cursor = 0usize;
    for idx in 0..strip_count {
        let (dw_u, dh_u) = decoder.chunk_data_dimensions(idx);
        let dw = dw_u as usize;
        let dh = dh_u as usize;
        if dw != raw_w {
            return Err(decode_err("TIFF 条带宽度与图像宽度不一致"));
        }
        let strip_y0 = y_cursor;
        let strip_y1 = y_cursor + dh;
        y_cursor = strip_y1;
        if strip_y1 <= band_y0 || strip_y0 >= band_y1 {
            continue;
        }
        let res = decoder.read_chunk(idx).map_err(decode_err_detail)?;
        let chunk = ChunkData::from_result(res, dw, dh, spec)?;
        let ly0 = band_y0.saturating_sub(strip_y0);
        let ly1 = (band_y1 - strip_y0).min(dh);
        for ly in ly0..ly1 {
            chunk.convert_row(ly, spec, &mut raw_rgba, &mut icc_scratch)?;
            pipeline.process_raw_row(&raw_rgba);
        }
    }
    Ok(())
}

fn orientation_layout(
    orientation: u32,
    raw_w: u32,
    raw_h: u32,
) -> (usize, usize, bool, bool, bool) {
    let w = raw_w as usize;
    let h = raw_h as usize;
    // (display width, display height, raw row descending, raw x reversed, transposed)
    match orientation {
        2 => (w, h, false, true, false),
        3 => (w, h, true, true, false),
        4 => (w, h, true, false, false),
        5 => (h, w, false, false, true),
        6 => (h, w, true, false, true),
        7 => (h, w, true, true, true),
        8 => (h, w, false, true, true),
        _ => (w, h, false, false, false),
    }
}

fn encode_output(
    out_fmt: &str,
    sink_mode: SinkMode,
    data: Vec<u8>,
    out_w: u32,
    out_h: u32,
    opts: &ProcessOptions,
) -> Result<(&'static str, Vec<u8>), CoreError> {
    match out_fmt {
        "jpeg" => {
            // Use the same libjpeg-turbo encoder as the normal path so quality
            // and chroma subsampling behave identically for TIFF inputs.
            let out = match turbo_compress(
                &data,
                out_w as usize,
                out_h as usize,
                PixelFormat::Rgb,
                opts.quality,
                Subsampling::S420,
            ) {
                Ok(bytes) => bytes,
                Err(_) => {
                    let mut fallback = Vec::new();
                    let mut encoder = JpegEncoder::new_with_quality(&mut fallback, opts.quality);
                    encoder
                        .encode(&data, out_w, out_h, ExtendedColorType::Rgb8)
                        .map_err(|e| {
                            CoreError::new("encode_failed", format!("JPEG 编码失败：{e}"))
                                .with_args(json!({ "detail": e.to_string() }))
                        })?;
                    fallback
                }
            };
            Ok(("encoded", out))
        }
        "png" => {
            let color = match sink_mode {
                SinkMode::PngRgba => ExtendedColorType::Rgba8,
                _ => ExtendedColorType::Rgb8,
            };
            let out = crate::encode_png_with_level(
                &data,
                out_w,
                out_h,
                color,
                &opts.png_compression,
            )
            .map_err(|e| {
                CoreError::new("encode_failed", format!("PNG 编码失败：{e}"))
                    .with_args(json!({ "detail": e }))
            })?;
            Ok(("encoded", out))
        }
        "webp" => Ok(("rgba", data)),
        other => Err(CoreError::new(
            "unsupported_output",
            format!("不支持的输出格式：{other}"),
        )),
    }
}

// ---------------------------------------------------------------------------
// Axis resampler (streaming, alpha-aware via premultiplied data)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum AxisMode {
    Equal,
    Upscale,
    Downscale,
}

struct AxisResampler {
    in_len: usize,
    out_len: usize,
    k: usize,
    mode: AxisMode,
    // Equal
    equal_next: usize,
    // Upscale
    up_i0: Vec<u32>,
    up_frac: Vec<f32>,
    up_need: Vec<u32>,
    prev: Vec<f32>,
    curr: Vec<f32>,
    has_curr: bool,
    up_in_pos: usize,
    next_out: usize,
    // Downscale
    acc: [Vec<f32>; 2],
    acc_w: [f32; 2],
    slot_idx: [usize; 2],
    down_in_pos: usize,
    next_emit: usize,
    down_j0: Vec<u32>,
    down_w0: Vec<f32>,
    down_w1: Vec<f32>,
    down_n0: Vec<f32>,
    down_n1: Vec<f32>,
    // Reusable output group buffer
    out_buf: Vec<f32>,
}

impl AxisResampler {
    fn try_zeroed<T: Clone>(len: usize, value: T, label: &'static str) -> Result<Vec<T>, CoreError> {
        let mut v = Vec::new();
        v.try_reserve_exact(len)
            .map_err(|_| CoreError::new("output_too_large", format!("{label}缓冲区内存不足")))?;
        v.resize(len, value);
        Ok(v)
    }

    fn new(in_len: usize, out_len: usize, k: usize) -> Result<Self, CoreError> {
        let mode = if in_len == out_len {
            AxisMode::Equal
        } else if in_len < out_len {
            AxisMode::Upscale
        } else {
            AxisMode::Downscale
        };
        let mut up_i0 = Vec::new();
        let mut up_frac = Vec::new();
        let mut up_need = Vec::new();
        if mode == AxisMode::Upscale {
            up_i0.try_reserve_exact(out_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            up_frac.try_reserve_exact(out_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            up_need.try_reserve_exact(out_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            for j in 0..out_len {
                let src = ((j as f64 + 0.5) * in_len as f64 / out_len as f64 - 0.5)
                    .clamp(0.0, (in_len - 1) as f64);
                let mut i0 = src.floor() as usize;
                let mut frac = (src - i0 as f64) as f32;
                let mut i1 = (i0 + 1).min(in_len - 1);
                if i0 >= in_len - 1 {
                    i0 = in_len - 1;
                    i1 = in_len - 1;
                    frac = 0.0;
                }
                up_i0.push(i0 as u32);
                up_frac.push(frac);
                up_need.push(i1 as u32);
            }
        }
        let (acc0, acc1) = if mode == AxisMode::Downscale {
            (
                Self::try_zeroed(k, 0.0f32, "缩放")?,
                Self::try_zeroed(k, 0.0f32, "缩放")?,
            )
        } else {
            (Vec::new(), Vec::new())
        };
        let (
            mut down_j0,
            mut down_w0,
            mut down_w1,
            mut down_n0,
            mut down_n1,
        ) = (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
        if mode == AxisMode::Downscale {
            // Precompute area weights once per row dimension instead of doing
            // f64 division per input pixel on every row.
            let scale = in_len as f64 / out_len as f64;
            down_j0.try_reserve_exact(in_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            down_w0.try_reserve_exact(in_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            down_w1.try_reserve_exact(in_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            let mut sums = Self::try_zeroed(out_len, 0.0f32, "缩放")?;
            for i in 0..in_len {
                let j0 = ((i as u64 * out_len as u64) / in_len as u64) as u32;
                let i_f = i as f64;
                let i1_f = (i + 1) as f64;
                let boundary = (j0 as f64 + 1.0) * scale;
                let w0 = (boundary.min(i1_f) - i_f) as f32;
                let w1 = if i1_f > boundary && (j0 as usize) + 1 < out_len {
                    (i1_f - boundary) as f32
                } else {
                    0.0
                };
                down_j0.push(j0);
                down_w0.push(w0);
                down_w1.push(w1);
                sums[j0 as usize] += w0;
                if w1 > 0.0 {
                    sums[j0 as usize + 1] += w1;
                }
            }
            down_n0.try_reserve_exact(in_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            down_n1.try_reserve_exact(in_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
            for i in 0..in_len {
                let j0 = down_j0[i] as usize;
                let s0 = sums[j0];
                down_n0.push(if s0 > 0.0 { down_w0[i] / s0 } else { 0.0 });
                let w1 = down_w1[i];
                if w1 > 0.0 && j0 + 1 < out_len {
                    let s1 = sums[j0 + 1];
                    down_n1.push(if s1 > 0.0 { w1 / s1 } else { 0.0 });
                } else {
                    down_n1.push(0.0);
                }
            }
        }
        Ok(AxisResampler {
            in_len,
            out_len,
            k,
            mode,
            equal_next: 0,
            up_i0,
            up_frac,
            up_need,
            prev: if mode == AxisMode::Upscale { Self::try_zeroed(k, 0.0f32, "缩放")? } else { Vec::new() },
            curr: if mode == AxisMode::Upscale { Self::try_zeroed(k, 0.0f32, "缩放")? } else { Vec::new() },
            has_curr: false,
            up_in_pos: 0,
            next_out: 0,
            acc: [acc0, acc1],
            acc_w: [0.0, 0.0],
            slot_idx: [usize::MAX, usize::MAX],
            down_in_pos: 0,
            next_emit: 0,
            down_j0,
            down_w0,
            down_w1,
            down_n0,
            down_n1,
            out_buf: Self::try_zeroed(k, 0.0f32, "缩放")?,
        })
    }

    /// Fast area-downscale of an interleaved RGBA row (k = 4) using
    /// precomputed weights. Used by the hot TIFF preview path.
    fn resample_rgba_downscale(&self, input: &[f32], x_rev: bool, out: &mut [f32]) {
        let out_len = self.out_len;
        if out.len() < out_len * 4 || input.len() < self.in_len * 4 {
            return;
        }
        out[..out_len * 4].fill(0.0);
        let in_len = self.in_len;
        for i in 0..in_len {
            let src_idx = if x_rev { in_len - 1 - i } else { i };
            let s = &input[src_idx * 4..src_idx * 4 + 4];
            let o0 = self.down_j0[i] as usize * 4;
            let a0 = self.down_n0[i];
            out[o0] += s[0] * a0;
            out[o0 + 1] += s[1] * a0;
            out[o0 + 2] += s[2] * a0;
            out[o0 + 3] += s[3] * a0;
            let a1 = self.down_n1[i];
            if a1 > 0.0 {
                let o1 = o0 + 4;
                out[o1] += s[0] * a1;
                out[o1 + 1] += s[1] * a1;
                out[o1 + 2] += s[2] * a1;
                out[o1 + 3] += s[3] * a1;
            }
        }
    }

    fn finish(&mut self) {
        match self.mode {
            AxisMode::Equal => self.equal_next = 0,
            AxisMode::Upscale => {
                self.has_curr = false;
                self.up_in_pos = 0;
                self.next_out = 0;
            }
            AxisMode::Downscale => {
                self.down_in_pos = 0;
                self.next_emit = 0;
                self.slot_idx = [usize::MAX, usize::MAX];
                self.acc_w = [0.0, 0.0];
            }
        }
    }

    fn feed(&mut self, input: &[f32], emit: &mut dyn FnMut(usize, &[f32])) {
        if input.len() != self.k {
            return;
        }
        match self.mode {
            AxisMode::Equal => {
                let j = self.equal_next;
                self.equal_next += 1;
                if j < self.out_len {
                    emit(j, input);
                }
            }
            AxisMode::Upscale => self.feed_upscale(input, emit),
            AxisMode::Downscale => self.feed_downscale(input, emit),
        }
    }

    fn feed_upscale(&mut self, input: &[f32], emit: &mut dyn FnMut(usize, &[f32])) {
        let i = self.up_in_pos;
        if i >= self.in_len {
            return;
        }
        if !self.has_curr {
            self.curr.copy_from_slice(input);
            self.has_curr = true;
        } else {
            std::mem::swap(&mut self.prev, &mut self.curr);
            self.curr.copy_from_slice(input);
        }
        self.up_in_pos += 1;

        while self.next_out < self.out_len && self.up_need[self.next_out] as usize <= i {
            let n = self.next_out;
            let frac = self.up_frac[n];
            let same = self.up_i0[n] == self.up_need[n];
            let k = self.k;
            for c in 0..k {
                self.out_buf[c] = if same {
                    self.curr[c]
                } else {
                    self.prev[c] * (1.0 - frac) + self.curr[c] * frac
                };
            }
            self.next_out += 1;
            emit(n, &self.out_buf);
        }
    }

    fn feed_downscale(&mut self, input: &[f32], emit: &mut dyn FnMut(usize, &[f32])) {
        let i = self.down_in_pos;
        if i >= self.in_len {
            return;
        }
        self.down_in_pos += 1;
        let in_len = self.in_len;
        let out_len = self.out_len;
        let k = self.k;
        let j0 = self.down_j0[i] as usize;
        let w0 = self.down_w0[i];
        add_weighted(
            &mut self.acc,
            &mut self.acc_w,
            &mut self.slot_idx,
            j0,
            w0,
            input,
        );
        let w1 = self.down_w1[i];
        if w1 > 0.0 {
            add_weighted(
                &mut self.acc,
                &mut self.acc_w,
                &mut self.slot_idx,
                j0 + 1,
                w1,
                input,
            );
        }
        while self.next_emit < out_len
            && (i as u64 + 1) * out_len as u64
                >= (self.next_emit as u64 + 1) * in_len as u64
        {
            let j = self.next_emit;
            let slot = j & 1;
            let denom = self.acc_w[slot];
            let inv = if denom > 0.0 { 1.0 / denom } else { 0.0 };
            for c in 0..k {
                self.out_buf[c] = self.acc[slot][c] * inv;
            }
            self.slot_idx[slot] = usize::MAX;
            self.acc_w[slot] = 0.0;
            self.next_emit += 1;
            emit(j, &self.out_buf);
        }
    }
}

fn add_weighted(
    acc: &mut [Vec<f32>; 2],
    acc_w: &mut [f32; 2],
    slot_idx: &mut [usize; 2],
    j: usize,
    weight: f32,
    input: &[f32],
) {
    if weight <= 0.0 {
        return;
    }
    let slot = j & 1;
    if slot_idx[slot] != j {
        slot_idx[slot] = j;
        acc_w[slot] = 0.0;
        acc[slot].fill(0.0);
    }
    for (dst, &src) in acc[slot].iter_mut().zip(input.iter()) {
        *dst += src * weight;
    }
    acc_w[slot] += weight;
}

// ---------------------------------------------------------------------------
// Output sink
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum SinkMode {
    JpegRgb,
    PngRgb,
    PngRgba,
    WebpRgba,
}

struct OutputSink {
    mode: SinkMode,
    width: usize,
    height: usize,
    channels: usize,
    background: [u8; 3],
    data: Vec<u8>,
}

#[inline(always)]
fn clamp01(v: f32) -> f32 {
    if v.is_nan() {
        0.0
    } else if v < 0.0 {
        0.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    }
}

#[inline(always)]
fn to_u8(v: f32) -> u8 {
    (clamp01(v) * 255.0 + 0.5) as u8
}

impl OutputSink {
    fn new(
        mode: SinkMode,
        width: usize,
        height: usize,
        background: [u8; 3],
    ) -> Result<Self, CoreError> {
        let channels = match mode {
            SinkMode::JpegRgb | SinkMode::PngRgb => 3,
            SinkMode::PngRgba | SinkMode::WebpRgba => 4,
        };
        let len = width
            .checked_mul(height)
            .and_then(|n| n.checked_mul(channels))
            .ok_or_else(|| CoreError::new("output_too_large", "输出缓冲区过大"))?;
        let mut data = Vec::new();
        data.try_reserve_exact(len).map_err(|_| {
            CoreError::new("output_too_large", "输出缓冲区内存不足")
        })?;
        data.resize(len, 0);
        Ok(OutputSink {
            mode,
            width,
            height,
            channels,
            background,
            data,
        })
    }

    #[inline(always)]
    fn write_pixel(&mut self, x: usize, y: usize, pm: &[f32]) {
        if x >= self.width || y >= self.height {
            return;
        }
        let idx = (y * self.width + x) * self.channels;
        match self.mode {
            SinkMode::JpegRgb => {
                let a = clamp01(pm[3]);
                let inv = 1.0 - a;
                let bg = self.background;
                let r = pm[0] + (bg[0] as f32 / 255.0) * inv;
                let g = pm[1] + (bg[1] as f32 / 255.0) * inv;
                let b = pm[2] + (bg[2] as f32 / 255.0) * inv;
                self.data[idx] = to_u8(r);
                self.data[idx + 1] = to_u8(g);
                self.data[idx + 2] = to_u8(b);
            }
            SinkMode::PngRgb => {
                self.data[idx] = to_u8(pm[0]);
                self.data[idx + 1] = to_u8(pm[1]);
                self.data[idx + 2] = to_u8(pm[2]);
            }
            SinkMode::PngRgba | SinkMode::WebpRgba => {
                let a = clamp01(pm[3]);
                let inv = if a > 1e-6 { 1.0 / a } else { 0.0 };
                self.data[idx] = to_u8(pm[0] * inv);
                self.data[idx + 1] = to_u8(pm[1] * inv);
                self.data[idx + 2] = to_u8(pm[2] * inv);
                self.data[idx + 3] = to_u8(a);
            }
        }
    }

    fn write_row(&mut self, y: usize, row: &[f32]) {
        for x in 0..self.width {
            let base = x * 4;
            self.write_pixel(x, y, &row[base..base + 4]);
        }
    }

    fn write_column(&mut self, x: usize, col: &[f32]) {
        for y in 0..self.height {
            let base = y * 4;
            self.write_pixel(x, y, &col[base..base + 4]);
        }
    }
}

// ---------------------------------------------------------------------------
// Sample conversion
// ---------------------------------------------------------------------------

trait SampleVal: Copy + Default {
    fn norm(self) -> f32;
    fn to_u8(self) -> u8;
    fn from_norm(v: f32) -> Self;

    fn apply_cmyk_icc(
        transform: &IccTransform,
        row: &[Self],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError>;

    fn apply_rgb_icc(
        transform: &IccTransform,
        row: &[Self],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError>;

    fn apply_gray_icc(
        transform: &IccTransform,
        row: &[Self],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError>;
}

impl SampleVal for u8 {
    #[inline(always)]
    fn norm(self) -> f32 {
        self as f32 * (1.0 / 255.0)
    }

    #[inline(always)]
    fn to_u8(self) -> u8 {
        self
    }

    #[inline(always)]
    fn from_norm(v: f32) -> Self {
        (clamp01(v) * 255.0 + 0.5) as u8
    }

    fn apply_cmyk_icc(
        transform: &IccTransform,
        row: &[u8],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError> {
        match transform {
            IccTransform::Bit8(t) => apply_cmyk_icc_row(
                t.as_ref(), row, w, stride, has_alpha, assoc, out,
                &mut scratch.u8_in, &mut scratch.u8_out,
            ),
            IccTransform::Bit16(_) => Err(decode_err("TIFF ICC 位深不匹配")),
        }
    }

    fn apply_rgb_icc(
        transform: &IccTransform,
        row: &[u8],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError> {
        match transform {
            IccTransform::Bit8(t) => apply_rgb_icc_row(
                t.as_ref(), row, w, stride, has_alpha, assoc, out,
                &mut scratch.u8_in, &mut scratch.u8_out,
            ),
            IccTransform::Bit16(_) => Err(decode_err("TIFF ICC 位深不匹配")),
        }
    }

    fn apply_gray_icc(
        transform: &IccTransform,
        row: &[u8],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError> {
        match transform {
            IccTransform::Bit8(t) => apply_gray_icc_row(
                t.as_ref(), row, w, stride, has_alpha, assoc, out,
                &mut scratch.u8_in, &mut scratch.u8_out,
            ),
            IccTransform::Bit16(_) => Err(decode_err("TIFF ICC 位深不匹配")),
        }
    }
}

impl SampleVal for u16 {
    #[inline(always)]
    fn norm(self) -> f32 {
        (self as f32) * (1.0 / 65535.0)
    }

    #[inline(always)]
    fn to_u8(self) -> u8 {
        // Round to nearest 8-bit value instead of dropping the low byte.
        ((self as u32 * 255 + 32767) / 65535) as u8
    }

    #[inline(always)]
    fn from_norm(v: f32) -> Self {
        (clamp01(v) * 65535.0 + 0.5) as u16
    }

    fn apply_cmyk_icc(
        transform: &IccTransform,
        row: &[u16],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError> {
        match transform {
            IccTransform::Bit16(t) => apply_cmyk_icc_row(
                t.as_ref(), row, w, stride, has_alpha, assoc, out,
                &mut scratch.u16_in, &mut scratch.u16_out,
            ),
            IccTransform::Bit8(_) => Err(decode_err("TIFF ICC 位深不匹配")),
        }
    }

    fn apply_rgb_icc(
        transform: &IccTransform,
        row: &[u16],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError> {
        match transform {
            IccTransform::Bit16(t) => apply_rgb_icc_row(
                t.as_ref(), row, w, stride, has_alpha, assoc, out,
                &mut scratch.u16_in, &mut scratch.u16_out,
            ),
            IccTransform::Bit8(_) => Err(decode_err("TIFF ICC 位深不匹配")),
        }
    }

    fn apply_gray_icc(
        transform: &IccTransform,
        row: &[u16],
        w: usize,
        stride: usize,
        has_alpha: bool,
        assoc: bool,
        out: &mut [f32],
        scratch: &mut IccScratch,
    ) -> Result<(), CoreError> {
        match transform {
            IccTransform::Bit16(t) => apply_gray_icc_row(
                t.as_ref(), row, w, stride, has_alpha, assoc, out,
                &mut scratch.u16_in, &mut scratch.u16_out,
            ),
            IccTransform::Bit8(_) => Err(decode_err("TIFF ICC 位深不匹配")),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_cmyk_icc_row<T: SampleVal>(
    transform: &dyn TransformExecutor<T>,
    row: &[T],
    w: usize,
    stride: usize,
    has_alpha: bool,
    assoc: bool,
    out: &mut [f32],
    src: &mut [T],
    dst: &mut [T],
) -> Result<(), CoreError> {
    if src.len() < w * 4 || dst.len() < w * 3 {
        return Err(decode_err("TIFF 色彩转换缓冲区不足"));
    }
    for x in 0..w {
        let s = &row[x * stride..x * stride + stride];
        let a = if has_alpha { clamp01(s[4].norm()) } else { 1.0 };
        // Associated alpha stores colour samples premultiplied. ICC
        // transforms expect straight samples, so un-premultiply first and
        // re-premultiply after the transform below.
        let inv = if assoc && a > 1e-6 { 1.0 / a } else { 1.0 };
        let base = x * 4;
        for c in 0..4 {
            let v = if assoc { clamp01(s[c].norm() * inv) } else { clamp01(s[c].norm()) };
            src[base + c] = T::from_norm(v);
        }
    }
    transform
        .transform(&src[..w * 4], &mut dst[..w * 3])
        .map_err(|_| decode_err("TIFF ICC 颜色转换失败"))?;
    for x in 0..w {
        let a = if has_alpha {
            clamp01(row[x * stride + 4].norm())
        } else {
            1.0
        };
        let rb = x * 3;
        let r = dst[rb].norm();
        let g = dst[rb + 1].norm();
        let b = dst[rb + 2].norm();
        let ob = x * 4;
        out[ob] = clamp01(r * a);
        out[ob + 1] = clamp01(g * a);
        out[ob + 2] = clamp01(b * a);
        out[ob + 3] = a;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_rgb_icc_row<T: SampleVal>(
    transform: &dyn TransformExecutor<T>,
    row: &[T],
    w: usize,
    stride: usize,
    has_alpha: bool,
    assoc: bool,
    out: &mut [f32],
    src: &mut [T],
    dst: &mut [T],
) -> Result<(), CoreError> {
    if src.len() < w * 3 || dst.len() < w * 3 {
        return Err(decode_err("TIFF 色彩转换缓冲区不足"));
    }
    for x in 0..w {
        let s = &row[x * stride..x * stride + stride];
        let a = if has_alpha { clamp01(s[3].norm()) } else { 1.0 };
        let inv = if assoc && a > 1e-6 { 1.0 / a } else { 1.0 };
        let base = x * 3;
        for c in 0..3 {
            let v = if assoc { clamp01(s[c].norm() * inv) } else { clamp01(s[c].norm()) };
            src[base + c] = T::from_norm(v);
        }
    }
    transform
        .transform(&src[..w * 3], &mut dst[..w * 3])
        .map_err(|_| decode_err("TIFF ICC 颜色转换失败"))?;
    for x in 0..w {
        let a = if has_alpha {
            clamp01(row[x * stride + 3].norm())
        } else {
            1.0
        };
        let rb = x * 3;
        let r = dst[rb].norm();
        let g = dst[rb + 1].norm();
        let b = dst[rb + 2].norm();
        let ob = x * 4;
        out[ob] = clamp01(r * a);
        out[ob + 1] = clamp01(g * a);
        out[ob + 2] = clamp01(b * a);
        out[ob + 3] = a;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_gray_icc_row<T: SampleVal>(
    transform: &dyn TransformExecutor<T>,
    row: &[T],
    w: usize,
    stride: usize,
    has_alpha: bool,
    assoc: bool,
    out: &mut [f32],
    src: &mut [T],
    dst: &mut [T],
) -> Result<(), CoreError> {
    if src.len() < w || dst.len() < w * 3 {
        return Err(decode_err("TIFF 色彩转换缓冲区不足"));
    }
    for x in 0..w {
        let s = &row[x * stride..x * stride + stride];
        let g = s[0].norm();
        let a = if has_alpha { clamp01(s[1].norm()) } else { 1.0 };
        let straight = if assoc {
            if a > 1e-6 { clamp01(g / a) } else { 0.0 }
        } else {
            clamp01(g)
        };
        src[x] = T::from_norm(straight);
    }
    transform
        .transform(&src[..w], &mut dst[..w * 3])
        .map_err(|_| decode_err("TIFF ICC 颜色转换失败"))?;
    for x in 0..w {
        let a = if has_alpha {
            clamp01(row[x * stride + 1].norm())
        } else {
            1.0
        };
        let rb = x * 3;
        let r = dst[rb].norm();
        let g = dst[rb + 1].norm();
        let b = dst[rb + 2].norm();
        let ob = x * 4;
        out[ob] = clamp01(r * a);
        out[ob + 1] = clamp01(g * a);
        out[ob + 2] = clamp01(b * a);
        out[ob + 3] = a;
    }
    Ok(())
}

fn convert_row_samples<T: SampleVal>(
    row: &[T],
    w: usize,
    spec: &TiffSpec,
    out: &mut [f32],
    icc_scratch: &mut IccScratch,
) -> Result<(), CoreError> {
    let stride = spec.decoder_samples;
    let assoc = spec.associated_alpha;
    if let Some(transform) = spec.cmyk_icc.as_ref() {
        if matches!(spec.mode, ColorMode::Cmyk | ColorMode::CmykA) {
            let has_alpha = spec.mode == ColorMode::CmykA;
            return T::apply_cmyk_icc(
                transform, row, w, stride, has_alpha, assoc, out, icc_scratch,
            );
        }
    }
    if let Some(transform) = spec.rgb_icc.as_ref() {
        if matches!(spec.mode, ColorMode::Rgb | ColorMode::Rgba) {
            let has_alpha = spec.mode == ColorMode::Rgba;
            return T::apply_rgb_icc(
                transform, row, w, stride, has_alpha, assoc, out, icc_scratch,
            );
        }
    }
    if let Some(transform) = spec.gray_icc.as_ref() {
        if matches!(spec.mode, ColorMode::Gray | ColorMode::GrayA) {
            let has_alpha = spec.mode == ColorMode::GrayA;
            return T::apply_gray_icc(
                transform, row, w, stride, has_alpha, assoc, out, icc_scratch,
            );
        }
    }
    if spec.cmyk_icc.is_none() && spec.rgb_icc.is_none() && spec.gray_icc.is_none() {
        let inv = 1.0f32 / 255.0;
        match spec.mode {
            ColorMode::Gray => {
                for x in 0..w {
                    let s = &row[x * stride..x * stride + stride];
                    let g = s[0].to_u8() as f32 * inv;
                    let base = x * 4;
                    out[base] = g;
                    out[base + 1] = g;
                    out[base + 2] = g;
                    out[base + 3] = 1.0;
                }
                return Ok(());
            }
            ColorMode::Rgb => {
                for x in 0..w {
                    let s = &row[x * stride..x * stride + stride];
                    let base = x * 4;
                    out[base] = s[0].to_u8() as f32 * inv;
                    out[base + 1] = s[1].to_u8() as f32 * inv;
                    out[base + 2] = s[2].to_u8() as f32 * inv;
                    out[base + 3] = 1.0;
                }
                return Ok(());
            }
            ColorMode::Rgba => {
                for x in 0..w {
                    let s = &row[x * stride..x * stride + stride];
                    let r = s[0].to_u8() as f32 * inv;
                    let g = s[1].to_u8() as f32 * inv;
                    let b = s[2].to_u8() as f32 * inv;
                    let a = clamp01(s[3].to_u8() as f32 * inv);
                    let base = x * 4;
                    if !assoc && a < 1.0 {
                        out[base] = r * a;
                        out[base + 1] = g * a;
                        out[base + 2] = b * a;
                    } else {
                        out[base] = r;
                        out[base + 1] = g;
                        out[base + 2] = b;
                    }
                    out[base + 3] = a;
                }
                return Ok(());
            }
            _ => {}
        }
    }
    for x in 0..w {
        let s = &row[x * stride..x * stride + stride];
        let (r, g, b, a) = match spec.mode {
            ColorMode::Gray => {
                let g0 = s[0].norm();
                (g0, g0, g0, 1.0)
            }
            ColorMode::GrayA => {
                let g0 = s[0].norm();
                (g0, g0, g0, clamp01(s[1].norm()))
            }
            ColorMode::Rgb => (s[0].norm(), s[1].norm(), s[2].norm(), 1.0),
            ColorMode::Rgba => (
                s[0].norm(),
                s[1].norm(),
                s[2].norm(),
                clamp01(s[3].norm()),
            ),
            ColorMode::Cmyk => {
                let c = clamp01(s[0].norm());
                let m = clamp01(s[1].norm());
                let y = clamp01(s[2].norm());
                let k = 1.0 - clamp01(s[3].norm());
                ((1.0 - c) * k, (1.0 - m) * k, (1.0 - y) * k, 1.0)
            }
            ColorMode::CmykA => {
                let a = clamp01(s[4].norm());
                let inv = if assoc && a > 1e-6 { 1.0 / a } else { 1.0 };
                let c = clamp01(s[0].norm() * inv);
                let m = clamp01(s[1].norm() * inv);
                let y = clamp01(s[2].norm() * inv);
                let k = 1.0 - clamp01(s[3].norm() * inv);
                let r = (1.0 - c) * k;
                let g = (1.0 - m) * k;
                let b = (1.0 - y) * k;
                if assoc {
                    (r * a, g * a, b * a, a)
                } else {
                    (r, g, b, a)
                }
            }
            ColorMode::YCbCr => {
                // TIFF 6.0 YCbCr conversion using the file's luma coefficients
                // and ReferenceBlackWhite ranges (BT.601 full-range defaults).
                let raw_y = s[0].to_u8() as f32;
                let raw_cb = s[1].to_u8() as f32;
                let raw_cr = s[2].to_u8() as f32;
                let [yb, yw, cbb, cbw, crb, crw] = spec.ycbcr_ref_bw;
                let y = (raw_y - yb) * 255.0 / (yw - yb).max(1e-6);
                let cb = (raw_cb - cbb) * 127.0 / (cbw - cbb).max(1e-6);
                let cr = (raw_cr - crb) * 127.0 / (crw - crb).max(1e-6);
                let [lr, lg, lb] = spec.ycbcr_coeffs;
                let r = cr * (2.0 - 2.0 * lr) + y;
                let b = cb * (2.0 - 2.0 * lb) + y;
                let g = (y - lr * r - lb * b) / lg.max(1e-6);
                (
                    clamp01(r / 255.0),
                    clamp01(g / 255.0),
                    clamp01(b / 255.0),
                    1.0,
                )
            }
        };
        let (pr, pg, pb) = if !assoc && a < 1.0 {
            (r * a, g * a, b * a)
        } else {
            (clamp01(r), clamp01(g), clamp01(b))
        };
        let base = x * 4;
        out[base] = pr;
        out[base + 1] = pg;
        out[base + 2] = pb;
        out[base + 3] = a;
    }
    Ok(())
}

enum ChunkData {
    U8 { data: Vec<u8>, w: usize, h: usize },
    U16 { data: Vec<u16>, w: usize, h: usize },
}

impl ChunkData {
    fn from_result(
        res: DecodingResult,
        w: usize,
        h: usize,
        spec: &TiffSpec,
    ) -> Result<Self, CoreError> {
        let min_len = w
            .checked_mul(h)
            .and_then(|n| n.checked_mul(spec.decoder_samples))
            .ok_or_else(|| decode_err("TIFF 块尺寸溢出"))?;
        match (res, spec.depth) {
            (DecodingResult::U8(data), 8) => {
                if data.len() < min_len {
                    return Err(decode_err("TIFF 8 位块数据长度不足"));
                }
                Ok(ChunkData::U8 { data, w, h })
            }
            (DecodingResult::U16(data), 16) => {
                if data.len() < min_len {
                    return Err(decode_err("TIFF 16 位块数据长度不足"));
                }
                Ok(ChunkData::U16 { data, w, h })
            }
            _ => Err(decode_err("TIFF 块样本类型与位深不匹配")),
        }
    }

    fn dims(&self) -> (usize, usize) {
        match self {
            ChunkData::U8 { w, h, .. } | ChunkData::U16 { w, h, .. } => (*w, *h),
        }
    }

    fn convert_row(
        &self,
        row: usize,
        spec: &TiffSpec,
        out: &mut [f32],
        icc_scratch: &mut IccScratch,
    ) -> Result<(), CoreError> {
        match self {
            ChunkData::U8 { data, w, h } => {
                if row >= *h || out.len() < *w * 4 {
                    return Err(decode_err("TIFF 块行访问越界"));
                }
                let stride = *w * spec.decoder_samples;
                let base = row * stride;
                if base + stride > data.len() {
                    return Err(decode_err("TIFF 块数据长度不足"));
                }
                convert_row_samples(
                    &data[base..base + stride],
                    *w,
                    spec,
                    out,
                    icc_scratch,
                )
            }
            ChunkData::U16 { data, w, h } => {
                if row >= *h || out.len() < *w * 4 {
                    return Err(decode_err("TIFF 块行访问越界"));
                }
                let stride = *w * spec.decoder_samples;
                let base = row * stride;
                if base + stride > data.len() {
                    return Err(decode_err("TIFF 块数据长度不足"));
                }
                convert_row_samples(
                    &data[base..base + stride],
                    *w,
                    spec,
                    out,
                    icc_scratch,
                )
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Sinks (full output image vs streaming tile bundle)
// ---------------------------------------------------------------------------

enum Sink {
    Image(OutputSink),
    Tiles(TileBandSink),
}

impl Sink {
    fn write_row(&mut self, y: usize, row: &[f32]) {
        match self {
            Sink::Image(s) => s.write_row(y, row),
            Sink::Tiles(s) => s.write_row(y, row),
        }
    }

    fn write_column(&mut self, x: usize, col: &[f32]) {
        match self {
            Sink::Image(s) => s.write_column(x, col),
            Sink::Tiles(s) => s.write_column(x, col),
        }
    }
}

struct TileBandSink {
    width: usize,
    height: usize,
    tile: usize,
    alpha: bool,
    quality: u8,
    transposed: bool,
    band: Vec<u8>,
    band_start: usize,
    col_tx0: usize,
    col_tx1: usize,
    bundle: TileBundle,
    error: Option<String>,
}

fn sink_pixel(pm: &[f32], alpha: bool) -> ([u8; 4], usize) {
    if alpha {
        let a = clamp01(pm[3]);
        let inv = if a > 1e-6 { 1.0 / a } else { 0.0 };
        (
            [
                to_u8(pm[0] * inv),
                to_u8(pm[1] * inv),
                to_u8(pm[2] * inv),
                to_u8(a),
            ],
            4,
        )
    } else {
        (
            [to_u8(pm[0]), to_u8(pm[1]), to_u8(pm[2]), 0],
            3,
        )
    }
}

impl TileBandSink {
    fn new(
        width: usize,
        height: usize,
        tile: usize,
        alpha: bool,
        quality: u8,
        transposed: bool,
    ) -> Result<Self, CoreError> {
        let tile = tile.clamp(64, 2048);
        let channels = if alpha { 4 } else { 3 };
        let band_pixels = if transposed {
            tile.min(width).saturating_mul(height)
        } else {
            width.saturating_mul(tile.min(height))
        };
        let band_len = band_pixels
            .checked_mul(channels)
            .filter(|n| *n <= 128 * 1024 * 1024)
            .ok_or_else(|| decode_err("瓦片缓存缓冲过大"))?;
        let mut band = Vec::new();
        band.try_reserve_exact(band_len)
            .map_err(|_| decode_err("瓦片缓存缓冲内存不足"))?;
        band.resize(band_len, 0);
        let bundle = TileBundle::new(
            width as u32,
            height as u32,
            width as u32,
            height as u32,
            tile as u32,
            alpha,
        );
        Ok(TileBandSink {
            width,
            height,
            tile,
            alpha,
            quality,
            transposed,
            band,
            band_start: 0,
            col_tx0: 0,
            col_tx1: usize::MAX,
            bundle,
            error: None,
        })
    }

    fn write_row(&mut self, y: usize, row: &[f32]) {
        if self.transposed {
            return;
        }
        let local = y.saturating_sub(self.band_start);
        if local >= self.tile {
            return;
        }
        let ch = if self.alpha { 4 } else { 3 };
        let dst = local * self.width * ch;
        if self.alpha {
            for x in 0..self.width {
                let (px, n) = sink_pixel(&row[x * 4..x * 4 + 4], true);
                let off = dst + x * 4;
                self.band[off..off + n].copy_from_slice(&px[..n]);
            }
        } else {
            let band = &mut self.band;
            for x in 0..self.width {
                let p = &row[x * 4..x * 4 + 4];
                let off = dst + x * 3;
                band[off] = to_u8(p[0]);
                band[off + 1] = to_u8(p[1]);
                band[off + 2] = to_u8(p[2]);
            }
        }
        if local + 1 == self.tile || y + 1 == self.height {
            let band_h = local + 1;
            let cols = self.width.div_ceil(self.tile);
            let tx_start = self.col_tx0.min(cols);
            let tx_end = self.col_tx1.min(cols);
            let src_stride = self.width * ch;
            for tx in tx_start..tx_end {
                let x0 = tx * self.tile;
                let tw = (self.width - x0).min(self.tile);
                let mut raw = vec![0u8; tw * band_h * ch];
                for ly in 0..band_h {
                    let s = ly * src_stride + x0 * ch;
                    let d = ly * tw * ch;
                    raw[d..d + tw * ch].copy_from_slice(&self.band[s..s + tw * ch]);
                }
                let res = if self.alpha {
                    self.bundle.push_rgba_tile(
                        x0 as u32,
                        self.band_start as u32,
                        tw as u32,
                        band_h as u32,
                        &raw,
                        CompressionType::Default,
                    )
                } else {
                    self.bundle.push_rgb_tile(
                        x0 as u32,
                        self.band_start as u32,
                        tw as u32,
                        band_h as u32,
                        &raw,
                        self.quality,
                    )
                };
                if let Err(e) = res {
                    if self.error.is_none() {
                        self.error = Some(e);
                    }
                }
            }
            self.band_start = y + 1;
        }
    }

    fn write_column(&mut self, x: usize, col: &[f32]) {
        if !self.transposed {
            return;
        }
        let local = x.saturating_sub(self.band_start);
        if local >= self.tile {
            return;
        }
        let ch = if self.alpha { 4 } else { 3 };
        if self.alpha {
            for y in 0..self.height {
                let (px, n) = sink_pixel(&col[y * 4..y * 4 + 4], true);
                let off = (local * self.height + y) * 4;
                self.band[off..off + n].copy_from_slice(&px[..n]);
            }
        } else {
            for y in 0..self.height {
                let p = &col[y * 4..y * 4 + 4];
                let off = (local * self.height + y) * 3;
                self.band[off] = to_u8(p[0]);
                self.band[off + 1] = to_u8(p[1]);
                self.band[off + 2] = to_u8(p[2]);
            }
        }
        if local + 1 == self.tile || x + 1 == self.width {
            let band_w = local + 1;
            let rows = self.height.div_ceil(self.tile);
            for ty in 0..rows {
                let y0 = ty * self.tile;
                let th = (self.height - y0).min(self.tile);
                let mut raw = vec![0u8; band_w * th * ch];
                for ly in 0..th {
                    for lx in 0..band_w {
                        let s = (lx * self.height + y0 + ly) * ch;
                        let d = (ly * band_w + lx) * ch;
                        raw[d..d + ch].copy_from_slice(&self.band[s..s + ch]);
                    }
                }
                let res = if self.alpha {
                    self.bundle.push_rgba_tile(
                        self.band_start as u32,
                        y0 as u32,
                        band_w as u32,
                        th as u32,
                        &raw,
                        CompressionType::Default,
                    )
                } else {
                    self.bundle.push_rgb_tile(
                        self.band_start as u32,
                        y0 as u32,
                        band_w as u32,
                        th as u32,
                        &raw,
                        self.quality,
                    )
                };
                if let Err(e) = res {
                    if self.error.is_none() {
                        self.error = Some(e);
                    }
                }
            }
            self.band_start = x + 1;
        }
    }
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

struct Pipeline {
    in_w: usize,
    in_h: usize,
    x_rev: bool,
    transposed: bool,
    raw_desc: bool,
    row_res: AxisResampler,
    col_res: AxisResampler,
    gather: Vec<f32>,
    sink: Sink,
    rows_processed: usize,
}

impl Pipeline {
    #[allow(clippy::too_many_arguments)]
    fn new(
        in_w: usize,
        in_h: usize,
        out_w: usize,
        out_h: usize,
        raw_desc: bool,
        x_rev: bool,
        transposed: bool,
        sink: Sink,
    ) -> Result<Self, CoreError> {
        // Non-transposed: raw row => display row (in_w pixels); col stream is
        // over in_h rows with k = out_w * 4.
        // Transposed: raw row => display column (raw_w = in_h pixels); col
        // stream is over raw_h = in_w columns with k = out_h * 4.
        let (row_in, row_out, col_in, col_out, gather_len) = if transposed {
            (in_h, out_h, in_w, out_w, out_h.checked_mul(4).ok_or_else(|| decode_err("缩放缓冲区溢出"))?)
        } else {
            (in_w, out_w, in_h, out_h, out_w.checked_mul(4).ok_or_else(|| decode_err("缩放缓冲区溢出"))?)
        };
        if out_w as u64 * out_h as u64 > 400_000_000 {
            return Err(decode_err("输出像素超过 400 MP 上限"));
        }
        let mut gather = Vec::new();
        gather.try_reserve_exact(gather_len).map_err(|_| decode_err("缩放缓冲区内存不足"))?;
        gather.resize(gather_len, 0.0f32);
        let row_res = AxisResampler::new(row_in, row_out, 4)?;
        let col_res = AxisResampler::new(col_in, col_out, gather_len)?;
        Ok(Pipeline {
            in_w,
            in_h,
            x_rev,
            transposed,
            raw_desc,
            row_res,
            col_res,
            gather,
            sink,
            rows_processed: 0,
        })
    }

    fn process_raw_row(&mut self, raw_rgba: &[f32]) {
        let row_down = self.row_res.mode == AxisMode::Downscale;
        let row_equal = self.row_res.mode == AxisMode::Equal;
        let x_rev = self.x_rev;
        // Full-resolution upright path (TIFF tile streaming): skip the RGBA
        // copy through the row/column resamplers and write directly to the sink.
        if !self.transposed
            && !x_rev
            && row_equal
            && self.col_res.mode == AxisMode::Equal
        {
            let y = self.rows_processed;
            self.sink.write_row(y, raw_rgba);
            self.rows_processed += 1;
            return;
        }
        if row_down {
            let row_res = &self.row_res;
            let gather = &mut self.gather;
            row_res.resample_rgba_downscale(raw_rgba, x_rev, gather);
        } else if row_equal {
            let out_pixels = self.row_res.out_len;
            let gather = &mut self.gather;
            if !x_rev {
                gather[..out_pixels * 4].copy_from_slice(&raw_rgba[..out_pixels * 4]);
            } else {
                for i in 0..out_pixels {
                    let src = (out_pixels - 1 - i) * 4;
                    let dst = i * 4;
                    gather[dst..dst + 4].copy_from_slice(&raw_rgba[src..src + 4]);
                }
            }
        } else if self.transposed {
            let in_h = self.in_h;
            let row_res = &mut self.row_res;
            let gather = &mut self.gather;
            for dy in 0..in_h {
                let rx = if x_rev { in_h - 1 - dy } else { dy };
                let pix = &raw_rgba[rx * 4..rx * 4 + 4];
                row_res.feed(pix, &mut |j, val| {
                    let base = j * 4;
                    gather[base..base + 4].copy_from_slice(val);
                });
            }
            row_res.finish();
        } else {
            let in_w = self.in_w;
            let row_res = &mut self.row_res;
            let gather = &mut self.gather;
            for dx in 0..in_w {
                let rx = if x_rev { in_w - 1 - dx } else { dx };
                let pix = &raw_rgba[rx * 4..rx * 4 + 4];
                row_res.feed(pix, &mut |j, val| {
                    let base = j * 4;
                    gather[base..base + 4].copy_from_slice(val);
                });
            }
            row_res.finish();
        }
        let transposed = self.transposed;
        let col_res = &mut self.col_res;
        let gather = &self.gather;
        let sink = &mut self.sink;
        if transposed {
            col_res.feed(gather, &mut |x, val| {
                sink.write_column(x, val);
            });
        } else {
            col_res.feed(gather, &mut |y, val| {
                sink.write_row(y, val);
            });
        }
        self.rows_processed += 1;
    }

    fn finish(&mut self) {
        self.col_res.finish();
    }
}

const TIFF_CHUNK_BUDGET: u64 = 1024 * 1024 * 1024;

/// Reject TIFFs whose decoded chunk data would exceed a fixed budget before
 /// any chunk is read. The decoder previously discovered this only while
 /// allocating each chunk, which could kill the WASM worker mid-image.
fn precheck_chunk_budget(
    decoder: &mut TiffDecoder<'_>,
    spec: &TiffSpec,
    count: u32,
) -> Result<(), CoreError> {
    let bps = ((spec.depth as u64) + 7) / 8;
    let channels = spec.decoder_samples as u64;
    let mut total = 0u64;
    for idx in 0..count {
        let (w, h) = decoder.chunk_data_dimensions(idx);
        let add = (w as u64)
            .saturating_mul(h as u64)
            .saturating_mul(channels)
            .saturating_mul(bps);
        total = total.saturating_add(add);
        if total > TIFF_CHUNK_BUDGET {
            let gb = (total as f64 / (1024.0 * 1024.0 * 1024.0)).round() as u64;
            return Err(CoreError::new(
                "tiff_chunk_budget",
                format!("TIFF 解码块预计约 {gb} GB，超过 1 GB 内存预算"),
            ).with_args(json!({ "gb": gb })));
        }
    }
    Ok(())
}

fn process_chunks(
    decoder: &mut TiffDecoder<'_>,
    spec: &TiffSpec,
    pipeline: &mut Pipeline,
) -> Result<(), CoreError> {
    let raw_w = spec.raw_w;
    let raw_h = spec.raw_h;
    let row_len = raw_w.checked_mul(4).filter(|n| *n <= 256 * 1024 * 1024)
        .ok_or_else(|| decode_err("TIFF 行缓冲区过大"))?;
    let mut raw_rgba = Vec::new();
    raw_rgba
        .try_reserve_exact(row_len)
        .map_err(|_| decode_err("TIFF 行缓冲区内存不足"))?;
    raw_rgba.resize(row_len, 0.0f32);

    let chunk_type = decoder.get_chunk_type();
    let chunk_count = match chunk_type {
        ChunkType::Strip => decoder.strip_count().map_err(decode_err_detail)?,
        ChunkType::Tile => decoder.tile_count().map_err(decode_err_detail)?,
    };
    precheck_chunk_budget(decoder, spec, chunk_count)?;
    let scratch_width = match chunk_type {
        ChunkType::Strip => raw_w,
        ChunkType::Tile => raw_w.max(decoder.chunk_dimensions().0 as usize),
    };
    let mut icc_scratch = IccScratch::new(spec, scratch_width)?;
    match chunk_type {
        ChunkType::Strip => {
            let strip_count = decoder.strip_count().map_err(decode_err_detail)?;
            if strip_count == 0 {
                return Err(decode_err("TIFF 条带数量为 0"));
            }
            let order: Vec<u32> = if pipeline.raw_desc {
                (0..strip_count).rev().collect()
            } else {
                (0..strip_count).collect()
            };
            for idx in order {
                let (dw, dh) = decoder.chunk_data_dimensions(idx);
                let dw = dw as usize;
                let dh = dh as usize;
                if dw != raw_w {
                    return Err(decode_err("TIFF 条带宽度与图像宽度不一致"));
                }
                let res = decoder.read_chunk(idx).map_err(decode_err_detail)?;
                let chunk = ChunkData::from_result(res, dw, dh, spec)?;
                if pipeline.raw_desc {
                    for ly in (0..dh).rev() {
                        chunk.convert_row(ly, spec, &mut raw_rgba, &mut icc_scratch)?;
                        pipeline.process_raw_row(&raw_rgba);
                    }
                } else {
                    for ly in 0..dh {
                        chunk.convert_row(ly, spec, &mut raw_rgba, &mut icc_scratch)?;
                        pipeline.process_raw_row(&raw_rgba);
                    }
                }
            }
        }
        ChunkType::Tile => {
            let tile_count = decoder.tile_count().map_err(decode_err_detail)? as usize;
            let (tw_u, th_u) = decoder.chunk_dimensions();
            let tw = tw_u as usize;
            let th = th_u as usize;
            if tw == 0 || th == 0 {
                return Err(decode_err("TIFF 瓦片尺寸为 0"));
            }
            let tiles_across = raw_w.div_ceil(tw);
            let tiles_down = raw_h.div_ceil(th);
            if tiles_across
                .checked_mul(tiles_down)
                .map(|n| n != tile_count)
                .unwrap_or(true)
            {
                return Err(decode_err("TIFF 瓦片数量与图像尺寸不一致"));
            }
            let band_order: Vec<usize> = if pipeline.raw_desc {
                (0..tiles_down).rev().collect()
            } else {
                (0..tiles_down).collect()
            };
            for band in band_order {
                let band_y = band * th;
                let band_h = (raw_h - band_y).min(th);
                let mut tiles: Vec<ChunkData> = Vec::with_capacity(tiles_across);
                for tx in 0..tiles_across {
                    let idx = (tx + band * tiles_across) as u32;
                    let (dw, dh) = decoder.chunk_data_dimensions(idx);
                    let res = decoder.read_chunk(idx).map_err(decode_err_detail)?;
                    tiles.push(ChunkData::from_result(res, dw as usize, dh as usize, spec)?);
                }
                let row_iter: Vec<usize> = if pipeline.raw_desc {
                    (0..band_h).rev().collect()
                } else {
                    (0..band_h).collect()
                };
                for ly in row_iter {
                    raw_rgba.fill(0.0);
                    for (tx, tile) in tiles.iter().enumerate() {
                        let (dw, dh) = tile.dims();
                        if ly >= dh {
                            continue;
                        }
                        let x0 = tx * tw;
                        if x0 >= raw_w {
                            continue;
                        }
                        let seg_w = dw.min(raw_w - x0);
                        tile.convert_row(
                            ly,
                            spec,
                            &mut raw_rgba[x0 * 4..(x0 + seg_w) * 4],
                            &mut icc_scratch,
                        )?;
                    }
                    pipeline.process_raw_row(&raw_rgba);
                }
            }
        }
    }
    Ok(())
}
