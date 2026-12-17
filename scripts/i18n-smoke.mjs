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
const SITE_URL = (process.env.SITE_URL || "https://imgresizer.example.com").replace(/\/+$/, "");

const cases = [
  { lang: "zh-CN", htmlLang: "zh-CN", seoLang: "zh-CN", start: "开始处理" },
  { lang: "en", htmlLang: "en", seoLang: "en", start: "Start processing" },
  { lang: "es", htmlLang: "es", seoLang: "es", start: "Iniciar procesamiento" },
  { lang: "fr-FR", htmlLang: "en", seoLang: "en", start: "Start processing" },
];

for (const c of cases) {
  const cdp = await launch({ url: base + "?lang=" + encodeURIComponent(c.lang), waitMs: 1800, width: 1366, height: 768 });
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
      chinese: (document.body.innerText.match(/[\u4e00-\u9fff、]/g) || []).length,
    })`);
    assert.equal(r.lang, c.htmlLang, c.lang + ": html lang");
    assert.equal(r.title, SEO[c.seoLang].title, c.lang + ": title");
    assert.equal(r.desc, SEO[c.seoLang].description, c.lang + ": meta description");
    assert.equal(r.ogLocale, SEO[c.seoLang].ogLocale, c.lang + ": og:locale");
    assert.equal(r.start, c.start, c.lang + ": start button");
    assert.equal(r.t, c.start, c.lang + ": runtime t()");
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
  console.log("static seo ->", rel, lang, JSON.stringify({ canonical: pageUrl }));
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
console.log("i18n smoke test passed");
