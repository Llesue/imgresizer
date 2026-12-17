/*
 * ImgResizer Web — dedicated image worker (thumbnails + inspector preview + decode).
 * Uses the browser's native codecs when available and falls back to the shared
 * Rust/WASM core (which now streams TIFF strips/tiles) for TIFF or failed native
 * decodes. The File is structured-cloned from the page; nothing is uploaded.
 *
 * Message types:
 *   { type: "init", module: WebAssembly.Module } -> { type: "ready", wasm }
 *   { id, type: "thumb",   file, targetW, targetH, quality }
 *   { id, type: "preview", file, targetW, targetH, quality, format, background }
 *   { id, type: "decode",  file, targetW, targetH }  -> transferable ImageBitmap
 */

let ex = null;
let wasmReady = false;
let wasmModule = null;
let tileSession = null;

function wasmMemBytes() {
  try {
    return wasmReady && ex && ex.memory ? ex.memory.buffer.byteLength : 0;
  } catch (_) {
    return 0;
  }
}

function dropTileSession() {
  if (tileSession && tileSession.ptr && wasmReady && ex) {
    try { ex.dealloc(tileSession.ptr, tileSession.total); } catch (_) { /* ignore */ }
  }
  tileSession = null;
}

async function initWasm(source) {
  if (!(source instanceof WebAssembly.Module)) throw new Error("缺少 WASM 模块");
  wasmModule = source;
  const instance = await WebAssembly.instantiate(source, {});
  ex = instance.exports;
  wasmReady = true;
  tileSession = null;
}

async function recoverWasm(err) {
  if (!wasmModule || !wasmReady) return;
  const text = String((err && err.message) || err || "");
  if (!/RuntimeError|unreachable|out of bounds|memory/i.test(text)) return;
  try {
    wasmReady = false;
    ex = null;
    tileSession = null;
    await initWasm(wasmModule);
  } catch (_) {
    wasmReady = false;
    ex = null;
    tileSession = null;
  }
}

function readResult() {
  const mem = ex.memory.buffer;
  const metaPtr = ex.result_meta_ptr();
  const metaLen = ex.result_meta_len();
  const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(mem, metaPtr, metaLen)));
  const payloadPtr = ex.result_payload_ptr();
  const payloadLen = ex.result_payload_len();
  const payload = new Uint8Array(mem, payloadPtr, payloadLen);
  return { meta, payload };
}

function wasmProcessBytes(bytes, options) {
  if (!wasmReady || !ex) throw new Error("处理核心尚未就绪");
  const optsBytes = new TextEncoder().encode(JSON.stringify(options || {}));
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

function wasmThumbResult(fnName, bytes) {
  if (!wasmReady || !ex || typeof ex[fnName] !== "function") return null;
  const ptr = ex.alloc(bytes.length);
  try {
    new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
    ex[fnName](ptr, bytes.length);
    const res = readResult();
    const meta = res.meta;
    let bytesOut = null;
    if (meta && meta.ok && res.payload && res.payload.length) {
      bytesOut = res.payload.slice();
    }
    return bytesOut ? { bytes: bytesOut, meta } : null;
  } finally {
    try { ex.dealloc(ptr, bytes.length); } catch (_) { /* ignore */ }
  }
}

function wasmTilesBytes(bytes, options) {
  if (!wasmReady || !ex || typeof ex.tiles !== "function") throw new Error("处理核心尚未就绪");
  const optsBytes = new TextEncoder().encode(JSON.stringify(options || {}));
  const total = 4 + optsBytes.length + bytes.length;
  const ptr = ex.alloc(total);
  try {
    new Uint8Array(ex.memory.buffer, ptr, total).set(optsBytes, 4);
    const all = new Uint8Array(ex.memory.buffer, ptr, total);
    all.set(bytes, 4 + optsBytes.length);
    new DataView(ex.memory.buffer, ptr, 4).setUint32(0, optsBytes.length, true);
    ex.tiles(ptr, total);
    const res = readResult();
    const meta = res.meta;
    const payload = meta && meta.ok ? res.payload.slice() : null;
    if (!payload) throw metaError(meta, "无法生成瓦片");
    return { meta, payload };
  } finally {
    try { ex.dealloc(ptr, total); } catch (_) { /* ignore */ }
  }
}

function wasmEmbeddedThumbnail(bytes) {
  return wasmThumbResult("thumbnail", bytes);
}

function metaError(meta, fallback) {
  const err = new Error((meta && meta.error) || fallback || "处理失败");
  if (meta && meta.errorCode) err.code = meta.errorCode;
  if (meta && meta.errorArgs) err.args = meta.errorArgs;
  if (meta) err.meta = meta;
  return err;
}

function isTiffFile(file) {
  const name = String((file && file.name) || "");
  const type = String((file && file.type) || "");
  return /\.tiff?$/i.test(name) || /^image\/tiff/i.test(type);
}

function isLargeJpeg(msg, file) {
  const fmt = String(msg.sourceFormat || "");
  const name = String((file && file.name) || "");
  if (!(fmt === "jpeg" || /\.jpe?g$/i.test(name))) return false;
  const w = Number(msg.sourceW) || 0;
  const h = Number(msg.sourceH) || 0;
  return w * h > 24_000_000 || Math.max(w, h) > 6000 || (Number(file.size) || 0) > 12 * 1024 * 1024;
}

function shouldUseWasm(msg, file) {
  return isTiffFile(file) || isLargeJpeg(msg, file);
}

async function nativeTiles(file, msg) {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
    throw new Error("当前浏览器不支持后台图像处理");
  }
  const sourcePixels = Math.max(0, Number(msg.sourceW) || 0) * Math.max(0, Number(msg.sourceH) || 0);
  if (sourcePixels > 120_000_000) throw new Error("图片过大，无法生成高清瓦片");
  let bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  try {
    const bw = bitmap.width || 0;
    const bh = bitmap.height || 0;
    if (!bw || !bh) throw new Error("无法生成瓦片");
    if (bw * bh > 120_000_000) throw new Error("图片过大，无法生成高清瓦片");
    const size = Math.max(64, Math.min(2048, Math.round(Number(msg.options && msg.options.tileSize) || 1024)));
    const qRaw = Number(msg.options && msg.options.quality);
    const q = Math.min(1, Math.max(0.1, Number.isFinite(qRaw) && qRaw > 0 ? (qRaw > 1 ? qRaw / 100 : qRaw) : 0.85));
    // Detect real transparency from a tiny probe instead of trusting the
    // extension: opaque PNG/WebP/GIF should use JPEG tiles (much smaller).
    let alphaLike = false;
    try {
      const probe = new OffscreenCanvas(64, 64);
      const pctx = probe.getContext("2d");
      if (pctx) {
        pctx.clearRect(0, 0, 64, 64);
        pctx.drawImage(bitmap, 0, 0, 64, 64);
        const data = pctx.getImageData(0, 0, 64, 64).data;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] < 250) { alphaLike = true; break; }
        }
      }
    } catch (_) {
      const name = String((file && file.name) || "");
      const type = String((file && file.type) || "");
      alphaLike = /\.(png|webp|gif)$/i.test(name) || /^image\/(png|webp|gif)/i.test(type);
    }
    const mime = alphaLike ? "image/png" : "image/jpeg";
    const cols = Math.ceil(bw / size);
    const rows = Math.ceil(bh / size);
    const tiles = [];
    const tileBlobs = [];
    let off = 0;
    for (let ty = 0; ty < rows; ty++) {
      for (let tx = 0; tx < cols; tx++) {
        const x = tx * size;
        const y = ty * size;
        const w = Math.min(size, bw - x);
        const h = Math.min(size, bh - y);
        const c = new OffscreenCanvas(w, h);
        const ctx = c.getContext("2d");
        if (!ctx) throw new Error("无法创建画布");
        ctx.drawImage(bitmap, x, y, w, h, 0, 0, w, h);
        const blob = await c.convertToBlob({ type: mime, quality: alphaLike ? undefined : q });
        tiles.push({ x, y, w, h, off, len: blob.size });
        tileBlobs.push(blob);
        off += blob.size;
      }
    }
    // Release the full decoded bitmap before allocating the joined payload;
    // tile blobs are already compressed copies. Free each blob reference as
    // soon as its bytes have been copied to keep peak memory bounded.
    if (bitmap && bitmap.close) {
      try { bitmap.close(); } catch (_) { /* ignore */ }
      bitmap = null;
    }
    const payload = new Uint8Array(off);
    let p = 0;
    for (let i = 0; i < tileBlobs.length; i++) {
      const blob = tileBlobs[i];
      tileBlobs[i] = null;
      const buf = new Uint8Array(await blob.arrayBuffer());
      payload.set(buf, p);
      p += buf.length;
    }
    return {
      meta: {
        ok: true, format: "tiles", tile: size,
        src_w: bw, src_h: bh, dec_w: bw, dec_h: bh,
        cols, rows, alpha: alphaLike, codec: alphaLike ? "png" : "jpeg",
        mime, tiles,
      },
      payload,
    };
  } finally {
    if (bitmap && bitmap.close) bitmap.close();
  }
}

async function handleTiles(file, msg) {
  if (shouldUseWasm(msg, file) || isTiffFile(file)) {
    if (!wasmReady) throw new Error("处理核心尚未就绪");
    const bytes = new Uint8Array(await file.arrayBuffer());
    return wasmTilesBytes(bytes, msg.options || {});
  }
  try {
    return await nativeTiles(file, msg);
  } catch (err) {
    if (!wasmReady) throw err;
    const bytes = new Uint8Array(await file.arrayBuffer());
    return wasmTilesBytes(bytes, msg.options || {});
  }
}

function qualityFraction(msg, isPreview) {
  return Math.min(1, Math.max(0.05, Number(msg.quality) || (isPreview ? 0.86 : 0.74)));
}

function wasmBoxOptions(msg, format, qualityInt) {
  const opts = {
    mode: "none",
    value: 0,
    format,
    quality: qualityInt,
    background: Array.isArray(msg.background)
      ? msg.background.map((n) => Math.max(0, Math.min(255, Math.round(Number(n) || 0))))
      : [255, 255, 255],
    noUpscale: true,
    pngCompression: "default",
  };
  const tw = Math.max(0, Math.round(Number(msg.targetW) || 0));
  const th = Math.max(0, Math.round(Number(msg.targetH) || 0));
  if (tw > 0 || th > 0) {
    opts.mode = "fit";
    if (tw > 0) opts.width = tw;
    if (th > 0) opts.height = th;
  }
  return opts;
}

function rgbaPayloadToCanvas(payload, width, height) {
  if (typeof OffscreenCanvas === "undefined") {
    throw new Error("当前浏览器不支持后台图像处理");
  }
  if (!(width > 0 && height > 0)) throw new Error("无法生成图像");
  const need = width * height * 4;
  if (payload.byteLength < need) throw new Error("图像像素数据不完整");
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建画布");
  const pixels = new Uint8ClampedArray(payload.buffer, payload.byteOffset, need);
  ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
  return canvas;
}

async function canvasToBlob(canvas, type, quality) {
  let blob = null;
  try {
    blob = await canvas.convertToBlob(type === "png" ? { type: "image/png" } : { type, quality });
  } catch (_) {
    blob = null;
  }
  if (type === "webp" && (!blob || blob.type !== "image/webp")) {
    try { blob = await canvas.convertToBlob({ type: "image/png" }); } catch (_) { blob = null; }
  } else if (type === "jpeg" && (!blob || blob.type !== "image/jpeg")) {
    try { blob = await canvas.convertToBlob({ type: "image/png" }); } catch (_) { blob = null; }
  }
  if (!blob) throw new Error("无法生成图像");
  return blob;
}

async function encodeRgbaBlob(payload, width, height, quality) {
  const canvas = rgbaPayloadToCanvas(payload, width, height);
  return canvasToBlob(canvas, "webp", quality);
}

async function rgbaToBitmap(payload, width, height) {
  if (typeof OffscreenCanvas === "undefined") {
    throw new Error("当前浏览器不支持后台图像处理");
  }
  if (!(width > 0 && height > 0)) throw new Error("无法生成图像");
  const need = width * height * 4;
  if (payload.byteLength < need) throw new Error("图像像素数据不完整");
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建画布");
  const pixels = new Uint8ClampedArray(payload.buffer, payload.byteOffset, need);
  ctx.putImageData(new ImageData(pixels, width, height), 0, 0);
  if (typeof canvas.transferToImageBitmap === "function") {
    try {
      return canvas.transferToImageBitmap();
    } catch (_) { /* fall through */ }
  }
  if (typeof createImageBitmap === "function") return await createImageBitmap(canvas);
  throw new Error("无法生成图像");
}

const MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

function drawOrientedBitmap(ctx, bitmap, tw, th, orientation) {
  const bw = bitmap.width || 1;
  const bh = bitmap.height || 1;
  const o = orientation >= 1 && orientation <= 8 ? orientation : 1;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  if (o === 1) {
    ctx.drawImage(bitmap, 0, 0, tw, th);
  } else {
    const sx = tw / bw;
    const sy = th / bh;
    const tx = tw / bh;
    const ty = th / bw;
    let a = 0, b = 0, c = 0, d = 0, e = 0, f = 0;
    switch (o) {
      case 2: a = -sx; d = sy; e = tw; break;
      case 3: a = -sx; d = -sy; e = tw; f = th; break;
      case 4: a = sx; d = -sy; f = th; break;
      case 5: b = ty; c = tx; break;
      case 6: b = ty; c = -tx; e = tw; break;
      case 7: b = -ty; c = -tx; e = tw; f = th; break;
      case 8: b = -ty; c = tx; f = th; break;
      default: break;
    }
    ctx.transform(a, b, c, d, e, f);
    ctx.drawImage(bitmap, 0, 0);
  }
  ctx.restore();
}

function shouldTryEmbeddedThumb(file, msg) {
  if (!wasmReady || !ex || typeof ex.thumbnail !== "function") return false;
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") return false;
  if (isTiffFile(file)) return true;
  const fmt = String(msg.sourceFormat || "");
  const name = String((file && file.name) || "");
  if (fmt === "jpeg" || /\.jpe?g$/i.test(name)) {
    const w = Number(msg.sourceW) || 0;
    const h = Number(msg.sourceH) || 0;
    const px = w * h;
    return px > 24_000_000 || Math.max(w, h) > 6000 || (Number(file.size) || 0) > 12 * 1024 * 1024;
  }
  return false;
}

async function readFileSlice(file, start, len) {
  const size = Number(file.size) || 0;
  const s = Math.max(0, Math.floor(start));
  const e = Math.min(size, Math.floor(start + len));
  if (e <= s) return new Uint8Array(0);
  return new Uint8Array(await file.slice(s, e).arrayBuffer());
}

// Fallback for TIFFs whose IFD1/Photoshop thumbnail data is outside the
// first/last 8MB windows. Parse the IFD chain from small slices, then read
// only the thumbnail bytes at their recorded offsets.
async function extractTiffEmbeddedThumbRanged(file, msg, prefix) {
  const size = Number(file.size) || 0;
  if (!size || prefix.byteLength < 8) return null;
  const little = prefix[0] === 0x49 && prefix[1] === 0x49;
  const bigEndian = prefix[0] === 0x4d && prefix[1] === 0x4d;
  if (!little && !bigEndian) return null;
  const need = (off, len) => off >= 0 && len >= 0 && off + len <= size;
  const rd16 = (dv, off) => (little ? dv.getUint16(off, true) : dv.getUint16(off, false));
  const rd32 = (dv, off) => (little ? dv.getUint32(off, true) : dv.getUint32(off, false));
  const headDv = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  if (rd16(headDv, 2) !== 42) return null; // BigTIFF keeps the prefix/tail path
  const first = rd32(headDv, 4);
  if (!first || !need(first, 2)) return null;

  async function readIfd(offset) {
    if (!need(offset, 2)) return null;
    const slice = await readFileSlice(file, offset, 64 * 1024);
    if (slice.byteLength < 6) return null;
    const dv = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
    const count = rd16(dv, 0);
    if (count > 1024) return null;
    const entriesEnd = 2 + count * 12;
    if (entriesEnd + 4 > slice.byteLength) return null;
    const numeric = (pos, type) => {
      if (type === 3) return rd16(dv, pos);
      if (type === 4) return rd32(dv, pos);
      return null;
    };
    const info = {
      orientation: null, jpegOff: null, jpegLen: null,
      stripOff: null, stripLen: null, photoshop: null,
      next: rd32(dv, entriesEnd), subs: [],
    };
    for (let i = 0; i < count; i++) {
      const pos = 2 + i * 12;
      const tag = rd16(dv, pos);
      const type = rd16(dv, pos + 2);
      const countV = rd32(dv, pos + 4);
      const valPos = pos + 8;
      if (tag === 274) {
        const v = numeric(valPos, type);
        if (v != null && v >= 1 && v <= 8) info.orientation = v;
      } else if (tag === 513 || tag === 514) {
        const v = numeric(valPos, type);
        if (v != null) { if (tag === 513) info.jpegOff = v; else info.jpegLen = v; }
      } else if (tag === 273 || tag === 279) {
        if (countV === 1) {
          const v = numeric(valPos, type);
          if (v != null) { if (tag === 273) info.stripOff = v; else info.stripLen = v; }
        }
      } else if (tag === 34377) {
        if ((type === 1 || type === 7) && countV > 0 && countV <= 8 * 1024 * 1024) {
          if (countV <= 4) {
            info.photoshop = { bytes: slice.slice(valPos, valPos + countV) };
          } else {
            const off = rd32(dv, valPos);
            if (need(off, countV)) info.photoshop = { off, len: countV };
          }
        }
      } else if (tag === 330 || tag === 34665) {
        const vals = [];
        if (countV === 1) {
          const v = numeric(valPos, type);
          if (v != null) vals.push(v);
        } else if (type === 4 && countV <= 16) {
          const off = rd32(dv, valPos);
          const arr = await readFileSlice(file, off, countV * 4);
          if (arr.byteLength === countV * 4) {
            const adv = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
            for (let k = 0; k < countV; k++) vals.push(rd32(adv, k * 4));
          }
        }
        for (const v of vals) info.subs.push(v);
      }
    }
    return info;
  }

  const mainInfo = await readIfd(first);
  if (!mainInfo) return null;
  const mainOrientation = mainInfo.orientation || Number(msg.sourceOrientation) || 1;
  const queue = [{ offset: first, info: mainInfo, primary: true }];
  if (mainInfo.next) queue.push({ offset: mainInfo.next, primary: false });
  for (const s of mainInfo.subs) queue.push({ offset: s, primary: false });
  const visited = new Set([first]);
  let steps = 0;
  while (queue.length && steps++ < 16) {
    const cur = queue.shift();
    if (!cur || !cur.offset || visited.has(cur.offset)) continue;
    visited.add(cur.offset);
    const info = cur.info || await readIfd(cur.offset);
    if (!info) continue;
    const orientation = info.orientation || mainOrientation;
    let bytes = null;
    let source = "ifd";
    if (info.jpegOff != null && info.jpegLen != null && info.jpegLen > 0 && info.jpegLen <= 4 * 1024 * 1024 && need(info.jpegOff, info.jpegLen)) {
      const buf = await readFileSlice(file, info.jpegOff, info.jpegLen);
      if (buf.byteLength === info.jpegLen && buf[0] === 0xff && buf[1] === 0xd8) bytes = buf;
    }
    if (!bytes && info.photoshop && wasmReady && ex) {
      // Tag 34377 data is the Photoshop resource block itself.
      let block = info.photoshop.bytes || null;
      if (!block && info.photoshop.len > 0 && need(info.photoshop.off, info.photoshop.len)) {
        block = await readFileSlice(file, info.photoshop.off, info.photoshop.len);
        if (block.byteLength !== info.photoshop.len) block = null;
      }
      if (block && block.length) {
        const found = wasmThumbResult("photoshop_thumbnail", block);
        if (found && found.bytes && found.bytes.length) {
          bytes = found.bytes;
          source = "photoshop";
        }
      }
    }
    if (!bytes && !cur.primary && info.stripOff != null && info.stripLen != null && info.stripLen > 0 && info.stripLen <= 4 * 1024 * 1024 && need(info.stripOff, info.stripLen)) {
      const buf = await readFileSlice(file, info.stripOff, info.stripLen);
      if (buf.byteLength === info.stripLen && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) bytes = buf;
    }
    if (bytes) {
      return { bytes, meta: { ok: true, format: "jpeg", orientation, source } };
    }
    if (info.next && !visited.has(info.next)) queue.push({ offset: info.next, primary: false });
    for (const s of info.subs) if (!visited.has(s)) queue.push({ offset: s, primary: false });
  }
  return null;
}

async function tryEmbeddedThumb(file, msg) {
  if (!shouldTryEmbeddedThumb(file, msg)) return null;
  const size = Number(file.size) || 0;
  if (!size) return null;
  const tiff = isTiffFile(file);
  const prefixLen = Math.min(size, tiff ? 8 * 1024 * 1024 : 4 * 1024 * 1024);
  const prefix = new Uint8Array(await file.slice(0, prefixLen).arrayBuffer());
  let found = wasmEmbeddedThumbnail(prefix);
  if ((!found || !found.bytes || !found.bytes.length) && tiff) {
    try {
      found = await extractTiffEmbeddedThumbRanged(file, msg, prefix);
    } catch (_) {
      found = null;
    }
  }
  if ((!found || !found.bytes || !found.bytes.length) && tiff && size > prefixLen) {
    const tailStart = Math.max(prefixLen, size - 8 * 1024 * 1024);
    if (tailStart < size) {
      const tail = new Uint8Array(await file.slice(tailStart, size).arrayBuffer());
      found = wasmThumbResult("photoshop_thumbnail", tail);
      if (found && found.bytes && found.bytes.length) {
        found = { bytes: found.bytes, meta: { ...found.meta, orientation: Number(msg.sourceOrientation) || 1 } };
      }
    }
  }
  if (!found || !found.bytes || !found.bytes.length) return null;
  let bitmap = null;
  try {
    const thumbBlob = new Blob([found.bytes], { type: "image/jpeg" });
    bitmap = await createImageBitmap(thumbBlob);
    if (!bitmap || !bitmap.width || !bitmap.height) return null;
    const haveBox = !!(msg.targetW > 0 && msg.targetH > 0);
    let tw = Math.max(1, Math.round(msg.targetW || 0));
    let th = Math.max(1, Math.round(msg.targetH || 0));
    // Like native photo viewers, accept an embedded preview even when it is
    // smaller than the target box: it is available immediately while a full
    // decode of a 100-300MP original can take seconds. The canvas scales it
    // to the requested card size.
    if (!haveBox) {
      const side = Math.max(1, Math.round(msg.maxSide || 240));
      const orientation = Number(found.meta.orientation) || Number(msg.sourceOrientation) || 1;
      let sw = Number(msg.sourceW) || bitmap.width;
      let sh = Number(msg.sourceH) || bitmap.height;
      if (!msg.sourceW && orientation >= 5) [sw, sh] = [sh, sw];
      const scale = Math.min(1, side / Math.max(1, sw, sh));
      tw = Math.max(1, Math.round(sw * scale));
      th = Math.max(1, Math.round(sh * scale));
    }
    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const orientation = Number(found.meta.orientation) || Number(msg.sourceOrientation) || 1;
    drawOrientedBitmap(ctx, bitmap, tw, th, orientation);
    if (bitmap.close) bitmap.close();
    bitmap = null;
    const q = qualityFraction(msg, false);
    let blob = null;
    try {
      blob = await canvas.convertToBlob({ type: "image/webp", quality: q });
    } catch (_) {
      blob = null;
    }
    if (!blob || blob.type !== "image/webp") {
      try {
        blob = await canvas.convertToBlob({ type: "image/png" });
      } catch (_) {
        blob = null;
      }
    }
    if (!blob) return null;
    return { blob, width: tw, height: th, embedded: true };
  } finally {
    if (bitmap && bitmap.close) {
      try { bitmap.close(); } catch (_) { /* ignore */ }
    }
  }
}

async function nativeGenerate(file, msg, isPreview) {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
    throw new Error("当前浏览器不支持后台图像处理");
  }
  const tw0 = Math.max(1, Math.round(msg.targetW || 0));
  const th0 = Math.max(1, Math.round(msg.targetH || 0));
  const haveBox = !!(msg.targetW > 0 && msg.targetH > 0);
  const quality = qualityFraction(msg, isPreview);
  let bitmap = null;
  try {
    if (haveBox) {
      try {
        bitmap = await createImageBitmap(file, {
          imageOrientation: "from-image",
          resizeWidth: tw0,
          resizeHeight: th0,
          resizeQuality: isPreview ? "high" : "medium",
        });
      } catch (_) {
        bitmap = null;
      }
    }
    if (!bitmap) {
      // Browsers without resize options would materialise the full source
      // bitmap. Only allow that for moderate images; large ones fall back to
      // WASM, mirroring the processNative guard in worker.js.
      const srcPixels = Math.max(0, Number(msg.sourceW) || 0) * Math.max(0, Number(msg.sourceH) || 0);
      if (haveBox && srcPixels > 24_000_000) {
        throw new Error("当前浏览器不支持原生缩放，请使用 WASM 引擎");
      }
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    }
    const bw = bitmap.width || 1;
    const bh = bitmap.height || 1;
    let tw = tw0;
    let th = th0;
    // The decoded bitmap may be rotated by XMP that the inspector did not
    // see. If its aspect disagrees with the requested box, recompute the
    // target from the real bitmap instead of stretching it.
    if (haveBox && tw > 0 && th > 0) {
      const want = tw / th;
      const got = bw / bh;
      if (want > 0 && got > 0 && Math.abs(got - want) / want > 0.05) {
        const maxSide = Math.max(tw, th);
        const scale = Math.min(1, maxSide / Math.max(bw, bh));
        tw = Math.max(1, Math.round(bw * scale));
        th = Math.max(1, Math.round(bh * scale));
      }
    }
    if (!haveBox || !tw || !th) {
      const maxSide = Math.max(1, Math.round(msg.maxSide || 240));
      const scale = Math.min(1, maxSide / Math.max(bw, bh));
      tw = Math.max(1, Math.round(bw * scale));
      th = Math.max(1, Math.round(bh * scale));
    }
    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布");
    if (isPreview && msg.format === "jpeg") {
      const bg = Array.isArray(msg.background) ? msg.background : [255, 255, 255];
      ctx.fillStyle = `rgb(${bg[0] | 0}, ${bg[1] | 0}, ${bg[2] | 0})`;
      ctx.fillRect(0, 0, tw, th);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = isPreview ? "high" : "medium";
    ctx.drawImage(bitmap, 0, 0, tw, th);
    if (bitmap.close) bitmap.close();
    bitmap = null;

    let blob = null;
    try {
      blob = await canvas.convertToBlob({ type: "image/webp", quality });
    } catch (_) {
      blob = null;
    }
    if (!blob || blob.type !== "image/webp") {
      try {
        blob = await canvas.convertToBlob({ type: "image/png" });
      } catch (_) {
        blob = null;
      }
    }
    if (!blob) throw new Error("无法生成图像");
    return { blob, width: tw, height: th };
  } finally {
    if (bitmap && bitmap.close) {
      try { bitmap.close(); } catch (_) { /* ignore */ }
    }
  }
}

async function wasmThumb(file, msg) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const q = qualityFraction(msg, false);
  const wantCanonical = !!(msg.wantCanonical && Number(msg.canonicalW) > 0 && Number(msg.canonicalH) > 0);
  if (wantCanonical && typeof OffscreenCanvas !== "undefined") {
    // Huge TIFFs: decode the full image once at canonical-preview size, keep
    // that blob for inspector/lightbox reuse, then derive the small thumbnail
    // from the same canvas instead of decoding the file again later.
    const cw = Math.max(1, Math.round(Number(msg.canonicalW)));
    const ch = Math.max(1, Math.round(Number(msg.canonicalH)));
    const copts = wasmBoxOptions({ ...msg, targetW: cw, targetH: ch }, "webp", 86);
    const { meta, payload } = wasmProcessBytes(bytes, copts);
    if (!meta || !meta.ok) throw metaError(meta, "无法生成图像");
    const outW = Math.max(1, Math.round(meta.width_out));
    const outH = Math.max(1, Math.round(meta.height_out));
    let canonicalCanvas = null;
    try {
      canonicalCanvas = rgbaPayloadToCanvas(payload, outW, outH);
    } catch (_) {
      canonicalCanvas = null;
    }
    if (canonicalCanvas) {
      const previewBlob = await canvasToBlob(canonicalCanvas, "webp", 0.86);
      const tw = Math.max(1, Math.round(Number(msg.targetW) || outW));
      const th = Math.max(1, Math.round(Number(msg.targetH) || outH));
      const thumbCanvas = new OffscreenCanvas(tw, th);
      const tctx = thumbCanvas.getContext("2d");
      if (!tctx) throw new Error("无法创建画布");
      tctx.imageSmoothingEnabled = true;
      tctx.imageSmoothingQuality = "high";
      tctx.drawImage(canonicalCanvas, 0, 0, tw, th);
      const blob = await canvasToBlob(thumbCanvas, "webp", q);
      return {
        blob, width: tw, height: th,
        previewBlob, previewWidth: outW, previewHeight: outH,
      };
    }
  }
  const opts = wasmBoxOptions(msg, "webp", Math.min(100, Math.max(1, Math.round(q * 100))));
  const { meta, payload } = wasmProcessBytes(bytes, opts);
  if (!meta || !meta.ok) throw metaError(meta, "无法生成图像");
  const width = Math.max(1, Math.round(meta.width_out));
  const height = Math.max(1, Math.round(meta.height_out));
  const blob = await encodeRgbaBlob(payload, width, height, q);
  return { blob, width, height };
}

async function wasmCanonical(file, msg) {
  if (!wasmReady || !ex) throw new Error("处理核心尚未就绪");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const opts = wasmBoxOptions(msg, "webp", 86);
  const { meta, payload } = wasmProcessBytes(bytes, opts);
  if (!meta || !meta.ok) throw metaError(meta, "无法生成预览");
  const width = Math.max(1, Math.round(meta.width_out));
  const height = Math.max(1, Math.round(meta.height_out));
  const canvas = rgbaPayloadToCanvas(payload, width, height);
  const blob = await canvasToBlob(canvas, "webp", 0.86);
  return { blob, width, height };
}

async function canonicalFromFile(file, msg) {
  const tw = Math.max(1, Math.round(Number(msg.targetW) || 0));
  const th = Math.max(1, Math.round(Number(msg.targetH) || 0));
  // Native decoders are much faster for ordinary PNG/WebP/BMP/GIF previews;
  // TIFF and large JPEG stay on the memory-bounded WASM path.
  if (!shouldUseWasm(msg, file) && typeof createImageBitmap === "function" && typeof OffscreenCanvas !== "undefined") {
    let bitmap = null;
    try {
      try {
        bitmap = await createImageBitmap(file, {
          imageOrientation: "from-image",
          resizeWidth: tw, resizeHeight: th, resizeQuality: "high",
        });
      } catch (_) {
        bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      }
      if (!bitmap || !bitmap.width || !bitmap.height) throw new Error("无法生成预览");
      const canvas = new OffscreenCanvas(tw, th);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法创建画布");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bitmap, 0, 0, tw, th);
      if (bitmap.close) bitmap.close();
      bitmap = null;
      const blob = await canvasToBlob(canvas, "webp", 0.86);
      return { blob, width: tw, height: th };
    } catch (_) {
      // fall through to WASM fallback below
    } finally {
      if (bitmap && bitmap.close) {
        try { bitmap.close(); } catch (_) { /* ignore */ }
      }
    }
  }
  return wasmCanonical(file, msg);
}

async function renderFromBlob(msg) {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap !== "function") {
    throw new Error("当前浏览器不支持后台图像处理");
  }
  const source = msg.sourceBlob;
  if (!source) throw new Error("缺少图像数据");
  const format = ["jpeg", "png", "webp"].includes(msg.format) ? msg.format : "webp";
  const tw = Math.max(1, Math.round(Number(msg.targetW) || 0));
  const th = Math.max(1, Math.round(Number(msg.targetH) || 0));
  if (!(tw > 0 && th > 0)) throw new Error("缺少目标尺寸");
  const quality = qualityFraction(msg, true);
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(source, {
      imageOrientation: "from-image",
      resizeWidth: tw,
      resizeHeight: th,
      resizeQuality: "high",
    });
  } catch (_) {
    bitmap = await createImageBitmap(source, { imageOrientation: "from-image" });
  }
  try {
    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (format === "jpeg") {
      const bg = Array.isArray(msg.background)
        ? msg.background.map((n) => Math.max(0, Math.min(255, Math.round(Number(n) || 0))))
        : [255, 255, 255];
      ctx.fillStyle = `rgb(${bg[0]}, ${bg[1]}, ${bg[2]})`;
      ctx.fillRect(0, 0, tw, th);
    }
    ctx.drawImage(bitmap, 0, 0, tw, th);
    const blob = await canvasToBlob(canvas, format, format === "png" ? undefined : quality);
    return { blob, width: tw, height: th };
  } finally {
    if (bitmap && bitmap.close) {
      try { bitmap.close(); } catch (_) { /* ignore */ }
    }
  }
}

async function wasmPreview(file, msg) {
  const format = ["jpeg", "png", "webp"].includes(msg.format) ? msg.format : "png";
  const q = qualityFraction(msg, true);
  const opts = wasmBoxOptions(msg, format, Math.min(100, Math.max(1, Math.round(q * 100))));
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { meta, payload } = wasmProcessBytes(bytes, opts);
  if (!meta || !meta.ok) throw metaError(meta, "无法生成图像");
  const width = Math.max(1, Math.round(meta.width_out));
  const height = Math.max(1, Math.round(meta.height_out));
  let blob;
  if (meta.payload === "rgba" || format === "webp") {
    blob = await encodeRgbaBlob(payload, width, height, q);
  } else {
    blob = new Blob([payload.slice()], { type: MIME[format] || "application/octet-stream" });
  }
  return { blob, width, height };
}

async function nativeDecode(file, msg) {
  if (typeof createImageBitmap !== "function") throw new Error("当前浏览器不支持后台解码");
  const opts = { imageOrientation: "from-image" };
  if (msg.targetW > 0 && msg.targetH > 0) {
    opts.resizeWidth = Math.max(1, Math.round(msg.targetW));
    opts.resizeHeight = Math.max(1, Math.round(msg.targetH));
    opts.resizeQuality = "high";
  }
  const bm = await createImageBitmap(file, opts);
  return { bitmap: bm, width: bm.width, height: bm.height };
}

async function wasmDecode(file, msg) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const opts = wasmBoxOptions(msg, "webp", 82);
  const { meta, payload } = wasmProcessBytes(bytes, opts);
  if (!meta || !meta.ok) throw metaError(meta, "解码失败");
  const width = Math.max(1, Math.round(meta.width_out));
  const height = Math.max(1, Math.round(meta.height_out));
  const bitmap = await rgbaToBitmap(payload, width, height);
  return { bitmap, width, height };
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "init") {
    try {
      await initWasm(msg.module);
      self.postMessage({ type: "ready", wasm: true });
    } catch (err) {
      wasmReady = false;
      ex = null;
      // Still report ready: native createImageBitmap / OffscreenCanvas jobs
      // remain usable even if the WASM module failed to instantiate.
      self.postMessage({
        type: "ready",
        wasm: false,
        error: String((err && err.message) || err || "WASM 初始化失败"),
      });
    }
    return;
  }

  if (msg.type === "render") {
    const sid = msg.id;
    try {
      const res = await renderFromBlob(msg);
      self.postMessage({ id: sid, ok: true, blob: res.blob, width: res.width, height: res.height, wasmBytes: wasmMemBytes() });
    } catch (err) {
      self.postMessage({ id: sid, ok: false, error: String((err && err.message) || err || "图像生成失败"), wasmBytes: wasmMemBytes() });
    }
    return;
  }

  if (msg.type === "canonical") {
    const sid = msg.id;
    try {
      if (!msg.file) throw new Error("缺少图片文件");
      const res = await canonicalFromFile(msg.file, msg);
      self.postMessage({ id: sid, ok: true, blob: res.blob, width: res.width, height: res.height, wasmBytes: wasmMemBytes() });
    } catch (err) {
      await recoverWasm(err);
      const out = { id: sid, ok: false, error: String((err && err.message) || err || "无法生成预览"), wasmBytes: wasmMemBytes() };
      if (err && err.code) out.errorCode = err.code;
      if (err && err.args) out.errorArgs = err.args;
      self.postMessage(out);
    }
    return;
  }

  if (msg.type === "tile-open" || msg.type === "tile-band" || msg.type === "tile-close") {
    const sid = msg.id;
    if (!wasmReady || !ex) {
      self.postMessage({ id: sid, ok: false, error: "处理核心尚未就绪", wasmBytes: wasmMemBytes() });
      return;
    }
    try {
      if (msg.type === "tile-close") {
        if (typeof ex.tiles_reset === "function") { try { ex.tiles_reset(); } catch (_) { /* ignore */ } }
        dropTileSession();
        self.postMessage({ id: sid, ok: true, wasmBytes: wasmMemBytes() });
        return;
      }
      if (msg.type === "tile-open") {
        if (typeof ex.tiles_reset === "function") { try { ex.tiles_reset(); } catch (_) { /* ignore */ } }
        dropTileSession();
        if (!msg.file) throw new Error("缺少图片文件");
        const bytes = new Uint8Array(await msg.file.arrayBuffer());
        const opts = new TextEncoder().encode(JSON.stringify(msg.options || {}));
        const total = 4 + opts.length + bytes.length;
        const ptr = ex.alloc(total);
        try {
          const mem = new Uint8Array(ex.memory.buffer, ptr, total);
          new DataView(ex.memory.buffer, ptr, 4).setUint32(0, opts.length, true);
          mem.set(opts, 4);
          mem.set(bytes, 4 + opts.length);
          let meta = { ok: true };
          if (typeof ex.tiles_decode_session === "function") {
            ex.tiles_decode_session(ptr, total);
            const res = readResult();
            meta = res.meta || { ok: false, error: "瓦片会话初始化失败" };
            if (!meta.ok) throw metaError(meta, "瓦片会话初始化失败");
          }
          // JPEG raster sessions keep decoded pixels in WASM and release the
          // compressed input immediately; huge JPEG ROI sessions and TIFF
          // sessions keep the input allocation alive until tile-close/reset.
          if (meta && meta.retainsInput === false) {
            try { ex.dealloc(ptr, total); } catch (_) { /* ignore */ }
            tileSession = { ptr: 0, total: 0, key: String(msg.key || "") };
          } else {
            tileSession = { ptr, total, key: String(msg.key || "") };
          }
          self.postMessage({ id: sid, ok: true, meta, wasmBytes: wasmMemBytes() });
        } catch (openErr) {
          // Never leave a half-initialised session or leaked input buffer.
          try { if (typeof ex.tiles_reset === "function") ex.tiles_reset(); } catch (_) { /* ignore */ }
          try { ex.dealloc(ptr, total); } catch (_) { /* ignore */ }
          tileSession = null;
          throw openErr;
        }
        return;
      }
      if (!tileSession) throw new Error("瓦片会话尚未打开");
      if (typeof ex.tiles_range !== "function") throw new Error("处理核心不支持分带瓦片");
      const tyStart = Math.max(0, Math.round(Number(msg.tyStart) || 0));
      const tyEnd = Math.max(tyStart + 1, Math.round(Number(msg.tyEnd) || (tyStart + 1)));
      if (typeof ex.tiles_range_rect === "function") {
        const txStart = Math.max(0, Math.round(Number(msg.txStart) || 0));
        const txEnd = Math.max(txStart + 1, Math.round(Number(msg.txEnd) || (txStart + 1)));
        ex.tiles_range_rect(tileSession.ptr, tileSession.total, tyStart, tyEnd, txStart, txEnd);
      } else {
        ex.tiles_range(tileSession.ptr, tileSession.total, tyStart, tyEnd);
      }
      const res = readResult();
      const meta = res.meta;
      if (!meta || !meta.ok) throw metaError(meta, "无法生成瓦片");
      const payload = res.payload.slice();
      const out = payload.buffer;
      self.postMessage({ id: sid, ok: true, meta, payload: out, wasmBytes: wasmMemBytes() }, [out]);
      return;
    } catch (err) {
      await recoverWasm(err);
      const out = {
        id: sid, ok: false,
        error: String((err && err.message) || err || "无法生成瓦片"),
        wasmBytes: wasmMemBytes(),
      };
      if (err && err.code) out.errorCode = err.code;
      if (err && err.args) out.errorArgs = err.args;
      self.postMessage(out);
      return;
    }
  }

  const { id, type } = msg;
  if (type !== "thumb" && type !== "preview" && type !== "decode" && type !== "tiles") {
    self.postMessage({ id, ok: false, error: "未知的请求类型", wasmBytes: wasmMemBytes() });
    return;
  }

  if (type === "tiles") {
    try {
      if (!msg.file) throw new Error("缺少图片文件");
      const res = await handleTiles(msg.file, msg);
      const payload = res.payload;
      const out = payload.byteOffset === 0 && payload.byteLength === payload.buffer.byteLength
        ? payload.buffer
        : payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
      self.postMessage({ id, ok: true, meta: res.meta, payload: out, wasmBytes: wasmMemBytes() }, [out]);
    } catch (err) {
      await recoverWasm(err);
      const out = { id, ok: false, error: String((err && err.message) || err || "无法生成瓦片"), wasmBytes: wasmMemBytes() };
      if (err && err.code) out.errorCode = err.code;
      if (err && err.args) out.errorArgs = err.args;
      self.postMessage(out);
    }
    return;
  }

  let bitmapToClose = null;
  try {
    const file = msg.file;
    if (!file) throw new Error("缺少图片文件");

    if (type === "decode") {
      let res = null;
      let nativeErr = null;
      const preferWasm = shouldUseWasm(msg, file);
      if (!preferWasm && typeof createImageBitmap === "function") {
        try {
          res = await nativeDecode(file, msg);
        } catch (err) {
          nativeErr = err;
        }
      }
      if (!res) {
        if (!wasmReady) throw nativeErr || new Error("处理核心尚未就绪");
        try {
          res = await wasmDecode(file, msg);
        } catch (err) {
          await recoverWasm(err);
          throw err;
        }
      }
      bitmapToClose = res.bitmap;
      self.postMessage(
        { id, ok: true, bitmap: res.bitmap, width: res.width, height: res.height, wasmBytes: wasmMemBytes() },
        [res.bitmap]
      );
      bitmapToClose = null;
      return;
    }

    const isPreview = type === "preview";
    let res = null;
    let nativeErr = null;
    if (!isPreview) {
      try {
        res = await tryEmbeddedThumb(file, msg);
      } catch (thumbErr) {
        await recoverWasm(thumbErr);
        res = null;
      }
    }
    const preferWasm = shouldUseWasm(msg, file);
    if (!res && !preferWasm) {
      try {
        res = await nativeGenerate(file, msg, isPreview);
      } catch (err) {
        nativeErr = err;
      }
    }
    if (!res) {
      if (!wasmReady) throw nativeErr || new Error("当前浏览器不支持后台图像处理");
      try {
        res = isPreview ? await wasmPreview(file, msg) : await wasmThumb(file, msg);
      } catch (err) {
        await recoverWasm(err);
        throw err;
      }
    }
    self.postMessage({
      id, ok: true, blob: res.blob, width: res.width, height: res.height,
      previewBlob: res.previewBlob || null,
      previewWidth: res.previewWidth || 0,
      previewHeight: res.previewHeight || 0,
      wasmBytes: wasmMemBytes(),
    });
  } catch (err) {
    if (bitmapToClose && bitmapToClose.close) {
      try { bitmapToClose.close(); } catch (_) { /* ignore */ }
    }
    const out = {
      id,
      ok: false,
      error: String((err && err.message) || err || "图像生成失败"),
      wasmBytes: wasmMemBytes(),
    };
    if (err && err.code) out.errorCode = err.code;
    if (err && err.args) out.errorArgs = err.args;
    self.postMessage(out);
  }
};
