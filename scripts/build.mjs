import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.join(root, "web");
const dist = path.join(root, "dist");
const wasmPath = path.join(root, "target/wasm32-unknown-unknown/release/imgresizer_core.wasm");

// Canonical origin used in canonical / hreflang / Open Graph / sitemap URLs.
// Set SITE_URL in the build environment for deployments; the placeholder is
// only meant for local/offline builds.
const SITE_URL = (process.env.SITE_URL || "https://imgresizer.example.com").replace(/\/+$/, "");
if (!process.env.SITE_URL) {
  console.warn("[build] SITE_URL is not set; build-time SEO/sitemap URLs use the placeholder origin https://imgresizer.example.com");
}
const SEO = JSON.parse(fs.readFileSync(path.join(web, "seo.json"), "utf8"));
const APP_VERSION = "0.1.5";
const LANG_PAGES = [
  { lang: "zh-CN", out: "index.html", pageUrl: `${SITE_URL}/`, forced: true },
  { lang: "en", out: "en/index.html", pageUrl: `${SITE_URL}/en/`, forced: true },
  { lang: "es", out: "es/index.html", pageUrl: `${SITE_URL}/es/`, forced: true },
  // Standalone single-file download / offline build: keeps browser auto-detect.
  { lang: "zh-CN", out: "ImgResizer.html", pageUrl: `${SITE_URL}/`, forced: false },
];

function runCargo() {
  const cargoBin = path.join(process.env.USERPROFILE || process.env.HOME || "", ".cargo", "bin");
  const env = { ...process.env };
  env.PATH = `${cargoBin}${path.delimiter}${env.PATH || ""}`;
  const args = ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown"];
  const cargoName = process.platform === "win32" ? "cargo.exe" : "cargo";
  const localCargo = path.join(cargoBin, cargoName);
  let r = spawnSync(localCargo, args, { cwd: root, env, stdio: "inherit" });
  if (r.error) r = spawnSync(cargoName, args, { cwd: root, env, stdio: "inherit" });
  if (r.error) {
    if (r.error.code === "ENOENT") {
      console.warn("[build] cargo not found; using committed prebuilt WASM instead.");
      return false;
    }
    console.error(`[build] failed to start cargo: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) {
    console.error("[build] cargo build failed; refusing to use a stale target WASM.");
    process.exit(1);
  }
  return true;
}

// The committed hashed WASM in dist/assets is the deploy-time fallback for
// environments (like Cloudflare's build container) without a Rust toolchain.
function findPrebuiltWasm() {
  const dir = path.join(dist, "assets");
  if (!fs.existsSync(dir)) return null;
  const names = fs.readdirSync(dir).filter((n) => /^core\.[a-f0-9]+\.wasm$/.test(n)).sort();
  if (!names.length) return null;
  return fs.readFileSync(path.join(dir, names[names.length - 1]));
}
const prebuiltWasm = findPrebuiltWasm();
const skipCargo = process.argv.includes("--skip-cargo") || process.env.SKIP_CARGO === "1";
// Rebuild WASM by default so Rust edits cannot silently be shipped with a
// stale target artifact. A missing Rust toolchain (ENOENT) may fall back to
// the committed prebuilt WASM; a compile failure always aborts the build.
const cargoOk = skipCargo ? false : runCargo();
let wasm = null;
if (skipCargo) {
  wasm = fs.existsSync(wasmPath) ? fs.readFileSync(wasmPath) : prebuiltWasm;
} else if (cargoOk) {
  wasm = fs.existsSync(wasmPath) ? fs.readFileSync(wasmPath) : null;
  if (!wasm) {
    console.error("cargo build succeeded but WASM artifact is missing: " + wasmPath);
    process.exit(1);
  }
} else {
  wasm = prebuiltWasm;
}
if (!wasm) {
  console.error("WASM not found: neither target build nor committed dist/assets/core.*.wasm");
  process.exit(1);
}
function cleanDist(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { cleanDist(full); fs.rmdirSync(full); }
    else fs.unlinkSync(full);
  }
}
cleanDist(dist);
fs.mkdirSync(dist, { recursive: true });

const read = (p) => fs.readFileSync(p, "utf8");
const readOpt = (p) => (fs.existsSync(p) ? read(p) : "");

const require = createRequire(import.meta.url);
// Same dictionary the browser runtime uses (i18n.js exports it under Node).
const I18N_DICT = require(path.join(web, "i18n.js"));
const I18N_ATTR_NAMES = ["title", "aria-label", "placeholder", "aria-pressed", "alt", "data-loading-label"];
const rawHtml = read(path.join(web, "index.html"));
const css = read(path.join(web, "style.css"));
const fonts = readOpt(path.join(web, "fonts.css"));
const worker = read(path.join(web, "worker.js"));
const thumbWorker = read(path.join(web, "thumb-worker.js"));
const i18n = read(path.join(web, "i18n.js"));
const app = read(path.join(web, "app.js"));
const wasmB64 = wasm.toString("base64");

for (const [name, src] of [["worker.js", worker], ["thumb-worker.js", thumbWorker], ["i18n.js", i18n], ["app.js", app], ["seo.json", JSON.stringify(SEO)]]) {
  if (/<\/script/i.test(src)) {
    console.error(`Refusing to inline ${name}: contains "</script"`);
    process.exit(1);
  }
}

function inject(text, marker, replacement) {
  if (!text.includes(marker)) {
    console.error(`Marker not found: ${marker}`);
    process.exit(1);
  }
  return text.replace(marker, () => replacement);
}

let html = rawHtml;
html = inject(html, "/*__FONTS_CSS__*/", fonts);
html = inject(html, "/*__CSS__*/", css);
html = inject(html, "/*__WORKER_JS__*/", worker);
html = inject(html, "/*__THUMB_WORKER_JS__*/", thumbWorker);
html = inject(html, "/*__I18N_JS__*/", i18n);
html = inject(html, "/*__APP_JS__*/", app);
html = inject(html, "__WASM_BASE64__", wasmB64);

const htmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const jsonForScript = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

// Build-time equivalent of browser I18N.apply() for static body text/attrs.
// Localized pages are served already translated so first paint never shows
// the Chinese source template before external scripts arrive.
function decodeHtmlEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0" };
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, code) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : match;
    }
    return named[code.toLowerCase()] || match;
  });
}
const escapeHtmlText = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeHtmlAttr = (s) => escapeHtmlText(s).replace(/"/g, "&quot;");
function translateDictEntry(text, idx) {
  const key = decodeHtmlEntities(text);
  if (!Object.prototype.hasOwnProperty.call(I18N_DICT, key)) return null;
  const entry = I18N_DICT[key];
  return Array.isArray(entry) && typeof entry[idx] === "string" ? entry[idx] : null;
}
function translateStaticText(raw, idx) {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(raw);
  if (!m || !m[2]) return raw;
  const translated = translateDictEntry(m[2], idx);
  if (translated == null) return raw;
  return m[1] + escapeHtmlText(translated) + m[3];
}
function translateStaticTag(tag, idx) {
  const names = I18N_ATTR_NAMES.join("|");
  const re = new RegExp(`(\\s(?:${names})\\s*=\\s*)(?:"([^"]*)"|'([^']*)')`, "gi");
  return tag.replace(re, (match, prefix, dq, sq) => {
    const raw = dq !== undefined ? dq : sq;
    const translated = translateDictEntry(raw, idx);
    if (translated == null) return match;
    const quote = dq !== undefined ? '"' : "'";
    const encoded = quote === '"' ? escapeHtmlAttr(translated) : escapeHtmlText(translated).replace(/'/g, "&#39;");
    return prefix + quote + encoded + quote;
  });
}
function translateStaticFragment(fragment, idx) {
  let out = "";
  let i = 0;
  while (i < fragment.length) {
    const lt = fragment.indexOf("<", i);
    if (lt < 0) { out += translateStaticText(fragment.slice(i), idx); break; }
    if (lt > i) out += translateStaticText(fragment.slice(i, lt), idx);
    if (fragment.startsWith("<!--", lt)) {
      const end = fragment.indexOf("-->", lt + 4);
      const j = end < 0 ? fragment.length : end + 3;
      out += fragment.slice(lt, j);
      i = j;
      continue;
    }
    let quote = "";
    let j = lt + 1;
    for (; j < fragment.length; j++) {
      const ch = fragment[j];
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (j >= fragment.length) { out += fragment.slice(lt); break; }
    const tag = fragment.slice(lt, j + 1);
    const nameMatch = /^<\s*\/?\s*([a-zA-Z0-9:-]+)/.exec(tag);
    const tagName = nameMatch ? nameMatch[1].toLowerCase() : "";
    if (tagName === "script" || tagName === "style" || tagName === "textarea" || tagName === "title") {
      const closeRe = new RegExp(`</\\s*${tagName}\\s*>`, "ig");
      closeRe.lastIndex = j + 1;
      const closeMatch = closeRe.exec(fragment);
      const end = closeMatch ? closeMatch.index + closeMatch[0].length : fragment.length;
      out += fragment.slice(lt, end);
      i = end;
      continue;
    }
    out += /^<\s*\//.test(tag) ? tag : translateStaticTag(tag, idx);
    i = j + 1;
  }
  return out;
}
function translateStaticBody(htmlText, lang) {
  const idx = lang === "en" ? 0 : lang === "es" ? 1 : -1;
  if (idx < 0) return htmlText;
  const bodyOpen = htmlText.indexOf("<body");
  const openEnd = bodyOpen < 0 ? -1 : htmlText.indexOf(">", bodyOpen);
  const closeStart = htmlText.lastIndexOf("</body>");
  if (openEnd < 0 || closeStart <= openEnd) return htmlText;
  return htmlText.slice(0, openEnd + 1)
    + translateStaticFragment(htmlText.slice(openEnd + 1, closeStart), idx)
    + htmlText.slice(closeStart);
}

const faviconUri = `data:image/svg+xml;base64,${fs.readFileSync(path.join(web, "favicon.svg")).toString("base64")}`;
const shotPath = path.join(root, "docs/screenshot.png");
const shot = fs.existsSync(shotPath) ? fs.readFileSync(shotPath) : null;
const shotW = shot ? shot.readUInt32BE(16) : 0;
const shotH = shot ? shot.readUInt32BE(20) : 0;

const runtimeSeo = {};
for (const [lang, meta] of Object.entries(SEO)) {
  runtimeSeo[lang] = {
    title: meta.title,
    description: meta.description,
    ogLocale: meta.ogLocale,
    ogImageAlt: meta.ogImageAlt,
  };
}

function langUrl(lang) {
  return lang === "zh-CN" ? `${SITE_URL}/` : `${SITE_URL}/${lang}/`;
}

const assets = {};
function writeHashedAsset(name, bytes, ext) {
  const hash = crypto.createHash("sha1").update(bytes).digest("hex").slice(0, 10);
  const fileName = `${name}.${hash}.${ext}`;
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "assets", fileName), bytes);
  assets[name] = `/assets/${fileName}`;
  return assets[name];
}

writeHashedAsset("style", css, "css");
writeHashedAsset("fonts", fonts, "css");
writeHashedAsset("worker", worker, "js");
writeHashedAsset("thumb-worker", thumbWorker, "js");
writeHashedAsset("i18n", i18n, "js");
writeHashedAsset("app", app, "js");
writeHashedAsset("core", wasm, "wasm");

function renderSeoHead(lang, pageUrl, forced) {
  const meta = SEO[lang];
  const ogImage = shot ? `${SITE_URL}/og-cover.png` : "";
  const ld = {
    "@context": "https://schema.org",
    "@type": "WebApplication",
    "name": "ImgResizer",
    "alternateName": "本地图片压印台",
    "url": pageUrl,
    "description": meta.description,
    "applicationCategory": "MultimediaApplication",
    "operatingSystem": "Any modern web browser",
    "browserRequirements": "Runs in current Chrome, Edge, Firefox and Safari; folder write-back requires a Chromium-based desktop browser.",
    "inLanguage": lang,
    "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" },
    "featureList": meta.features,
    "applicationName": "ImgResizer",
    "softwareVersion": APP_VERSION,
    ...(shot ? { screenshot: `${SITE_URL}/og-cover.png` } : {}),
  };
  const lines = [
    `<meta name="description" content="${htmlEsc(meta.description)}">`,
    `<meta name="robots" content="${forced ? "index,follow,max-image-preview:large" : "noindex,follow"}">`,
    `<link rel="canonical" href="${htmlEsc(pageUrl)}">`,
    ...Object.keys(SEO).map((l) => `<link rel="alternate" hreflang="${l}" href="${htmlEsc(langUrl(l))}">`),
    `<link rel="alternate" hreflang="x-default" href="${htmlEsc(langUrl("zh-CN"))}">`,
    `<link rel="icon" type="image/svg+xml" href="${faviconUri}">`,
    `<meta name="theme-color" content="#f2ede2">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="ImgResizer">`,
    `<meta property="og:title" content="${htmlEsc(meta.title)}">`,
    `<meta property="og:description" content="${htmlEsc(meta.description)}">`,
    `<meta property="og:url" content="${htmlEsc(pageUrl)}">`,
    `<meta property="og:locale" content="${meta.ogLocale}">`,
    ...Object.keys(SEO).filter((l) => l !== lang).map((l) => `<meta property="og:locale:alternate" content="${SEO[l].ogLocale}">`),
    ...(shot ? [
      `<meta property="og:image" content="${htmlEsc(ogImage)}">`,
      `<meta property="og:image:width" content="${shotW}">`,
      `<meta property="og:image:height" content="${shotH}">`,
      `<meta property="og:image:alt" content="${htmlEsc(meta.ogImageAlt)}">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      `<meta name="twitter:image" content="${htmlEsc(ogImage)}">`,
      `<meta name="twitter:image:alt" content="${htmlEsc(meta.ogImageAlt)}">`,
    ] : [`<meta name="twitter:card" content="summary">`]),
    `<meta name="twitter:title" content="${htmlEsc(meta.title)}">`,
    `<meta name="twitter:description" content="${htmlEsc(meta.description)}">`,
    `<script type="application/ld+json">${jsonForScript(ld)}</script>`,
    `<script>window.__IMGRESIZER_SEO__=${jsonForScript(runtimeSeo)};${forced ? `window.__IMGRESIZER_LANG__=${jsonForScript(lang)};` : ""}</script>`,
  ];
  return lines.join("\n");
}

function renderPage(page) {
  const meta = SEO[page.lang];
  const split = page.forced;
  const base = split ? rawHtml : html;
  let out = inject(base, "<!--__SEO_HEAD__-->", renderSeoHead(page.lang, page.pageUrl, page.forced));
  out = out.replace(/<html lang="[^"]*">/, `<html lang="${page.lang}">`);
  out = out.replace(/<title>[^<]*<\/title>/, `<title>${htmlEsc(meta.title)}</title>`);
  out = translateStaticBody(out, page.lang);
  if (split) {
    const prefix = page.out.includes("/") ? "../" : "";
    const url = (u) => prefix + u.replace(/^\//, "");
    const replaceTag = (re, replacement) => {
      if (!re.test(out)) { console.error(`Split marker not found: ${re}`); process.exit(1); }
      out = out.replace(re, replacement);
    };
    replaceTag(/<style>\/\*__FONTS_CSS__\*\/<\/style>/, `<link rel="stylesheet" href="${url(assets.fonts)}">`);
    replaceTag(/<style>\/\*__CSS__\*\/<\/style>/, `<link rel="stylesheet" href="${url(assets.style)}">`);
    replaceTag(/<script id="wasm-b64" type="application\/octet-stream">__WASM_BASE64__<\/script>/,
      `<script id="wasm-b64" type="application/octet-stream" data-src="${url(assets.core)}"></script>`);
    replaceTag(/<script id="thumb-worker-src" type="text\/plain">\/\*__THUMB_WORKER_JS__\*\/<\/script>/,
      `<script id="thumb-worker-src" type="text/plain" data-src="${url(assets["thumb-worker"])}"></script>`);
    replaceTag(/<script id="worker-src" type="text\/plain">\/\*__WORKER_JS__\*\/<\/script>/,
      `<script id="worker-src" type="text/plain" data-src="${url(assets.worker)}"></script>`);
    replaceTag(/<script>\/\*__I18N_JS__\*\/<\/script>/, `<script src="${url(assets.i18n)}"></script>`);
    replaceTag(/<script>\/\*__APP_JS__\*\/<\/script>/, `<script src="${url(assets.app)}"></script>`);
  }
  if (/\/\*__(?:FONTS_CSS|CSS|WORKER_JS|THUMB_WORKER_JS|I18N_JS|APP_JS)__\*\/|__WASM_BASE64__|<!--__SEO_HEAD__-->/.test(out)) {
    console.error(`Unreplaced marker remains in ${page.out}`);
    process.exit(1);
  }
  return out;
}

fs.mkdirSync(dist, { recursive: true });
let outKb = 0;
for (const page of LANG_PAGES) {
  const outPath = path.join(dist, page.out);
  const rendered = renderPage(page);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rendered, "utf8");
  outKb = (Buffer.byteLength(rendered) / 1024).toFixed(0);
  console.log(`Built ${path.relative(root, outPath)}`);
}

fs.copyFileSync(path.join(web, "favicon.svg"), path.join(dist, "favicon.svg"));
fs.writeFileSync(path.join(dist, "_headers"), [
  "/*",
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: strict-origin-when-cross-origin",
  "  X-Frame-Options: DENY",
  "  Permissions-Policy: geolocation=(), microphone=(), camera=()",
  "/og-cover.png",
  "  Cache-Control: public, max-age=86400",
  "",
].join("\n"));
if (shot) {
  fs.writeFileSync(path.join(dist, "og-cover.png"), shot);
} else {
  console.warn("docs/screenshot.png not found; og:image will be missing");
}

const forcedPages = LANG_PAGES.filter((p) => p.forced);
const lastmod = new Date().toISOString().slice(0, 10);
const sitemap = [
  `<?xml version="1.0" encoding="UTF-8"?>`,
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">`,
  ...forcedPages.map((page) => [
    `  <url>`,
    `    <loc>${langUrl(page.lang)}</loc>`,
    `    <lastmod>${lastmod}</lastmod>`,
    `    <changefreq>weekly</changefreq>`,
    `    <priority>${page.lang === "zh-CN" ? "1.0" : "0.9"}</priority>`,
    ...Object.keys(SEO).map((l) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${langUrl(l)}"/>`),
    `    <xhtml:link rel="alternate" hreflang="x-default" href="${langUrl("zh-CN")}"/>`,
    `  </url>`,
  ].join("\n")),
  `</urlset>`,
  ``,
].join("\n");
fs.writeFileSync(path.join(dist, "sitemap.xml"), sitemap, "utf8");
fs.writeFileSync(path.join(dist, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`, "utf8");
// Test/verification metadata: lets smoke tests derive the origin the build
// actually used instead of requiring SITE_URL to be passed again.
fs.writeFileSync(path.join(dist, "build-meta.json"), JSON.stringify({ siteUrl: SITE_URL, version: APP_VERSION }, null, 2) + "\n", "utf8");

const kb = (wasm.length / 1024).toFixed(0);
console.log(`\nDist: ${path.relative(root, dist)}/`);
console.log(`  wasm: ${kb} KB · fonts css: ${(fonts.length / 1024).toFixed(1)} KB · page: ${outKb} KB · site: ${SITE_URL}`);
