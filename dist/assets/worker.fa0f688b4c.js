/*
 * ImgResizer Web Worker (WASM core + native hybrid engine)
 * Each worker owns its own Rust/WASM instance so decoding, resizing and
 * encoding never block the UI thread. For compatible formats the worker can
 * also use the browser's native codecs (createImageBitmap + OffscreenCanvas)
 * and falls back to WASM Lanczos3 if the native path fails or is not suitable.
 */

let ex = null;
let wasmModule = null;
let wasmBytesCopy = null;
let ready = false;

function wasmMemBytes() {
  try {
    return ex && ex.memory ? ex.memory.buffer.byteLength : 0;
  } catch (_) {
    return 0;
  }
}

async function initWasm(source) {
  if (source instanceof WebAssembly.Module) {
    wasmModule = source;
    const instance = await WebAssembly.instantiate(source, {});
    ex = instance.exports;
    ready = true;
    return;
  }
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  wasmBytesCopy = bytes.slice(0);
  wasmModule = await WebAssembly.compile(wasmBytesCopy);
  const instance = await WebAssembly.instantiate(wasmModule, {});
  ex = instance.exports;
  ready = true;
}

// Returns a view into WASM linear memory (no copy). Callers must consume it
// before issuing another WASM call in this worker.
function readResult() {
  const mem = ex.memory.buffer;
  const metaPtr = ex.result_meta_ptr();
  const metaLen = ex.result_meta_len();
  const metaText = new TextDecoder().decode(new Uint8Array(mem, metaPtr, metaLen));
  const payloadPtr = ex.result_payload_ptr();
  const payloadLen = ex.result_payload_len();
  const payload = new Uint8Array(mem, payloadPtr, payloadLen);
  return { meta: JSON.parse(metaText), payload };
}

function inspectBytes(bytes) {
  const ptr = ex.alloc(bytes.length);
  try {
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    ex.inspect(ptr, bytes.length);
    return readResult().meta;
  } finally {
    try { ex.dealloc(ptr, bytes.length); } catch (_) { /* ignore */ }
  }
}

function exifBytes(bytes) {
  const ptr = ex.alloc(bytes.length);
  try {
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    ex.exif(ptr, bytes.length);
    return readResult().meta;
  } finally {
    try { ex.dealloc(ptr, bytes.length); } catch (_) { /* ignore */ }
  }
}

function wasmProcessBytes(bytes, options) {
  const optsBytes = new TextEncoder().encode(JSON.stringify(options));
  const total = 4 + optsBytes.length + bytes.length;
  const ptr = ex.alloc(total);
  try {
    const mem = new Uint8Array(ex.memory.buffer, ptr, total);
    new DataView(ex.memory.buffer, ptr, 4).setUint32(0, optsBytes.length, true);
    mem.set(optsBytes, 4);
    mem.set(bytes, 4 + optsBytes.length);
    ex.process(ptr, total);
    return readResult();
  } finally {
    try { ex.dealloc(ptr, total); } catch (_) { /* ignore */ }
  }
}

async function encodeWebpRgba(payload, width, height, quality) {
  if (typeof OffscreenCanvas === "undefined") {
    throw new Error("当前浏览器不支持 WebP 编码");
  }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建 2D 画布");
  const pixels = new Uint8ClampedArray(payload.buffer, payload.byteOffset, payload.byteLength);
  ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
  const q = Math.min(1, Math.max(0.01, quality / 100));
  const blob = await canvas.convertToBlob({ type: "image/webp", quality: q });
  if (blob.type !== "image/webp") {
    throw new Error("当前浏览器不支持 WebP 编码，请换用 JPEG 或 PNG");
  }
  return await blob.arrayBuffer();
}

const NATIVE_MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

async function processNative(file, info) {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
    throw new Error("浏览器不支持原生图像管线");
  }
  const mime = NATIVE_MIME[info.format_out];
  if (!mime) throw new Error("原生引擎不支持输出格式 " + info.format_out);
  const tw = Math.max(1, Math.round(info.width_out));
  const th = Math.max(1, Math.round(info.height_out));
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(file, {
      imageOrientation: "from-image",
      resizeWidth: tw,
      resizeHeight: th,
      resizeQuality: "high",
    });
  } catch (_) {
    // Browsers without resize options would materialise the full source
    // bitmap. Only allow that for moderate images; large ones fall back to WASM.
    const srcPixels = Math.max(0, Number(info.width_in) || 0) * Math.max(0, Number(info.height_in) || 0);
    if (srcPixels > 24_000_000) throw new Error("当前浏览器不支持原生缩放，请使用 WASM 引擎");
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  }
  try {
    if (!bitmap || !bitmap.width || !bitmap.height) throw new Error("原生解码失败");
    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建 2D 画布");
    if (info.format_out === "jpeg") {
      const bg = Array.isArray(info.background) ? info.background : [255, 255, 255];
      ctx.fillStyle = `rgb(${bg[0] | 0}, ${bg[1] | 0}, ${bg[2] | 0})`;
      ctx.fillRect(0, 0, tw, th);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, tw, th);
    const q = Math.min(1, Math.max(0.01, (info.quality || 82) / 100));
    const blob = await canvas.convertToBlob({ type: mime, quality: q });
    if (blob.type !== mime) throw new Error("原生编码器返回了 " + blob.type);
    const buf = await blob.arrayBuffer();
    return {
      bytes: buf,
      meta: {
        ok: true,
        format_in: info.format_in,
        format_out: info.format_out,
        width_in: info.width_in,
        height_in: info.height_in,
        width_out: tw,
        height_out: th,
        orientation: info.orientation || 1,
        resized: !!info.resized,
        payload: "native",
        quality: info.quality,
        error: null,
        engine: "native",
      },
    };
  } finally {
    if (bitmap && bitmap.close) bitmap.close();
  }
}

async function handleProcess(msg) {
  const fallbackReasons = [];
  if (msg.native && msg.file) {
    try {
      return await processNative(msg.file, msg.native);
    } catch (err) {
      fallbackReasons.push("native: " + String((err && err.message) || err));
    }
  }
  let bytes = msg.bytes ? (msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes)) : null;
  if (!bytes) {
    if (!msg.file) throw new Error("缺少图片数据");
    bytes = new Uint8Array(await msg.file.arrayBuffer());
  }
  const { meta, payload } = wasmProcessBytes(bytes, msg.options || {});
  if (!meta.ok) {
    meta.engine = "wasm";
    if (fallbackReasons.length) meta.fallback = fallbackReasons.join("; ");
    return { meta };
  }
  let out;
  if (meta.payload === "rgba") {
    out = await encodeWebpRgba(payload, meta.width_out, meta.height_out, meta.quality);
  } else {
    // The payload view points into WASM memory, so copy it into a transferable buffer.
    out = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
  }
  meta.engine = "wasm";
  if (fallbackReasons.length) meta.fallback = fallbackReasons.join("; ");
  return { meta, bytes: out };
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "init") {
    try {
      if (msg.module instanceof WebAssembly.Module) await initWasm(msg.module);
      else await initWasm(new Uint8Array(msg.wasmBytes));
      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({ type: "init-error", error: String((err && err.message) || err) });
    }
    return;
  }

  const { id, type } = msg;
  if (!ready) {
    self.postMessage({ id, meta: { ok: false, error: "处理核心尚未就绪" } });
    return;
  }

  try {
    if (type === "inspect") {
      const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes);
      const meta = inspectBytes(bytes);
      self.postMessage({ id, meta });
      return;
    }

    if (type === "exif") {
      const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes);
      const meta = exifBytes(bytes);
      self.postMessage({ id, meta });
      return;
    }

    if (type === "process") {
      const res = await handleProcess(msg);
      if (!res.meta || !res.meta.ok) {
        self.postMessage({ id, meta: res.meta || { ok: false, error: "处理失败" }, wasmBytes: wasmMemBytes() });
        return;
      }
      self.postMessage({ id, meta: res.meta, bytes: res.bytes, wasmBytes: wasmMemBytes() }, [res.bytes]);
      return;
    }

    self.postMessage({ id, meta: { ok: false, error: "未知的请求类型" } });
  } catch (err) {
    const message = String((err && err.message) || err);
    // Only a WASM trap can poison the instance. Ordinary business errors
    // (e.g. unsupported WebP encoding) must not trigger a pointless rebuild.
    if (/RuntimeError|unreachable|out of bounds|memory|wasm/i.test(message)) {
      try {
        if (wasmModule) {
          ready = false;
          await initWasm(wasmModule);
        } else if (wasmBytesCopy) {
          ready = false;
          await initWasm(wasmBytesCopy.slice(0));
        }
      } catch (reinitErr) {
        ready = false;
        self.postMessage({ type: "init-error", error: String((reinitErr && reinitErr.message) || reinitErr) });
        return;
      }
    }
    self.postMessage({ id, meta: { ok: false, error: message }, wasmBytes: wasmMemBytes() });
  }
};
