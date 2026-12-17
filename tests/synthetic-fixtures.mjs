// Synthetic fixture builders used by test-core.mjs (pure Node, no PIL).
import zlib from "node:zlib";

const TYPE_SHORT = 3;
const TYPE_LONG = 4;

function encodeValues(type, values) {
  if (type === 7 || type === 1) return Buffer.from(values);
  const bytes = type === TYPE_SHORT ? 2 : 4;
  const buf = Buffer.alloc(values.length * bytes);
  for (let i = 0; i < values.length; i++) {
    if (type === TYPE_SHORT) buf.writeUInt16LE(values[i] & 0xffff, i * 2);
    else buf.writeUInt32LE(values[i] >>> 0, i * 4);
  }
  return buf;
}

function photoshopThumbBlock(jpeg, width = 0, height = 0) {
  const bytes = Buffer.from(jpeg);
  const header = Buffer.alloc(28);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt32BE(width, 8);
  header.writeUInt32BE(header.length + bytes.length, 12);
  header.writeUInt32BE(bytes.length, 16);
  header.writeUInt16BE(24, 20);
  header.writeUInt16BE(1, 22);
  const data = Buffer.concat([header, bytes]);
  const block = Buffer.alloc(12 + data.length + (data.length & 1));
  block.write("8BIM", 0, "ascii");
  block.writeUInt16BE(0x040c, 4);
  block.writeUInt16BE(0, 6);
  block.writeUInt32BE(data.length, 8);
  data.copy(block, 12);
  return block;
}

export function assembleTiff(tags, chunks) {
  const keys = Object.keys(tags).map(Number).sort((a, b) => a - b);
  const ntags = keys.length;
  const ifdSize = 2 + 12 * ntags + 4;
  let extCursor = 8 + ifdSize;
  const layout = new Map();
  const encoded = new Map();
  for (const tag of keys) {
    const [type, values] = tags[tag];
    const bytes = encodeValues(type, values);
    encoded.set(tag, bytes);
    if (bytes.length > 4) {
      extCursor = (extCursor + 1) & ~1;
      layout.set(tag, { offset: extCursor, size: bytes.length });
      extCursor += bytes.length;
    }
  }
  const dataStart = (extCursor + 1) & ~1;
  const offsets = [];
  let pos = dataStart;
  for (const c of chunks) {
    offsets.push(pos);
    pos += c.length;
  }
  const byteCounts = chunks.map((c) => c.length);
  if (tags[273]) tags[273] = [TYPE_LONG, offsets];
  if (tags[279]) tags[279] = [TYPE_LONG, byteCounts];
  if (tags[324]) tags[324] = [TYPE_LONG, offsets];
  if (tags[325]) tags[325] = [TYPE_LONG, byteCounts];

  const header = Buffer.alloc(dataStart);
  header.write("II", 0, "ascii");
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  header.writeUInt16LE(ntags, 8);
  let epos = 10;
  for (const tag of keys) {
    const [type, values] = tags[tag];
    const bytes = encodeValues(type, values);
    header.writeUInt16LE(tag, epos);
    header.writeUInt16LE(type, epos + 2);
    header.writeUInt32LE(values.length, epos + 4);
    if (bytes.length <= 4) {
      bytes.copy(header, epos + 8);
    } else {
      const loc = layout.get(tag);
      header.writeUInt32LE(loc.offset, epos + 8);
      bytes.copy(header, loc.offset);
    }
    epos += 12;
  }
  header.writeUInt32LE(0, epos);
  return Buffer.concat([header, ...chunks]);
}

function applyHorizontalPredictor8(raw, width, samplesPerPixel, bytesPerSample) {
  const out = Buffer.from(raw);
  const rowBytes = width * samplesPerPixel * bytesPerSample;
  if (bytesPerSample === 1) {
    for (let off = 0; off < out.length; off += rowBytes) {
      for (let i = rowBytes - 1; i >= samplesPerPixel; i--) {
        out[off + i] = (out[off + i] - out[off + i - samplesPerPixel]) & 0xff;
      }
    }
  } else {
    const rowValues = width * samplesPerPixel;
    for (let off = 0; off < out.length; off += rowBytes) {
      for (let i = rowValues - 1; i >= samplesPerPixel; i--) {
        const cur = out.readUInt16LE(off + i * 2);
        const prev = out.readUInt16LE(off + (i - samplesPerPixel) * 2);
        out.writeUInt16LE((cur - prev) & 0xffff, off + i * 2);
      }
    }
  }
  return out;
}

function compressChunk(data, compression) {
  if (compression === 8) return zlib.deflateSync(data, { level: 9 });
  if (compression === 1) return data;
  throw new Error("unsupported synthetic TIFF compression " + compression);
}

/**
 * Build a small chunky TIFF.
 * `samples` is a flat numeric array (or `sampleBytes` for packed / custom rows).
 */
export function buildTiff(opts) {
  const {
    width,
    height,
    photometric = 2,
    bitsPerSample = [8],
    samplesPerPixel = 1,
    extraSamples = null,
    sampleFormat = null,
    planar = 1,
    compression = 1,
    predictor = 1,
    orientation = null,
    rowsPerStrip = null,
    tileWidth = null,
    tileLength = null,
    chromaSubsampling = null,
    colorMap = null,
    samples = null,
    sampleBytes = null,
    iccProfile = null,
    photoshopThumbJpeg = null,
  } = opts;
  const bps = Array.isArray(bitsPerSample) ? bitsPerSample : [bitsPerSample];
  let raw;
  if (sampleBytes) {
    raw = Buffer.from(sampleBytes);
  } else {
    if (!samples) throw new Error("samples required");
    const bytesPerSample = Math.ceil(bps[0] / 8);
    if (bytesPerSample === 1) {
      raw = Buffer.from(samples.map((v) => v & 0xff));
    } else {
      raw = Buffer.alloc(samples.length * 2);
      for (let i = 0; i < samples.length; i++) raw.writeUInt16LE(samples[i] & 0xffff, i * 2);
    }
  }
  const bytesPerSample = Math.ceil(bps[0] / 8);
  const sampleBits = bps[0];
  if (planar !== 1) throw new Error("buildTiff: planar=2 fixtures are not implemented");
  const pixelBytes = Math.ceil((samplesPerPixel * sampleBits) / 8);
  const packedRowBytes = Math.ceil((width * samplesPerPixel * sampleBits) / 8);
  const tags = {
    256: [TYPE_LONG, [width]],
    257: [TYPE_LONG, [height]],
    258: [TYPE_SHORT, bps],
    259: [TYPE_SHORT, [compression]],
    262: [TYPE_SHORT, [photometric]],
    277: [TYPE_SHORT, [samplesPerPixel]],
  };
  if (orientation != null) tags[274] = [TYPE_SHORT, [orientation]];
  if (planar !== 1) tags[284] = [TYPE_SHORT, [planar]];
  if (sampleFormat != null) tags[339] = [TYPE_SHORT, sampleFormat];
  if (extraSamples != null) tags[338] = [TYPE_SHORT, extraSamples];
  if (chromaSubsampling != null) tags[530] = [TYPE_SHORT, chromaSubsampling];
  if (colorMap != null) tags[320] = [TYPE_SHORT, colorMap];
  if (predictor !== 1) tags[317] = [TYPE_SHORT, [predictor]];
  if (iccProfile != null) tags[34675] = [7, Buffer.from(iccProfile)];
  if (photoshopThumbJpeg != null) {
    tags[34377] = [7, photoshopThumbBlock(photoshopThumbJpeg, width, height)];
  }

  const chunks = [];
  if (tileWidth && tileLength) {
    if ((samplesPerPixel * sampleBits) % 8 !== 0) {
      throw new Error("buildTiff: sub-byte tiled fixtures are not implemented");
    }
    for (let ty = 0; ty < Math.ceil(height / tileLength); ty++) {
      for (let tx = 0; tx < Math.ceil(width / tileWidth); tx++) {
        let tile = Buffer.alloc(tileWidth * tileLength * pixelBytes);
        for (let ly = 0; ly < tileLength; ly++) {
          const gy = ty * tileLength + ly;
          if (gy >= height) continue;
          for (let lx = 0; lx < tileWidth; lx++) {
            const gx = tx * tileWidth + lx;
            if (gx >= width) continue;
            const src = (gy * width + gx) * pixelBytes;
            const dst = (ly * tileWidth + lx) * pixelBytes;
            raw.copy(tile, dst, src, src + pixelBytes);
          }
        }
        if (predictor === 2) tile = applyHorizontalPredictor8(tile, tileWidth, samplesPerPixel, bytesPerSample);
        chunks.push(compressChunk(tile, compression));
      }
    }
    tags[322] = [TYPE_LONG, [tileWidth]];
    tags[323] = [TYPE_LONG, [tileLength]];
    tags[324] = [TYPE_LONG, new Array(chunks.length).fill(0)];
    tags[325] = [TYPE_LONG, new Array(chunks.length).fill(0)];
  } else {
    const rps = rowsPerStrip || height;
    for (let y0 = 0; y0 < height; y0 += rps) {
      const rows = Math.min(rps, height - y0);
      let chunk = Buffer.from(raw.subarray(y0 * packedRowBytes, (y0 + rows) * packedRowBytes));
      if (predictor === 2) chunk = applyHorizontalPredictor8(chunk, width, samplesPerPixel, bytesPerSample);
      chunks.push(compressChunk(chunk, compression));
    }
    tags[278] = [TYPE_LONG, [rps]];
    tags[273] = [TYPE_LONG, new Array(chunks.length).fill(0)];
    tags[279] = [TYPE_LONG, new Array(chunks.length).fill(0)];
  }
  return assembleTiff(tags, chunks);
}

export function buildLargeGrayTiff({ width = 6299, height = 18998, rowsPerStrip = 64, value = 128 } = {}) {
  const rps = rowsPerStrip;
  const n = Math.ceil(height / rps);
  const chunks = [];
  for (let i = 0; i < n; i++) {
    const rows = Math.min(rps, height - i * rps);
    const raw = Buffer.alloc(width * rows, value);
    chunks.push(zlib.deflateSync(raw, { level: 9 }));
  }
  const tags = {
    256: [TYPE_LONG, [width]],
    257: [TYPE_LONG, [height]],
    258: [TYPE_SHORT, [8]],
    259: [TYPE_SHORT, [8]],
    262: [TYPE_SHORT, [1]],
    273: [TYPE_LONG, new Array(n).fill(0)],
    277: [TYPE_SHORT, [1]],
    278: [TYPE_LONG, [rps]],
    279: [TYPE_LONG, new Array(n).fill(0)],
  };
  return assembleTiff(tags, chunks);
}

export function buildHugeUnsupportedTiff({ width = 15000, height = 8000 } = {}) {
  const colorMap = new Array(768).fill(0);
  colorMap[0] = 65535;
  colorMap[256 + 1] = 65535;
  colorMap[512 + 2] = 65535;
  const tags = {
    256: [TYPE_LONG, [width]],
    257: [TYPE_LONG, [height]],
    258: [TYPE_SHORT, [8]],
    259: [TYPE_SHORT, [1]],
    262: [TYPE_SHORT, [3]], // RGBPalette -> unsupported by the streaming path
    273: [TYPE_LONG, [0]],
    277: [TYPE_SHORT, [1]],
    278: [TYPE_LONG, [height]],
    279: [TYPE_LONG, [0]],
    320: [TYPE_SHORT, colorMap],
  };
  return assembleTiff(tags, [Buffer.from([0])]);
}

export function buildJpegWithExifThumb(baseJpeg, thumbJpeg, orientation = 1) {
  if (baseJpeg[0] !== 0xff || baseJpeg[1] !== 0xd8) throw new Error("base JPEG missing SOI");
  const thumb = Buffer.from(thumbJpeg);
  const ifd0 = Buffer.alloc(18);
  ifd0.writeUInt16LE(1, 0);
  ifd0.writeUInt16LE(274, 2);
  ifd0.writeUInt16LE(3, 4);
  ifd0.writeUInt32LE(1, 6);
  ifd0.writeUInt16LE(orientation, 10);
  ifd0.writeUInt32LE(26, 14);
  const thumbOffset = 56;
  const ifd1 = Buffer.alloc(30);
  ifd1.writeUInt16LE(2, 0);
  ifd1.writeUInt16LE(513, 2);
  ifd1.writeUInt16LE(4, 4);
  ifd1.writeUInt32LE(1, 6);
  ifd1.writeUInt32LE(thumbOffset, 10);
  ifd1.writeUInt16LE(514, 14);
  ifd1.writeUInt16LE(4, 16);
  ifd1.writeUInt32LE(1, 18);
  ifd1.writeUInt32LE(thumb.length, 22);
  ifd1.writeUInt32LE(0, 26);
  const header = Buffer.alloc(8);
  header.write("II", 0, "ascii");
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  const tiff = Buffer.concat([header, ifd0, ifd1, thumb]);
  const exif = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
  const app1 = Buffer.alloc(4 + exif.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(exif.length + 2, 2);
  exif.copy(app1, 4);
  return Buffer.concat([baseJpeg.subarray(0, 2), app1, baseJpeg.subarray(2)]);
}

export function buildLongHeaderJpeg(baseJpeg, segments = 5) {
  if (baseJpeg[0] !== 0xff || baseJpeg[1] !== 0xd8) throw new Error("base JPEG missing SOI");
  const payload = Buffer.alloc(65533, 0x41);
  const parts = [baseJpeg.subarray(0, 2)];
  for (let i = 0; i < segments; i++) {
    const seg = Buffer.alloc(4 + payload.length);
    seg[0] = 0xff;
    seg[1] = 0xfe; // COM
    seg.writeUInt16BE(payload.length + 2, 2);
    payload.copy(seg, 4);
    parts.push(seg);
  }
  parts.push(baseJpeg.subarray(2));
  return Buffer.concat(parts);
}

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Build a solid-colour RGBA PNG (tiny on disk, useful as a large-dimension fixture). */
export function buildSolidPng({ width, height, rgba = [51, 102, 204, 255] } = {}) {
  const row = Buffer.alloc(1 + width * 4);
  row[0] = 0;
  for (let x = 0; x < width; x++) {
    row[1 + x * 4] = rgba[0];
    row[2 + x * 4] = rgba[1];
    row[3 + x * 4] = rgba[2];
    row[4 + x * 4] = rgba[3];
  }
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y++) row.copy(raw, y * row.length);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
