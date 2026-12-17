// Minimal Chrome DevTools Protocol helper (headless Chrome + Node built-in WebSocket).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

// Prevent "tests pass on a stale dist/" false greens.
export function assertBuildFresh(root, outputs = ["dist/ImgResizer.html"], opts = {}) {
  const { web: includeWeb = true, src: includeSrc = true, buildScript = true } = opts;
  const repo = root || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const sourceFiles = [];
  if (buildScript) sourceFiles.push(path.join(repo, "scripts/build.mjs"));
  sourceFiles.push(
    path.join(repo, "Cargo.toml"),
    path.join(repo, "Cargo.lock"),
    path.join(repo, "rust-toolchain.toml"),
    path.join(repo, "docs/screenshot.png"),
  );
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/\.(js|mjs|html|css|rs|json|svg)$/.test(entry.name)) sourceFiles.push(p);
    }
  };
  if (includeWeb) walk(path.join(repo, "web"));
  if (includeSrc) walk(path.join(repo, "src"));
  let newest = { time: 0, file: "" };
  for (const file of sourceFiles) {
    if (!fs.existsSync(file)) continue;
    const time = fs.statSync(file).mtimeMs;
    if (time > newest.time) newest = { time, file };
  }
  for (const rel of outputs) {
    const out = path.join(repo, rel);
    if (!fs.existsSync(out)) throw new Error("Build output missing: " + rel);
    const t = fs.statSync(out).mtimeMs;
    if (t + 500 < newest.time) {
      throw new Error(`Stale build: ${rel} is older than ${path.relative(repo, newest.file)}. Run: node scripts/build.mjs`);
    }
  }
}

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [];
  if (process.platform === "win32") {
    candidates.push(
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    candidates.push(
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/snap/bin/chromium",
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}
const CHROME = findChrome();

export async function launch({ url = "about:blank", waitMs = 2500, width = 1560, height = 1100, fresh = true, gpu = false, extraFlags = [] } = {}) {
  const port = await freePort();
  const userDir = fresh ? fs.mkdtempSync(path.join(os.tmpdir(), "imgresizer-cdp-")) : path.join(os.tmpdir(), "imgresizer-cdp-profile");
  const proc = spawn(CHROME, [
    "--headless=new",
    ...(gpu ? [] : ["--disable-gpu"]),
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDir}`,
    `--window-size=${width},${height}`,
    ...extraFlags,
    "about:blank",
  ], { stdio: "ignore" });
  let spawnError = null;
  proc.on("error", (err) => { spawnError = err; });

  async function getTarget() {
    for (let i = 0; i < 120; i++) {
      if (spawnError) {
        throw new Error(`Failed to launch Chrome at ${CHROME}: ${spawnError.message}`);
      }
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page;
      } catch (_) { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("Chrome DevTools endpoint not ready at " + CHROME);
  }

  const cleanup = () => {
    try { proc.kill(); } catch (_) { /* ignore */ }
    if (fresh) setTimeout(() => { try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (_) { /* ignore */ } }, 600);
  };
  let target;
  try { target = await getTarget(); }
  catch (err) { cleanup(); throw err; }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  try { await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; }); }
  catch (err) { try { ws.close(); } catch (_) { /* ignore */ } cleanup(); throw err; }
  let seq = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled") {
      events.push("console." + msg.params.type + ": " + msg.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
    } else if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      events.push("EXCEPTION: " + (d.exception?.description || d.text));
    } else if (msg.method === "Log.entryAdded") {
      events.push("LOG[" + msg.params.entry.level + "]: " + msg.params.entry.text);
    }
  };
  function send(method, params = {}) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("CDP timeout: " + method));
      }, 30000);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error("page evaluate failed: " + (d.exception?.description || d.text));
    }
    return res.result?.value;
  }
  async function screenshot(file) {
    const res = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    fs.writeFileSync(file, Buffer.from(res.data, "base64"));
    return file;
  }
  async function reload(wait = 2500) {
    await send("Page.reload", { ignoreCache: true });
    await new Promise((r) => setTimeout(r, wait));
  }
  function close() {
    try { ws.close(); } catch (_) { /* ignore */ }
    try { proc.kill(); } catch (_) { /* ignore */ }
    if (fresh) {
      setTimeout(() => { try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (_) { /* ignore */ } }, 600);
    }
  }

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Log.enable");
  if (url && url !== "about:blank") {
    await send("Page.navigate", { url });
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return { send, evaluate, screenshot, reload, close, events, port };
}
