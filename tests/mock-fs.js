/* In-page mock of the File System Access API, used by scripts/e2e-test.mjs. */
(() => {
  const fromB64 = (b64) => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const toB64 = (u8) => {
    let s = "";
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(s);
  };

  const DEFAULT_MTIME = 1700000000000; // deterministic lastModified so cache keys are stable across reloads
  let dirIdentity = 0;

  class MockFileHandle {
    constructor(name, bytes, lastModified) {
      this.kind = "file";
      this.name = name;
      this._bytes = bytes || new Uint8Array();
      this.lastModified = Number(lastModified) || DEFAULT_MTIME;
      this.writes = 0;
    }
    async getFile() {
      return new File([this._bytes], this.name, { lastModified: this.lastModified });
    }
    async createWritable() {
      const chunks = [];
      const self = this;
      let closed = false;
      return {
        async write(data) {
          if (closed) throw new DOMException("closed", "InvalidStateError");
          let u8;
          if (data instanceof Uint8Array) u8 = data;
          else if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
          else if (ArrayBuffer.isView(data)) u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          else if (typeof Blob !== "undefined" && data instanceof Blob) u8 = new Uint8Array(await data.arrayBuffer());
          else if (typeof data === "string") u8 = new TextEncoder().encode(data);
          else throw new TypeError("unsupported write data");
          chunks.push(u8.slice());
        },
        async close() {
          if (closed) return;
          closed = true;
          let total = 0;
          for (const c of chunks) total += c.length;
          const out = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) { out.set(c, off); off += c.length; }
          self._bytes = out;
          self.writes++;
        },
        async abort() { closed = true; chunks.length = 0; },
      };
    }
  }

  class MockDirHandle {
    constructor(name) {
      this.kind = "directory";
      this.name = name;
      this.children = new Map();
      this.perm = "granted";
      this.requestCount = 0;
      this._identity = ++dirIdentity;
    }
    async isSameEntry(other) {
      return other === this || (!!other && other._identity === this._identity);
    }
    addDir(name) {
      const d = new MockDirHandle(name);
      this.children.set(name, d);
      return d;
    }
    addFile(name, bytes, lastModified) {
      const f = new MockFileHandle(name, bytes, lastModified);
      this.children.set(name, f);
      return f;
    }
    async queryPermission() { return this.perm; }
    async requestPermission() { this.requestCount++; return this.perm; }
    async *entries() {
      for (const [n, h] of [...this.children]) yield [n, h];
    }
    async getFileHandle(name, opts = {}) {
      const ex = this.children.get(name);
      if (ex) {
        if (ex.kind !== "file") throw new DOMException("Name is a directory", "TypeMismatchError");
        return ex;
      }
      if (!opts.create) throw new DOMException("Not found", "NotFoundError");
      return this.addFile(name, new Uint8Array());
    }
    async getDirectoryHandle(name, opts = {}) {
      const ex = this.children.get(name);
      if (ex) {
        if (ex.kind !== "directory") throw new DOMException("Name is a file", "TypeMismatchError");
        return ex;
      }
      if (!opts.create) throw new DOMException("Not found", "NotFoundError");
      return this.addDir(name);
    }
  }

  function build(tree) {
    const dir = new MockDirHandle(tree.name || "mock");
    for (const [n, spec] of Object.entries(tree.files || {})) {
      if (typeof spec === "string") dir.addFile(n, fromB64(spec));
      else dir.addFile(n, fromB64(spec.b64), spec.mtime);
    }
    for (const [n, sub] of Object.entries(tree.dirs || {})) {
      const child = build(sub);
      child.name = n;
      dir.children.set(n, child);
    }
    return dir;
  }

  function dump(dir) {
    const files = {};
    const dirs = {};
    for (const [n, h] of dir.children) {
      if (h.kind === "file") files[n] = toB64(h._bytes);
      else dirs[n] = dump(h);
    }
    return { name: dir.name, files, dirs };
  }

  window.MockDirHandle = MockDirHandle;
  window.MockFileHandle = MockFileHandle;
  window.buildMockTree = build;
  window.dumpMockTree = dump;
  window.__installMockPicker = (tree) => {
    window.__mockRoot = build(tree);
    Object.defineProperty(window, "showDirectoryPicker", {
      configurable: true,
      writable: true,
      value: async () => window.__mockRoot,
    });
    return true;
  };
})();
