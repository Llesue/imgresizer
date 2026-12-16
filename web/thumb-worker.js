/*
 * ImgResizer Web — dedicated image worker (thumbnails + inspector preview).
 * Decodes images off the main thread with createImageBitmap (honoring EXIF
 * orientation), downscales to the requested box and encodes a compact WebP
 * (PNG fallback). The File is structured-cloned from the page; nothing is
 * transferred over the network.
 *
 * Message types:
 *   { id, type: "thumb",   file, targetW, targetH, quality }
 *   { id, type: "preview", file, targetW, targetH, quality, format, background }
 *   { id, type: "decode",  file, targetW, targetH }  -> transferable ImageBitmap
 */

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  const { id, type } = msg;
  if (type !== "thumb" && type !== "preview" && type !== "decode") {
    self.postMessage({ id, ok: false, error: "未知的请求类型" });
    return;
  }
  // Decode only: hand a transferable ImageBitmap to the page for GPU upload.
  // No encode/decode round-trip and no main-thread createImageBitmap.
  if (type === "decode") {
    let bm = null;
    try {
      if (typeof createImageBitmap !== "function") throw new Error("当前浏览器不支持后台解码");
      const file = msg.file;
      if (!file) throw new Error("缺少图片文件");
      const opts = { imageOrientation: "from-image" };
      if (msg.targetW > 0 && msg.targetH > 0) {
        opts.resizeWidth = Math.max(1, Math.round(msg.targetW));
        opts.resizeHeight = Math.max(1, Math.round(msg.targetH));
        opts.resizeQuality = "high";
      }
      bm = await createImageBitmap(file, opts);
      const width = bm.width, height = bm.height;
      self.postMessage({ id, ok: true, bitmap: bm, width, height }, [bm]);
    } catch (err) {
      if (bm && bm.close) { try { bm.close(); } catch (_) { /* ignore */ } }
      self.postMessage({ id, ok: false, error: String((err && err.message) || err || "解码失败") });
    }
    return;
  }
  const isPreview = type === "preview";
  let bitmap = null;
  try {
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
      throw new Error("当前浏览器不支持后台图像处理");
    }
    const file = msg.file;
    if (!file) throw new Error("缺少图片文件");
    const tw0 = Math.max(1, Math.round(msg.targetW || 0));
    const th0 = Math.max(1, Math.round(msg.targetH || 0));
    const haveBox = !!(msg.targetW > 0 && msg.targetH > 0);
    const quality = Math.min(1, Math.max(0.05, Number(msg.quality) || (isPreview ? 0.86 : 0.74)));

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
      // Fallback: full decode, then scale with drawImage.
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    }
    const bw = bitmap.width || 1;
    const bh = bitmap.height || 1;
    let tw = tw0;
    let th = th0;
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
    self.postMessage({ id, ok: true, blob, width: tw, height: th });
  } catch (err) {
    if (bitmap && bitmap.close) {
      try { bitmap.close(); } catch (_) { /* ignore */ }
    }
    self.postMessage({ id, ok: false, error: String((err && err.message) || err || "图像生成失败") });
  }
};
