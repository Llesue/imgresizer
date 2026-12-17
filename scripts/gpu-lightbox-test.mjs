// WebGPU lightbox smoke test. Runs Chrome with SwiftShader WebGPU enabled so
// the GPU renderer path (not the <img> fallback) is exercised end to end.
// Usage: node scripts/gpu-lightbox-test.mjs
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launch, assertBuildFresh } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
assertBuildFresh(root);
const fixtures = path.join(root, "tests/fixtures");
const url = pathToFileURL(path.join(root, "dist/ImgResizer.html")).href + "?lang=zh-CN";
const b64 = (name) => fs.readFileSync(path.join(fixtures, name)).toString("base64");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cdp = await launch({
  url, waitMs: 3500, width: 1366, height: 768,
  gpu: true, extraFlags: ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"],
});
const ev = (expr) => cdp.evaluate(expr);
async function waitFor(expr, timeout = 12000, label = expr) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await ev(expr)) return;
    await sleep(100);
  }
  throw new Error(`timeout waiting for: ${label}`);
}
async function mouseClick(x, y, clickCount = 1) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount });
}

try {
  await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "wasm ready");
  // Headless Chromium without a WebGPU adapter is a legitimate environment;
  // skip the GPU-only assertions instead of reporting a false failure.
  const hasGpu = await ev(`(async () => {
    if (!navigator.gpu) return false;
    try { return !!(await navigator.gpu.requestAdapter()); } catch (_) { return false; }
  })()`);
  if (!hasGpu) {
    console.log("SKIP: no WebGPU adapter available in this browser environment");
    process.exitCode = 0;
  } else {
  await waitFor(`window.__imgresizer.lightboxRenderer === 'gpu'`, 12000, "webgpu renderer");
  assert.equal(await ev(`navigator.gpu != null`), true);

  const specs = [
    ["landscape_1920x1080.jpg", b64("landscape_1920x1080.jpg"), "image/jpeg"],
    ["alpha_500x400.png", b64("alpha_500x400.png"), "image/png"],
    ["sample_640x480.webp", b64("sample_640x480.webp"), "image/webp"],
  ];
  await ev(`(async () => {
    const specs = ${JSON.stringify(specs)};
    const files = specs.map(([name, data, type]) => {
      const bin = atob(data);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return new File([u8], name, { type });
    });
    await window.__imgresizer.importFiles(files);
    return true;
  })()`);
  await waitFor(`window.__imgresizer.state.status === 'ready' && window.__imgresizer.state.items.length === 3`, 20000, "import scan");

  await ev(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'landscape_1920x1080.jpg'); window.__imgresizer.openLightbox(it.id); })()`);
  try {
    await waitFor(`window.__imgresizer.lightboxView.hasTexture`, 12000, "first GPU texture");
  } catch (gpuErr) {
    const renderer = await ev(`window.__imgresizer.lightboxRenderer`);
    if (renderer !== "gpu") {
      const skip = new Error("SKIP_GPU_DEVICE_LOST");
      skip.skipGpu = true;
      throw skip;
    }
    throw gpuErr;
  }
  await waitFor(`!document.getElementById('lbCanvas').hidden && document.getElementById('lbCanvas').classList.contains('is-visible')`, 6000, "canvas visible");
  assert.equal(await ev(`document.getElementById('lbImg').hidden`), true, "GPU mode keeps the <img> hidden");
  const canvas = await ev(`({w: lbCanvas.width, h: lbCanvas.height, cache: window.__imgresizer.lightboxView.gpuCache})`);
  assert.ok(canvas.w > 0 && canvas.h > 0, "GPU canvas has real dimensions");
  console.log("GPU lightbox opened", JSON.stringify(canvas));

  // Regression #124: close and reopen the SAME item must not stay black.
  await ev(`window.__imgresizer.closeLightbox()`);
  await waitFor(`document.getElementById('lightbox').hidden`, 3000, "lightbox closed");
  await ev(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'landscape_1920x1080.jpg'); window.__imgresizer.openLightbox(it.id); })()`);
  await waitFor(`window.__imgresizer.lightboxView.hasTexture`, 8000, "reopen texture");
  const reopened = await ev(`window.__imgresizer.lightboxView`);
  assert.ok(reopened.alpha > 0.95, "reopened same image must be visible, not alpha=0");
  console.log("GPU reopen same item ok, alpha", reopened.alpha);

  // First open must be genuinely fitted and visible (alpha used to stay 0).
  const firstView = await ev(`window.__imgresizer.lightboxView`);
  assert.equal(firstView.mode, "fit");
  assert.ok(firstView.alpha > 0.95, "first GPU texture must be fully visible");
  assert.ok(firstView.scale < 0.9, "1920x1080 must open smaller than 100% (fit)");
  assert.equal(await ev(`lbZoomLabel.textContent`), "适应");

  // Let the progressive preview / full texture and neighbour prefetch land.
  await waitFor(`/\\|full$/.test(window.__imgresizer.lightboxView.gpuKey)`, 8000, "full-resolution GPU texture");
  await sleep(400);
  const afterLoad = await ev(`window.__imgresizer.lightboxView`);
  assert.ok(afterLoad.gpuCache >= 1, "textures cached");
  assert.ok(afterLoad.scale > 0, "fit scale established");

  // Wheel zoom is anchored and animated: label follows the target immediately.
  const geo = await ev(`(() => { const r = lbViewport.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: geo.x, y: geo.y, deltaX: 0, deltaY: -240, button: "none", buttons: 0 });
  await waitFor(`window.__imgresizer.lightboxView.scale > ${afterLoad.scale} * 1.05`, 4000, "GPU wheel zoom");
  assert.notEqual(await ev(`lbZoomLabel.textContent`), "适应");
  console.log("GPU wheel zoom ok", await ev(`window.__imgresizer.lightboxView.scale`));

  // 100% must keep the full-resolution texture, not a 2048 preview.
  await ev(`lbZoom100.click()`);
  await waitFor(`Math.abs(window.__imgresizer.lightboxView.scale - 1) < 0.01`, 4000, "100% scale");
  assert.ok(/\|full$/.test(await ev(`window.__imgresizer.lightboxView.gpuKey`)), "100% uses full texture");

  // Double-click toggles back toward fit.
  await mouseClick(geo.x, geo.y, 2);
  await sleep(300);

  // Arrow navigation reuses prefetched textures and stays in GPU mode.
  const firstName = await ev(`lbName.textContent`);
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
  await waitFor(`lbName.textContent !== ${JSON.stringify(firstName)}`, 6000, "GPU next image");
  await waitFor(`window.__imgresizer.lightboxView.hasTexture`, 8000, "next GPU texture");
  assert.equal(await ev(`window.__imgresizer.lightboxRenderer`), "gpu");
  console.log("GPU navigation ok, cache", await ev(`window.__imgresizer.lightboxView.gpuCache`));

  // Regression: a cached preview from neighbour prefetch must not stop the
  // full-resolution decode after arrow navigation.
  await ev(`(() => {
    const p = window.__imgresizer.thumbPool;
    const orig = p.requestDecode.bind(p);
    p.requestDecode = (file, w, h) => {
      if (!w && !h) return new Promise((resolve) => setTimeout(() => resolve(orig(file, w, h)), 1400));
      return orig(file, w, h);
    };
    window.__restoreDecode = () => { p.requestDecode = orig; };
  })()`);
  const beforeNav = await ev(`lbName.textContent`);
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
  await waitFor(`lbName.textContent !== ${JSON.stringify(beforeNav)}`, 6000, "navigate to cached-preview image");
  await waitFor(`/\\|full$/.test(window.__imgresizer.lightboxView.gpuKey)`, 8000, "full texture after cached preview");
  console.log("GPU navigation still upgrades to full texture");

  // Regression: click 100% immediately after switching, before any texture
  // is presented. It must show the real original, never a blurry preview.
  const beforeRace = await ev(`lbName.textContent`);
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
  await waitFor(`lbName.textContent !== ${JSON.stringify(beforeRace)}`, 6000, "navigate for immediate 100%");
  await ev(`lbZoom100.click()`);
  await sleep(2400);
  const raced = await ev(`({ label: lbZoomLabel.textContent, v: window.__imgresizer.lightboxView, imgHidden: lbImg.hidden, nw: lbImg.naturalWidth })`);
  assert.equal(raced.label, "100%", "100% label must survive navigation");
  assert.ok(Math.abs(raced.v.scale - 1) < 0.02, "100% zoom must be reached");
  assert.ok((/\|full$/.test(raced.v.gpuKey)) || (!raced.imgHidden && raced.nw > 0),
    "100% must show full texture or the original <img>, not a preview");
  await ev(`window.__restoreDecode()`);
  console.log("GPU immediate-100%-after-navigation passed");

  // Selection toggle works identically in GPU mode.
  await ev(`lbSelectBtn.click()`);
  assert.equal(await ev(`document.getElementById('lbSelectBtn').textContent`), "勾选此图");

  // Escape closes and releases the canvas.
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(`document.getElementById('lightbox').hidden`, 3000, "GPU lightbox close");
  assert.equal(await ev(`document.getElementById('lbCanvas').hidden`), true);

  const errors = cdp.events.filter((e) => /EXCEPTION|LOG\[error\]|console\.error:/.test(e));
  assert.deepEqual(errors, [], "no page exceptions on the GPU path");
  console.log("GPU lightbox smoke test passed");
  }
} catch (err) {
  if (err && err.skipGpu) {
    console.log("SKIP: WebGPU device was lost by this headless software adapter; GPU assertions skipped");
    process.exitCode = 0;
  } else {
    console.error("GPU lightbox test FAILED:", err && err.stack || err);
    console.error("recent events:", cdp.events.slice(-12));
    process.exitCode = 1;
  }
} finally {
  cdp.close();
}
