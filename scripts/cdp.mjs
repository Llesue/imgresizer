// Minimal Chrome DevTools Protocol helper (headless Chrome + Node built-in WebSocket).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

export async function launch({ url = "about:blank", waitMs = 2500, width = 1560, height = 1100, fresh = true, gpu = false, extraFlags = [] } = {}) {
  const port = 9300 + Math.floor(Math.random() * 500);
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

  async function getTarget() {
    for (let i = 0; i < 120; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page;
      } catch (_) { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("Chrome DevTools endpoint not ready");
  }

  const target = await getTarget();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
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
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      return { __error: d.exception?.description || d.text };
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
