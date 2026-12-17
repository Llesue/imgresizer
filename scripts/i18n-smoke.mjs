// Language smoke test: auto detection, zh/en/es dictionaries and en fallback.
// Usage: node scripts/i18n-smoke.mjs
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launch, assertBuildFresh } from "./cdp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
assertBuildFresh(root);
const base = pathToFileURL(path.join(root, "dist/ImgResizer.html")).href;
const SEO = JSON.parse(fs.readFileSync(path.join(root, "web/seo.json"), "utf8"));
let builtSiteUrl = "";
try {
  builtSiteUrl = JSON.parse(fs.readFileSync(path.join(root, "dist/build-meta.json"), "utf8")).siteUrl || "";
} catch (_) { /* older builds may not have build-meta.json */ }
const SITE_URL = (builtSiteUrl || process.env.SITE_URL || "https://imgresizer.example.com").replace(/\/+$/, "");

async function waitReady(cdp) {
  for (let i = 0; i < 100; i++) {
    let ok = false;
    try { ok = await cdp.evaluate(`document.documentElement.dataset.appReady === '1' && !!window.I18N`); } catch (_) { ok = false; }
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("page did not become ready");
}

const cases = [
  { lang: "zh-CN", htmlLang: "zh-CN", seoLang: "zh-CN", start: "开始处理", alt: "图片预览", tileLabel: "高清瓦片预览", loading: "显影中…" },
  { lang: "en", htmlLang: "en", seoLang: "en", start: "Start processing", alt: "Image preview", tileLabel: "HD tile preview", loading: "Developing…" },
  { lang: "es", htmlLang: "es", seoLang: "es", start: "Iniciar procesamiento", alt: "Vista previa", tileLabel: "Vista previa de teselas HD", loading: "Revelando…" },
  { lang: "fr-FR", htmlLang: "en", seoLang: "en", start: "Start processing", alt: "Image preview", tileLabel: "HD tile preview", loading: "Developing…" },
];

for (const c of cases) {
  const cdp = await launch({ url: base + "?lang=" + encodeURIComponent(c.lang), waitMs: 1800, width: 1366, height: 768 });
  await waitReady(cdp);
  try {
    const r = await cdp.evaluate(`({
      lang: document.documentElement.lang,
      title: document.title,
      desc: document.querySelector('meta[name="description"]')?.content || "",
      ogLocale: document.querySelector('meta[property="og:locale"]')?.content || "",
      start: document.getElementById('startLabel').textContent,
      brand: document.querySelector('.brand-sub').textContent,
      h1: document.querySelector('.hero h1').textContent,
      footer: document.querySelector('.footer span:nth-child(2)').textContent,
      t: window.I18N.t('开始处理'),
      alt: document.getElementById('lbImg')?.getAttribute('alt') || "",
      tileLabel: document.getElementById('lb2dCanvas')?.getAttribute('aria-label') || "",
      loadingLabel: document.getElementById('previewFrame')?.getAttribute('data-loading-label') || "",
      pseudo: (() => {
        const el = document.getElementById('previewFrame');
        el.classList.add('is-loading');
        const content = getComputedStyle(el, '::after').content;
        el.classList.remove('is-loading');
        return content;
      })(),
      chinese: (document.body.innerText.match(/[\u4e00-\u9fff、]/g) || []).length,
    })`);
    assert.equal(r.lang, c.htmlLang, c.lang + ": html lang");
    assert.equal(r.title, SEO[c.seoLang].title, c.lang + ": title");
    assert.equal(r.desc, SEO[c.seoLang].description, c.lang + ": meta description");
    assert.equal(r.ogLocale, SEO[c.seoLang].ogLocale, c.lang + ": og:locale");
    assert.equal(r.start, c.start, c.lang + ": start button");
    assert.equal(r.t, c.start, c.lang + ": runtime t()");
    assert.equal(r.alt, c.alt, c.lang + ": translated alt");
    assert.equal(r.tileLabel, c.tileLabel, c.lang + ": translated tile aria-label");
    assert.equal(r.loadingLabel, c.loading, c.lang + ": translated loading label attribute");
    assert.ok(r.pseudo.includes(c.loading), c.lang + ": pseudo-element content translated: " + r.pseudo);
    assert.ok(r.brand && r.h1 && r.footer, c.lang + ": brand/h1/footer rendered");
    assert.ok(!/tojust|rightthe|a ni más/i.test(r.h1), c.lang + ": hero title spacing");
    if (c.htmlLang === "en") {
      assert.equal(r.brand, "Local Image Press");
      assert.ok(/No network requests/.test(r.footer), "en footer");
    } else if (c.htmlLang === "es") {
      assert.equal(r.brand, "Prensa local de imágenes");
      assert.ok(/Sin solicitudes de red/.test(r.footer), "es footer");
    }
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
  await waitReady(cdp);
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

    // Dynamic inspector preview + EXIF panel must not fall back to Chinese.
    await cdp.evaluate(`document.querySelector('#thumbGrid .thumb-card .thumb-frame').click()`);
    for (let i = 0; i < 80; i++) {
      const ready = await cdp.evaluate(`(() => { const it = window.__imgresizer.state.items.find(x => x.id === window.__imgresizer.state.activeId); const img = document.getElementById('previewImg'); return !!(it && it.exif && it.exif.state === 'done' && !img.hidden && img.complete && img.naturalWidth > 0); })()`);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const panel = await cdp.evaluate(`({
      exifZh: (document.getElementById('exifBody').innerText.match(/[\u4e00-\u9fff]/g) || []).length,
      infoZh: (document.getElementById('previewInfo').innerText.match(/[\u4e00-\u9fff]/g) || []).length,
      exifText: document.getElementById('exifBody').innerText.slice(0, 120),
    })`);
    assert.equal(panel.exifZh, 0, "dynamic EXIF panel has no Chinese in English mode: " + panel.exifText);
    assert.equal(panel.infoZh, 0, "dynamic preview info has no Chinese in English mode");

    // Dynamic lightbox caption/controls in English.
    await cdp.evaluate(`(() => { const it = window.__imgresizer.state.items[0]; window.__imgresizer.openLightbox(it.id); })()`);
    for (let i = 0; i < 60; i++) {
      const ready = await cdp.evaluate(`!document.getElementById('lightbox').hidden && document.getElementById('lbCaption').textContent.length > 0`);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const lb = await cdp.evaluate(`({
      zh: (document.querySelector('.lb-shell').innerText.match(/[\u4e00-\u9fff]/g) || []).length,
      caption: document.getElementById('lbCaption').textContent,
    })`);
    assert.equal(lb.zh, 0, "dynamic lightbox has no Chinese in English mode: " + lb.caption);
    await cdp.evaluate(`window.__imgresizer.closeLightbox()`);
  } finally { cdp.close(); }
}

// No override: must follow navigator.language with en fallback.
for (const suffix of ["", "?lang=auto"]) {
  const cdp = await launch({ url: base + suffix, waitMs: 1600, width: 1366, height: 768 });
  await waitReady(cdp);
  try {
    const r = await cdp.evaluate(`({ nav: navigator.language, lang: document.documentElement.lang, active: document.querySelector('#langSeg button.active')?.dataset.lang || "" })`);
    const expected = String(r.nav).toLowerCase().startsWith("zh") ? "zh-CN"
      : String(r.nav).toLowerCase().startsWith("es") ? "es" : "en";
    assert.equal(r.lang, expected, (suffix || "no override") + ": auto language follows navigator.language");
    assert.equal(r.active, "auto", (suffix || "no override") + ": AUTO button active");
    console.log("auto", suffix || "(none)", "->", r.nav, r.lang);
  } finally { cdp.close(); }
}
// Manual switcher: clicking a language button persists and reloads; AUTO clears it.
{
  const cdp = await launch({ url: base, waitMs: 1600, width: 1366, height: 768 });
  await waitReady(cdp);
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
    await cdp.evaluate(`window.__beforeAutoReload = true; document.querySelector('#langSeg button[data-lang="auto"]').click()`);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 150));
      // Wait for the reloaded document, not just the old page clearing storage.
      const ok = await cdp.evaluate(`window.__beforeAutoReload === undefined && document.documentElement.dataset.appReady === '1' && localStorage.getItem('imgresizer-lang') === null`);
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

// Static localized pages: crawlers get per-language html lang, canonical, hreflang, OG and JSON-LD without JS.
for (const [rel, lang] of [["index.html", "zh-CN"], ["en/index.html", "en"], ["es/index.html", "es"]]) {
  const html = fs.readFileSync(path.join(root, "dist", rel), "utf8");
  const pageUrl = lang === "zh-CN" ? `${SITE_URL}/` : `${SITE_URL}/${lang}/`;
  assert.ok(html.includes(`<html lang="${lang}">`), rel + ": html lang");
  assert.ok(html.includes(`<link rel="canonical" href="${pageUrl}">`), rel + ": canonical");
  assert.ok(html.includes(`<meta property="og:url" content="${pageUrl}">`), rel + ": og:url");
  assert.ok(html.includes(`<meta property="og:locale" content="${SEO[lang].ogLocale}">`), rel + ": og:locale");
  for (const l of Object.keys(SEO)) {
    const href = l === "zh-CN" ? `${SITE_URL}/` : `${SITE_URL}/${l}/`;
    assert.ok(html.includes(`<link rel="alternate" hreflang="${l}" href="${href}">`), rel + ": hreflang " + l);
  }
  const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(ldMatch, rel + ": JSON-LD present");
  const ld = JSON.parse(ldMatch[1]);
  assert.equal(ld["@type"], "WebApplication", rel + ": JSON-LD @type");
  assert.equal(ld.inLanguage, lang, rel + ": JSON-LD inLanguage");
  const forced = html.match(/window\.__IMGRESIZER_LANG__=("[^"]+");/);
  assert.ok(forced, rel + ": forced language script");
  assert.equal(JSON.parse(forced[1]), lang, rel + ": forced language value");
  const bodyHtml = html.slice(html.indexOf("<body"), html.indexOf("</body>"));
  const visibleBody = bodyHtml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "");
  const bodyZh = (visibleBody.match(/[\u4e00-\u9fff]/g) || []).length;
  if (lang === "zh-CN") {
    assert.ok(bodyZh > 0, rel + ": Chinese static body");
  } else {
    assert.equal(bodyZh, 0, rel + ": body is pre-translated at build time (no Chinese before JS)");
    assert.ok(html.includes(lang === "en" ? "Local Image Press" : "Prensa local de imágenes"), rel + ": translated brand in static HTML");
  }
  console.log("static seo ->", rel, lang, JSON.stringify({ canonical: pageUrl, bodyZh }));
}
// Localized split pages must render in the target language even before/without JS.
for (const [rel, lang, expected] of [["en/index.html", "en", "Local Image Press"], ["es/index.html", "es", "Prensa local de imágenes"]]) {
  const cdp = await launch({ url: "about:blank", waitMs: 200, width: 1366, height: 768 });
  try {
    await cdp.send("Emulation.setScriptExecutionDisabled", { value: true });
    await cdp.send("Page.navigate", { url: pathToFileURL(path.join(root, "dist", rel)).href });
    let text = "";
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      text = await cdp.evaluate("document.body ? document.body.innerText : ''");
      if (text && text.trim()) break;
    }
    assert.ok(text.includes(expected), rel + ": no-JS first paint is in target language");
    assert.equal((text.match(/[\u4e00-\u9fff]/g) || []).length, 0, rel + ": no Chinese visible without JS");
    console.log("static no-JS first paint ->", rel, lang, "ok");
  } finally {
    cdp.close();
  }
}
{
  const robots = fs.readFileSync(path.join(root, "dist/robots.txt"), "utf8");
  assert.ok(robots.includes(`Sitemap: ${SITE_URL}/sitemap.xml`), "robots.txt lists sitemap");
  const sitemap = fs.readFileSync(path.join(root, "dist/sitemap.xml"), "utf8");
  for (const l of Object.keys(SEO)) {
    const loc = l === "zh-CN" ? `${SITE_URL}/` : `${SITE_URL}/${l}/`;
    assert.ok(sitemap.includes(`<loc>${loc}</loc>`), "sitemap contains " + loc);
  }
}

// Localized pages: forced language beats browser auto-detect, and the switcher navigates between locale URLs.
{
  const cdp = await launch({ url: pathToFileURL(path.join(root, "dist/en/index.html")).href, waitMs: 1600, width: 1366, height: 768 });
  await waitReady(cdp);
  try {
    const r = await cdp.evaluate(`({
      lang: document.documentElement.lang,
      title: document.title,
      desc: document.querySelector('meta[name="description"]')?.content || "",
      active: document.querySelector('#langSeg button.active')?.dataset.lang,
      start: document.getElementById('startLabel').textContent,
      chinese: (document.getElementById('startLabel').innerText.match(/[\u4e00-\u9fff]/g) || []).length,
    })`);
    assert.equal(r.lang, "en", "en page: lang");
    assert.equal(r.title, SEO.en.title, "en page: title");
    assert.equal(r.desc, SEO.en.description, "en page: description");
    assert.equal(r.active, "en", "en page: active lang");
    assert.equal(r.start, "Start processing", "en page: start label");
    assert.equal(r.chinese, 0, "en page: no Chinese on start button");
    await cdp.evaluate(`document.querySelector('#langSeg button[data-lang="es"]').click()`);
    let ok = false;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 150));
      ok = await cdp.evaluate(`document.documentElement.lang === "es" && document.title === ${JSON.stringify(SEO.es.title)}`);
      if (ok) break;
    }
    assert.ok(ok, "en page: switcher navigates to es page");
    const es = await cdp.evaluate(`({ title: document.title, desc: document.querySelector('meta[name="description"]')?.content || "" })`);
    assert.equal(es.title, SEO.es.title, "es page: title");
    assert.equal(es.desc, SEO.es.description, "es page: description");
    console.log("localized nav -> en -> es ok");
  } finally { cdp.close(); }
}
// Forced static language pages must ignore conflicting ?lang= overrides so
// DOM language, SEO metadata and the active switcher button stay in sync.
{
  const cdp = await launch({
    url: pathToFileURL(path.join(root, "dist/en/index.html")).href + "?lang=zh-CN",
    waitMs: 1600,
    width: 1366,
    height: 768,
  });
  await waitReady(cdp);
  try {
    const r = await cdp.evaluate(`({
      lang: document.documentElement.lang,
      title: document.title,
      active: document.querySelector('#langSeg button.active')?.dataset.lang,
      start: document.getElementById('startLabel').textContent,
      alt: document.getElementById('lbImg')?.getAttribute('alt') || "",
    })`);
    assert.equal(r.lang, "en", "forced en page ignores ?lang=zh-CN");
    assert.equal(r.title, SEO.en.title, "forced en page keeps en title");
    assert.equal(r.active, "en", "forced en page keeps en active button");
    assert.equal(r.start, "Start processing", "forced en page keeps en start label");
    assert.equal(r.alt, "Image preview", "forced en page keeps en alt");
    console.log("forced page override guard ok");
  } finally { cdp.close(); }
}
console.log("i18n smoke test passed");
