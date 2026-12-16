// Language smoke test: auto detection, zh/en/es dictionaries and en fallback.
// Usage: node scripts/i18n-smoke.mjs
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launch } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = pathToFileURL(path.join(root, "dist/ImgResizer.html")).href;

const cases = [
  { lang: "zh-CN", htmlLang: "zh-CN", title: "ImgResizer — 本地图片压印台", start: "开始处理" },
  { lang: "en", htmlLang: "en", title: "ImgResizer — Local Image Press", start: "Start processing" },
  { lang: "es", htmlLang: "es", title: "ImgResizer — Prensa local de imágenes", start: "Iniciar procesamiento" },
  { lang: "fr-FR", htmlLang: "en", title: "ImgResizer — Local Image Press", start: "Start processing" },
];

for (const c of cases) {
  const cdp = await launch({ url: base + "?lang=" + encodeURIComponent(c.lang), waitMs: 1800, width: 1366, height: 768 });
  try {
    const r = await cdp.evaluate(`({
      lang: document.documentElement.lang,
      title: document.title,
      start: document.getElementById('startLabel').textContent,
      brand: document.querySelector('.brand-sub').textContent,
      h1: document.querySelector('.hero h1').textContent,
      footer: document.querySelector('.footer span:nth-child(2)').textContent,
      t: window.I18N.t('开始处理'),
      chinese: (document.body.innerText.match(/[\u4e00-\u9fff]/g) || []).length,
    })`);
    assert.equal(r.lang, c.htmlLang, c.lang + ": html lang");
    assert.equal(r.title, c.title, c.lang + ": title");
    assert.equal(r.start, c.start, c.lang + ": start button");
    assert.equal(r.t, c.start, c.lang + ": runtime t()");
    if (c.htmlLang !== "zh-CN") {
      assert.equal(r.chinese, 0, c.lang + ": no Chinese left in UI");
    } else {
      assert.ok(r.chinese > 0, "zh-CN shows Chinese");
    }
    console.log(c.lang, "->", c.htmlLang, JSON.stringify({ title: r.title, start: r.start, brand: r.brand, footer: r.footer, chinese: r.chinese }));
  } finally {
    cdp.close();
  }
}
// Dynamic UI: processing summary and toasts must also be translated.
{
  const cdp = await launch({ url: base + "?lang=en", waitMs: 2000, width: 1366, height: 768 });
  try {
    const b64 = (await import("node:fs")).readFileSync(path.join(root, "tests/fixtures/small_300x200.jpg")).toString("base64");
    await cdp.evaluate(`(async () => {
      const bin = atob(${JSON.stringify(b64)});
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      await window.__imgresizer.importFiles([new File([u8], "small.jpg", { type: "image/jpeg" })]);
    })()`);
    await cdp.evaluate(`window.__imgresizer.startProcessing()`);
    for (let i = 0; i < 60; i++) {
      const done = await cdp.evaluate(`window.__imgresizer.state.status === 'ready' && !document.getElementById('summaryBanner').hidden`);
      if (done) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const r = await cdp.evaluate(`({
      stamp: document.getElementById('summaryStamp').textContent,
      text: document.getElementById('summaryText').textContent,
      chinese: (document.getElementById('summaryText').innerText.match(/[\u4e00-\u9fff]/g) || []).length,
    })`);
    assert.equal(r.stamp, "Done");
    assert.equal(r.chinese, 0, "summary has no Chinese in English mode");
    console.log("dynamic en summary ->", r.stamp, JSON.stringify(r.text));
  } finally { cdp.close(); }
}

// No override: must follow navigator.language with en fallback.
{
  const cdp = await launch({ url: base, waitMs: 1600, width: 1366, height: 768 });
  try {
    const r = await cdp.evaluate(`({ nav: navigator.language, lang: document.documentElement.lang })`);
    const expected = String(r.nav).toLowerCase().startsWith("zh") ? "zh-CN"
      : String(r.nav).toLowerCase().startsWith("es") ? "es" : "en";
    assert.equal(r.lang, expected, "auto language follows navigator.language");
    console.log("auto ->", r.nav, r.lang);
  } finally { cdp.close(); }
}
// Manual switcher: clicking a language button persists and reloads; AUTO clears it.
{
  const cdp = await launch({ url: base, waitMs: 1600, width: 1366, height: 768 });
  try {
    const initial = await cdp.evaluate(`document.documentElement.lang`);
    const target = initial === "en" ? "es" : "en";
    await cdp.evaluate(`document.querySelector('#langSeg button[data-lang="${target}"]').click()`);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      if (await cdp.evaluate(`document.documentElement.lang === "${target}"`)) break;
    }
    const switched = await cdp.evaluate(`({
      lang: document.documentElement.lang,
      stored: localStorage.getItem('imgresizer-lang'),
      active: document.querySelector('#langSeg button.active')?.dataset.lang,
    })`);
    assert.equal(switched.lang, target, "manual switch changes language");
    assert.equal(switched.stored, target, "manual switch persists");
    assert.equal(switched.active, target, "active language button updates");
    await cdp.evaluate(`document.querySelector('#langSeg button[data-lang="auto"]').click()`);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const ok = await cdp.evaluate(`localStorage.getItem('imgresizer-lang') === null`);
      if (ok) break;
    }
    const reset = await cdp.evaluate(`({ stored: localStorage.getItem('imgresizer-lang'), lang: document.documentElement.lang, nav: navigator.language })`);
    assert.equal(reset.stored, null, "AUTO clears the override");
    const expected = String(reset.nav).toLowerCase().startsWith("zh") ? "zh-CN"
      : String(reset.nav).toLowerCase().startsWith("es") ? "es" : "en";
    assert.equal(reset.lang, expected, "AUTO follows navigator.language");
    console.log("manual switch ->", target, "-> AUTO", reset.lang);
  } finally { cdp.close(); }
}
console.log("i18n smoke test passed");
