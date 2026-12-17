import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { assertBuildFresh } from "./cdp.mjs";
import {
  buildTiff,
  buildLargeGrayTiff,
  buildHugeUnsupportedTiff,
  buildLongHeaderJpeg,
  buildJpegWithExifThumb,
} from "../tests/synthetic-fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
assertBuildFresh(root, ["target/wasm32-unknown-unknown/release/imgresizer_core.wasm"], { web: false, buildScript: false });
const wasmPath = path.join(root, "target/wasm32-unknown-unknown/release/imgresizer_core.wasm");
const fixtures = path.join(root, "tests/fixtures");
const outDir = path.join(root, "tests/out");
fs.mkdirSync(outDir, { recursive: true });

const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {});
const ex = instance.exports;

function readResult() {
  const mem = ex.memory.buffer;
  const ptr = ex.result_ptr();
  const total = ex.result_len();
  const view = new DataView(mem, ptr, total);
  const metaLen = view.getUint32(0, true);
  const payloadLen = view.getUint32(4, true);
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(mem, ptr + 8, metaLen)));
  const payload = new Uint8Array(mem, ptr + 8 + metaLen, payloadLen).slice();
  return { meta, payload };
}

function inspect(bytes) {
  const ptr = ex.alloc(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  ex.inspect(ptr, bytes.length);
  const res = readResult();
  ex.dealloc(ptr, bytes.length);
  return res.meta;
}

function processImage(bytes, options) {
  const opts = new TextEncoder().encode(JSON.stringify(options));
  const total = 4 + opts.length + bytes.length;
  const ptr = ex.alloc(total);
  const mem = new Uint8Array(ex.memory.buffer, ptr, total);
  new DataView(mem.buffer, ptr, 4).setUint32(0, opts.length, true);
  mem.set(opts, 4);
  mem.set(bytes, 4 + opts.length);
  ex.process(ptr, total);
  const res = readResult();
  ex.dealloc(ptr, total);
  return res;
}

function tiles(bytes, options) {
  const opts = new TextEncoder().encode(JSON.stringify(options));
  const total = 4 + opts.length + bytes.length;
  const ptr = ex.alloc(total);
  const mem = new Uint8Array(ex.memory.buffer, ptr, total);
  new DataView(ex.memory.buffer, ptr, 4).setUint32(0, opts.length, true);
  mem.set(opts, 4);
  mem.set(bytes, 4 + opts.length);
  ex.tiles(ptr, total);
  const res = readResult();
  ex.dealloc(ptr, total);
  return res;
}

function thumbnail(bytes) {
  const ptr = ex.alloc(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  ex.thumbnail(ptr, bytes.length);
  const res = readResult();
  ex.dealloc(ptr, bytes.length);
  return res;
}

function exif(bytes) {
  const ptr = ex.alloc(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  ex.exif(ptr, bytes.length);
  const res = readResult();
  ex.dealloc(ptr, bytes.length);
  return res.meta;
}

const load = (name) => fs.readFileSync(path.join(fixtures, name));
const save = (name, data) => fs.writeFileSync(path.join(outDir, name), data);
const header = (buf) => buf.subarray(0, 256 * 1024);

// --- inspect -------------------------------------------------------------
{
  const meta = inspect(header(load("orientation6_400x300.jpg")));
  console.log("inspect orientation6:", meta);
  assert.equal(meta.ok, true);
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 300); // swapped because orientation 6
  assert.equal(meta.height, 400);
  assert.equal(meta.orientation, 6);
}
{
  const meta = inspect(header(load("landscape_1920x1080.jpg")));
  console.log("inspect landscape:", meta);
  assert.equal(meta.width, 1920);
  assert.equal(meta.height, 1080);
}
{
  const meta = inspect(header(load("alpha_500x400.png")));
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 500);
  assert.equal(meta.height, 400);
}
{
  const meta = inspect(header(load("sample_640x480.webp")));
  assert.equal(meta.format, "webp");
  assert.equal(meta.width, 640);
  assert.equal(meta.height, 480);
}
{
  const meta = inspect(new TextEncoder().encode("not an image at all"));
  console.log("inspect garbage:", meta);
  assert.equal(meta.ok, false);
}

// --- orientation 6 + short edge + jpeg -----------------------------------
{
  const { meta, payload } = processImage(load("orientation6_400x300.jpg"), {
    mode: "short_edge", value: 200, format: "jpeg", quality: 85, noUpscale: true,
  });
  console.log("orientation6 -> short 200 jpeg:", meta, "bytes:", payload.length);
  assert.equal(meta.ok, true, meta.error);
  assert.equal(meta.width_in, 300);
  assert.equal(meta.height_in, 400);
  assert.equal(meta.width_out, 200);
  assert.equal(meta.height_out, 267);
  assert.equal(meta.format_out, "jpeg");
  assert.equal(meta.payload, "encoded");
  assert.ok(payload.length > 200);
  save("orientation6_short200.jpg", payload);
}

// --- no upscale: landscape short edge 1920 stays 1920x1080, EXIF stripped ---
{
  const { meta, payload } = processImage(load("landscape_1920x1080.jpg"), {
    mode: "short_edge", value: 1920, format: "keep", quality: 82, noUpscale: true,
  });
  console.log("landscape short 1920 (no upscale):", meta);
  assert.equal(meta.width_out, 1920);
  assert.equal(meta.height_out, 1080);
  assert.equal(meta.resized, false);
  save("landscape_stripped.jpg", payload);
}

// --- long edge 960 --------------------------------------------------------
{
  const { meta, payload } = processImage(load("landscape_1920x1080.jpg"), {
    mode: "long_edge", value: 960, format: "jpeg", quality: 80, noUpscale: true,
  });
  console.log("landscape long 960:", meta, "bytes:", payload.length);
  assert.equal(meta.width_out, 960);
  assert.equal(meta.height_out, 540);
  save("landscape_long960.jpg", payload);
}

// --- small image not upscaled --------------------------------------------
{
  const { meta, payload } = processImage(load("small_300x200.jpg"), {
    mode: "short_edge", value: 400, format: "jpeg", quality: 80, noUpscale: true,
  });
  console.log("small short 400:", meta);
  assert.equal(meta.width_out, 300);
  assert.equal(meta.height_out, 200);
  assert.equal(meta.resized, false);
  save("small_no_upscale.jpg", payload);
}

// --- alpha png -> jpeg (flatten white) -----------------------------------
{
  const { meta, payload } = processImage(load("alpha_500x400.png"), {
    mode: "short_edge", value: 250, format: "jpeg", quality: 90, noUpscale: true,
    background: [255, 255, 255],
  });
  console.log("alpha png -> jpeg:", meta, "bytes:", payload.length);
  assert.equal(meta.width_out, 313);
  assert.equal(meta.height_out, 250);
  assert.equal(meta.format_out, "jpeg");
  save("alpha_short250.jpg", payload);
}

// --- alpha png -> png fit, alpha kept ------------------------------------
{
  const { meta, payload } = processImage(load("alpha_500x400.png"), {
    mode: "fit", width: 250, height: 250, format: "png", quality: 82, noUpscale: true,
  });
  console.log("alpha png -> png fit 250:", meta, "bytes:", payload.length);
  assert.equal(meta.width_out, 250);
  assert.equal(meta.height_out, 200);
  assert.equal(meta.format_out, "png");
  save("alpha_fit250.png", payload);
}

// --- webp target -> rgba payload for OffscreenCanvas ----------------------
{
  const { meta, payload } = processImage(load("landscape_1920x1080.jpg"), {
    mode: "short_edge", value: 640, format: "webp", quality: 80, noUpscale: true,
  });
  console.log("jpeg -> webp rgba payload:", meta, "bytes:", payload.length);
  assert.equal(meta.format_out, "webp");
  assert.equal(meta.payload, "rgba");
  assert.equal(payload.length, meta.width_out * meta.height_out * 4);
  assert.equal(meta.width_out, 1138);
  assert.equal(meta.height_out, 640);
}

// --- percent --------------------------------------------------------------
{
  const { meta, payload } = processImage(load("sample_640x480.webp"), {
    mode: "percent", value: 50, format: "png", quality: 82, noUpscale: true,
  });
  console.log("webp 50% -> png:", meta, "bytes:", payload.length);
  assert.equal(meta.width_out, 320);
  assert.equal(meta.height_out, 240);
  assert.equal(meta.format_out, "png");
  save("webp_half.png", payload);
}

// --- short edge math 16:9 ------------------------------------------------
{
  const { meta } = processImage(load("landscape_1920x1080.jpg"), {
    mode: "short_edge", value: 720, format: "jpeg", quality: 80, noUpscale: true,
  });
  console.log("landscape short 720:", meta);
  assert.equal(meta.width_out, 1280);
  assert.equal(meta.height_out, 720);
}

// --- invalid option -------------------------------------------------------
{
  const { meta } = processImage(load("small_300x200.jpg"), {
    mode: "fit", format: "png", noUpscale: true,
  });
  console.log("invalid fit option:", meta);
  assert.equal(meta.ok, false);
}

// --- EXIF export ----------------------------------------------------------
{
  const meta = exif(load("orientation6_400x300.jpg"));
  console.log("exif orientation6:", meta.present, meta.fields.length, "fields");
  assert.equal(meta.ok, true);
  assert.equal(meta.present, true);
  const byId = new Map(meta.fields.map((f) => [f.id, f.value]));
  assert.equal(byId.get(271), "ImgResizerTest");
  assert.equal(byId.get(272), "FixtureCam");
  assert.ok(byId.has(274), "orientation tag present");
  assert.match(byId.get(90001), /^31\.000000/);
  assert.match(byId.get(90002), /^121\./);
  assert.equal(meta.skippedMakerNote, false);
}
{
  const meta = exif(load("alpha_500x400.png"));
  console.log("exif png:", meta.present, meta.reason);
  assert.equal(meta.ok, true);
  assert.equal(meta.present, false);
  assert.deepEqual(meta.fields, []);
}
{
  const meta = exif(new TextEncoder().encode("not an image"));
  console.log("exif garbage:", meta.ok, meta.present);
  assert.equal(meta.ok, true);
  assert.equal(meta.present, false);
}

// --- PNG compression levels ------------------------------------------------
{
  const sizes = {};
  for (const level of ["default", "fast", "best"]) {
    const { meta, payload } = processImage(load("alpha_500x400.png"), {
      mode: "short_edge", value: 250, format: "png", quality: 82, noUpscale: true, pngCompression: level,
    });
    assert.equal(meta.ok, true, meta.error);
    assert.equal(meta.format_out, "png");
    assert.equal(meta.payload, "encoded");
    assert.deepEqual(Array.from(payload.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    sizes[level] = payload.length;
    save(`alpha_png_${level}.png`, payload);
  }
  console.log("png compression sizes:", sizes);
  assert.ok(sizes.best <= sizes.fast, "best should not be larger than fast");
  assert.ok(sizes.default <= sizes.fast, "default should not be larger than fast");
  assert.ok(sizes.best > 0 && sizes.best <= sizes.fast, "best should stay within the fast bound");
}
{
  const { meta } = processImage(load("small_300x200.jpg"), {
    mode: "short_edge", value: 200, format: "png", noUpscale: true, pngCompression: "ultra",
  });
  console.log("invalid pngCompression:", meta);
  assert.equal(meta.ok, false);
}

// --- structured inspect errors / progressive header retry -----------------
{
  const codeOf = (meta) => meta.errorCode;
  const empty = inspect(new Uint8Array(0));
  assert.equal(empty.ok, false);
  assert.equal(codeOf(empty), "empty");

  const psd = inspect(Buffer.from([0x38, 0x42, 0x50, 0x53, 0, 0, 0, 1]));
  assert.equal(codeOf(psd), "unsupported_format");
  assert.equal(psd.errorArgs.kind, "psd");

  const heic = inspect(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypheic"), Buffer.alloc(8)]));
  assert.equal(codeOf(heic), "unsupported_format");
  assert.equal(heic.errorArgs.kind, "heif");
  const avif = inspect(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypavif"), Buffer.alloc(8)]));
  assert.equal(avif.errorArgs.kind, "heif");
  const mp4 = inspect(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypmp42"), Buffer.alloc(8)]));
  assert.equal(mp4.errorArgs.kind, "isobmff");

  const pdf = inspect(Buffer.from("%PDF-1.7\n"));
  assert.equal(pdf.errorArgs.kind, "pdf");
  const zip = inspect(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]));
  assert.equal(zip.errorArgs.kind, "archive");
  const svg = inspect(Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from("  \n<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
  ]));
  assert.equal(svg.errorArgs.kind, "svg");
  const text = inspect(Buffer.from("hello world\n"));
  assert.equal(text.errorArgs.kind, "text");
  const binary = inspect(Buffer.from([0, 1, 2, 3, 4, 5, 0x80, 0x81, 0xfe]));
  assert.equal(codeOf(binary), "unknown_format");

  const truncJpeg = inspect(load("landscape_1920x1080.jpg").subarray(0, 20));
  assert.equal(truncJpeg.ok, false);
  assert.equal(truncJpeg.errorCode, "header_truncated");
  assert.equal(truncJpeg.retry, true);
  const truncTiff = inspect(Buffer.from([0x49, 0x49, 0x2a, 0x00, 0, 0, 0, 0]));
  assert.equal(truncTiff.errorCode, "header_truncated");
  assert.equal(truncTiff.retry, true);

  const longJpeg = buildLongHeaderJpeg(load("landscape_1920x1080.jpg"), 5);
  assert.ok(longJpeg.length > 300 * 1024);
  const partial = inspect(longJpeg.subarray(0, 256 * 1024));
  assert.equal(partial.ok, false);
  assert.equal(partial.errorCode, "header_truncated");
  assert.equal(partial.retry, true);
  const full = inspect(longJpeg);
  assert.equal(full.ok, true);
  assert.equal(full.format, "jpeg");
  assert.equal(full.width, 1920);
  assert.equal(full.height, 1080);
  assert.equal(full.retry, undefined);
}

// --- TIFF orientation (all 8 EXIF orientations) ---------------------------
{
  const raw = [10, 0, 0, 20, 0, 0, 30, 0, 0, 40, 0, 0, 50, 0, 0, 60, 0, 0];
  const expectedRed = {
    1: [10, 20, 30, 40, 50, 60],
    2: [30, 20, 10, 60, 50, 40],
    3: [60, 50, 40, 30, 20, 10],
    4: [40, 50, 60, 10, 20, 30],
    5: [10, 40, 20, 50, 30, 60],
    6: [40, 10, 50, 20, 60, 30],
    7: [60, 30, 50, 20, 40, 10],
    8: [30, 60, 20, 50, 10, 40],
  };
  for (let o = 1; o <= 8; o++) {
    const tif = buildTiff({
      width: 3, height: 2, photometric: 2, bitsPerSample: [8, 8, 8], samplesPerPixel: 3,
      samples: raw, orientation: o,
    });
    const insp = inspect(tif);
    assert.equal(insp.ok, true, "inspect orientation " + o);
    assert.equal(insp.format, "tiff");
    assert.equal(insp.orientation, o);
    assert.equal(insp.width, o >= 5 ? 2 : 3);
    assert.equal(insp.height, o >= 5 ? 3 : 2);
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, "process orientation " + o + ": " + meta.error);
    assert.equal(meta.format_in, "tiff");
    assert.equal(meta.payload, "rgba");
    assert.equal(meta.orientation, o);
    assert.equal(meta.width_in, o >= 5 ? 2 : 3);
    assert.equal(meta.height_in, o >= 5 ? 3 : 2);
    assert.equal(payload.length, meta.width_out * meta.height_out * 4);
    const reds = [];
    for (let i = 0; i < payload.length; i += 4) {
      reds.push(payload[i]);
      assert.equal(payload[i + 3], 255);
    }
    assert.deepEqual(reds, expectedRed[o], "orientation " + o + " pixel order");
  }
}

// --- TIFF color modes, depth, tiling, predictor, resampling ----------------
{
  const rgba = (payload) => {
    const out = [];
    for (let i = 0; i + 3 < payload.length; i += 4) out.push([payload[i], payload[i + 1], payload[i + 2], payload[i + 3]]);
    return out;
  };
  const closePixels = (actual, expected, tol, label) => {
    assert.equal(actual.length, expected.length, label + " length");
    for (let i = 0; i < expected.length; i++) {
      for (let c = 0; c < 4; c++) {
        assert.ok(
          Math.abs(actual[i][c] - expected[i][c]) <= tol,
          `${label} pixel ${i} channel ${c}: got ${actual[i]} want ${expected[i]} (±${tol})`
        );
      }
    }
  };

  // 16-bit RGB -> high byte normalisation
  {
    const tif = buildTiff({
      width: 2, height: 2, photometric: 2, bitsPerSample: [16, 16, 16], samplesPerPixel: 3,
      samples: [0x8000, 0x4000, 0x2000, 0xffff, 0, 0, 0, 0xffff, 0, 0, 0, 0xffff],
    });
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    assert.deepEqual(rgba(payload), [
      [128, 64, 32, 255], [255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255],
    ]);
  }

  // CMYK
  {
    const tif = buildTiff({
      width: 3, height: 1, photometric: 5, bitsPerSample: [8, 8, 8, 8], samplesPerPixel: 4,
      samples: [0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 255],
    });
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    assert.deepEqual(rgba(payload), [
      [255, 255, 255, 255], [0, 255, 255, 255], [0, 0, 0, 255],
    ]);
  }

  // GrayA + premultiplied alpha downscale
  {
    const tif = buildTiff({
      width: 2, height: 1, photometric: 1, bitsPerSample: [8, 8], samplesPerPixel: 2,
      extraSamples: [2], samples: [255, 128, 0, 128],
    });
    const none = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(none.meta.ok, true, none.meta.error);
    assert.deepEqual(rgba(none.payload), [[255, 255, 255, 128], [0, 0, 0, 128]]);
    const half = processImage(tif, { mode: "fit", width: 1, height: 1, format: "webp", noUpscale: true });
    assert.equal(half.meta.ok, true, half.meta.error);
    assert.deepEqual([half.meta.width_out, half.meta.height_out], [1, 1]);
    closePixels(rgba(half.payload), [[128, 128, 128, 128]], 2, "graya premultiplied downscale");
  }

  // YCbCr full-range BT.601
  {
    const tif = buildTiff({
      width: 2, height: 1, photometric: 6, bitsPerSample: [8, 8, 8], samplesPerPixel: 3,
      chromaSubsampling: [1, 1], samples: [128, 128, 128, 76, 85, 255],
    });
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    closePixels(rgba(payload), [[128, 128, 128, 255], [255, 0, 0, 255]], 4, "ycbcr");
  }

  // WhiteIsZero grayscale inversion (handled inside tiff decoder)
  {
    const tif = buildTiff({
      width: 2, height: 1, photometric: 0, bitsPerSample: [8], samplesPerPixel: 1, samples: [0, 255],
    });
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    assert.deepEqual(rgba(payload), [[255, 255, 255, 255], [0, 0, 0, 255]]);
  }

  // Tiled RGB (2x2 tiles, tile 3x2 => padded border tiles)
  {
    const W = 5, H = 4;
    const samples = [];
    const expected = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const rgb = [(x * 10 + y) & 255, (x * 20) & 255, (y * 30) & 255];
        samples.push(...rgb);
        expected.push([...rgb, 255]);
      }
    }
    const tif = buildTiff({
      width: W, height: H, photometric: 2, bitsPerSample: [8, 8, 8], samplesPerPixel: 3,
      samples, tileWidth: 3, tileLength: 2,
    });
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    assert.deepEqual([meta.width_out, meta.height_out], [W, H]);
    assert.deepEqual(rgba(payload), expected);
  }

  // Deflate + horizontal predictor RGB
  {
    const W = 4, H = 2;
    const samples = [];
    const expected = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const rgb = [(x * 40 + y * 10) & 255, (x * 20 + y * 50) & 255, (x * 5 + y * 7) & 255];
        samples.push(...rgb);
        expected.push([...rgb, 255]);
      }
    }
    const tif = buildTiff({
      width: W, height: H, photometric: 2, bitsPerSample: [8, 8, 8], samplesPerPixel: 3,
      samples, compression: 8, predictor: 2,
    });
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    assert.deepEqual(rgba(payload), expected);
  }

  // Area downscale 4x4 -> 2x2: each output pixel is the average of a 2x2 block.
  {
    const samples = [];
    for (let i = 0; i < 16; i++) samples.push(i);
    const tif = buildTiff({
      width: 4, height: 4, photometric: 1, bitsPerSample: [8], samplesPerPixel: 1, samples,
    });
    const { meta, payload } = processImage(tif, { mode: "fit", width: 2, height: 2, format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    assert.deepEqual([meta.width_out, meta.height_out], [2, 2]);
    closePixels(rgba(payload), [
      [3, 3, 3, 255], [5, 5, 5, 255], [11, 11, 11, 255], [13, 13, 13, 255],
    ], 1, "area downscale");
  }

  // Bilinear upscale 2x2 -> 4x4 (noUpscale false).
  {
    const tif = buildTiff({
      width: 2, height: 2, photometric: 1, bitsPerSample: [8], samplesPerPixel: 1,
      samples: [0, 255, 255, 0],
    });
    const { meta, payload } = processImage(tif, { mode: "fit", width: 4, height: 4, format: "webp", noUpscale: false });
    assert.equal(meta.ok, true, meta.error);
    assert.deepEqual([meta.width_out, meta.height_out], [4, 4]);
    const px = rgba(payload);
    assert.equal(px.length, 16);
    closePixels([px[0]], [[0, 0, 0, 255]], 2, "upscale TL");
    closePixels([px[3]], [[255, 255, 255, 255]], 2, "upscale TR");
    closePixels([px[12]], [[255, 255, 255, 255]], 2, "upscale BL");
    closePixels([px[15]], [[0, 0, 0, 255]], 2, "upscale BR");
  }

  // 1-bit grayscale: unsupported by the streaming path, falls back to the
  // legacy image pipeline for small files.
  {
    const tif = buildTiff({
      width: 8, height: 1, photometric: 1, bitsPerSample: [1], samplesPerPixel: 1,
      sampleBytes: Buffer.from([0b10101010]),
    });
    const { meta, payload } = processImage(tif, { mode: "none", format: "webp", noUpscale: true });
    assert.equal(meta.ok, true, meta.error);
    assert.equal(meta.format_in, "tiff");
    assert.deepEqual([meta.width_out, meta.height_out], [8, 1]);
    assert.equal(payload.length, 32);
  }
}

// --- huge TIFF streaming (>100 MP) and structured limits -------------------
{
  const huge = buildLargeGrayTiff({ width: 6299, height: 18998, rowsPerStrip: 64, value: 128 });
  assert.ok(huge.length > 50 * 1024 && huge.length < 1024 * 1024, "compressed huge fixture stays small: " + huge.length);
  const insp = inspect(huge);
  assert.equal(insp.ok, true);
  assert.equal(insp.format, "tiff");
  assert.equal(insp.width, 6299);
  assert.equal(insp.height, 18998);
  assert.equal(insp.pixels, 6299 * 18998);

  const t0 = Date.now();
  const { meta, payload } = processImage(huge, {
    mode: "fit", width: 1000, height: 1000, format: "webp", noUpscale: true,
  });
  console.log("huge 119.7 MP TIFF downscale:", meta, "ms:", Date.now() - t0, "bytes:", payload.length);
  assert.equal(meta.ok, true, meta.error);
  assert.equal(meta.format_in, "tiff");
  assert.equal(meta.format_out, "webp");
  assert.equal(meta.payload, "rgba");
  assert.deepEqual([meta.width_out, meta.height_out], [332, 1000]);
  assert.equal(payload.length, 332 * 1000 * 4);
  for (let i = 0; i < payload.length; i += 4 * 997) {
    assert.ok(Math.abs(payload[i] - 128) <= 1, "uniform gray red channel");
    assert.ok(Math.abs(payload[i + 1] - 128) <= 1, "uniform gray green channel");
    assert.ok(Math.abs(payload[i + 2] - 128) <= 1, "uniform gray blue channel");
    assert.equal(payload[i + 3], 255);
  }

  const tooBig = processImage(huge, { mode: "none", format: "webp", noUpscale: true });
  assert.equal(tooBig.meta.ok, false);
  assert.equal(tooBig.meta.errorCode, "output_too_large");
  assert.equal(tooBig.meta.errorArgs.w, 6299);
  assert.equal(tooBig.meta.errorArgs.h, 18998);
  assert.equal(tooBig.meta.errorArgs.mp, 120);

  const hugeUnsupported = buildHugeUnsupportedTiff({ width: 15000, height: 8000 });
  const unsupported = processImage(hugeUnsupported, {
    mode: "fit", width: 100, height: 100, format: "webp", noUpscale: true,
  });
  assert.equal(unsupported.meta.ok, false);
  assert.equal(unsupported.meta.errorCode, "tiff_unsupported_large");
  assert.equal(unsupported.meta.errorArgs.mp, 120);
  assert.match(unsupported.meta.errorArgs.reason, /Palette/i);
}

// --- embedded thumbnail extraction ----------------------------------------
{
  const thumbJpg = load("small_300x200.jpg");
  const tif = buildTiff({
    width: 4, height: 3, photometric: 2, bitsPerSample: [8, 8, 8], samplesPerPixel: 3,
    samples: new Array(4 * 3 * 3).fill(180), orientation: 6,
    photoshopThumbJpeg: thumbJpg,
  });
  const rt = thumbnail(tif);
  assert.equal(rt.meta.ok, true, rt.meta.error);
  assert.equal(rt.meta.format, "jpeg");
  assert.equal(rt.meta.source, "photoshop");
  assert.equal(rt.meta.orientation, 6);
  assert.deepEqual([rt.meta.width, rt.meta.height], [300, 200]);
  assert.equal(Buffer.compare(Buffer.from(rt.payload), thumbJpg), 0);

  const innerThumb = load("orientation1_400x300.jpg");
  const jpg = buildJpegWithExifThumb(load("small_300x200.jpg"), innerThumb, 8);
  const rj = thumbnail(jpg);
  assert.equal(rj.meta.ok, true, rj.meta.error);
  assert.equal(rj.meta.source, "exif");
  assert.equal(rj.meta.orientation, 8);
  assert.deepEqual([rj.meta.width, rj.meta.height], [400, 300]);
  assert.equal(Buffer.compare(Buffer.from(rj.payload), innerThumb), 0);

  const none = thumbnail(load("landscape_1920x1080.jpg"));
  assert.equal(none.meta.ok, false);
  const noneTiff = thumbnail(load("sample_320x240.tif"));
  assert.equal(noneTiff.meta.ok, false);
}

// --- CMYK ICC color management ---------------------------------------------
{
  const icc = load("cmyk_test.icc");
  const samples = [
    0, 0, 0, 0,
    255, 0, 0, 0,
    0, 255, 0, 0,
    0, 0, 0, 255,
    128, 64, 32, 16,
  ];
  const base = {
    width: 5, height: 1, photometric: 5, bitsPerSample: [8, 8, 8, 8],
    samplesPerPixel: 4, samples,
  };
  const opts = { mode: "none", format: "webp", noUpscale: true };
  const plain = processImage(buildTiff(base), opts);
  const managed = processImage(buildTiff({ ...base, iccProfile: icc }), opts);
  assert.equal(plain.meta.ok, true, plain.meta.error);
  assert.equal(managed.meta.ok, true, managed.meta.error);
  const p1 = Array.from(plain.payload);
  const p2 = Array.from(managed.payload);
  assert.equal(p2.length, 20);
  assert.deepEqual(p2.slice(0, 4), [255, 255, 255, 255], "ICC white");
  const black = p2.slice(12, 16);
  assert.ok(black[0] < 70 && black[1] < 70 && black[2] < 70 && black[3] === 255,
    "ICC black stays dark: " + black.join(","));
  const cyan = p2.slice(4, 8);
  assert.notDeepEqual(cyan, p1.slice(4, 8), "ICC conversion differs from naive CMYK");
  assert.ok(cyan[0] <= 5 && cyan[1] > 120 && cyan[1] < 220 && cyan[2] > 190,
    "ICC cyan stays cyan: " + cyan.join(","));

  const samples16 = samples.map((v) => v * 257);
  const managed16 = processImage(buildTiff({
    ...base, bitsPerSample: [16, 16, 16, 16], samples: samples16, iccProfile: icc,
  }), opts);
  assert.equal(managed16.meta.ok, true, managed16.meta.error);
  const p3 = Array.from(managed16.payload);
  for (let i = 0; i < p2.length; i++) {
    assert.ok(Math.abs(p3[i] - p2[i]) <= 1, "16-bit ICC matches 8-bit at channel " + i);
  }
}

// --- DCT-scaled huge JPEG processing --------------------------------------
{
  const huge = load("huge_12000x9000.jpg");
  const insp = inspect(header(huge));
  assert.equal(insp.ok, true, insp.error);
  assert.equal(insp.format, "jpeg");
  assert.deepEqual([insp.width, insp.height], [12000, 9000]);

  const t0 = Date.now();
  const { meta, payload } = processImage(huge, {
    mode: "fit", width: 800, height: 600, format: "webp", noUpscale: true,
  });
  const ms = Date.now() - t0;
  console.log("huge 108 MP JPEG -> 800x600 webp:", meta, "ms:", ms, "bytes:", payload.length);
  assert.equal(meta.ok, true, meta.error);
  assert.equal(meta.format_in, "jpeg");
  assert.equal(meta.format_out, "webp");
  assert.equal(meta.payload, "rgba");
  assert.deepEqual([meta.width_in, meta.height_in], [12000, 9000]);
  assert.deepEqual([meta.width_out, meta.height_out], [800, 600]);
  assert.equal(payload.length, 800 * 600 * 4);
  console.log("huge JPEG DCT-scaled decode ms:", ms);
  // Fixture is solid #3366cc; verify the DCT-scaled path preserves colours.
  const cx = 400, cy = 300;
  const off = (cy * 800 + cx) * 4;
  assert.ok(Math.abs(payload[off] - 0x33) <= 12, "red channel " + payload[off]);
  assert.ok(Math.abs(payload[off + 1] - 0x66) <= 12, "green channel " + payload[off + 1]);
  assert.ok(Math.abs(payload[off + 2] - 0xcc) <= 12, "blue channel " + payload[off + 2]);
  assert.equal(payload[off + 3], 255);

  // No raw 100 MP guard for JPEG inputs; the output-size guard still applies.
  const full = processImage(huge, { mode: "none", format: "webp", noUpscale: true });
  assert.equal(full.meta.ok, false);
  assert.equal(full.meta.errorCode, "output_too_large");
  assert.deepEqual([full.meta.errorArgs.w, full.meta.errorArgs.h, full.meta.errorArgs.mp], [12000, 9000, 108]);
}

// --- baseline CMYK JPEG (Adobe YCCK) DCT decode + tile bundle --------------
{
  const cmyk = load("baseline_cmyk_900x600.jpg");
  const insp = inspect(header(cmyk));
  assert.equal(insp.ok, true, insp.error);
  assert.equal(insp.format, "jpeg");
  assert.deepEqual([insp.width, insp.height], [900, 600]);
  assert.equal(insp.progressive, false, "baseline JPEG reports progressive=false");

  const { meta, payload } = processImage(cmyk, {
    mode: "fit", width: 256, height: 256, format: "webp", noUpscale: true,
  });
  assert.equal(meta.ok, true, meta.error);
  assert.equal(meta.format_in, "jpeg");
  assert.equal(meta.payload, "rgba");
  assert.deepEqual([meta.width_out, meta.height_out], [256, 171]);
  assert.equal(payload.length, 256 * 171 * 4);
  // Fixture is a top-to-bottom red -> blue gradient with green ~= 0.
  const px = (x, y) => {
    const i = (y * 256 + x) * 4;
    return [payload[i], payload[i + 1], payload[i + 2], payload[i + 3]];
  };
  const mid = px(128, 85);
  assert.ok(Math.abs(mid[0] - 126) <= 16 && mid[1] <= 16 && Math.abs(mid[2] - 126) <= 16,
    "CMYK baseline center colour: " + mid.join(","));
  const top = px(128, 5);
  assert.ok(top[0] > 210 && top[1] <= 20 && top[2] < 40, "CMYK baseline top is red: " + top.join(","));
  const bottom = px(128, 165);
  assert.ok(bottom[2] > 210 && bottom[1] <= 20 && bottom[0] < 40, "CMYK baseline bottom is blue: " + bottom.join(","));

  const rt = tiles(cmyk, { tileSize: 1024, quality: 85 });
  assert.equal(rt.meta.ok, true, rt.meta.error);
  assert.equal(rt.meta.format, "tiles");
  assert.deepEqual([rt.meta.dec_w, rt.meta.dec_h], [900, 600]);
  assert.deepEqual([rt.meta.cols, rt.meta.rows], [1, 1]);
  assert.equal(rt.meta.tiles.length, 1);
  assert.equal(rt.payload[rt.meta.tiles[0].off], 0xff);
  assert.equal(rt.payload[rt.meta.tiles[0].off + 1], 0xd8);
}

// --- persistent lightbox tile bundles --------------------------------------
{
  const big = load("big_6000x4000.jpg");
  const r = tiles(big, { tileSize: 1024, quality: 85 });
  console.log("JPEG tile bundle:", {
    format: r.meta.format, dims: [r.meta.dec_w, r.meta.dec_h], cols: r.meta.cols,
    rows: r.meta.rows, tiles: r.meta.tiles && r.meta.tiles.length,
  }, "payload:", r.payload.length);
  assert.equal(r.meta.ok, true, r.meta.error);
  assert.equal(r.meta.format, "tiles");
  assert.equal(r.meta.tile, 1024);
  assert.deepEqual([r.meta.src_w, r.meta.src_h], [6000, 4000]);
  assert.deepEqual([r.meta.dec_w, r.meta.dec_h], [6000, 4000]);
  assert.deepEqual([r.meta.cols, r.meta.rows], [6, 4]);
  assert.equal(r.meta.codec, "jpeg");
  assert.equal(r.meta.alpha, false);
  assert.equal(r.meta.tiles.length, 24);
  let expectedOff = 0;
  for (const t of r.meta.tiles) {
    assert.equal(t.off, expectedOff, "tiles are tightly packed");
    assert.ok(t.len > 100);
    assert.equal(r.payload[t.off], 0xff, "tile starts with JPEG SOI high byte");
    assert.equal(r.payload[t.off + 1], 0xd8, "tile starts with JPEG SOI low byte");
    expectedOff += t.len;
  }
  assert.equal(expectedOff, r.payload.length);
  assert.ok(Math.max(...r.meta.tiles.map((t) => t.w)) === 1024);

  const hugeTiles = tiles(load("huge_12000x9000.jpg"), { tileSize: 1024, quality: 85 });
  assert.equal(hugeTiles.meta.ok, true, hugeTiles.meta.error);
  assert.equal(hugeTiles.meta.format, "tiles");
  assert.deepEqual([hugeTiles.meta.src_w, hugeTiles.meta.src_h], [12000, 9000]);
  assert.deepEqual([hugeTiles.meta.dec_w, hugeTiles.meta.dec_h], [6000, 4500], "huge JPEG tiles decode at 1/2 DCT scale");
  assert.deepEqual([hugeTiles.meta.cols, hugeTiles.meta.rows], [6, 5]);
  assert.equal(hugeTiles.meta.tiles.length, 30);
  assert.ok(hugeTiles.payload.length > 10000);

  const tif = load("sample_320x240.tif");
  const rt = tiles(tif, { tileSize: 1024, quality: 85 });
  assert.equal(rt.meta.ok, true, rt.meta.error);
  assert.equal(rt.meta.format, "tiles");
  assert.deepEqual([rt.meta.dec_w, rt.meta.dec_h], [320, 240]);
  assert.deepEqual([rt.meta.cols, rt.meta.rows], [1, 1]);
  assert.equal(rt.meta.tiles.length, 1);
  assert.deepEqual([rt.meta.tiles[0].w, rt.meta.tiles[0].h], [320, 240]);

  const png = tiles(load("alpha_500x400.png"), { tileSize: 1024, quality: 85 });
  assert.equal(png.meta.ok, true, "generic raster tiles: " + (png.meta.error || ""));
  assert.equal(png.meta.format, "tiles");
  assert.equal(png.meta.tiles.length, 1);
}

// JPEG tile session API: decode once, request one tile band, reset.
{
  const jpg = load("landscape_1920x1080.jpg");
  const opts = new TextEncoder().encode(JSON.stringify({ tileSize: 512, quality: 80 }));
  const total = 4 + opts.length + jpg.length;
  const ptr = ex.alloc(total);
  const mem = new Uint8Array(ex.memory.buffer, ptr, total);
  new DataView(ex.memory.buffer, ptr, 4).setUint32(0, opts.length, true);
  mem.set(opts, 4);
  mem.set(jpg, 4 + opts.length);
  ex.tiles_decode_session(ptr, total);
  const open = readResult();
  assert.equal(open.meta.ok, true, "tiles_decode_session ok: " + (open.meta.error || ""));
  assert.equal(open.meta.format, "tiles");
  ex.tiles_range(0, 0, 0, 1);
  const band = readResult();
  assert.equal(band.meta.ok, true, "tiles_range ok: " + (band.meta.error || ""));
  assert.ok(band.meta.tiles.length > 0, "tiles_range returns at least one tile");
  assert.ok(band.payload.length > 0, "tiles_range returns payload");
  ex.tiles_reset();
  ex.dealloc(ptr, total);
  console.log("JPEG tile session:", open.meta.cols + "x" + open.meta.rows, "band tiles:", band.meta.tiles.length);
}

console.log("\nAll core tests passed.");
