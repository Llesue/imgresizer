import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
}
{
  const { meta } = processImage(load("small_300x200.jpg"), {
    mode: "short_edge", value: 200, format: "png", noUpscale: true, pngCompression: "ultra",
  });
  console.log("invalid pngCompression:", meta);
  assert.equal(meta.ok, false);
}

console.log("\nAll core tests passed.");
