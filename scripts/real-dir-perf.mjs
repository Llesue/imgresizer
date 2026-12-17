// Performance probe for the "detecting image information" phase against a real
// directory. Files are served over localhost and deliberately truncated to the
// 256 KB header the inspector needs, so no multi-GB payload is copied into the
// page. Usage: node scripts/real-dir-perf.mjs [directory]
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launch, assertBuildFresh } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
assertBuildFresh(root);
const dir = path.resolve(process.argv[2] || path.join(root, "tests/fixtures"));
const names = fs.readdirSync(dir).filter((n) => /\.(jpe?g|png|webp|bmp|gif|tiff?)$/i.test(n));
const mtimes = new Map(names.map((n) => [n, Math.round(fs.statSync(path.join(dir, n)).mtimeMs)]));
const MIME_BY_EXT = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
  bmp: "image/bmp", gif: "image/gif", tif: "image/tiff", tiff: "image/tiff",
};
function mimeFor(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}
const server = http.createServer((req, res) => {
  const name = decodeURIComponent((req.url || "").slice(1));
  if (!names.includes(name)) { res.writeHead(404); res.end(); return; }
  const fd = fs.openSync(path.join(dir, name), "r");
  const buf = Buffer.alloc(256 * 1024);
  const n = fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  res.writeHead(200, { "Content-Type": mimeFor(name), "Access-Control-Allow-Origin": "*" });
  res.end(buf.subarray(0, n));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const cdp = await launch({
  url: pathToFileURL(path.join(root, "dist/ImgResizer.html")).href + "?lang=zh-CN",
  waitMs: 3000, width: 1366, height: 768,
});
const ev = (expr) => cdp.evaluate(expr);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(expr, timeout = 120000, label = expr) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await ev(expr)) return;
    await sleep(200);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function installHandles() {
  const spec = { names: names.map((n) => [n, mtimes.get(n), mimeFor(n)]), port };
  return `(async () => {
    const spec = ${JSON.stringify(spec)};
    await window.__imgresizer.clearThumbCache();
    window.__installMockPicker({ name: ${JSON.stringify(path.basename(dir))}, files: {} });
    const root = window.__mockRoot;
    root.children.clear();
    for (const [name, mtime, type] of spec.names) {
      root.children.set(name, {
        kind: "file", name, lastModified: mtime,
        async getFile() {
          const r = await fetch('http://127.0.0.1:' + spec.port + '/' + encodeURIComponent(name));
          return new File([await r.arrayBuffer()], name, { type, lastModified: mtime });
        },
        async createWritable() { throw new Error('read-only probe'); },
      });
    }
    window.__imgresizer.settings.view = 'list';
    window.__imgresizer.state.dirHandle = root;
    window.__imgresizer.state.dirName = ${JSON.stringify(path.basename(dir))};
    let rectCalls = 0;
    const orig = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (...args) { rectCalls++; return orig.apply(this, args); };
    window.__rectCalls = () => rectCalls;
    return true;
  })()`;
}

try {
  await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 25000, "wasm ready");
  await ev(fs.readFileSync(path.join(root, "tests/mock-fs.js"), "utf8"));
  console.log(`Probing ${names.length} images from ${dir}`);
  await ev(installHandles());

  async function run(label) {
    await ev(`window.__perfDone = false; window.__perfMs = 0; window.__perfRect = 0;
      (async () => { const t = performance.now(); await window.__imgresizer.scanCurrent();
        window.__perfMs = performance.now() - t; window.__perfRect = window.__rectCalls();
        window.__perfDone = true; })();`);
    await waitFor(`window.__perfDone === true`, 180000, `${label} scan`);
    const r = await ev(`({ ms: window.__perfMs, rect: window.__perfRect,
      hits: window.__imgresizer.state.inspectHits, misses: window.__imgresizer.state.inspectMisses,
      ok: window.__imgresizer.state.items.filter(i => i.meta && i.meta.ok).length,
      bad: window.__imgresizer.state.items.filter(i => i.status === 'error').length })`);
    console.log(`${label}: ${(r.ms / 1000).toFixed(2)} s | rect ${r.rect} | hits ${r.hits} misses ${r.misses} | ok ${r.ok} bad ${r.bad}`);
    return r;
  }

  const cold = await run("cold");
  const hot = await run("hot ");
  if (cold.ok !== names.length || hot.ok !== names.length) {
    throw new Error(`inspection did not read all files: ${cold.ok}/${hot.ok} of ${names.length}`);
  }
  console.log("Real-directory performance probe passed");
} catch (err) {
  console.error("PERF PROBE FAILED:", err && err.stack || err);
  console.error(cdp.events.slice(-10));
  process.exitCode = 1;
} finally {
  cdp.close();
  server.close();
}
