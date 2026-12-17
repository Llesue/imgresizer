// Fetches small WOFF2 subsets from Google Fonts and writes web/fonts.css (+ web/fonts/*.woff2).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fontsDir = path.join(root, "web/fonts");
fs.mkdirSync(fontsDir, { recursive: true });

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const latinUrl = "https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,600&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap";
// Collect every CJK character used by the UI sources (including dynamic
// strings in app.js/i18n.js) so the embedded display-font subset covers the
// whole interface instead of only the initial hero copy. Arbitrary user file
// names still fall back to the system serif font.
function collectCjkChars() {
  let text = "";
  for (const rel of ["web/index.html", "web/app.js", "web/i18n.js"]) {
    const file = path.join(root, rel);
    if (fs.existsSync(file)) text += fs.readFileSync(file, "utf8");
  }
  const chars = new Set(["×", "·", "—"]);
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0x3400 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x2010 && cp <= 0x206f)
    ) {
      chars.add(ch);
    }
  }
  return [...chars].sort().join("");
}
const cjkChars = collectCjkChars();
console.log("cjk subset chars:", [...cjkChars].length);
const cjkUrl = "https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@600&text=" + encodeURIComponent(cjkChars);

async function fetchCss(url) {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return await res.text();
}
function parseBlocks(css) {
  const blocks = [];
  const re = /(?:\/\*\s*([a-z-]+)\s*\*\/\s*)?@font-face\s*\{([^}]+)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const subset = m[1] || "";
    const body = m[2];
    const fam = /font-family:\s*'([^']+)'/.exec(body)?.[1];
    const style = /font-style:\s*([^;]+);/.exec(body)?.[1]?.trim() || "normal";
    const weight = /font-weight:\s*([^;]+);/.exec(body)?.[1]?.trim() || "400";
    const urlMatch = /url\((https:[^)]+)\)\s*format\('woff2'\)/.exec(body);
    const range = /unicode-range:\s*([^;]+);/.exec(body)?.[1]?.trim() || "";
    if (fam && urlMatch) blocks.push({ subset, fam, style, weight, url: urlMatch[1], range });
  }
  return blocks;
}

const latinBlocks = parseBlocks(await fetchCss(latinUrl)).filter((b) => b.subset === "latin");
const cjkBlocks = parseBlocks(await fetchCss(cjkUrl));
console.log("latin blocks:", latinBlocks.map((b) => `${b.fam} ${b.weight}`));
console.log("cjk blocks:", cjkBlocks.map((b) => `${b.fam} ${b.weight} ${b.url.slice(0, 80)}...`));

const alias = {
  "Fraunces": "Fraunces",
  "IBM Plex Mono": "IBMPlexMono",
  "IBM Plex Sans": "IBMPlexSans",
  "Noto Serif SC": "NotoSerifSCSub",
};
const outCss = [];
const seen = new Map();
async function grab(url) {
  if (seen.has(url)) return seen.get(url);
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`font HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const name = `f${seen.size + 1}.woff2`;
  seen.set(url, name);
  fs.writeFileSync(path.join(fontsDir, name), buf);
  console.log("  saved", name, buf.length, "bytes");
  return name;
}
async function toFace(b, famOverride) {
  const file = await grab(b.url);
  const fam = famOverride || b.fam;
  const range = b.range ? `\n  unicode-range: ${b.range};` : "";
  return `@font-face {\n  font-family: "${fam}";\n  font-style: ${b.style};\n  font-weight: ${b.weight};\n  font-display: swap;\n  src: url("data:font/woff2;base64,${fs.readFileSync(path.join(fontsDir, file)).toString("base64")}") format("woff2");${range}\n}`;
}
for (const b of latinBlocks) outCss.push(await toFace(b, alias[b.fam] || b.fam));
for (const b of cjkBlocks) outCss.push(await toFace(b, "NotoSerifSCSub"));

// Some weights reuse the very same woff2 payload (variable fonts). Emit one
// @font-face with a weight range instead of repeating the base64 blob.
function dedupeFaces(blocks) {
  const merged = [];
  const index = new Map();
  for (const b of blocks) {
    const fam = (b.match(/font-family: "([^"]+)"/) || [])[1];
    const src = (b.match(/src: url\("([^"]+)"\)/) || [])[1];
    const weight = Number((b.match(/font-weight: (\d+)/) || [])[1] || 400);
    const key = fam + "|" + src;
    if (index.has(key)) {
      const m = merged[index.get(key)];
      m.min = Math.min(m.min, weight);
      m.max = Math.max(m.max, weight);
      continue;
    }
    index.set(key, merged.length);
    merged.push({ block: b, min: weight, max: weight });
  }
  return merged.map(({ block, min, max }) => {
    const weight = min === max ? String(min) : `${min} ${max}`;
    return block.replace(/font-weight: \d+/, `font-weight: ${weight}`);
  });
}

fs.writeFileSync(path.join(root, "web/fonts.css"), dedupeFaces(outCss).join("\n\n") + "\n", "utf8");
console.log("web/fonts.css written:", fs.statSync(path.join(root, "web/fonts.css")).size, "bytes");
