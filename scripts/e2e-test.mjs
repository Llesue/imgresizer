// End-to-end browser test (headless Chrome via CDP + in-page File System Access mock).
// Defaults to the built single-file app (file://); set APP_URL to test another URL,
// e.g. APP_URL=http://127.0.0.1:8765/dist/ImgResizer.html (start a static server on the project root first).
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launch } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "tests/fixtures");
const outDir = path.join(root, "tests/out/e2e");
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const URL_APP = process.env.APP_URL || (pathToFileURL(path.join(root, "dist/ImgResizer.html")).href + "?lang=zh-CN");
const f = (name) => fs.readFileSync(path.join(fixtures, name));
const b64 = (name) => f(name).toString("base64");
const textB64 = (s) => Buffer.from(s, "utf8").toString("base64");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = {};
const cdp = await launch({ url: URL_APP, waitMs: 3500, width: 1560, height: 1200 });

async function ev(expr) {
  const r = await cdp.evaluate(expr);
  if (r && typeof r === "object" && r.__error) throw new Error("page error: " + r.__error);
  return r;
}
async function waitFor(expr, timeout = 25000, label = expr) {
  const t0 = Date.now();
  for (;;) {
    const v = await ev(expr);
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error("timeout waiting for: " + label + " (events: " + cdp.events.slice(-5).join(" | ") + ")");
    await sleep(100);
  }
}
const scanDoneExpr = `(() => { const s = window.__imgresizer.state; return s.status === 'ready' && s.items.every(i => i.status !== 'inspecting') ? true : (s.status === 'ready' && s.items.length === 0 ? true : false); })()`;
const summaryShownExpr = `(() => { const s = window.__imgresizer.state; return s.status === 'ready' && !document.getElementById('summaryBanner').hidden; })()`;

async function snapshot() {
  return await ev(`(() => {
    const a = window.__imgresizer;
    const g = (id) => document.getElementById(id);
    return {
      status: a.state.status,
      folder: g('folderName').textContent,
      items: a.state.items.map(i => ({ name: i.name, rel: i.relPath, status: i.status, selected: i.selected, selectable: i.selectable, error: i.error, inFmt: i.meta && i.meta.format, width: i.meta && i.meta.width, height: i.meta && i.meta.height, orientation: i.meta && i.meta.orientation, result: i.result ? { name: i.result.name, size: i.result.sizeOut, w: i.result.meta.width_out, h: i.result.meta.height_out, fmt: i.result.meta.format_out, dirRel: i.result.dirRel } : null })),
      settings: { ...a.settings },
      suffixValue: g('suffixInput').value,
      summaryHidden: g('summaryBanner').hidden,
      summaryStamp: g('summaryStamp').textContent,
      summaryText: g('summaryText').textContent,
      startDisabled: g('startBtn').disabled,
      actionSummary: g('actionSummary').textContent,
      heroRecipe: g('heroRecipe').textContent,
      heroRecipeSub: g('heroRecipeSub').textContent,
      stats: { total: g('statTotal').textContent, selected: g('statSelected').textContent, size: g('statSize').textContent },
      rowCount: g('fileRows').querySelectorAll('tr').length,
      view: a.settings.view,
      gridHidden: g('gridWrap').hidden,
      tableHidden: g('tableWrap').hidden,
      viewSegHidden: g('viewSeg').hidden,
      cardCount: g('thumbGrid').querySelectorAll('.thumb-card').length,
      cards: [...g('thumbGrid').querySelectorAll('.thumb-card')].map(c => ({
        name: (c.querySelector('.thumb-name') || {}).textContent || '',
        status: ((c.querySelector('.thumb-status') || {}).textContent || '').trim(),
        chip: ((c.querySelector('.thumb-fmt') || {}).textContent || '').trim(),
        dims: ((c.querySelector('.thumb-dims') || {}).textContent || '').trim(),
        selected: c.classList.contains('is-selected'),
        active: c.classList.contains('is-active'),
        imgShown: (() => { const im = c.querySelector('.thumb-img'); return !!im && !im.hidden; })(),
        phText: (() => { const ph = c.querySelector('.thumb-ph'); return ph && !ph.hidden ? ph.textContent.trim() : ''; })(),
      })),
      thumbs: a.state.items.map(i => ({ name: i.name, state: i.thumbState, hasUrl: !!i.thumbUrl })),
      selectAll: { checked: g('selectAll').checked, indeterminate: g('selectAll').indeterminate, disabled: g('selectAll').disabled },
      progressHidden: g('progressPanel').hidden,
      preview: { imgShown: !g('previewImg').hidden, imgLoaded: g('previewImg').complete && g('previewImg').naturalWidth > 0, name: g('previewName').textContent, path: g('previewPath').textContent, orig: g('pvOrig').textContent, out: g('pvOut').textContent, fmt: g('pvFmt').textContent, file: g('pvFile').textContent, resultHidden: g('pvResultRow').hidden, result: g('pvResult').textContent, stamp: g('pvStamp').hidden ? '' : g('pvStamp').textContent, loading: g('previewFrame').classList.contains('is-loading') },
    };
  })()`);
}
async function dumpTree() {
  return await ev(`window.dumpMockTree(window.__mockRoot)`);
}
async function layoutMetrics() {
  return await ev(`(() => {
    const r = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right), h: Math.round(b.height), hidden: el.hidden, scrollH: el.scrollHeight, clientH: el.clientHeight, scrollW: el.scrollWidth, clientW: el.clientWidth }; };
    return {
      inner: [innerWidth, innerHeight],
      doc: { scrollH: document.documentElement.scrollHeight, clientH: document.documentElement.clientHeight, scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth, bodyOverflow: getComputedStyle(document.body).overflow },
      page: r('.page'), footer: r('.footer'), stage: r('.stage'), settings: r('.settings'), settingsScroll: r('.settings-scroll'),
      gridWrap: r('#gridWrap'), tableWrap: r('#tableWrap'), empty: r('#emptyState'),
      view: window.__imgresizer.settings.view,
      viewSegHidden: document.getElementById('viewSeg').hidden,
    };
  })()`);
}
function assertOneScreen(m, label) {
  assert.ok(m.doc.scrollH <= m.doc.clientH + 1, label + ": window must not scroll vertically (" + m.doc.scrollH + " > " + m.doc.clientH + ")");
  assert.ok(m.doc.scrollW <= m.doc.clientW + 1, label + ": window must not scroll horizontally (" + m.doc.scrollW + " > " + m.doc.clientW + ")");
  assert.equal(m.doc.bodyOverflow, "hidden", label + ": body overflow must be hidden");
  assert.ok(m.footer.bottom <= m.inner[1] + 1, label + ": footer must stay inside the viewport");
}
function saveOut(prefix, tree) {
  const written = [];
  const walk = (node, rel) => {
    for (const [name, b] of Object.entries(node.files)) {
      const relPath = rel ? rel + "/" + name : name;
      const full = path.join(outDir, prefix + "__" + relPath.replaceAll("/", "__"));
      fs.writeFileSync(full, Buffer.from(b, "base64"));
      written.push({ relPath, buf: Buffer.from(b, "base64") });
    }
    for (const [dname, sub] of Object.entries(node.dirs)) walk(sub, rel ? rel + "/" + dname : dname);
  };
  walk(tree, "");
  return written;
}
async function clickButton(sel) { await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('missing ' + ${JSON.stringify(sel)}); el.click(); })()`); }
async function setInput(sel, value) { await ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`); }
async function mouseClick(x, y, clickCount = 1) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount });
}
async function mouseDblClick(x, y) {
  await mouseClick(x, y, 1);
  await sleep(40);
  await mouseClick(x, y, 2);
}
async function mouseDrag(x1, y1, x2, y2, steps = 6) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x1 + ((x2 - x1) * i) / steps, y: y1 + ((y2 - y1) * i) / steps, button: "left", buttons: 1 });
    await sleep(15);
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", buttons: 0, clickCount: 1 });
}
async function importFixtureFiles(specs) {
  // specs: [[name, base64, mime], ...] — goes through the same importFiles()
  // entry point as the hidden <input type="file"> change event.
  await ev(`(async () => {
    const specs = ${JSON.stringify(specs)};
    const out = [];
    for (const [name, b64, type] of specs) {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      out.push(new File([u8], name, { type }));
    }
    await window.__imgresizer.importFiles(out);
    return true;
  })()`);
}

try {
  await waitFor(`document.documentElement.dataset.wasm === 'ready' || document.documentElement.dataset.wasm === 'error'`, 20000, "initial WASM init");
  assert.equal(await ev(`document.documentElement.dataset.wasm`), "ready", "WASM should be ready");
  // Run the whole suite inside a common laptop viewport (1366x768) to exercise the one-screen shell.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  let lm = await layoutMetrics();
  results.initialLayout = lm;
  assertOneScreen(lm, "initial empty state 1366x768");
  assert.equal(lm.view, "grid", "default view must be thumbnails");
  assert.equal(lm.viewSegHidden, true, "view toggle hidden before a folder is chosen");
  assert.equal(lm.gridWrap.hidden, true);
  assert.equal(lm.tableWrap.hidden, true);
  assert.equal(lm.empty.hidden, false);
  await cdp.evaluate(fs.readFileSync(path.join(root, "tests/mock-fs.js"), "utf8"));

  // =============================================================== Scenario 1
  {
    const tree = {
      name: "album1",
      files: {
        "orientation6_400x300.jpg": b64("orientation6_400x300.jpg"),
        "orientation1_400x300.jpg": b64("orientation1_400x300.jpg"),
        "landscape_1920x1080.jpg": b64("landscape_1920x1080.jpg"),
        "small_300x200.jpg": b64("small_300x200.jpg"),
        "alpha_500x400.png": b64("alpha_500x400.png"),
        "sample_640x480.webp": b64("sample_640x480.webp"),
        "broken.jpg": textB64("this is definitely not an image"),
        "notes.txt": textB64("hello"),
        ".hidden.jpg": b64("orientation1_400x300.jpg"),
      },
      dirs: {
        sub: { files: { "nested_400x300.jpg": b64("orientation1_400x300.jpg") } },
        resized: { files: { "old.jpg": b64("orientation1_400x300.jpg") } },
      },
    };
    await ev(`window.__installMockPicker(${JSON.stringify(tree)})`);
    await setInput("#edgeValue", "400");
    let s = await snapshot();
    assert.equal(s.settings.shortEdge, 400);
    assert.equal(s.suffixValue, "_400");
    await clickButton("#pickBtn");
    await waitFor(scanDoneExpr, 25000, "s1 scan");
    s = await snapshot();
    results.s1Scan = s;
    assert.equal(s.folder, "album1");
    assert.equal(s.items.length, 7, "root images only (hidden/.txt/sub ignored)");
    assert.equal(s.items.filter((i) => i.selectable).length, 6);
    assert.equal(s.items.filter((i) => i.selectable && i.selected).length, 6);
    const broken = s.items.find((i) => i.name === "broken.jpg");
    assert.equal(broken.status, "error");
    assert.equal(broken.selectable, false);
    assert.equal(s.startDisabled, false);
    assert.equal(s.rowCount, 0);
    assert.equal(s.stats.total, "7");
    assert.equal(s.stats.selected, "6");
    // default after picking a folder: thumbnail contact sheet, not the list
    assert.equal(s.view, "grid");
    assert.equal(s.gridHidden, false);
    assert.equal(s.tableHidden, true);
    assert.equal(s.viewSegHidden, false);
    assert.equal(s.cardCount, 7, "7 thumbnail cards rendered");
    const land = s.items.find((i) => i.name === "landscape_1920x1080.jpg");
    assert.equal(land.width, 1920);
    assert.equal(land.height, 1080);
    const o6 = s.items.find((i) => i.name === "orientation6_400x300.jpg");
    assert.equal(o6.width, 300);
    assert.equal(o6.height, 400);
    assert.equal(o6.orientation, 6);

    // lazy thumbnails: every readable image gets a decoded, downscaled preview
    await waitFor(`(() => { const a = window.__imgresizer; const sel = a.state.items.filter(i => i.selectable); const imgs = [...document.querySelectorAll('#thumbGrid .thumb-img')].filter(im => !im.hidden); return sel.length === 6 && sel.every(i => i.thumbState === 'done') && imgs.length === 6 && imgs.every(im => im.complete && im.naturalWidth > 0); })()`, 15000, "s1 thumbnails");
    s = await snapshot();
    results.s1Thumbs = s.thumbs;
    assert.equal(s.thumbs.filter((t) => t.state === "done").length, 6);
    assert.equal(s.thumbs.filter((t) => t.state === "failed").length, 0);
    const brokenCard = s.cards.find((c) => c.name === "broken.jpg");
    assert.ok(brokenCard, "broken image still gets a card");
    assert.equal(brokenCard.status, "无法读取");
    assert.equal(brokenCard.chip, "ERR");
    assert.equal(brokenCard.imgShown, false);
    assert.equal(brokenCard.selected, false);
    const o6Card = s.cards.find((c) => c.name === "orientation6_400x300.jpg");
    assert.equal(o6Card.dims, "300×400 → 300×400", "orientation applied before dimension prediction");
    const thumbSizes = await ev(`[...document.querySelectorAll('#thumbGrid .thumb-img')].filter(im => !im.hidden).map(im => [im.naturalWidth, im.naturalHeight])`);
    assert.equal(thumbSizes.length, 6);
    for (const [tw, th] of thumbSizes) {
      assert.ok(tw > 0 && th > 0 && Math.max(tw, th) <= 360, `thumbnail should be downscaled to <= 360px, got ${tw}x${th}`);
    }

    // one-screen shell at 1366x768 with content loaded
    lm = await layoutMetrics();
    results.s1Layout = lm;
    assertOneScreen(lm, "s1 scan 1366x768");
    assert.equal(lm.gridWrap.hidden, false);
    assert.ok(Math.abs(lm.settings.bottom - lm.stage.bottom) <= 2, "settings and stage columns share the same height");
    assert.ok(lm.footer.top >= lm.stage.bottom, "footer sits below the workspace");

    // click the landscape card to preview
    await ev(`(() => { const cards = [...document.querySelectorAll('#thumbGrid .thumb-card')]; const card = cards.find(c => c.querySelector('.thumb-name').textContent === 'landscape_1920x1080.jpg'); card.querySelector('.thumb-frame').click(); })()`);
    await waitFor(`(() => { const i = document.getElementById('previewImg'); return !document.getElementById('previewFrame').classList.contains('is-loading') && !i.hidden && i.complete && i.naturalWidth > 0; })()`, 10000, "s1 preview");
    s = await snapshot();
    results.s1Preview = s.preview;
    assert.equal(s.preview.name, "landscape_1920x1080.jpg");
    assert.equal(s.preview.orig, "1920 × 1080");
    assert.equal(s.preview.out, "711 × 400");
    assert.equal(s.preview.fmt, "JPG → JPG");
    assert.equal(s.preview.file, "landscape_1920x1080_400.jpg");
    assert.equal(await ev(`(() => { const c = document.querySelector('#thumbGrid .thumb-card.is-active .thumb-name'); return c ? c.textContent : ''; })()`), "landscape_1920x1080.jpg", "clicked card marked active");
    await cdp.screenshot(path.join(outDir, "s1-scan.png"));

    // switch to ledger list view: rows rendered, active item carried over, choice persisted
    await clickButton('#viewSeg button[data-view="list"]');
    await waitFor(`(() => window.__imgresizer.settings.view === 'list' && document.getElementById('gridWrap').hidden && !document.getElementById('tableWrap').hidden && document.querySelectorAll('#fileRows tr').length === 7)()`, 5000, "s1 switch to list");
    s = await snapshot();
    assert.equal(s.view, "list");
    assert.equal(s.gridHidden, true);
    assert.equal(s.tableHidden, false);
    assert.equal(s.rowCount, 7);
    assert.equal(await ev(`JSON.parse(localStorage.getItem('imgresizer-web-settings-v1')).view`), "list", "view choice saved");
    assert.equal(await ev(`document.querySelector('#viewSeg button[data-view="list"]').getAttribute('aria-pressed')`), "true");
    assert.equal(await ev(`(() => { const r = document.querySelector('#fileRows tr.is-active .file-name'); return r ? r.textContent : ''; })()`), "landscape_1920x1080.jpg", "active item carried into list view");
    assert.equal(s.preview.name, "landscape_1920x1080.jpg");
    await cdp.screenshot(path.join(outDir, "s1-scan-list.png"));

    // run
    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 30000, "s1 run");
    s = await snapshot();
    results.s1Run = s;
    await cdp.screenshot(path.join(outDir, "s1-done.png"));
    assert.equal(s.summaryStamp, "完成");
    assert.equal(s.items.filter((i) => i.status === "done").length, 6);
    assert.equal(s.progressHidden, true);
    assert.equal(s.startDisabled, false);
    let t = await dumpTree();
    const files = t.files;
    const expectS1 = ["alpha_500x400_400.png", "landscape_1920x1080_400.jpg", "orientation1_400x300_400.jpg", "orientation6_400x300_400.jpg", "sample_640x480_400.webp", "small_300x200_400.jpg"];
    for (const n of expectS1) assert.ok(files[n], "missing output " + n);
    assert.ok(!files["broken_400.jpg"]);
    assert.ok(!files["notes_400.txt"]);
    assert.equal(Object.keys(files).length, 9 + 6, "9 originals + 6 outputs in root");
    const landRes = s.items.find((i) => i.name === "landscape_1920x1080.jpg").result;
    assert.deepEqual([landRes.w, landRes.h, landRes.fmt, landRes.name], [711, 400, "jpeg", "landscape_1920x1080_400.jpg"]);
    const o6Res = s.items.find((i) => i.name === "orientation6_400x300.jpg").result;
    assert.deepEqual([o6Res.w, o6Res.h, o6Res.fmt], [300, 400, "jpeg"]);
    const webpRes = s.items.find((i) => i.name === "sample_640x480.webp").result;
    assert.deepEqual([webpRes.w, webpRes.h, webpRes.fmt, webpRes.name], [533, 400, "webp", "sample_640x480_400.webp"]);
    assert.equal(s.preview.stamp, "完成");
    assert.match(s.preview.result, /已写入 landscape_1920x1080_400\.jpg/);
    saveOut("s1", t);

    // rerun -> collisions get _1
    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 30000, "s1 rerun");
    t = await dumpTree();
    assert.ok(t.files["landscape_1920x1080_400_1.jpg"], "collision suffix _1");
    assert.ok(t.files["alpha_500x400_400_1.png"], "collision suffix _1 (png)");
    saveOut("s1r", t);
    results.s1RerunOk = true;

    // back to thumbnails: cards are patched with completion status and reuse existing thumbnails
    const urlsBefore = await ev(`window.__imgresizer.state.items.map(i => i.thumbUrl)`);
    await clickButton('#viewSeg button[data-view="grid"]');
    await waitFor(`(() => { const wrap = document.getElementById('gridWrap'); const imgs = [...document.querySelectorAll('#thumbGrid .thumb-img')].filter(i => !i.hidden); return !wrap.hidden && document.getElementById('tableWrap').hidden && document.querySelectorAll('#thumbGrid .thumb-card').length === 7 && document.querySelectorAll('#thumbGrid .thumb-status .status-done').length === 6 && imgs.length === 6 && imgs.every(i => i.complete && i.naturalWidth > 0); })()`, 15000, "s1 grid after run");
    assert.deepEqual(await ev(`window.__imgresizer.state.items.map(i => i.thumbUrl)`), urlsBefore, "thumbnail URLs must be reused when toggling views");
    s = await snapshot();
    assert.equal(s.view, "grid");
    assert.equal(s.cardCount, 7);
    assert.equal(s.cards.find((c) => c.name === "landscape_1920x1080.jpg").status, "已完成");
    assert.equal(s.cards.find((c) => c.name === "landscape_1920x1080.jpg").active, true);
    assert.equal(s.cards.find((c) => c.name === "broken.jpg").status, "无法读取");
    lm = await layoutMetrics();
    assertOneScreen(lm, "s1 done grid 1366x768");
    await cdp.screenshot(path.join(outDir, "s1-done-grid.png"));
    console.log("Scenario 1 passed");
  }

  // =============================================================== Scenario 2
  {
    const tree = {
      name: "album2",
      files: {
        "orientation6_400x300.jpg": b64("orientation6_400x300.jpg"),
        "orientation1_400x300.jpg": b64("orientation1_400x300.jpg"),
        "landscape_1920x1080.jpg": b64("landscape_1920x1080.jpg"),
        "small_300x200.jpg": b64("small_300x200.jpg"),
        "alpha_500x400.png": b64("alpha_500x400.png"),
        "sample_640x480.webp": b64("sample_640x480.webp"),
        "broken.jpg": textB64("nope"),
        "notes.txt": textB64("x"),
      },
      dirs: {
        sub: {
          files: { "nested_400x300.jpg": b64("orientation1_400x300.jpg") },
          dirs: { deep: { files: { "alpha_copy.png": b64("alpha_500x400.png") } } },
        },
        out: { files: { "old_1920.jpg": b64("orientation1_400x300.jpg") } },
      },
    };
    await ev(`window.__installMockPicker(${JSON.stringify(tree)})`);
    await clickButton('#formatSeg button[data-format="webp"]');
    await setInput("#edgeValue", "200");
    await ev(`document.querySelector('input[name="outputMode"][value="subfolder"]').click()`);
    await setInput("#subfolderName", "out");
    let s = await snapshot();
    assert.equal(s.settings.format, "webp");
    assert.equal(s.settings.outputMode, "subfolder");
    assert.equal(s.settings.subfolder, "out");
    assert.equal(s.suffixValue, "_200");
    await clickButton("#changeFolderBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'album2' && a.state.items.every(i => i.status !== 'inspecting'); })()`, 25000, "s2 scan non-recursive");
    s = await snapshot();
    assert.equal(s.items.length, 7);
    assert.equal(s.view, "grid", "view preference carries over across folders");
    assert.equal(s.cardCount, 7);
    assert.equal(s.gridHidden, false);
    assert.equal(s.tableHidden, true);
    // toggle recursive -> auto rescan, skips root "out" folder
    await ev(`document.getElementById('recursiveToggle').click()`);
    await sleep(150);
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.items.length === 9 && a.state.items.every(i => i.status !== 'inspecting'); })()`, 25000, "s2 scan recursive");
    s = await snapshot();
    results.s2Scan = s;
    assert.equal(s.settings.recursive, true);
    assert.equal(s.items.length, 9);
    assert.ok(!s.items.some((i) => i.name === "old_1920.jpg"), "output subfolder must be skipped");
    assert.ok(s.items.some((i) => i.rel === "sub/nested_400x300.jpg"));
    assert.ok(s.items.some((i) => i.rel === "sub/deep/alpha_copy.png"));
    assert.equal(s.items.filter((i) => i.selectable && i.selected).length, 8);
    assert.equal(s.cardCount, 9);
    assert.equal(s.gridHidden, false);
    assert.equal(s.tableHidden, true);

    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 40000, "s2 run");
    await waitFor(`(() => { const a = window.__imgresizer; const sel = a.state.items.filter(i => i.selectable); const imgs = [...document.querySelectorAll('#thumbGrid .thumb-img')].filter(im => !im.hidden); return document.querySelectorAll('#thumbGrid .thumb-card').length === 9 && document.querySelectorAll('#thumbGrid .thumb-status .status-done').length === 8 && sel.every(i => i.thumbState === 'done') && imgs.length === 8 && imgs.every(im => im.complete && im.naturalWidth > 0); })()`, 30000, "s2 grid done");
    s = await snapshot();
    results.s2Run = s;
    await cdp.screenshot(path.join(outDir, "s2-done.png"));
    assert.equal(s.summaryStamp, "完成");
    assert.equal(s.items.filter((i) => i.status === "done").length, 8);
    assert.match(s.summaryText, /成功处理 8 张图片/);
    assert.match(s.summaryText, /out\//);
    const t = await dumpTree();
    saveOut("s2", t);
    const out = t.dirs.out;
    assert.ok(out, "out dir exists");
    assert.deepEqual(Object.keys(out.files).sort(), [
      "alpha_500x400_200.webp", "landscape_1920x1080_200.webp", "old_1920.jpg", "orientation1_400x300_200.webp",
      "orientation6_400x300_200.webp", "sample_640x480_200.webp", "small_300x200_200.webp",
    ]);
    assert.equal(out.files["old_1920.jpg"], b64("orientation1_400x300.jpg"), "existing output untouched");
    assert.ok(out.dirs.sub.files["nested_400x300_200.webp"]);
    assert.ok(out.dirs.sub.dirs.deep.files["alpha_copy_200.webp"]);
    const byName = Object.fromEntries(s.items.map((i) => [i.name, i]));
    assert.deepEqual([byName["landscape_1920x1080.jpg"].result.w, byName["landscape_1920x1080.jpg"].result.h, byName["landscape_1920x1080.jpg"].result.fmt], [356, 200, "webp"]);
    assert.deepEqual([byName["orientation6_400x300.jpg"].result.w, byName["orientation6_400x300.jpg"].result.h], [200, 267]);
    assert.deepEqual([byName["alpha_500x400.png"].result.w, byName["alpha_500x400.png"].result.h], [250, 200]);
    assert.deepEqual(byName["alpha_copy.png"].result.dirRel, ["sub", "deep"]);
    assert.equal(byName["alpha_copy.png"].result.name, "alpha_copy_200.webp");
    assert.equal(byName["alpha_500x400.png"].result.size > 100, true);
    console.log("Scenario 2 passed");
  }

  // =============================================================== Scenario 3
  {
    const tree = {
      name: "album3",
      files: {
        "alpha_500x400.png": b64("alpha_500x400.png"),
        "orientation1_400x300.jpg": b64("orientation1_400x300.jpg"),
        "sample_640x480.webp": b64("sample_640x480.webp"),
        "sample_320x240.bmp": b64("sample_320x240.bmp"),
        "sample_320x240.gif": b64("sample_320x240.gif"),
        "sample_320x240.tif": b64("sample_320x240.tif"),
      },
    };
    await ev(`window.__installMockPicker(${JSON.stringify(tree)})`);
    await clickButton("#resetBtn");
    let s = await snapshot();
    assert.equal(s.settings.mode, "short_edge");
    assert.equal(s.settings.format, "keep");
    assert.equal(s.settings.outputMode, "same");
    assert.equal(s.settings.view, "grid", "reset restores the default thumbnail view");
    assert.equal(s.suffixValue, "_1920");
    await clickButton('#modeSeg button[data-mode="none"]');
    s = await snapshot();
    assert.equal(s.settings.mode, "none");
    assert.equal(s.suffixValue, "_clean");
    assert.equal(s.heroRecipe, "不缩放 · 仅清理");
    await clickButton("#changeFolderBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'album3' && a.state.items.every(i => i.status !== 'inspecting'); })()`, 25000, "s3 scan");
    s = await snapshot();
    assert.equal(s.items.length, 6);
    assert.equal(s.items.filter((i) => i.selectable && i.selected).length, 6);
    assert.equal(s.view, "grid");
    assert.equal(s.gridHidden, false);
    assert.equal(s.tableHidden, true);
    assert.equal(s.cardCount, 6);
    // thumbnail fallbacks: browser-decodable formats get previews, TIFF shows its format placeholder
    await waitFor(`(() => { const s = window.__imgresizer.state; const by = Object.fromEntries(s.items.map(i => [i.name, i])); const imgs = [...document.querySelectorAll('#thumbGrid .thumb-img')].filter(im => !im.hidden); return s.items.every(i => i.thumbState === 'done' || i.thumbState === 'failed') && by['sample_320x240.tif'].thumbState === 'failed' && s.items.filter(i => i.thumbState === 'done').length === 5 && imgs.length === 5 && imgs.every(im => im.complete && im.naturalWidth > 0); })()`, 15000, "s3 thumbnails");
    s = await snapshot();
    results.s3Thumbs = s.cards.map((c) => ({ name: c.name, dims: c.dims, imgShown: c.imgShown, phText: c.phText }));
    const tifCard = s.cards.find((c) => c.name === "sample_320x240.tif");
    assert.ok(tifCard, "tiff card exists");
    assert.equal(tifCard.imgShown, false, "tiff has no bitmap preview");
    assert.match(tifCard.phText, /TIFF/);
    assert.match(tifCard.phText, /无预览/);
    assert.equal(tifCard.chip, "TIFF");
    assert.equal(s.cards.find((c) => c.name === "sample_320x240.bmp").dims, "320×240 → 320×240");
    assert.equal(s.cards.find((c) => c.name === "sample_640x480.webp").dims, "640×480 → 640×480");
    await cdp.screenshot(path.join(outDir, "s3-scan-grid.png"));

    // switch to list for row-level format assertions
    await clickButton('#viewSeg button[data-view="list"]');
    await waitFor(`(() => window.__imgresizer.settings.view === 'list' && document.querySelectorAll('#fileRows tr').length === 6)()`, 5000, "s3 switch to list");
    // check row output format text for BMP => PNG
    const bmpRowOut = await ev(`(() => { const rows = [...document.querySelectorAll('#fileRows tr')]; const tr = rows.find(r => r.querySelector('.file-name').textContent === 'sample_320x240.bmp'); return tr.querySelectorAll('.col-dims')[1].textContent; })()`);
    assert.match(bmpRowOut, /320 × 240PNG · 原尺寸/);

    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 40000, "s3 run");
    s = await snapshot();
    results.s3Run = s;
    await cdp.screenshot(path.join(outDir, "s3-done.png"));
    assert.equal(s.summaryStamp, "完成");
    assert.equal(s.items.filter((i) => i.status === "done").length, 6);
    const t = await dumpTree();
    saveOut("s3", t);
    const expect = {
      "alpha_500x400_clean.png": "png",
      "orientation1_400x300_clean.jpg": "jpeg",
      "sample_320x240_clean.png": "png",
      "sample_320x240_clean_1.png": "png",
      "sample_320x240_clean_2.png": "png",
      "sample_640x480_clean.webp": "webp",
    };
    for (const [name, fmt] of Object.entries(expect)) {
      assert.ok(t.files[name], "missing " + name);
      const item = s.items.find((i) => i.result && i.result.name === name);
      assert.ok(item, "no item mapping to " + name);
      assert.equal(item.result.fmt, fmt, name + " format");
    }
    const s3Map = Object.fromEntries(s.items.map((i) => [i.name, i]));
    assert.equal(s3Map["sample_320x240.bmp"].inFmt, "bmp");
    assert.equal(s3Map["sample_320x240.bmp"].result.name, "sample_320x240_clean.png");
    assert.equal(s3Map["sample_320x240.gif"].inFmt, "gif");
    assert.equal(s3Map["sample_320x240.gif"].result.name, "sample_320x240_clean_1.png");
    assert.equal(s3Map["sample_320x240.tif"].inFmt, "tiff");
    assert.equal(s3Map["sample_320x240.tif"].result.name, "sample_320x240_clean_2.png");
    assert.equal(t.files["sample_320x240_clean_2.png"].length > 100, true);
    console.log("Scenario 3 passed");
  }

  // =============================================================== Scenario 4
  // Presets, EXIF inspector, lightbox, WASM vs native engine, PNG compression.
  {
    const tree = {
      name: "album4",
      files: {
        "orientation6_400x300.jpg": b64("orientation6_400x300.jpg"),
        "landscape_1920x1080.jpg": b64("landscape_1920x1080.jpg"),
        "alpha_500x400.png": b64("alpha_500x400.png"),
        "sample_640x480.webp": b64("sample_640x480.webp"),
        "sample_320x240.tif": b64("sample_320x240.tif"),
      },
    };
    await ev(`window.__installMockPicker(${JSON.stringify(tree)})`);
    await clickButton("#resetBtn");
    let s = await snapshot();
    assert.equal(s.settings.activePreset, "builtin:standard");
    assert.equal(s.suffixValue, "_1920");

    // apply a built-in preset
    await ev(`(() => { const sel = document.getElementById('presetSelect'); sel.value = 'builtin:web'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    s = await snapshot();
    assert.equal(s.settings.format, "webp");
    assert.equal(s.settings.shortEdge, 1600);
    assert.equal(s.settings.quality, 78);
    assert.equal(s.settings.suffix, "_1600");
    assert.equal(s.settings.activePreset, "builtin:web");
    assert.equal(await ev(`document.getElementById('saveIndicator').classList.contains('is-dirty')`), false);

    // save the current settings as a custom preset
    await clickButton("#presetSaveBtn");
    await waitFor(`!document.getElementById('presetForm').hidden`, 3000, "s4 preset form");
    await setInput("#presetName", "测试配方");
    await ev(`document.getElementById('presetForm').requestSubmit()`);
    await waitFor(`window.__imgresizer.settings.activePreset.startsWith('custom:')`, 3000, "s4 custom preset active");
    const customId = (await snapshot()).settings.activePreset;
    assert.equal(await ev(`JSON.parse(localStorage.getItem('imgresizer-web-presets-v1') || '[]').some(p => p.name === '测试配方')`), true, "custom preset persisted");
    assert.equal(await ev(`document.getElementById('presetForm').hidden`), true, "preset form closed after save");

    // tweak a value -> dirty indicator
    await setInput("#qualityRange", "70");
    assert.equal((await snapshot()).settings.quality, 70);
    assert.equal(await ev(`document.getElementById('saveIndicator').classList.contains('is-dirty')`), true, "save indicator marks modified preset");
    assert.equal(await ev(`document.getElementById('presetSaveBtn').classList.contains('is-dirty')`), true);

    // switch presets, then delete the custom one
    await ev(`(() => { const sel = document.getElementById('presetSelect'); sel.value = 'builtin:standard'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    s = await snapshot();
    assert.equal(s.settings.format, "keep");
    assert.equal(s.settings.shortEdge, 1920);
    assert.equal(s.settings.quality, 82);
    assert.equal(s.settings.suffix, "_1920");
    await ev(`(() => { const sel = document.getElementById('presetSelect'); sel.value = ${JSON.stringify(customId)}; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.equal(await ev(`document.getElementById('presetDeleteBtn').disabled`), false);
    await clickButton("#presetDeleteBtn");
    await waitFor(`!JSON.parse(localStorage.getItem('imgresizer-web-presets-v1') || '[]').some(p => p.name === '测试配方')`, 3000, "s4 custom preset deleted");
    assert.equal((await snapshot()).settings.activePreset, "");
    assert.equal(await ev(`document.getElementById('presetSelect').value`), "", "select falls back to unsaved option");

    // scan album4 with default rules at short edge 400
    await clickButton("#resetBtn");
    await setInput("#edgeValue", "400");
    await clickButton("#pickBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'album4' && a.state.items.every(i => i.status !== 'inspecting'); })()`, 25000, "s4 scan");
    await waitFor(`(() => { const s = window.__imgresizer.state; const by = Object.fromEntries(s.items.map(i => [i.name, i])); return s.items.every(i => i.thumbState === 'done' || i.thumbState === 'failed') && by['sample_320x240.tif'].thumbState === 'failed' && s.items.filter(i => i.thumbState === 'done').length === 4; })()`, 15000, "s4 thumbs");
    // thumbnails come from the dedicated worker pool and are cached in IndexedDB
    const thumbStats = await ev(`({ hits: window.__imgresizer.state.thumbHits, misses: window.__imgresizer.state.thumbMisses, pool: window.__imgresizer.thumbPool.size(), cacheInfo: document.getElementById('cacheInfo').textContent })`);
    results.s4Thumbs = thumbStats;
    assert.ok(thumbStats.pool >= 1, "thumbnail worker pool spawned");
    assert.ok(thumbStats.misses >= 4, "thumbnails generated by workers");
    assert.match(thumbStats.cacheInfo, /缩略图缓存：\d/, "thumbnail cache stats shown");
    assert.equal(await ev(`document.getElementById('clearCacheBtn').disabled`), false);

    // EXIF inspector on the orientation-6 fixture
    await ev(`(() => { const cards = [...document.querySelectorAll('#thumbGrid .thumb-card')]; const card = cards.find(c => c.querySelector('.thumb-name').textContent === 'orientation6_400x300.jpg'); card.querySelector('.thumb-frame').click(); })()`);
    await waitFor(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'orientation6_400x300.jpg'); return it && it.exif && it.exif.state === 'done'; })()`, 8000, "s4 exif");
    const exifText = await ev(`document.getElementById('exifBody').textContent`);
    results.s4Exif = exifText.slice(0, 300);
    assert.match(exifText, /方向/);
    assert.match(exifText, /6 · 顺时针旋转 90°/);
    assert.match(exifText, /ImgResizerTest/);
    assert.match(exifText, /FixtureCam/);
    assert.match(exifText, /GPS 位置/);
    assert.match(exifText, /31\.000000/);
    assert.match(await ev(`document.getElementById('exifNote').textContent`), /共 \d+ 项 EXIF 字段/);
    assert.equal(await ev(`document.getElementById('exifToggle').hidden`), false);
    await clickButton("#exifToggle");
    assert.equal(await ev(`document.getElementById('exifBody').classList.contains('is-collapsed')`), true);
    assert.equal(await ev(`document.getElementById('exifToggle').textContent`), "展开");
    await clickButton("#exifToggle");
    assert.equal(await ev(`document.getElementById('exifBody').classList.contains('is-collapsed')`), false);
    await cdp.screenshot(path.join(outDir, "s4-exif.png"));
    // PNG without EXIF shows the friendly "no metadata" message
    await ev(`(() => { const cards = [...document.querySelectorAll('#thumbGrid .thumb-card')]; const card = cards.find(c => c.querySelector('.thumb-name').textContent === 'alpha_500x400.png'); card.querySelector('.thumb-frame').click(); })()`);
    await waitFor(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'alpha_500x400.png'); return it && it.exif && it.exif.state === 'done'; })()`, 8000, "s4 exif png");
    assert.match(await ev(`document.getElementById('exifBody').textContent`), /未发现可读取的 EXIF 元数据/);
    assert.equal(await ev(`document.getElementById('exifToggle').hidden`), true);

    // lightbox: double-click a card
    await ev(`(() => { const cards = [...document.querySelectorAll('#thumbGrid .thumb-card')]; const card = cards.find(c => c.querySelector('.thumb-name').textContent === 'landscape_1920x1080.jpg'); card.querySelector('.thumb-frame').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); })()`);
    await waitFor(`(() => { const img = document.getElementById('lbImg'); return !document.getElementById('lightbox').hidden && !img.hidden && img.complete && img.naturalWidth > 0; })()`, 10000, "s4 lightbox open");
    let lbState = await ev(`(() => { const g = (id) => document.getElementById(id); const img = g('lbImg'); const vp = g('lbViewport').getBoundingClientRect(); const r = img.getBoundingClientRect(); return { name: g('lbName').textContent, no: g('lbNo').textContent, meta: g('lbMeta').textContent, zoom: g('lbZoomLabel').textContent, compareHidden: g('lbCompare').hidden, select: g('lbSelectBtn').textContent, fits: r.left >= vp.left - 1 && r.right <= vp.right + 1 && r.top >= vp.top - 1 && r.bottom <= vp.bottom + 1, ratio: r.width / r.height, caption: g('lbCaption').textContent }; })()`);
    results.s4Lightbox = lbState;
    assert.equal(lbState.name, "landscape_1920x1080.jpg");
    assert.equal(lbState.no, "02 / 05");
    assert.match(lbState.meta, /1920 × 1080/);
    assert.match(lbState.meta, /JPG/);
    assert.equal(lbState.zoom, "适应");
    assert.equal(lbState.compareHidden, true, "compare toggle hidden before any output exists");
    assert.equal(lbState.select, "取消勾选");
    assert.equal(lbState.fits, true, "lightbox image must fit inside the viewport");
    assert.ok(Math.abs(lbState.ratio - 16 / 9) < 0.05, "lightbox keeps aspect ratio, got " + lbState.ratio);
    assert.match(lbState.caption, /1920×1080 → 711×400/);
    await cdp.screenshot(path.join(outDir, "s4-lightbox.png"));

    // real pointer interaction: a single click on the photo must NOT close the
    // lightbox (pointer capture regression); double-click toggles 100% / fit.
    const lbGeo = await ev(`(() => { const img = document.getElementById('lbImg'); const vp = document.getElementById('lbViewport'); const ir = img.getBoundingClientRect(); const vr = vp.getBoundingClientRect(); const bx = Math.round(vr.left + 12), by = Math.round(vr.top + 14); return { ix: Math.round(ir.left + ir.width / 2), iy: Math.round(ir.top + ir.height / 2), bx, by, backdropFree: !(bx >= ir.left && bx <= ir.right && by >= ir.top && by <= ir.bottom) }; })()`);
    assert.equal(lbGeo.backdropFree, true, "test backdrop point must lie outside the image");
    await mouseClick(lbGeo.ix, lbGeo.iy);
    await sleep(200);
    assert.equal(await ev(`document.getElementById('lightbox').hidden`), false, "single click on the photo must not close the lightbox");
    await mouseDblClick(lbGeo.ix, lbGeo.iy);
    await waitFor(`document.getElementById('lbZoomLabel').textContent === '100%'`, 3000, "s4 dblclick to 100%");
    await sleep(120);
    assert.equal(await ev(`document.getElementById('lightbox').hidden`), false, "lightbox stays open after double click");
    await mouseDblClick(lbGeo.ix, lbGeo.iy);
    await waitFor(`document.getElementById('lbZoomLabel').textContent === '适应'`, 3000, "s4 dblclick back to fit");

    // zoom controls
    await clickButton("#lbZoom100");
    assert.equal(await ev(`document.getElementById('lbZoomLabel').textContent`), "100%");
    await clickButton("#lbZoomIn");
    assert.equal(await ev(`document.getElementById('lbZoomLabel').textContent`), "125%");
    await clickButton("#lbZoomOut");
    await clickButton("#lbZoomOut");
    assert.equal(await ev(`document.getElementById('lbZoomLabel').textContent`), "80%");
    await clickButton("#lbZoomFit");
    assert.equal(await ev(`document.getElementById('lbZoomLabel').textContent`), "适应");

    // keyboard navigation
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await waitFor(`document.getElementById('lbName').textContent === 'orientation6_400x300.jpg'`, 6000, "s4 lightbox next");
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
    await waitFor(`document.getElementById('lbName').textContent === 'landscape_1920x1080.jpg'`, 6000, "s4 lightbox prev");

    // select toggle inside the lightbox
    await clickButton("#lbSelectBtn");
    assert.equal(await ev(`window.__imgresizer.state.items.find(i => i.name === 'landscape_1920x1080.jpg').selected`), false);
    assert.equal(await ev(`document.getElementById('lbSelectBtn').textContent`), "勾选此图");
    await clickButton("#lbSelectBtn");
    assert.equal(await ev(`window.__imgresizer.state.items.find(i => i.name === 'landscape_1920x1080.jpg').selected`), true);
    assert.equal(await ev(`document.getElementById('lbSelectBtn').textContent`), "取消勾选");

    // dragging pans the zoomed image and must not be mistaken for a backdrop click
    await clickButton("#lbZoom100");
    const beforeDrag = await ev(`document.getElementById('lbImg').style.transform`);
    const dragGeo = await ev(`(() => { const r = document.getElementById('lbImg').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    await mouseDrag(dragGeo.x, dragGeo.y, dragGeo.x - 80, dragGeo.y - 50);
    await sleep(180);
    const afterDrag = await ev(`document.getElementById('lbImg').style.transform`);
    assert.notEqual(afterDrag, beforeDrag, "dragging should pan the image");
    assert.equal(await ev(`document.getElementById('lightbox').hidden`), false, "drag must not close the lightbox");
    await clickButton("#lbZoomFit");
    await sleep(320); // let the fit animation settle before clicking the backdrop
    // a real click on the empty backdrop closes the lightbox
    await mouseClick(lbGeo.bx, lbGeo.by);
    await waitFor(`document.getElementById('lightbox').hidden`, 3000, "s4 backdrop click closes lightbox");

    // TIFF gets an explicit placeholder instead of a broken image
    await ev(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'sample_320x240.tif'); window.__imgresizer.openLightbox(it.id); })()`);
    await waitFor(`!document.getElementById('lbPlaceholder').hidden`, 6000, "s4 lightbox tiff placeholder");
    assert.match(await ev(`document.getElementById('lbPlaceholder').textContent`), /无法在浏览器中预览/);
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(`document.getElementById('lightbox').hidden`, 3000, "s4 lightbox esc close");

    // --- engine: WASM Lanczos3
    await clickButton('#engineSeg button[data-engine="wasm"]');
    s = await snapshot();
    assert.equal(s.settings.engine, "wasm");
    assert.match(await ev(`document.getElementById('engineHint').textContent`), /WASM/);
    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 40000, "s4 wasm run");
    s = await snapshot();
    assert.equal(s.summaryStamp, "完成");
    assert.equal(s.items.filter((i) => i.status === "done").length, 5);
    const enginesWasm = await ev(`window.__imgresizer.state.items.filter(i => i.selectable).map(i => i.result.meta.engine)`);
    assert.deepEqual(enginesWasm, ["wasm", "wasm", "wasm", "wasm", "wasm"], "engine=wasm must not use native codecs");
    let t = await dumpTree();
    for (const n of ["alpha_500x400_400.png", "landscape_1920x1080_400.jpg", "orientation6_400x300_400.jpg", "sample_320x240_400.png", "sample_640x480_400.webp"]) {
      assert.ok(t.files[n], "missing wasm output " + n);
    }
    saveOut("s4w", t);

    // --- engine: auto (native first) + PNG compression "best"
    await clickButton('#engineSeg button[data-engine="auto"]');
    await clickButton('#formatSeg button[data-format="png"]');
    s = await snapshot();
    assert.equal(s.settings.engine, "auto");
    assert.equal(s.settings.format, "png");
    assert.equal(await ev(`document.getElementById('pngRow').hidden`), false, "png compression row visible for png output");
    await ev(`(() => { const el = document.getElementById('pngCompression'); el.value = 'best'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.equal((await snapshot()).settings.pngCompression, "best");
    assert.equal(await ev(`JSON.parse(localStorage.getItem('imgresizer-web-settings-v1')).pngCompression`), "best", "png compression saved");
    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 40000, "s4 auto run");
    s = await snapshot();
    assert.equal(s.summaryStamp, "完成");
    assert.equal(s.items.filter((i) => i.status === "done").length, 5);
    const enginesAuto = await ev(`window.__imgresizer.state.items.filter(i => i.selectable).map(i => ({ name: i.name, engine: i.result.meta.engine, fmt: i.result.meta.format_out, out: i.result.name }))`);
    results.s4Engines = enginesAuto;
    assert.equal(enginesAuto.find((e) => e.name === "sample_320x240.tif").engine, "wasm", "TIFF falls back to WASM");
    for (const name of ["landscape_1920x1080.jpg", "alpha_500x400.png", "sample_640x480.webp", "orientation6_400x300.jpg"]) {
      assert.equal(enginesAuto.find((e) => e.name === name).engine, "wasm", name + " must use WASM when an explicit PNG compression level is selected");
      assert.equal(enginesAuto.find((e) => e.name === name).fmt, "png");
    }
    t = await dumpTree();
    for (const n of ["alpha_500x400_400_1.png", "landscape_1920x1080_400.png", "orientation6_400x300_400.png", "sample_320x240_400_1.png", "sample_640x480_400.png"]) {
      assert.ok(t.files[n], "missing auto/png output " + n);
    }
    saveOut("s4", t);
    await cdp.screenshot(path.join(outDir, "s4-done.png"));

    // lightbox compare: original vs output result (read back from the written file handle)
    await ev(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'landscape_1920x1080.jpg'); window.__imgresizer.openLightbox(it.id); })()`);
    await waitFor(`(() => { const img = document.getElementById('lbImg'); return !document.getElementById('lightbox').hidden && !img.hidden && img.complete && img.naturalWidth > 0; })()`, 8000, "s4 lightbox reopen");
    assert.equal(await ev(`document.getElementById('lbCompare').hidden`), false, "compare toggle visible once output exists");
    await ev(`document.querySelector('#lbCompare button[data-lb-src="out"]').click()`);
    await waitFor(`(() => { const img = document.getElementById('lbImg'); return !img.hidden && img.complete && img.naturalWidth === 711 && document.querySelector('#lbCompare button[data-lb-src="out"]').classList.contains('active'); })()`, 8000, "s4 lightbox output view");
    const outView = await ev(`({ cap: document.getElementById('lbCaption').textContent, h: document.getElementById('lbImg').naturalHeight, label: document.getElementById('lbZoomLabel').textContent })`);
    assert.match(outView.cap, /输出 landscape_1920x1080_400\.png/);
    assert.equal(outView.h, 400);
    assert.equal(outView.label, "适应");
    await clickButton("#lbClose");
    await waitFor(`document.getElementById('lightbox').hidden`, 3000, "s4 lightbox close");

    // With PNG compression back at "default", auto must use the native codecs.
    await ev(`(() => { const el = document.getElementById('pngCompression'); el.value = 'default'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 40000, "s4 native run");
    const enginesNative = await ev(`window.__imgresizer.state.items.filter(i => i.selectable).map(i => ({ name: i.name, engine: i.result.meta.engine }))`);
    results.s4NativeEngines = enginesNative;
    for (const name of ["landscape_1920x1080.jpg", "alpha_500x400.png", "sample_640x480.webp", "orientation6_400x300.jpg"]) {
      assert.equal(enginesNative.find((e) => e.name === name).engine, "native", name + " should use native codecs with default PNG compression");
    }
    console.log("Scenario 4 passed");
  }

  // =============================================================== Scenario 5
  // Import mode (no directory write-back): import -> process -> ZIP export.
  {
    await cdp.reload(1600);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s5 reload");
    await clickButton("#resetBtn");
    await setInput("#edgeValue", "400");
    await clickButton("#importModeBtn");
    assert.equal(await ev(`window.__imgresizer.state.importMode`), true);
    assert.equal(await ev(`document.getElementById('importModeActions').hidden`), false);
    assert.equal(await ev(`document.getElementById('dirModeActions').hidden`), true);
    assert.equal(await ev(`document.getElementById('compatWarning').hidden`), false);
    assert.match(await ev(`document.getElementById('emptyTitle').textContent`), /挑选图片/);
    await cdp.screenshot(path.join(outDir, "s5-import-empty.png"));

    await importFixtureFiles([
      ["landscape_1920x1080.jpg", b64("landscape_1920x1080.jpg"), "image/jpeg"],
      ["alpha_500x400.png", b64("alpha_500x400.png"), "image/png"],
      ["small_300x200.jpg", b64("small_300x200.jpg"), "image/jpeg"],
      ["sample_640x480.webp", b64("sample_640x480.webp"), "image/webp"],
    ]);
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.items.length === 4 && a.state.items.every(i => i.status !== 'inspecting'); })()`, 20000, "s5 import scan");
    let s = await snapshot();
    assert.equal(s.folder, "导入的图片");
    assert.equal(s.items.length, 4);
    assert.equal(s.items.filter((i) => i.selectable && i.selected).length, 4);
    assert.equal(await ev(`document.getElementById('changeFolderBtn').textContent`), "重新导入");
    assert.equal(s.gridHidden, false);
    await waitFor(`window.__imgresizer.state.items.every(i => i.thumbState === 'done')`, 12000, "s5 thumbs");

    await clickButton("#startBtn");
    await waitFor(summaryShownExpr, 30000, "s5 run");
    s = await snapshot();
    results.s5Run = s;
    assert.equal(s.summaryStamp, "完成");
    assert.equal(s.items.filter((i) => i.status === "done").length, 4);
    assert.match(s.summaryText, /成功处理 4 张图片/);
    assert.match(s.summaryText, /ZIP/);
    assert.equal(s.progressHidden, true);
    const importRes = await ev(`window.__imgresizer.state.items.map(i => ({ name: i.name, out: i.result.name, w: i.result.meta.width_out, h: i.result.meta.height_out, fmt: i.result.meta.format_out, engine: i.result.meta.engine, blob: !!(i.result.blob && i.result.blob.size > 100) }))`);
    results.s5Results = importRes;
    const byName = Object.fromEntries(importRes.map((r) => [r.name, r]));
    assert.deepEqual([byName["landscape_1920x1080.jpg"].out, byName["landscape_1920x1080.jpg"].w, byName["landscape_1920x1080.jpg"].h], ["landscape_1920x1080_400.jpg", 711, 400]);
    assert.deepEqual([byName["alpha_500x400.png"].out, byName["alpha_500x400.png"].fmt], ["alpha_500x400_400.png", "png"]);
    assert.deepEqual([byName["small_300x200.jpg"].out, byName["small_300x200.jpg"].w, byName["small_300x200.jpg"].h], ["small_300x200_400.jpg", 300, 200]);
    assert.deepEqual([byName["sample_640x480.webp"].out, byName["sample_640x480.webp"].w, byName["sample_640x480.webp"].h], ["sample_640x480_400.webp", 533, 400]);
    for (const r of importRes) assert.equal(r.blob, true, r.name + " keeps an in-memory blob for export");
    assert.equal(await ev(`document.getElementById('summaryActions').hidden`), false, "ZIP actions visible in summary");
    assert.equal(await ev(`document.getElementById('exportZipBtn').disabled`), false);

    // build the ZIP through the same function the button uses and dump it for Pillow/zipfile checks
    const zipB64 = await ev(`(async () => { const blob = await window.__imgresizer.buildZipBlob(window.__imgresizer.state.items); const u8 = new Uint8Array(await blob.arrayBuffer()); let s = ''; const chunk = 0x8000; for (let i = 0; i < u8.length; i += chunk) s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk)); return btoa(s); })()`);
    fs.writeFileSync(path.join(outDir, "s5-export.zip"), Buffer.from(zipB64, "base64"));
    // clicking the button runs the full path (zip + <a download> + toast)
    await clickButton("#exportZipBtn");
    await waitFor(`[...document.querySelectorAll('#toasts .toast')].some(t => /已导出 ZIP/.test(t.textContent))`, 8000, "s5 zip toast");

    // lightbox compare uses the in-memory blob in import mode
    await ev(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'landscape_1920x1080.jpg'); window.__imgresizer.openLightbox(it.id); })()`);
    await waitFor(`(() => { const img = document.getElementById('lbImg'); return !document.getElementById('lightbox').hidden && !img.hidden && img.complete && img.naturalWidth > 0; })()`, 8000, "s5 lightbox orig");
    assert.equal(await ev(`document.getElementById('lbCompare').hidden`), false);
    await ev(`document.querySelector('#lbCompare button[data-lb-src="out"]').click()`);
    await waitFor(`(() => { const img = document.getElementById('lbImg'); const cap = document.getElementById('lbCaption').textContent; return !img.hidden && img.complete && img.naturalWidth === 711 && /输出/.test(cap) && document.querySelector('#lbCompare button[data-lb-src="out"]').classList.contains('active'); })()`, 8000, "s5 lightbox out");
    const outInfo = await ev(`({ cap: document.getElementById('lbCaption').textContent, h: document.getElementById('lbImg').naturalHeight })`);
    assert.match(outInfo.cap, /landscape_1920x1080_400\.jpg/);
    assert.equal(outInfo.h, 400);
    await clickButton("#lbClose");
    await waitFor(`document.getElementById('lightbox').hidden`, 3000, "s5 lightbox close");
    await cdp.screenshot(path.join(outDir, "s5-import-done.png"));
    console.log("Scenario 5 passed");
  }

  // =============================================================== Scenario 6
  // Mobile layout: bottom bar, sheets, import flow, lightbox fit.
  {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.reload(1800);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s6 reload");
    await sleep(400);
    let m = await ev(`(() => { const g = (id) => document.getElementById(id); const sp = g('settingsPanel'); const cs = getComputedStyle(sp); const rect = sp.getBoundingClientRect(); return { barHidden: g('mobileBar').hidden, barBottom: g('mobileBar').getBoundingClientRect().bottom, innerW: innerWidth, innerH: innerHeight, sheetVis: cs.visibility, sheetOpen: sp.classList.contains('is-open'), scrollW: document.documentElement.scrollWidth, emptyHidden: g('emptyState').hidden, startDisabled: g('mobileStartBtn').disabled }; })()`);
    results.s6Empty = m;
    assert.equal(m.barHidden, false, "mobile bar visible on narrow screens");
    assert.ok(m.barBottom <= m.innerH + 1, "mobile bar sits inside the viewport");
    assert.equal(m.sheetVis, "hidden", "settings sheet is off-canvas by default");
    assert.equal(m.sheetOpen, false);
    assert.ok(m.scrollW <= m.innerW + 1, "no horizontal overflow on mobile (" + m.scrollW + " > " + m.innerW + ")");
    assert.equal(m.emptyHidden, false);
    await cdp.screenshot(path.join(outDir, "s6-mobile-empty.png"));

    // open settings sheet from the mobile bar
    await clickButton("#mobileSettingsBtn");
    await waitFor(`document.getElementById('settingsPanel').classList.contains('is-open')`, 3000, "s6 settings sheet");
    await sleep(350);
    m = await ev(`(() => { const sp = document.getElementById('settingsPanel'); const r = sp.getBoundingClientRect(); const btn = document.getElementById('startBtn').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, width: r.width, innerH: innerHeight, innerW: innerWidth, btnBottom: btn.bottom, backdropHidden: document.getElementById('sheetBackdrop').hidden, bodyClass: document.body.classList.contains('sheet-open'), vis: getComputedStyle(sp).visibility }; })()`);
    results.s6Sheet = m;
    assert.equal(m.backdropHidden, false);
    assert.equal(m.bodyClass, true);
    assert.equal(m.vis, "visible");
    assert.ok(m.top >= -1 && m.bottom <= m.innerH + 1, "settings sheet inside viewport: " + JSON.stringify(m));
    assert.ok(m.left >= -1 && m.width <= m.innerW + 1, "settings sheet spans the mobile width");
    assert.ok(m.btnBottom <= m.innerH + 1, "start button reachable inside the sheet");
    await cdp.screenshot(path.join(outDir, "s6-mobile-settings.png"));

    // change a setting inside the sheet
    await ev(`document.querySelector('#edgeChips button[data-val="1080"]').click()`);
    assert.equal((await snapshot()).settings.shortEdge, 1080);
    // close via backdrop
    await ev(`document.getElementById('sheetBackdrop').click()`);
    await waitFor(`!document.getElementById('settingsPanel').classList.contains('is-open') && document.getElementById('sheetBackdrop').hidden`, 3000, "s6 sheet close");
    assert.equal(await ev(`document.body.classList.contains('sheet-open')`), false);

    // import two images and run from the mobile bar
    await importFixtureFiles([
      ["orientation6_400x300.jpg", b64("orientation6_400x300.jpg"), "image/jpeg"],
      ["small_300x200.jpg", b64("small_300x200.jpg"), "image/jpeg"],
    ]);
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.items.length === 2 && a.state.items.every(i => i.status !== 'inspecting'); })()`, 15000, "s6 import");
    await waitFor(`window.__imgresizer.state.items.every(i => i.thumbState === 'done')`, 12000, "s6 thumbs");
    await sleep(300);
    m = await ev(`(() => { const g = (id) => document.getElementById(id); return { startDisabled: g('mobileStartBtn').disabled, startCount: g('mobileStartCount').textContent, exportHidden: g('mobileExportBtn').hidden, scrollW: document.documentElement.scrollWidth, innerW: innerWidth }; })()`);
    assert.equal(m.startDisabled, false);
    assert.equal(m.startCount, "2");
    assert.equal(m.exportHidden, true, "export button hidden before processing");
    assert.ok(m.scrollW <= m.innerW + 1, "no horizontal overflow with items");
    await cdp.screenshot(path.join(outDir, "s6-mobile-grid.png"));

    // inspector sheet from the mobile bar
    await ev(`document.querySelector('#thumbGrid .thumb-card .thumb-frame').click()`);
    await sleep(200);
    assert.equal(await ev(`document.getElementById('mobileInfoBtn').disabled`), false);
    await clickButton("#mobileInfoBtn");
    await waitFor(`document.getElementById('inspectorPanel').classList.contains('is-open')`, 3000, "s6 inspector sheet");
    await waitFor(`(() => { const img = document.getElementById('previewImg'); return !img.hidden && img.complete && img.naturalWidth > 0; })()`, 8000, "s6 inspector preview");
    await sleep(350);
    m = await ev(`(() => { const r = document.getElementById('inspectorPanel').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, innerH: innerHeight, exif: document.getElementById('exifBody').textContent.slice(0, 60) }; })()`);
    assert.ok(m.top >= -1 && m.bottom <= m.innerH + 1, "inspector sheet inside viewport: " + JSON.stringify(m));
    await cdp.screenshot(path.join(outDir, "s6-mobile-inspector.png"));
    await clickButton("#inspectorSheetClose");
    await waitFor(`!document.getElementById('inspectorPanel').classList.contains('is-open')`, 3000, "s6 inspector close");

    // process from the mobile bar
    await clickButton("#mobileStartBtn");
    await waitFor(summaryShownExpr, 30000, "s6 run");
    const s = await snapshot();
    results.s6Run = s;
    assert.equal(s.summaryStamp, "完成");
    assert.equal(s.items.filter((i) => i.status === "done").length, 2);
    assert.equal(await ev(`document.getElementById('mobileExportBtn').hidden`), false, "export button appears after processing");
    assert.equal(await ev(`document.getElementById('mobileExportCount').textContent`), "2");
    await cdp.screenshot(path.join(outDir, "s6-mobile-done.png"));

    // lightbox on mobile: oriented image fits inside the viewport
    await ev(`(() => { const it = window.__imgresizer.state.items.find(i => i.name === 'orientation6_400x300.jpg'); window.__imgresizer.openLightbox(it.id); })()`);
    await waitFor(`(() => { const img = document.getElementById('lbImg'); return !document.getElementById('lightbox').hidden && !img.hidden && img.complete && img.naturalWidth > 0; })()`, 8000, "s6 lightbox");
    await sleep(250);
    m = await ev(`(() => { const img = document.getElementById('lbImg'); const vp = document.getElementById('lbViewport').getBoundingClientRect(); const r = img.getBoundingClientRect(); return { fits: r.left >= vp.left - 1 && r.right <= vp.right + 1 && r.top >= vp.top - 1 && r.bottom <= vp.bottom + 1, ratio: r.width / r.height, rw: Math.round(r.width), rh: Math.round(r.height), vpW: Math.round(vp.width), vpH: Math.round(vp.height), scrollW: document.documentElement.scrollWidth, innerW: innerWidth, lbW: Math.round(document.getElementById('lightbox').getBoundingClientRect().width), innerH: innerHeight, lbH: Math.round(document.getElementById('lightbox').getBoundingClientRect().height) }; })()`);
    results.s6Lightbox = m;
    assert.equal(m.fits, true, "mobile lightbox image fits viewport: " + JSON.stringify(m));
    assert.ok(Math.abs(m.ratio - 300 / 400) < 0.05, "mobile lightbox keeps oriented 300x400 aspect, got " + m.ratio);
    assert.ok(m.lbW <= m.innerW + 1 && m.lbH <= m.innerH + 1, "lightbox overlay fits the mobile viewport");
    await cdp.screenshot(path.join(outDir, "s6-mobile-lightbox.png"));
    await clickButton("#lbClose");
    await waitFor(`document.getElementById('lightbox').hidden`, 3000, "s6 lightbox close");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    console.log("Scenario 6 passed");
  }

  // =============================================================== Scenario 7
  // Mid-width desktop (1100px): inspector column is collapsed; the lightbox
  // "EXIF 信息" button slides the inspector in as a right-side drawer.
  {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 768, deviceScaleFactor: 1, mobile: false });
    await cdp.reload(1600);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s7 reload");
    await clickButton("#resetBtn");
    await clickButton("#importModeBtn");
    await importFixtureFiles([["orientation6_400x300.jpg", b64("orientation6_400x300.jpg"), "image/jpeg"]]);
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.items.length === 1 && a.state.items[0].status !== 'inspecting'; })()`, 15000, "s7 import");
    assert.equal(await ev(`getComputedStyle(document.getElementById('inspectorPanel')).display`), "none", "inspector column collapsed at 1100px");
    assert.equal(await ev(`document.getElementById('mobileBar').hidden`), true, "mobile bar hidden at 1100px");
    await ev(`(() => { window.__imgresizer.openLightbox(window.__imgresizer.state.items[0].id); })()`);
    await waitFor(`(() => { const img = document.getElementById('lbImg'); return !document.getElementById('lightbox').hidden && !img.hidden && img.complete && img.naturalWidth > 0; })()`, 8000, "s7 lightbox");
    await clickButton("#lbInfoBtn");
    await waitFor(`(() => { const p = document.getElementById('inspectorPanel'); const r = p.getBoundingClientRect(); return document.getElementById('lightbox').hidden && p.classList.contains('is-open') && getComputedStyle(p).display !== 'none' && r.width > 200 && r.right <= innerWidth + 1 && r.left >= 0; })()`, 5000, "s7 inspector drawer");
    assert.equal(await ev(`document.getElementById('sheetBackdrop').hidden`), false);
    await waitFor(`(() => { const it = window.__imgresizer.state.items[0]; return it.exif && it.exif.state === 'done'; })()`, 8000, "s7 exif");
    assert.match(await ev(`document.getElementById('exifBody').textContent`), /顺时针旋转 90°/);
    await cdp.screenshot(path.join(outDir, "s7-drawer.png"));
    await ev(`document.getElementById('sheetBackdrop').click()`);
    await waitFor(`!document.getElementById('inspectorPanel').classList.contains('is-open')`, 3000, "s7 drawer close");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    console.log("Scenario 7 passed");
  }

  // =============================================================== Scenario 8
  // Persistent caches: image info (inspect) + thumbnails across reloads,
  // cross-folder isolation, mtime invalidation, maintenance & clear.
  {
    const padBytes = (b64s, targetLen) => {
      const buf = Buffer.from(b64s, "base64");
      assert.ok(buf.length <= targetLen, "fixture longer than padding target");
      return Buffer.concat([buf, Buffer.alloc(targetLen - buf.length)]).toString("base64");
    };
    const o6 = b64("orientation6_400x300.jpg");
    const o6len = f("orientation6_400x300.jpg").length;
    assert.ok(f("orientation1_400x300.jpg").length < o6len, "fixture sizes assumed for padding trick");
    // Same byte length as orientation6_400x300.jpg (4760 B) but still a 400x300 landscape JPEG.
    const landscapePadded = padBytes(b64("orientation1_400x300.jpg"), o6len);

    await cdp.reload(1600);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s8 reload 1");
    await ev(`window.__imgresizer.clearThumbCache()`);
    await cdp.reload(1600);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s8 reload 2");
    await clickButton("#resetBtn");
    await cdp.evaluate(fs.readFileSync(path.join(root, "tests/mock-fs.js"), "utf8"));

    const treeA = {
      name: "cacheA",
      files: {
        "landscape_1920x1080.jpg": b64("landscape_1920x1080.jpg"),
        "orientation6_400x300.jpg": o6,
        "broken.jpg": textB64("not an image"),
      },
    };
    await ev(`window.__installMockPicker(${JSON.stringify(treeA)})`);
    await setInput("#edgeValue", "400");
    await clickButton("#pickBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'cacheA' && a.state.items.every(i => i.status !== 'inspecting'); })()`, 25000, "s8 scan cacheA");
    await waitFor(`(() => { const s = window.__imgresizer.state; const by = Object.fromEntries(s.items.map(i => [i.name, i])); return by['landscape_1920x1080.jpg'].thumbState === 'done' && by['orientation6_400x300.jpg'].thumbState === 'done'; })()`, 15000, "s8 thumbs cacheA");
    let st = await ev(`({ inspectHits: window.__imgresizer.state.inspectHits, inspectMisses: window.__imgresizer.state.inspectMisses, thumbHits: window.__imgresizer.state.thumbHits, thumbMisses: window.__imgresizer.state.thumbMisses, cacheInfo: document.getElementById('cacheInfo').textContent, cache: window.__imgresizer.cacheStats })`);
    results.s8Cold = st;
    assert.equal(st.inspectMisses, 3, "first scan inspects all three files");
    assert.equal(st.inspectHits, 0);
    assert.equal(st.thumbMisses, 2);
    assert.equal(st.thumbHits, 0);
    assert.match(st.cacheInfo, /信息 3 条/, "image-info cache count shown");

    // reload: the same folder must come from cache — no re-inspect, no re-thumbnail
    await cdp.reload(1600);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s8 reload 3");
    await clickButton("#resetBtn");
    await cdp.evaluate(fs.readFileSync(path.join(root, "tests/mock-fs.js"), "utf8"));
    await ev(`window.__installMockPicker(${JSON.stringify(treeA)})`);
    await setInput("#edgeValue", "400");
    await clickButton("#pickBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'cacheA' && a.state.items.every(i => i.status !== 'inspecting'); })()`, 25000, "s8 rescan cacheA");
    await waitFor(`(() => { const s = window.__imgresizer.state; const by = Object.fromEntries(s.items.map(i => [i.name, i])); return by['landscape_1920x1080.jpg'].thumbState === 'done' && by['orientation6_400x300.jpg'].thumbState === 'done'; })()`, 12000, "s8 thumbs cacheA hit");
    st = await ev(`({ inspectHits: window.__imgresizer.state.inspectHits, inspectMisses: window.__imgresizer.state.inspectMisses, thumbHits: window.__imgresizer.state.thumbHits, thumbMisses: window.__imgresizer.state.thumbMisses, brokenStatus: window.__imgresizer.state.items.find(i => i.name === 'broken.jpg').status, selected: window.__imgresizer.state.items.filter(i => i.selected).length, cardImgs: [...document.querySelectorAll('#thumbGrid .thumb-img')].filter(im => !im.hidden && im.complete && im.naturalWidth > 0).length })`);
    results.s8Warm = st;
    assert.equal(st.inspectHits, 3, "second open reuses cached image info");
    assert.equal(st.inspectMisses, 0, "no file header re-read when the info cache is warm");
    assert.equal(st.thumbHits, 2, "thumbnails served from IndexedDB cache");
    assert.equal(st.thumbMisses, 0, "no thumbnail recomputation when the cache is warm");
    assert.equal(st.brokenStatus, "error", "cached error state still marks the broken file");
    assert.equal(st.selected, 2, "cached inspect results still auto-select readable images");
    assert.equal(st.cardImgs, 2, "cached thumbnails render as images");

    // cross-folder isolation: same name / same size / same mtime in two folders
    const treeDupA = { name: "dupA", files: { "same.jpg": o6 } };
    const treeDupB = { name: "dupB", files: { "same.jpg": landscapePadded } };
    await ev(`window.__installMockPicker(${JSON.stringify(treeDupA)})`);
    await clickButton("#changeFolderBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'dupA' && a.state.items.length === 1 && a.state.items[0].status !== 'inspecting'; })()`, 25000, "s8 dupA scan");
    await waitFor(`(() => { const s = window.__imgresizer.state; const im = document.querySelector('#thumbGrid .thumb-img'); return s.items[0].thumbState === 'done' && im && !im.hidden && im.complete && im.naturalWidth > 0; })()`, 12000, "s8 dupA thumb");
    const dupA = await ev(`(() => { const im = document.querySelector('#thumbGrid .thumb-img'); const it = window.__imgresizer.state.items[0]; return { tw: im.naturalWidth, th: im.naturalHeight, w: it.meta.width, h: it.meta.height, miss: window.__imgresizer.state.thumbMisses, imiss: window.__imgresizer.state.inspectMisses }; })()`);
    assert.deepEqual([dupA.w, dupA.h], [300, 400], "dupA is portrait 300x400");
    assert.ok(dupA.th > dupA.tw, "dupA thumbnail must be portrait, got " + dupA.tw + "x" + dupA.th);
    assert.equal(dupA.miss, 1);
    assert.equal(dupA.imiss, 1);
    await ev(`window.__installMockPicker(${JSON.stringify(treeDupB)})`);
    await clickButton("#changeFolderBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'dupB' && a.state.items.length === 1 && a.state.items[0].status !== 'inspecting'; })()`, 25000, "s8 dupB scan");
    await waitFor(`(() => { const s = window.__imgresizer.state; const im = document.querySelector('#thumbGrid .thumb-img'); return s.items[0].thumbState === 'done' && im && !im.hidden && im.complete && im.naturalWidth > 0; })()`, 12000, "s8 dupB thumb");
    const dupB = await ev(`(() => { const im = document.querySelector('#thumbGrid .thumb-img'); const it = window.__imgresizer.state.items[0]; return { tw: im.naturalWidth, th: im.naturalHeight, w: it.meta.width, h: it.meta.height, miss: window.__imgresizer.state.thumbMisses, imiss: window.__imgresizer.state.inspectMisses }; })()`);
    assert.deepEqual([dupB.w, dupB.h], [400, 300], "dupB is landscape 400x300");
    assert.ok(dupB.tw > dupB.th, "dupB thumbnail must be landscape (no cross-folder cache collision), got " + dupB.tw + "x" + dupB.th);
    assert.equal(dupB.miss, 2, "dupB thumbnail is a fresh miss");
    assert.equal(dupB.imiss, 2, "dupB image info is a fresh miss");

    // mtime invalidation: same folder/name/size, different lastModified -> fresh decode
    const T1 = 1700000000000, T2 = 1700000100000;
    await ev(`window.__installMockPicker(${JSON.stringify({ name: "modA", files: { "pic.jpg": { b64: landscapePadded, mtime: T1 } } })})`);
    await clickButton("#changeFolderBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'modA' && a.state.items.length === 1 && a.state.items[0].status !== 'inspecting'; })()`, 25000, "s8 modA scan 1");
    await waitFor(`(() => { const s = window.__imgresizer.state; const im = document.querySelector('#thumbGrid .thumb-img'); return s.items[0].thumbState === 'done' && im && !im.hidden && im.complete && im.naturalWidth > 0; })()`, 12000, "s8 modA thumb 1");
    const mod1 = await ev(`(() => { const im = document.querySelector('#thumbGrid .thumb-img'); return { tw: im.naturalWidth, th: im.naturalHeight, miss: window.__imgresizer.state.thumbMisses, imiss: window.__imgresizer.state.inspectMisses }; })()`);
    assert.ok(mod1.tw > mod1.th, "modA v1 is landscape");
    assert.equal(mod1.miss, 3);
    assert.equal(mod1.imiss, 3);
    await ev(`window.__installMockPicker(${JSON.stringify({ name: "modA", files: { "pic.jpg": { b64: o6, mtime: T2 } } })})`);
    await clickButton("#changeFolderBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'modA' && a.state.items.length === 1 && a.state.items[0].status !== 'inspecting'; })()`, 25000, "s8 modA scan 2");
    await waitFor(`(() => { const s = window.__imgresizer.state; const im = document.querySelector('#thumbGrid .thumb-img'); return s.items[0].thumbState === 'done' && im && !im.hidden && im.complete && im.naturalWidth > 0; })()`, 12000, "s8 modA thumb 2");
    const mod2 = await ev(`(() => { const im = document.querySelector('#thumbGrid .thumb-img'); const it = window.__imgresizer.state.items[0]; return { tw: im.naturalWidth, th: im.naturalHeight, w: it.meta.width, h: it.meta.height, miss: window.__imgresizer.state.thumbMisses, imiss: window.__imgresizer.state.inspectMisses }; })()`);
    assert.deepEqual([mod2.w, mod2.h], [300, 400], "modified file re-inspected with new dims");
    assert.ok(mod2.th > mod2.tw, "modified file thumbnail refreshed (portrait)");
    assert.equal(mod2.miss, 4, "mtime change invalidates thumbnail cache");
    assert.equal(mod2.imiss, 4, "mtime change invalidates image-info cache");

    // seed legacy-version + 100-day-idle entries; reload triggers maintenance
    await ev(`(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open("imgresizer-web"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const old = Date.now() - 100 * 24 * 3600 * 1000;
      await new Promise((res, rej) => {
        const tx = db.transaction(["thumbs", "meta", "exif"], "readwrite");
        tx.objectStore("thumbs").put({ key: "legacy-key", blob: new Blob(["x"]), bytes: 1, lastUsed: Date.now() }, "legacy-key");
        tx.objectStore("thumbs").put({ key: "t2|dir:old|x.jpg|1|1|240", blob: new Blob(["xx"]), bytes: 2, lastUsed: old }, "t2|dir:old|x.jpg|1|1|240");
        tx.objectStore("meta").put({ key: "old-meta-key", meta: { ok: true }, lastUsed: Date.now() }, "old-meta-key");
        tx.objectStore("meta").put({ key: "i1|dir:old|x.jpg|1|1", meta: { ok: true }, lastUsed: old }, "i1|dir:old|x.jpg|1|1");
        tx.objectStore("exif").put({ key: "old-exif-key", data: {}, lastUsed: Date.now() }, "old-exif-key");
        tx.objectStore("exif").put({ key: "x2|dir:old|x.jpg|1|1|10x10", data: {}, lastUsed: old }, "x2|dir:old|x.jpg|1|1|10x10");
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      });
      db.close();
      return true;
    })()`);
    await cdp.reload(1600);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s8 reload 4");
    const leftoverExpr = `(async () => {
      const db = await new Promise((res) => { const r = indexedDB.open("imgresizer-web"); r.onsuccess = () => res(r.result); r.onerror = () => res(null); });
      if (!db) return null;
      const found = (store, keys) => new Promise((res) => {
        const tx = db.transaction(store, "readonly");
        const st = tx.objectStore(store);
        let pending = keys.length;
        const hits = [];
        for (const k of keys) {
          const g = st.get(k);
          g.onsuccess = () => { if (g.result !== undefined) hits.push(k); if (--pending === 0) res(hits); };
          g.onerror = () => { if (--pending === 0) res(hits); };
        }
      });
      const bad = [
        ...(await found("thumbs", ["legacy-key", "t2|dir:old|x.jpg|1|1|240"])),
        ...(await found("meta", ["old-meta-key", "i1|dir:old|x.jpg|1|1"])),
        ...(await found("exif", ["old-exif-key", "x2|dir:old|x.jpg|1|1|10x10"])),
      ];
      db.close();
      return bad;
    })()`;
    await waitFor(`${leftoverExpr}.then((bad) => Array.isArray(bad) && bad.length === 0)`, 10000, "s8 maintenance prunes legacy/idle entries");
    const afterMaint = await ev(`window.__imgresizer.cacheStats`);
    results.s8AfterMaint = afterMaint;
    assert.equal(afterMaint.count, 6, "6 live thumbnails kept after maintenance");
    assert.equal(afterMaint.metaCount, 7, "7 live image-info entries kept after maintenance");
    assert.ok(afterMaint.bytes > 0);
    assert.match(await ev(`document.getElementById('cacheInfo').textContent`), /信息 7 条/);

    // budget enforcement: shrinking the budget evicts LRU thumbnails only
    const trimRes = await ev(`(async () => {
      window.__imgresizer.setThumbCacheBudget(1);
      await window.__imgresizer.runCacheMaintenance();
      const s = window.__imgresizer.cacheStats;
      window.__imgresizer.setThumbCacheBudget(200 * 1024 * 1024);
      return { stats: s, info: document.getElementById('cacheInfo').textContent, clearDisabled: document.getElementById('clearCacheBtn').disabled };
    })()`);
    assert.equal(trimRes.stats.count, 0, "over-budget maintenance evicts thumbnails");
    assert.equal(trimRes.stats.bytes, 0);
    assert.equal(trimRes.stats.metaCount, 7, "image-info cache is untouched by the thumbnail budget");
    assert.match(trimRes.info, /信息 7 条/);
    assert.equal(trimRes.clearDisabled, false, "clear button stays enabled while the meta cache has entries");

    // manual clear wipes all three stores
    await clickButton("#clearCacheBtn");
    await waitFor(`(() => { const s = window.__imgresizer.cacheStats; return s.count === 0 && s.bytes === 0 && s.metaCount === 0; })()`, 5000, "s8 clear cache");
    assert.equal(await ev(`document.getElementById('cacheInfo').textContent`), "缩略图缓存：0 B");
    assert.equal(await ev(`document.getElementById('clearCacheBtn').disabled`), true);
    await waitFor(`[...document.querySelectorAll('#toasts .toast')].some(t => /本地缓存已清除/.test(t.textContent))`, 5000, "s8 clear cache toast");
    console.log("Scenario 8 passed");
  }

  // =============================================================== Scenario 9
  // Cancel mid-run: in-flight images finish, the rest are skipped, UI resets,
  // and a second run completes the whole batch (collisions get _1).
  {
    await cdp.reload(1600);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "s9 reload");
    await clickButton("#resetBtn");
    await cdp.evaluate(fs.readFileSync(path.join(root, "tests/mock-fs.js"), "utf8"));
    const files = {};
    for (let i = 0; i < 24; i++) files["img_" + String(i).padStart(2, "0") + ".jpg"] = b64("landscape_1920x1080.jpg");
    await ev(`window.__installMockPicker(${JSON.stringify({ name: "big", files })})`);
    await setInput("#edgeValue", "400");
    await clickButton("#pickBtn");
    await waitFor(`(() => { const a = window.__imgresizer; return a.state.status === 'ready' && a.state.dirName === 'big' && a.state.items.length === 24 && a.state.items.every(i => i.status !== 'inspecting'); })()`, 25000, "s9 scan");
    // Slow each process call a little so the cancel click lands mid-batch deterministically.
    await ev(`(() => { const wc = window.__imgresizer.workerClient; const orig = wc.request.bind(wc); wc.request = (type, payload, transfer) => type === "process" ? orig(type, payload, transfer).then((r) => new Promise((res) => setTimeout(() => res(r), 30))) : orig(type, payload, transfer); return true; })()`);
    await clickButton("#startBtn");
    await waitFor(`(() => { const s = window.__imgresizer.state; return s.status === 'processing' && s.items.some(i => i.status === 'done'); })()`, 15000, "s9 first done");
    await clickButton("#cancelBtn");
    await waitFor(`(() => { const s = window.__imgresizer.state; return s.status === 'ready' && !document.getElementById('summaryBanner').hidden; })()`, 20000, "s9 cancelled summary");
    const cancelled = await ev(`(() => { const s = window.__imgresizer.state; const c = { done: 0, failed: 0, idle: 0, other: 0 }; for (const it of s.items) { if (it.status in c) c[it.status]++; else c.other++; } return { counts: c, stamp: document.getElementById('summaryStamp').textContent, text: document.getElementById('summaryText').textContent, startDisabled: document.getElementById('startBtn').disabled, progressHidden: document.getElementById('progressPanel').hidden, cancelHidden: document.getElementById('cancelBtn').hidden, startLabel: document.getElementById('startLabel').textContent }; })()`);
    results.s9Cancel = cancelled;
    assert.equal(cancelled.stamp, "已停止");
    assert.ok(cancelled.counts.done >= 1, "at least one in-flight image finishes");
    assert.ok(cancelled.counts.idle >= 1, "remaining images are skipped");
    assert.equal(cancelled.counts.done + cancelled.counts.idle, 24, "no image left in a working state");
    assert.match(cancelled.text, /已停止/);
    assert.match(cancelled.text, new RegExp("成功 <b>" + cancelled.counts.done + "</b>|成功 " + cancelled.counts.done + " 张"));
    assert.equal(cancelled.startDisabled, false, "start button re-enabled after cancel");
    assert.equal(cancelled.progressHidden, true);
    assert.equal(cancelled.cancelHidden, true);
    assert.equal(cancelled.startLabel, "开始处理");
    const firstDone = cancelled.counts.done;

    // second run completes everything; files written in the first run get _1
    await clickButton("#startBtn");
    await waitFor(`(() => { const s = window.__imgresizer.state; return s.status === 'ready' && !document.getElementById('summaryBanner').hidden && s.items.every(i => i.status === 'done'); })()`, 40000, "s9 full rerun");
    const s9 = await snapshot();
    assert.equal(s9.summaryStamp, "完成");
    assert.equal(s9.items.filter((i) => i.status === "done").length, 24);
    const t = await dumpTree();
    const outNames = Object.keys(t.files).filter((n) => n.startsWith("img_") && n.includes("_400"));
    const collided = outNames.filter((n) => /_400_1\.jpg$/.test(n));
    assert.equal(outNames.length, 24 + firstDone, "24 new outputs plus the first-run outputs");
    assert.equal(collided.length, firstDone, "outputs from the cancelled run are kept and collided names get _1");
    console.log("Scenario 9 passed");
  }

  // =============================================================== Saved-settings default view
  {
    await ev(`localStorage.setItem('imgresizer-web-settings-v1', JSON.stringify({ mode: 'long_edge', format: 'png', view: 'nonsense' }))`);
    await cdp.reload(1200);
    await waitFor(`document.documentElement.dataset.wasm === 'ready'`, 20000, "page reload");
    const persisted = await ev(`({ view: window.__imgresizer.settings.view, mode: window.__imgresizer.settings.mode, format: window.__imgresizer.settings.format, viewSegHidden: document.getElementById('viewSeg').hidden })`);
    results.reloadPersisted = persisted;
    assert.deepEqual(persisted, { view: "grid", mode: "long_edge", format: "png", viewSegHidden: true }, "old/invalid saved view falls back to thumbnail grid");
    console.log("Saved-settings check passed");
  }

  console.log("\nE2E: all scenarios passed");
  console.log("console/log events:", cdp.events.filter((e) => /EXCEPTION|error/i.test(e)));
  fs.writeFileSync(path.join(outDir, "results.json"), JSON.stringify(results, null, 2));
} catch (err) {
  console.error("E2E FAILED:", err && err.stack || err);
  try { await cdp.screenshot(path.join(outDir, "failure.png")); } catch (_) { /* ignore */ }
  console.error("recent events:", cdp.events.slice(-12));
  process.exitCode = 1;
} finally {
  cdp.close();
}
