import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.join(root, "web");
const dist = path.join(root, "dist");
const wasmPath = path.join(root, "target/wasm32-unknown-unknown/release/imgresizer_core.wasm");

// Canonical origin used in canonical / hreflang / Open Graph / sitemap URLs.
const SITE_URL = (process.env.SITE_URL || "https://imgresizer.example.com").replace(/\/+$/, "");
const SEO = JSON.parse(fs.readFileSync(path.join(web, "seo.json"), "utf8"));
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
  const r = spawnSync(cargoBin ? path.join(cargoBin, "cargo.exe") : "cargo", [
    "build", "--release", "--locked", "--target", "wasm32-unknown-unknown",
  ], { cwd: root, env, stdio: "inherit" });
  if (r.error) {
    // Fallback: maybe cargo is on PATH without .exe
    const r2 = spawnSync("cargo", ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown"], {
      cwd: root, env, stdio: "inherit",
    });
    if (r2.status !== 0) process.exit(r2.status ?? 1);
  } else if (r.status !== 0) {
    process.exit(r.status ?? 1);
  }
}

if (!process.argv.includes("--skip-cargo")) runCargo();
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

if (!fs.existsSync(wasmPath)) {
  console.error("WASM not found:", wasmPath);
  process.exit(1);
}

const read = (p) => fs.readFileSync(p, "utf8");
const readOpt = (p) => (fs.existsSync(p) ? read(p) : "");

let html = read(path.join(web, "index.html"));
const css = read(path.join(web, "style.css"));
const fonts = readOpt(path.join(web, "fonts.css"));
const worker = read(path.join(web, "worker.js"));
const thumbWorker = read(path.join(web, "thumb-worker.js"));
const i18n = read(path.join(web, "i18n.js"));
const app = read(path.join(web, "app.js"));
const wasm = fs.readFileSync(wasmPath);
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

html = inject(html, "/*__FONTS_CSS__*/", fonts);
html = inject(html, "/*__CSS__*/", css);
html = inject(html, "/*__WORKER_JS__*/", worker);
html = inject(html, "/*__THUMB_WORKER_JS__*/", thumbWorker);
html = inject(html, "/*__I18N_JS__*/", i18n);
html = inject(html, "/*__APP_JS__*/", app);
html = inject(html, "__WASM_BASE64__", wasmB64);

const htmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const jsonForScript = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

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
  };
  const lines = [
    `<meta name="description" content="${htmlEsc(meta.description)}">`,
    `<meta name="robots" content="index,follow,max-image-preview:large">`,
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
  let out = inject(html, "<!--__SEO_HEAD__-->", renderSeoHead(page.lang, page.pageUrl, page.forced));
  out = out.replace(/<html lang="[^"]*">/, `<html lang="${page.lang}">`);
  out = out.replace(/<title>[^<]*<\/title>/, `<title>${htmlEsc(meta.title)}</title>`);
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

const pageUrls = LANG_PAGES.filter((p) => p.forced).map((p) => langUrl(p.lang));
const sitemap = [
  `<?xml version="1.0" encoding="UTF-8"?>`,
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">`,
  ...pageUrls.map((url) => [
    `  <url>`,
    `    <loc>${url}</loc>`,
    ...Object.keys(SEO).map((l) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${langUrl(l)}"/>`),
    `    <xhtml:link rel="alternate" hreflang="x-default" href="${langUrl("zh-CN")}"/>`,
    `  </url>`,
  ].join("\n")),
  `</urlset>`,
  ``,
].join("\n");
fs.writeFileSync(path.join(dist, "sitemap.xml"), sitemap, "utf8");
fs.writeFileSync(path.join(dist, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`, "utf8");

const kb = (wasm.length / 1024).toFixed(0);
console.log(`\nDist: ${path.relative(root, dist)}/`);
console.log(`  wasm: ${kb} KB · fonts css: ${(fonts.length / 1024).toFixed(1)} KB · page: ${outKb} KB · site: ${SITE_URL}`);
