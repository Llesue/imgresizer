// Synthetic fixture builders used by test-core.mjs (pure Node, no PIL).
import zlib from "node:zlib";

const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TYPE_RATIONAL = 5;
const TYPE_UNDEFINED = 7;

function encodeValues(type, values) {
  if (type === TYPE_UNDEFINED || type === 1) return Buffer.from(values);
  if (type === TYPE_RATIONAL) {
    const buf = Buffer.alloc(values.length * 8);
    for (let i = 0; i < values.length; i++) {
      const pair = Array.isArray(values[i]) ? values[i] : [values[i], 1];
      buf.writeUInt32LE(pair[0] >>> 0, i * 8);
      buf.writeUInt32LE(pair[1] >>> 0, i * 8 + 4);
    }
    return buf;
  }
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
    extraTags = null,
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
  if (![1, 2].includes(planar)) throw new Error("buildTiff: unsupported planar configuration " + planar);
  const subByte = sampleBits < 8;
  let bitSamples = samples;
  if (subByte) {
    if (sampleBits !== 1 || samplesPerPixel !== 1) {
      throw new Error("buildTiff: sub-byte fixtures only support 1-bit single-sample images");
    }
    if (planar !== 1 || predictor !== 1) {
      throw new Error("buildTiff: sub-byte planar/predictor fixtures are not implemented");
    }
    if (!bitSamples) {
      if (!sampleBytes) throw new Error("samples required");
      const rowBytes = Math.ceil(width / 8);
      const unpacked = new Array(width * height).fill(0);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const byte = sampleBytes[y * rowBytes + (x >> 3)] || 0;
          unpacked[y * width + x] = (byte >> (7 - (x & 7))) & 1;
        }
      }
      bitSamples = unpacked;
    }
  }
  const pixelBytes = Math.max(1, Math.ceil((samplesPerPixel * sampleBits) / 8));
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
  if (extraTags) {
    for (const [tag, spec] of Object.entries(extraTags)) tags[Number(tag)] = spec;
  }

  const chunks = [];
  const planeCount = planar === 2 ? samplesPerPixel : 1;
  const samplesPerChunk = planar === 2 ? 1 : samplesPerPixel;
  if (tileWidth && tileLength) {
    const tilesAcross = Math.ceil(width / tileWidth);
    const tilesDown = Math.ceil(height / tileLength);
    for (let plane = 0; plane < planeCount; plane++) {
      for (let ty = 0; ty < tilesDown; ty++) {
        for (let tx = 0; tx < tilesAcross; tx++) {
          let tile;
          if (subByte) {
            const rowBytes = Math.ceil(tileWidth / 8);
            tile = Buffer.alloc(rowBytes * tileLength);
            for (let ly = 0; ly < tileLength; ly++) {
              const gy = ty * tileLength + ly;
              if (gy >= height) continue;
              for (let lx = 0; lx < tileWidth; lx++) {
                const gx = tx * tileWidth + lx;
                if (gx >= width) continue;
                if (bitSamples[gy * width + gx] & 1) {
                  tile[ly * rowBytes + (lx >> 3)] |= 0x80 >> (lx & 7);
                }
              }
            }
          } else {
            const sampleBytesPerChunk = samplesPerChunk * bytesPerSample;
            tile = Buffer.alloc(tileWidth * tileLength * sampleBytesPerChunk);
            for (let ly = 0; ly < tileLength; ly++) {
              const gy = ty * tileLength + ly;
              if (gy >= height) continue;
              for (let lx = 0; lx < tileWidth; lx++) {
                const gx = tx * tileWidth + lx;
                if (gx >= width) continue;
                const src = (gy * width + gx) * pixelBytes + (planar === 2 ? plane * bytesPerSample : 0);
                const dst = (ly * tileWidth + lx) * sampleBytesPerChunk;
                raw.copy(tile, dst, src, src + sampleBytesPerChunk);
              }
            }
            if (predictor === 2) {
              tile = applyHorizontalPredictor8(tile, tileWidth, samplesPerChunk, bytesPerSample);
            }
          }
          chunks.push(compressChunk(tile, compression));
        }
      }
    }
    tags[322] = [TYPE_LONG, [tileWidth]];
    tags[323] = [TYPE_LONG, [tileLength]];
    tags[324] = [TYPE_LONG, new Array(chunks.length).fill(0)];
    tags[325] = [TYPE_LONG, new Array(chunks.length).fill(0)];
  } else {
    const rps = rowsPerStrip || height;
    for (let plane = 0; plane < planeCount; plane++) {
      for (let y0 = 0; y0 < height; y0 += rps) {
        const rows = Math.min(rps, height - y0);
        let chunk;
        if (subByte) {
          const rowBytes = Math.ceil(width / 8);
          chunk = Buffer.alloc(rowBytes * rows);
          for (let row = 0; row < rows; row++) {
            const gy = y0 + row;
            for (let x = 0; x < width; x++) {
              if (bitSamples[gy * width + x] & 1) {
                chunk[row * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
              }
            }
          }
        } else {
          const chunkRowBytes = width * samplesPerChunk * bytesPerSample;
          chunk = Buffer.alloc(rows * chunkRowBytes);
          for (let row = 0; row < rows; row++) {
            const gy = y0 + row;
            for (let x = 0; x < width; x++) {
              const src = (gy * width + x) * pixelBytes + (planar === 2 ? plane * bytesPerSample : 0);
              const dst = row * chunkRowBytes + x * samplesPerChunk * bytesPerSample;
              raw.copy(chunk, dst, src, src + samplesPerChunk * bytesPerSample);
            }
          }
          if (predictor === 2) {
            chunk = applyHorizontalPredictor8(chunk, width, samplesPerChunk, bytesPerSample);
          }
        }
        chunks.push(compressChunk(chunk, compression));
      }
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

function buildIfd(entries, nextOffset) {
  const buf = Buffer.alloc(2 + entries.length * 12 + 4);
  buf.writeUInt16LE(entries.length, 0);
  let pos = 2;
  for (const entry of entries) {
    buf.writeUInt16LE(entry.tag, pos);
    buf.writeUInt16LE(entry.type, pos + 2);
    buf.writeUInt32LE(entry.count, pos + 4);
    if (entry.value16 !== undefined) buf.writeUInt16LE(entry.value16 & 0xffff, pos + 8);
    else buf.writeUInt32LE(entry.value32 >>> 0, pos + 8);
    pos += 12;
  }
  buf.writeUInt32LE(nextOffset >>> 0, pos);
  return buf;
}

export function buildJpegWithExifThumb(baseJpeg, thumbJpeg, orientation = 1, opts = {}) {
  if (baseJpeg[0] !== 0xff || baseJpeg[1] !== 0xd8) throw new Error("base JPEG missing SOI");
  const { thumbOrientation = null, omitMainOrientation = false } = opts;
  const thumb = Buffer.from(thumbJpeg);
  const ifd0Entries = [];
  if (!omitMainOrientation) {
    ifd0Entries.push({ tag: 274, type: TYPE_SHORT, count: 1, value16: orientation });
  }
  const ifd1Entries = [];
  if (thumbOrientation != null) {
    ifd1Entries.push({ tag: 274, type: TYPE_SHORT, count: 1, value16: thumbOrientation });
  }
  ifd1Entries.push({ tag: 513, type: TYPE_LONG, count: 1, value32: 0 });
  ifd1Entries.push({ tag: 514, type: TYPE_LONG, count: 1, value32: thumb.length });
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  const ifd1Size = 2 + ifd1Entries.length * 12 + 4;
  const ifd1Offset = 8 + ifd0Size;
  const thumbOffset = ifd1Offset + ifd1Size;
  for (const entry of ifd1Entries) {
    if (entry.tag === 513) entry.value32 = thumbOffset;
  }
  const ifd0 = buildIfd(ifd0Entries, ifd1Offset);
  const ifd1 = buildIfd(ifd1Entries, 0);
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

/**
 * Minimal two-IFD TIFF for embedded-thumbnail extraction tests: IFD0 carries
 * the main dimensions/orientation and IFD1 carries either a single-strip JPEG
 * thumbnail or a Photoshop resource block.
 */
export function buildTiffWithSecondaryThumb({
  width,
  height,
  orientation = null,
  thumbJpeg,
  thumbOrientation = null,
  thumbThumbWidth = 400,
  thumbThumbHeight = 300,
  thumbSource = "strip",
}) {
  if (!thumbJpeg) throw new Error("thumbJpeg required");
  if (!["strip", "photoshop"].includes(thumbSource)) throw new Error("unknown thumbSource " + thumbSource);
  const block = thumbSource === "photoshop"
    ? photoshopThumbBlock(thumbJpeg, thumbThumbWidth, thumbThumbHeight)
    : Buffer.from(thumbJpeg);
  const ifd0Entries = [
    { tag: 256, type: TYPE_LONG, count: 1, value32: width },
    { tag: 257, type: TYPE_LONG, count: 1, value32: height },
  ];
  if (orientation != null) {
    ifd0Entries.push({ tag: 274, type: TYPE_SHORT, count: 1, value16: orientation });
  }
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  const ifd1Offset = 8 + ifd0Size;
  const ifd1Entries = [
    { tag: 254, type: TYPE_LONG, count: 1, value32: 1 },
    { tag: 256, type: TYPE_LONG, count: 1, value32: thumbThumbWidth },
    { tag: 257, type: TYPE_LONG, count: 1, value32: thumbThumbHeight },
  ];
  if (thumbOrientation != null) {
    ifd1Entries.push({ tag: 274, type: TYPE_SHORT, count: 1, value16: thumbOrientation });
  }
  let offsetEntry = null;
  if (thumbSource === "strip") {
    offsetEntry = { tag: 273, type: TYPE_LONG, count: 1, value32: 0 };
    ifd1Entries.push(offsetEntry);
    ifd1Entries.push({ tag: 279, type: TYPE_LONG, count: 1, value32: block.length });
  } else {
    offsetEntry = { tag: 34377, type: TYPE_UNDEFINED, count: block.length, value32: 0 };
    ifd1Entries.push(offsetEntry);
  }
  ifd1Entries.sort((a, b) => a.tag - b.tag);
  const ifd1Size = 2 + ifd1Entries.length * 12 + 4;
  const dataOffset = (ifd1Offset + ifd1Size + 1) & ~1;
  offsetEntry.value32 = dataOffset;
  const ifd0 = buildIfd(ifd0Entries, ifd1Offset);
  const ifd1 = buildIfd(ifd1Entries, 0);
  const header = Buffer.alloc(8);
  header.write("II", 0, "ascii");
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  const pad = Buffer.alloc(dataOffset - (8 + ifd0.length + ifd1.length));
  return Buffer.concat([header, ifd0, ifd1, pad, block]);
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

/** Build a solid-colour RGB PNG (8/16-bit) with an optional embedded iCCP profile. */
export function buildSolidRgbPng({
  width = 2, height = 1, rgb = [64, 128, 192], rgb16 = null, bitDepth = 8, iccProfile = null,
} = {}) {
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error("buildSolidRgbPng: bitDepth must be 8 or 16");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = 2; // RGB truecolor
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const pixelBytes = bitDepth === 8 ? 3 : 6;
  const row = Buffer.alloc(1 + width * pixelBytes);
  row[0] = 0; // filter none
  for (let x = 0; x < width; x++) {
    for (let c = 0; c < 3; c++) {
      if (bitDepth === 8) row[1 + x * 3 + c] = rgb[c] & 0xff;
      else row.writeUInt16BE(((rgb16 ? rgb16[c] : rgb[c] * 257) & 0xffff), 1 + x * 6 + c * 2);
    }
  }
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y++) row.copy(raw, y * row.length);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks = [pngChunk("IHDR", ihdr)];
  if (iccProfile) {
    const compressed = zlib.deflateSync(Buffer.from(iccProfile), { level: 9 });
    const data = Buffer.concat([Buffer.from("ICC Profile\0", "binary"), Buffer.from([0]), compressed]);
    chunks.push(pngChunk("iCCP", data));
  }
  chunks.push(pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat([sig, ...chunks]);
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
