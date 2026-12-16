import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.join(root, "web");
const dist = path.join(root, "dist");
const wasmPath = path.join(root, "target/wasm32-unknown-unknown/release/imgresizer_core.wasm");

function runCargo() {
  const cargoBin = path.join(process.env.USERPROFILE || process.env.HOME || "", ".cargo", "bin");
  const env = { ...process.env };
  env.PATH = `${cargoBin}${path.delimiter}${env.PATH || ""}`;
  const r = spawnSync(cargoBin ? path.join(cargoBin, "cargo.exe") : "cargo", [
    "build", "--release", "--target", "wasm32-unknown-unknown",
  ], { cwd: root, env, stdio: "inherit" });
  if (r.error) {
    // Fallback: maybe cargo is on PATH without .exe
    const r2 = spawnSync("cargo", ["build", "--release", "--target", "wasm32-unknown-unknown"], {
      cwd: root, env, stdio: "inherit",
    });
    if (r2.status !== 0) process.exit(r2.status ?? 1);
  } else if (r.status !== 0) {
    process.exit(r.status ?? 1);
  }
}

if (!process.argv.includes("--skip-cargo")) runCargo();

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

for (const [name, src] of [["worker.js", worker], ["thumb-worker.js", thumbWorker], ["i18n.js", i18n], ["app.js", app]]) {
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

if (/\/\*__(?:FONTS_CSS|CSS|WORKER_JS|THUMB_WORKER_JS|I18N_JS|APP_JS)__\*\/|__WASM_BASE64__/.test(html)) {
  console.error("Unreplaced marker remains in output");
  process.exit(1);
}

fs.mkdirSync(dist, { recursive: true });
const outPath = path.join(dist, "ImgResizer.html");
fs.writeFileSync(outPath, html, "utf8");
const kb = (wasm.length / 1024).toFixed(0);
const outKb = (Buffer.byteLength(html) / 1024).toFixed(0);
console.log(`\nBuilt ${outPath}`);
console.log(`  wasm: ${kb} KB · fonts css: ${(fonts.length / 1024).toFixed(1)} KB · total: ${outKb} KB`);
